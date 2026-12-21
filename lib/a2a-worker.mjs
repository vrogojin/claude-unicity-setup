#!/usr/bin/env node
// a2a-worker.mjs — wakes a real Claude Code / Codex turn for each queued, authorized A2A DM and
// returns a correlated reply. Event-driven: it is nudged by an fs watch on the durable spool the
// moment the classifier records a message as `queued`; the slow sweep below is bounded RECOVERY for
// a missed fs event, never the wake mechanism.
//
// What it does NOT do: classify, authorize, screen content, or hold a second inbox. Those stay in
// classify-inbound.sh / agent-registry.sh / sif-guard.sh. The worker consumes only the ledger records
// the classifier marked `queued`, and RE-CHECKS authorization at dispatch time (the registry is
// the source of truth, never the snapshot taken at intake).
//
// Lifecycle written per message (separate stamps, see a2a-inbox.mjs):
//   queued → leased → dispatched → started → finished → reply_queued → replied
//   side states: skipped | ambiguous | needs_approval | failed | review
// There is NO exactly-once claim across the external harness. After a crash between `dispatched`
// and a terminal event the worker reconciles read-only against the harness's own history; if it
// cannot prove the model never saw the message (or did not finish), the message is flagged
// `ambiguous` for the operator — a potentially side-effecting task is never blindly re-run.
//
// Usage:  node a2a-worker.mjs run  --project <dir>      (long-running; systemd/launchd unit)
//         node a2a-worker.mjs once --project <dir>      (drain then exit; tests / cron-free manual)
//         node a2a-worker.mjs requeue <id> --project <dir>   (operator: re-arm an ambiguous/failed item)
//         node a2a-worker.mjs rollback --project <dir>       (queued wake items → legacy work items; deletes nothing)

import { rmSync, realpathSync, readFileSync, existsSync, watch, writeFileSync, statSync, mkdirSync, readdirSync, openSync, writeSync, closeSync, constants as FS } from 'node:fs';
import { unsafeDirEvents, O_NOFOLLOW, openSafeDir } from './a2a-safe-dir.mjs';
import { resolve, dirname, join, basename, sep } from 'node:path';
import { execFileSync, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { hookBashArgs, hookSpawnEnv } from './a2a-hook-env.mjs';
import { fileURLToPath } from 'node:url';
import { hostname, homedir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { Inbox, inboxRootFor, STAGES, redactExtra, lockLeftoverReports } from './a2a-inbox.mjs';
import { outboundGuardCheckAsync, outboundTextOf, isGuardedOutbox, guardBreakerSec, GUARD_UNAVAILABLE_REASON, GUARD_HELD_REASON } from './a2a-outbound-guard.mjs';
import { bindingGate } from './a2a-identity.mjs';
import { driveProactive, publishCheck } from './a2a-proactive-worker.mjs';
import { releaseForBinding, holdOutbox, rearmAfterHoldTimeout, claimOutbox, outboxClaimable, outboxDueAt, isThreadOutbox, touchClaim, finalizeOutbox, relaySend, clearClaim, makeCanSendTo, mergeSendAttempts, lastAttemptExtra, recordInFlight } from './a2a-thread-runtime.mjs';
import { stateDirFor } from './sphere-daemon.mjs';
import { buildPrompt, markerFor, textOf } from './a2a-adapters/prompt.mjs';
import { GUARD_RENEWAL_DUE } from './a2a-adapters/session.mjs';
import { isHarness, harnessOf, harnessNameError, validateHarnessConfig, createAdapter, contractView, enableableNames } from './a2a-harnesses.mjs';
import { exitFlush } from './exit-flush.mjs';
import { renameRetry, isAbsPath, installJqShim, processCreationTicks, sphereHelperOf } from './a2a-platform.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SAFE_KEY = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_REPLY_CHARS = 16000;

// Case-insensitive filesystem probe (macOS default): the same directory reached through a case-swapped path.
function fsCaseInsensitive(path) {
  try {
    const base = basename(path); const swapped = base.replace(/[A-Za-z]/g, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
    if (swapped === base) return false;
    const alt = join(dirname(path), swapped);
    return statSync(alt).ino === statSync(path).ino;
  } catch { return false; }
}

// Bounded scan BELOW dir for another project (.claude/agent/identity.json): depth <= maxDepth, no symlink following,
// skips node_modules and .git, stops after maxEntries directory entries so it cannot hang on a huge tree.
function projectBelow(dir, { maxDepth = 4, maxEntries = 20000 } = {}) {
  let seen = 0;
  const walk = (d, depth) => {
    if (depth > maxDepth) return '';
    let ents;
    try { ents = readdirSync(d, { withFileTypes: true }); } catch { return ''; }
    for (const e of ents) {
      if (++seen > maxEntries) return '';
      if (!e.isDirectory() || e.name === 'node_modules' || e.name === '.git') continue;
      const sub = join(d, e.name);
      if (existsSync(join(sub, '.claude', 'agent', 'identity.json'))) return sub;
      const r = walk(sub, depth + 1);
      if (r) return r;
    }
    return '';
  };
  return walk(dir, 1);
}

// Workspace safety rules: the harness is bound to a DEDICATED directory. Returns an error string or ''.
// opts (tests): { platform, caseInsensitive, home }.
export function workspaceRuleViolation(workspace, project, opts = {}) {
  let W, P, H;
  const real = (p) => (realpathSync.native || realpathSync)(p);
  try { W = real(workspace); } catch { return ''; }                  // nonexistence is reported separately
  const home = opts.home || homedir();
  try { P = real(project); } catch { P = resolve(project); }
  try { H = real(home); } catch { H = resolve(home); }
  const ci = typeof opts.caseInsensitive === 'boolean' ? opts.caseInsensitive : (['darwin', 'win32'].includes(opts.platform || process.platform) || fsCaseInsensitive(W));
  const fold = (x) => (ci ? x.toLowerCase() : x);
  const under = (a, b) => { a = fold(a); b = fold(b); return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep); };   // a is b or inside b
  if (dirname(W) === W || /^\\\\[?][\\]UNC[\\][^\\]+[\\][^\\]+[\\]?$/i.test(W)) return 'workspace rule: the filesystem root is not a dedicated workspace';
  if (fold(W) === fold(H)) return 'workspace rule: the home directory is not a dedicated workspace';
  if (under(P, W)) return 'workspace rule: the workspace must not be the project directory or an ancestor of it';
  for (let d = W; ; d = dirname(d)) {
    if (existsSync(join(d, '.claude', 'agent', 'identity.json'))) {
      return d === W ? 'workspace rule: the workspace must not be (or contain) another project (it holds .claude/agent/identity.json)'
                     : `workspace rule: the workspace must not be inside another project's tree (${d} holds .claude/agent/identity.json)`;
    }
    if (d === dirname(d)) break;
  }
  const below = projectBelow(W);
  if (below) return `workspace rule: the workspace must not contain another project (${below} holds .claude/agent/identity.json)`;
  return '';
}

const STAMP_MAX_TRIES = 20;
const OB_KICK_TRAILING_MS = 250, OB_KICK_MIN_GAP_MS = 1000;   // watcher-driven outbox kicks: trailing debounce + minimum gap (the sweep timer is not limited)
const OB_REPARSE_EVERY = 30;   // every 30th outbox scan re-parses terminal records too (identity cache safety net)
export function loadWakeConfig(project, { platform = process.platform, exists = existsSync } = {}) {   // opts (tests): inject the platform and the existence probe
  const file = resolve(project, '.claude', 'agent', 'a2a-wake.json');
  let c;
  try { c = JSON.parse(readFileSync(file, 'utf-8')); } catch (e) { return { ok: false, errors: [`cannot read ${file}: ${e.message}`] }; }
  return { ...checkWakeConfig(c, project, { platform, exists }), file };
}
// THE validation of a wake configuration OBJECT (what loadWakeConfig applies to the file; `a2a-bridge.mjs register --harness codex` applies it to the configuration it
// is about to write, before it writes anything) -> { ok, errors, cfg }
export function checkWakeConfig(c, project, { platform = process.platform, exists = existsSync } = {}) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return { ok: false, errors: ['the wake configuration must be a JSON object'] };
  const errors = [];
  if (!isHarness(c.harness)) errors.push(harnessNameError());
  const interactive = harnessOf(c.harness)?.interactive === true;
  if (interactive && !c.workspace) c.workspace = resolve(project);   // an interactive session is not bound to a worker workspace
  if (typeof c.workspace !== 'string' || !isAbsPath(c.workspace, platform)) errors.push('workspace must be an absolute path');
  else if (!exists(c.workspace)) errors.push(`workspace does not exist: ${c.workspace}`);
  else if (!interactive) { const v = workspaceRuleViolation(c.workspace, project); if (v) errors.push(v); }
  c.session = c.session || 'a2a-main';
  if (typeof c.session !== 'string' || !SAFE_KEY.test(c.session)) errors.push('session must match [A-Za-z0-9._-]{1,128}');
  errors.push(...validateHarnessConfig(c));
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return {
    ok: errors.length === 0, errors,
    cfg: {
      enabled: c.enabled === true, harness: c.harness, workspace: c.workspace, session: c.session,
      peers: Array.isArray(c.peers) ? c.peers : [], receipts: c.receipts !== false,
      timeoutMs: num(c.timeoutSec, 600) * 1000, leaseTtlMs: num(c.leaseTtlSec, 120) * 1000, sweepMs: num(c.sweepSec, 30) * 1000,
      maxDispatchAttempts: num(c.maxDispatchAttempts, 3), maxReplyAttempts: num(c.maxReplyAttempts, 6), maxGuardDeferrals: num(c.maxGuardDeferrals, 20),
      // woken turns per peer per minute before a message is DEFERRED (never dropped): 3x headroom over a 10 msg/min per direction conversation + receipts
      maxPerPeerPerMin: num(c.maxPerPeerPerMin, 60), replyBackoffMs: num(c.replyBackoffMs, 2000), backoffSec: Array.isArray(c.backoffSec) && c.backoffSec.length ? c.backoffSec : [5, 30, 120],
      claude: c.claude || {}, codex: c.codex || {}, bridge: c.bridge || {}, codexSession: c.codexSession || {}, codexDesktop: c.codexDesktop || {}, thread: (c.thread && typeof c.thread === 'object') ? c.thread : {}, hooksDir: c.hooksDir, recordAnswers: c.recordAnswers === true,
    },
  };
}


// Rollback to MANUAL processing without deleting anything: every ledger record still waiting for the
// worker (`queued`) becomes an ordinary legacy work item (what classify-inbound.sh would have created
// had wake been off) so /process-agent-requests handles it, and the ledger record is marked `review`
// with the reason. Records in ambiguous / needs_approval / failed / replied stay exactly as they are.
export function rollbackToManual(project, log = () => {}) {
  const ib = new Inbox(inboxRootFor(project));
  const wiDir = join(stateDirFor(project), 'agent-workitems');
  mkdirSync(wiDir, { recursive: true });
  const hooks = join(project, '.claude', 'hooks');
  let moved = 0;
  for (const r of ib.list((x) => x.state === 'queued' && x.verdict?.wake)) {
    let entry = {}; try { entry = JSON.parse(execFileSync('bash', hookBashArgs(join(hooks, 'agent-registry.sh'), ['get', r.from]), { encoding: 'utf-8', env: hookSpawnEnv(process.env, { CLAUDE_PROJECT_DIR: project }) })); } catch {}
    const wf = join(wiDir, `${r.id}.json`);
    // Compare-and-set under the record's lock: handed off ONLY if still `queued` (a worker that claimed it meanwhile wins); the work item is
    // written in the same critical section, so there is never a window with neither owner.
    let won = false;
    ib.update(r.id, (cur) => {
      if (cur.state !== 'queued' || !cur.verdict?.wake) return cur;
      if (!existsSync(wf)) {
        const tmp = `${wf}.tmp.${process.pid}`;
        writeFileSync(tmp, JSON.stringify({ id: cur.id, status: 'queued', from_pubkey: cur.from, did: `did:nostr:${cur.from}`, npub: entry.npub || '', unicityName: entry.unicityName || '', capabilities: entry.capabilities || [], requestedSkill: cur.verdict?.skill || '', type: cur.type, group: '', body: textOf(cur.body), receivedAt: cur.receivedAt, classifiedAt: iso(), rolledBackFromWake: true }), { mode: 0o600 });
        renameRetry(tmp, wf);
      }
      const t = new Date().toISOString();
      cur.stages.review = t; cur.state = 'review'; cur.reason = 'rolled_back_to_manual';
      cur.events.push({ t, stage: 'review', reason: 'rolled_back_to_manual' });
      won = true;
      return cur;
    });
    if (!won) { log(`rollback: ${r.id.slice(0, 10)} is no longer queued (a worker has it) — left alone`); continue; }
    moved++; log(`rolled back ${r.id.slice(0, 10)} → legacy work item`);
  }
  return moved;
}

const isPlainObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const sha = (s) => createHash('sha256').update(s).digest('hex');
const iso = () => new Date().toISOString();

const ROLLBACK_TRIES = 6;   // rollback writes attempted for a dispatched record this worker owns before it is marked ambiguous
const ADMIT_ERR_MAX = 10;   // thread admit errors tolerated per message before it is stamped `review` (reason thread_admit_error)
export class Worker {
  constructor({ project, cfg, log = () => {} }) {
    this.ib = new Inbox(inboxRootFor(resolve(project)));
    this.project = resolve(project); this.cfg = cfg; this.log = log; this.startedAtMs = Math.round(Date.now() - process.uptime() * 1000);
    this.procCreation = process.platform === 'win32' ? processCreationTicks(process.pid) : null;   // exact OS creation identity (Process.StartTime ticks) for `a2a-wake.sh disable`: one PowerShell query at startup
    this.hooksDir = cfg.hooksDir || join(this.project, '.claude', 'hooks');
    const id = JSON.parse(readFileSync(join(this.project, '.claude', 'agent', 'identity.json'), 'utf-8'));
    this.selfHex = (id.public_key || '').length === 66 ? id.public_key.slice(2) : (id.public_key || '');
    this.identityFile = join(this.project, '.claude', 'agent', 'identity.json');
    const conf = existsSync(join(this.project, '.claude', 'agent', 'config.json')) ? JSON.parse(readFileSync(join(this.project, '.claude', 'agent', 'config.json'), 'utf-8')) : {};
    this.relays = conf.group?.relays?.length ? conf.group.relays : ['wss://nostr-relay.testnet.unicity.network'];
    this.helper = sphereHelperOf(join(__dirname, 'sphere-helper.mjs'));
    this.adapter = createAdapter(cfg, { project: this.project, selfHex: this.selfHex, inboxRoot: inboxRootFor(this.project), lib: __dirname, log: (m) => this.log(m) });
    this.contract = contractView(cfg.harness, this.adapter, { readFile: (f) => readFileSync(f, 'utf-8'), timeoutMs: cfg.timeoutMs });
    this.lease = null; this.dchain = Promise.resolve(); this.pchain = Promise.resolve(); this.kickPending = false; this.pumpPending = false; this.stopped = false; this.inFlight = null; this.fences = new Map(); this.admitErrs = new Map(); this.peerStarts = new Map(); this.lastRenewMono = performance.now();
    this.status = { adapter: null, lastLoopAt: null, degraded: [] };
    // identity-profile binding (docs/a2a-identity-model.md): pinned at start; a legacy root (no binding.json) is unaffected
    // A worker that STARTS while the binding is not active never adopts a later owner: its harness session was provisioned (or not) under the previous
    // one, so it stays held until restarted (the bridge restarts the workers it supervises when the binding is active again).
    const g0 = bindingGate(this.project, null);
    this.bindHeld = null; this.bindPin = g0.pin ?? null; this.startHold = g0.ok ? null : g0.reason;
  }
  // The harness session a record's execution ran in: the one recorded at dispatch. A record WITHOUT one (dispatched before execSession existed) may have run in
  // ANY session that existed since — so it is verifiable against the current session only if that session was never a REPLACEMENT (`replacedMark`, durable
  // in the session record until recover() has resolved every affected record); otherwise null = unverifiable = ambiguous, never requeued.
  execSessionOf(rec) { if (rec.execSession) return rec.execSession; return this.replacedMark ? null : this.session; }
  // The persisted harness session records which native session provisioned it (`bound`); never resume another owner's conversation. It also carries the
  // replacement marker (`replaced`) while one is outstanding, so EVERY write of the session record keeps it (a crash cannot lose it).
  stampBound(session) {
    const o = this.bindPin ? { ...(session || {}), bound: { id: this.bindPin.id, native_ref: this.bindPin.native_ref } } : session;
    return this.replacedMark ? { ...(o || {}), replaced: this.replacedMark } : o;
  }

  // The session binding of this profile must be `active` AND unchanged in ownership: re-read from disk before EVERY dispatch and outbound send.
  // Released/revoked/corrupt/missing, or an ownership change (epoch moved to another native session) => hold (nothing dispatched or sent, nothing
  // dropped: messages and outbox records stay durable). Restart the worker after a deliberate rebind.
  bindingOk() {
    const g = this.startHold ? { ok: false, reason: `binding_restart_required:${this.startHold}` } : bindingGate(this.project, this.bindPin);
    if (g.ok) { this.bindPin = g.pin ?? null; if (this.bindHeld) { this.log(`binding is active again — resuming`); this.bindHeld = null; this.status.degraded = this.status.degraded.filter((x) => !x.startsWith('binding_')); } return true; }
    if (this.bindHeld !== g.reason) { this.bindHeld = g.reason; this.log(`HOLD: ${g.reason}${this.startHold ? ` (the worker started while the binding was ${this.startHold}; it does not adopt a new owner — restart it)` : ''} — nothing is dispatched or sent for this identity`); this.status.degraded = this.status.degraded.filter((x) => !x.startsWith('binding_')); this.status.degraded.push(g.reason); }
    return false;
  }

  // ---- registry (authorization source of truth) ----
  // Async: a registry spawn is 50-170 ms on a slow host, and three of them in a row must not stall live intake. Failure keeps execFileSync's shape (`status`, `stdout`).
  reg(...args) {
    return new Promise((resolve, reject) => execFile('bash', hookBashArgs(join(this.hooksDir, 'agent-registry.sh'), args), { encoding: 'utf-8', timeout: 15000, env: hookSpawnEnv(process.env, { CLAUDE_PROJECT_DIR: this.project }) },
      (e, stdout, stderr) => { if (!e) return resolve(String(stdout).trim()); const why = String(stderr || '').trim().split('\n')[0].slice(0, 120); if (why) this.log(`registry ${args[0]}: ${why}`); reject(Object.assign(e, { status: e.code, stdout })); }));
  }
  async recheck(rec) {
    const need = rec.verdict?.skill || 'chat';
    // Destructive/outward capabilities (rebuild-reload-service, review-merge-pr) require OWNER confirmation,
    // which only the legacy path enforces. A headless wake must never act on them, whatever the verdict says.
    let destructive = 'no';
    // the CLI answers yes (exit 0) / no (exit 1): read the verdict from stdout, treat anything else as an outage
    try { destructive = await this.reg('is-destructive-cap', need); } catch (e) {
      const out = String(e.stdout || '').trim();
      if (e.status === 1 && out === 'no') destructive = 'no'; else return { ok: false, transient: true, reason: 'registry_unavailable' };
    }
    if (destructive === 'yes') return { ok: false, reason: `destructive_capability_requires_owner(${need})` };
    // A registry that cannot be READ is not a revocation: fail closed but DEFER (retry), never end the message.
    let status; let entry;
    try { status = await this.reg('status', rec.from); entry = JSON.parse(await this.reg('get', rec.from)); } catch (e) {
      try { status = await this.reg('status', rec.from); } catch { return { ok: false, transient: true, reason: 'registry_unavailable' }; }
      if (status !== 'authorized') entry = {}; else return { ok: false, transient: true, reason: 'registry_unavailable' };
    }
    if (status !== 'authorized') return { ok: false, reason: `authorization_revoked(${status})` };
    const caps = Array.isArray(entry.capabilities) ? entry.capabilities : [];
    if (!caps.includes(need)) return { ok: false, reason: `capability_revoked(${need})` };
    if (this.cfg.peers.length && !this.cfg.peers.includes(rec.from)) return { ok: false, reason: 'peer_not_in_wake_allowlist' };
    if (rec.type !== 'dm') return { ok: false, reason: 'not_a_dm' };
    // NOTE: `rec.to` is the wrap-level recipient (the relay filter already requires #p == us); the SDK does not expose
    // the rumor's own `p` tag, so this check is a consistency guard, not an independent proof of intent.
    if (rec.to && this.selfHex && rec.to !== this.selfHex) return { ok: false, reason: 'wrong_recipient' };
    const label = `${entry.unicityName || entry.name || rec.from.slice(0, 12)} (${rec.from.slice(0, 8)}…)`;
    return { ok: true, caps, label };
  }

  // ---- startup ----
  async start() {
    const ready = await this.adapter.ready();
    this.status.adapter = ready;
    // The session harness depends on an interactive session that may start later: stay up and defer (processOne re-checks readiness).
    if (!ready.ok && !harnessOf(this.cfg.harness)?.interactive) throw new Error(`adapter not ready: ${ready.reason}`);
    if (!ready.ok) this.log(`session adapter not ready yet: ${ready.reason} — messages stay queued`);
    this.lease = this.ib.acquireLease(this.cfg.session, `worker:${process.pid}`, this.cfg.leaseTtlMs);
    if (!this.lease) throw new Error(`session "${this.cfg.session}" is owned by another live worker (lease held) — exactly one worker may own a session`);
    this.lastRenewMono = performance.now();
    this.leaseTimer = setInterval(() => { this.renewNow(); }, Math.max(1000, this.cfg.leaseTtlMs / 3));
    let session = this.ib.sessionGet(this.cfg.session);
    // The harness session was REPLACED (rebind invalidated it, or it belongs to a previous native session): outstanding records may have executed in the OLD one.
    // Recovery reconciles each against the session recorded at its dispatch (`execSession`); a record without that reference cannot be verified => ambiguous.
    // INVARIANT: the replacement is recorded in the SAME durable write that stores the new session (`replaced`), and is cleared only AFTER recover() has resolved
    // every affected record; a crash anywhere in between makes the next start see the marker again (never "a normal, empty session").
    // ANY `replaced` value (even a malformed one) is an outstanding marker: it is never stripped silently; a malformed one is an outstanding marker of unknown origin.
    const hasReplaced = !!session && 'replaced' in session;
    let mark = hasReplaced ? (isPlainObj(session.replaced) ? session.replaced : { at: iso(), reason: 'replaced_marker_malformed' }) : null;
    if (session && session.invalidated) { mark = mark || { at: String(session.invalidated), reason: String(session.reason || 'binding_rebound') }; session = null; }
    else if (hasReplaced) { const { replaced, ...rest } = session; session = rest; }   // a crashed earlier start already stored its replacement: resume it, keep the marker (`mark`, re-stamped below)
    // OWNERSHIP of a persisted harness session. A binding with an owner/epoch (bindPin) only resumes a session that CARRIES a well-formed `bound` stamp naming
    // this very identity and native session. A record WITHOUT the stamp (an older record, or one whose invalidation a crashed attach never wrote) is
    // UNBOUND-UNKNOWN: it may be the previous owner's conversation, so it is never resumed (a legacy root, which has no binding.json, has no bindPin and is unaffected).
    if (this.bindPin && session) {
      const b = session.bound; const ok = isPlainObj(b) && typeof b.native_ref === 'string' && b.native_ref === this.bindPin.native_ref && (b.id === undefined || b.id === this.bindPin.id);
      if (!ok) { this.log(`persisted harness session ${isPlainObj(b) ? 'belongs to a previous native session' : 'carries no ownership stamp (unbound-unknown)'} — not resumed; a fresh one is provisioned and the replacement is recorded`); session = null; mark = mark || { at: iso(), reason: isPlainObj(b) ? 'native_session_changed' : 'harness_session_unbound_unknown' }; }
    }
    this.replacedMark = mark;
    session = this.stampBound(await this.adapter.provision(session));
    this.ib.sessionPut(this.cfg.session, session);
    this.session = session;
    await this.startThreads();      // BEFORE recover(): a recovered `finished` thread record must go out as its signed thread reply
    if (await this.recover() && this.replacedMark) {
      // every record that could have run in the replaced session has been resolved: only now is the marker dropped (durably)
      this.replacedMark = null; this.session = this.stampBound(Object.fromEntries(Object.entries(this.session).filter(([k]) => k !== 'replaced')));
      this.ib.sessionPut(this.cfg.session, this.session); this.log('harness session replacement fully reconciled — marker cleared');
    }
  }

  // Renew (and thereby VERIFY, by token) our session lease. false = we no longer own it: stop at once (a stopped worker never dispatches or
  // settles). A renew that merely errors (lock timeout) is not a loss — but if we could not confirm ownership for a whole TTL of MONOTONIC
  // time (a stall, or a wall-clock step), re-check strictly by reading the lease before trusting it again.
  // round 28 (item 3): `lastRenewMono` is stamped ONLY on a successful renewal. A STRICT caller (the adapter's guard, `{ strict: true }`) gets false on a renew
  // error (lock timeout) with the reason in `renewRefusal`, so the adapter backs off at once instead of retrying an in-lock step whose cached renewal is still too
  // old (it would refuse again: GUARD_RENEWAL_DUE). The other callers keep the lenient answer (a lock timeout is not a lost lease).
  renewNow({ strict = false } = {}) {
    if (this.stopped) return false;
    if (!this.lease) return true;
    try {
      if (this.ib.renewLease(this.lease, this.cfg.leaseTtlMs)) { this.lastRenewMono = performance.now(); this.renewRefusal = null; return true; }
      this.log('LEASE LOST — stopping'); this.stop(); return false;
    } catch (e) {
      this.log(`lease renew error: ${e.message}`);
      this.renewRefusal = /^lock timeout/.test(String(e && e.message)) ? 'lease_renew_timeout' : `lease_renew_error:${(e && e.code) || 'EIO'}`;
      if (performance.now() - this.lastRenewMono > this.cfg.leaseTtlMs && !this.ib.leaseHolds(this.lease)) { this.log('LEASE LOST (unconfirmed for a full TTL) — stopping'); this.stop(); return false; }
      return strict ? false : !this.stopped;
    }
  }

  // Is this record's claim demonstrably ABANDONED (so this worker may take it over)? No claim = created before ownership was recorded (or by
  // a test/operator stage call): ours. A claim by OUR session key from an earlier incarnation of it is abandoned (we hold that key's lease);
  // the claim of the current incarnation is not. A claim by ANOTHER session key is abandoned only if that key's lease holder is dead or gone —
  // never another live worker's work.
  abandoned(rec) {
    const c = rec.claim;
    if (!c) return true;
    if (this.lease && c.leaseToken && c.leaseToken === this.lease.token) return false;
    if (c.sessionKey === this.cfg.session || c.sessionKey == null) return true;
    const st = this.ib.leaseState(c.sessionKey);
    return st === 'dead' || st === 'none';
  }

  // After a crash/restart this worker holds the session lease, so any record left in
  // leased/dispatched/started is an orphan. Resolve each one without blindly re-running it.
  async recover() {
    const orphans = this.ib.list((r) => ['leased', 'dispatched', 'started', 'finished', 'reply_queued'].includes(r.state));
    const ownClaim = { sessionKey: this.cfg.session, leaseToken: this.lease?.token, gen: this.lease?.gen };
    let complete = true;   // false = a record was left unresolved (stopped, or held by another live worker): the replacement marker must stay
    for (const rec0 of orphans) {
      if (this.stopped) return false;
      const tag = rec0.id.slice(0, 10);
      const isReplyKind = rec0.verdict?.noReply || rec0.verdict?.kind === 'a2a.reply';
      // 1. A reply that already reached the outbox (deterministic id sha256('reply|'+id), or any reply outbox for this message). Decided by FACT, not by
      //    ownership: stamping what the outbox already says is always correct and NEVER retransmits (the pump owns sending).
      const FL = { fence: rec0.claim?.token || null, dispatch: (rec0.stages || {}).dispatched };   // the listing's pair: the reconciliation below is conditional on it
      if (!isReplyKind) {
        let ob = null; try { ob = this.ib.outboxGet(sha(`reply|${rec0.id}`).slice(0, 32)) || this.ib.outboxList((o) => o.msgId === rec0.id && o.kind === 'reply')[0] || null; } catch {}
        if (ob) {
          try {
            if (STAGES.indexOf(rec0.state) < STAGES.indexOf('finished')) { if (!this.abandoned(rec0)) { this.log(`recover ${tag}: owned by a live worker — left alone`); complete = false; continue; } this.ib.stage(rec0.id, 'finished', { reason: 'recovered_reply_already_queued' }); }
            if (!this.ib.get(rec0.id).stages.reply_queued) this.ib.stage(rec0.id, 'reply_queued', { replyId: ob.id, reason: 'recovered_reply_already_queued' }, FL);
            if (ob.state === 'sent') this.ib.stage(rec0.id, 'replied', { replyId: ob.id, relayEventId: ob.relayEventId, reason: 'recovered_reply_already_sent' }, FL);
            this.log(`recover ${tag}: reply already in the outbox (${ob.state}) — bookkeeping reconciled, nothing resent`);
            continue;
          } catch (e) { this.log(`recover ${tag}: outbox reconciliation failed (${e.message}) — falling back to normal recovery`); }
        }
      }
      if (rec0.state === 'reply_queued' || (rec0.state === 'finished' && isReplyKind)) continue;   // nothing to reconcile: the pump sends/fails it; a received reply is terminal (adopting it would rewrite every historical reply on each start)
      // 2. Ownership: only a demonstrably abandoned claim may be taken over; the adoption is a compare-and-set under the record lock and
      //    re-keys the claim, so the previous (possibly stalled) owner is fenced out of every later write.
      const claim = this.ib.adopt(rec0.id, (r) => ['leased', 'dispatched', 'started', 'finished'].includes(r.state) && this.abandoned(r), ownClaim);
      if (!claim) { this.log(`recover ${tag}: claimed by another live worker (or changed meanwhile) — left alone`); complete = false; continue; }
      this.fences.set(rec0.id, claim.token);
      const FR = { fence: claim.token, dispatch: ((this.ib.get(rec0.id) || {}).stages || {}).dispatched };   // from the record we ADOPTED (not the earlier listing), captured ONCE before the first await; never reloaded
      try {
      const rec = this.ib.get(rec0.id);
      // A durable reply PIN (signed bytes persisted by prepareReply) means the answer already exists: re-emit exactly those bytes
      // BEFORE consulting harness history, so a pinned reply is never left ambiguous/unsent (and a leased/dispatched record is not re-run).
      if (!isReplyKind && this.threads?.replyPin(rec)) {
        try {
          this.ib.stage(rec.id, 'finished', { reason: 'recovered_from_reply_pin' }, FR);   // no answer TEXT here (only the pinned signed bytes): the original settle already recorded answerSha through markConsumed
          this.emit(this.ib.get(rec.id), 'reply', '[recovered from pinned reply]', FR);   // the text is ignored: prepareReply returns the pinned bytes
          // the pinned reply may already have reached the relay before the crash (outbox says sent): the pump will not stamp it again
          if (this.ib.outboxList((o) => o.msgId === rec.id && o.kind === 'reply' && o.state === 'sent').length) this.ib.stage(rec.id, 'replied', { reason: 'recovered_from_reply_pin' }, FR);
          this.log(`recover ${tag}: reply re-queued from its durable pin`);
          continue;
        } catch (e) { this.log(`recover ${tag}: pinned reply re-queue failed (${e.message}) — falling back to normal recovery`); }
      }
      if (rec.state === 'finished') {
        // crashed after the harness finished but before the reply reached the outbox: the answer is not in memory
        if (isReplyKind) continue;   // terminal delivery; nothing to send
        if (rec.answer && this.adapter.recoverQueuesAnswer !== false) { this.markConsumed(rec.id, rec.answer, { reason: 'recovered_from_recorded_answer' }, FR); await this.afterFinished(this.ib.get(rec.id), rec.answer, FR); this.log(`recover ${tag}: reply re-queued from recorded answer`); continue; }
        const fsess = this.execSessionOf(rec);
        let rc; try { rc = fsess ? await this.adapter.reconcile({ marker: markerFor(rec.id), msgId: rec.id, session: fsess, proc: rec.harnessProc }) : { found: false }; } catch (e) { rc = { found: false }; }
        if (rc.found && rc.completed && rc.text && this.adapter.recoverQueuesAnswer !== false) { this.markConsumed(rec.id, rc.text, { reason: 'recovered_from_harness_history_finished', cycle: rc.answerCycle }, FR); await this.afterFinished(this.ib.get(rec.id), rc.text, FR); this.log(`recover ${tag}: answer recovered from harness history`); }
        else { this.ib.stage(rec.id, 'ambiguous', { reason: 'finished_but_reply_not_queued_and_answer_unrecoverable' }, FR); this.log(`recover ${tag}: AMBIGUOUS (finished, reply lost)`); }
        continue;
      }
      if (rec.state === 'leased') {
        try { this.ib.rewind(rec.id, 'queued', 'recovered:never_dispatched', FR); this.log(`recover ${tag}: leased → queued`); }   // ONE write, under the claim this recovery adopted
        catch (e) { if (e && (e.name === 'FenceError' || e.code === 'E_FENCE')) this.log(`recover ${tag}: the claim changed - leased record left to its new owner`); else throw e; }
        this.fences.delete(rec.id); continue;
      }
      const marker = markerFor(rec.id);
      // reconcile against the session the ORIGINAL execution ran in (a rebind may have replaced the current one: absence there proves nothing)
      const xsess = this.execSessionOf(rec);
      if (!xsess) { this.ib.stage(rec.id, 'ambiguous', { reason: 'harness_session_replaced_original_session_unknown' }, FR); this.log(`recover ${tag}: AMBIGUOUS — the harness session was replaced after a rebind and this record does not name the session it ran in; NOT re-run`); continue; }
      let rc; try { rc = await this.adapter.reconcile({ marker, msgId: rec.id, session: xsess, dispatchedAt: rec.stages.dispatched, proc: rec.harnessProc, neverSpawned: rec.procTracked === true && !rec.harnessProc }); } catch (e) { rc = { found: false, verified: false, error: e.message }; }
      // an interactive-session answer can race a rebind/successor that publishes its own: recovery never QUEUES it (it falls through to `ambiguous`, the answer stays on disk for the operator)
      if (rc.found && rc.completed && this.adapter.recoverQueuesAnswer !== false) {
        this.markConsumed(rec.id, rc.text, { reason: 'recovered_from_harness_history', harnessTurnId: rc.turnId, cycle: rc.answerCycle }, FR);
        this.log(`recover ${tag}: harness history shows completed turn → reply from recovered answer`);
        await this.afterFinished(this.ib.get(rec.id), rc.text, FR);
      } else if (rc.found && rc.pending && this.adapter.awaitAnswer) {
        // session harness: the pointer was delivered and the session may still answer — keep waiting, never re-send
        const left = Math.max(30000, this.adapter.answerWindowMs(this.cfg.timeoutMs) - (Date.now() - Date.parse(rec.stages.dispatched || rec.createdAt || new Date().toISOString())));
        this.log(`recover ${tag}: pointer delivered, still awaiting the session's answer (${Math.round(left / 1000)}s window)`);
        this.watchAnswer(rec.id, left);
      } else if (!rc.found && rc.verified) {
        this.ib.rewind(rec.id, 'queued', 'recovered:harness_never_saw_it', FR); this.fences.delete(rec.id);
        this.log(`recover ${tag}: not in harness history and the old execution is terminated → safe to re-dispatch`);
      } else {
        this.ib.stage(rec.id, 'ambiguous', { reason: rc.found ? 'harness_saw_it_but_no_terminal_event' : `cannot_verify_history${rc.error ? ':' + rc.error.slice(0, 80) : ''}` }, FR);
        this.log(`recover ${tag}: AMBIGUOUS — flagged for operator, NOT re-run`);
      }
      } catch (e) { if (e && (e.name === 'FenceError' || e.code === 'E_FENCE')) { this.log(`recover ${tag}: the record is no longer ours (claim/dispatch changed) - this stale recovery stops, nothing written`); this.fences.delete(rec0.id); continue; } throw e; }
    }
    return complete;
  }

  // ---- A2A threads (opt-in: a2a-wake.json thread.enabled). Off => none of this runs and behaviour is unchanged. ----
  async startThreads() {
    if (this.cfg.thread?.enabled !== true) return;
    try {
      const { openThreadRuntime } = await import('./a2a-thread-runtime.mjs');
      this.rt = await openThreadRuntime({ project: this.project, hooksDir: this.hooksDir, helper: this.helper, log: this.log, requireSigning: false, queuedScan: (f) => this.scanInbox(f) });
      this.threads = this.rt.svc; this.threadStore = this.rt.store;
      if (!this.rt.privHex) { this.status.degraded.push('thread_signing_unavailable'); this.log('threads: signing key unavailable — can receive and gate, cannot create or answer thread messages'); }
      this.tcchain = Promise.resolve();
      this.threadTimer = setInterval(() => this.threadTick(), 2000);
      this.log('threads: enabled');
    } catch (e) {
      this.threads = null; this.status.degraded.push('thread_runtime_failed');
      this.log(`threads: runtime failed (${e.message}) — thread gating is OFF; thread messages are delivered as plain messages`);
    }
  }
  // Independent of the drain chain: a long harness turn must not delay recovery, control handling or timers.
  threadTick() {
    if (!this.threads || this.stopped) return;
    try { const r = this.threads.tick(); if (r.sent || r.resent) this.kickOutbox(); if (r.lost) this.kick(); } catch (e) { this.log(`thread tick error: ${e.message}`); }
    driveProactive(this);   // operator-allowed proactive send intents -> signed thread messages (docs/a2a-proactive-send.md)
    if (Date.now() - (this.lastTC || 0) >= (Number(this.cfg.thread?.controlSweepSec) > 0 ? Number(this.cfg.thread.controlSweepSec) * 1000 : 10000)) this.threadControl();   // the inbox watcher triggers it on real arrivals; this is only the bounded safety net
    // thread-store retention (content of old finished messages is redacted; ids/skeleton kept for dedup). Hourly, same knob as the spool.
    const ret = Number(process.env.A2A_RETENTION_DAYS ?? 30);
    if (ret > 0 && this.threadStore && Date.now() - (this.lastThreadRedact || 0) > 3600000) {
      this.lastThreadRedact = Date.now();
      try { const n = this.threadStore.redactOld(ret); if (n) this.log(`threads: redacted the content of ${n} old thread message(s) (ids kept)`); } catch (e) { this.log(`thread retention error: ${e.message}`); }
    }
  }
  // Cached inbox scan: records are re-parsed only when their file changed (rename-published => new inode/mtime). A 3,000-record
  // spool is then ~3,000 stat() calls per scan instead of 3,000 read+JSON.parse.
  // The returned records are shared read-only objects (the cache keeps them): never mutate one; write via inbox.update (it works on a fresh copy).
  scanInbox(filter) {
    const dir = this.ib.dirs.inbox; this.scanCache = this.scanCache || new Map();
    const seen = new Set(); const out = [];
    const names = readdirSync(dir); Inbox.io.dirents += names.length;
    for (const f of names) {
      if (!f.endsWith('.json')) continue;
      seen.add(f);
      let st; try { st = statSync(join(dir, f)); } catch { continue; }
      let c = this.scanCache.get(f);
      if (!c || c.m !== st.mtimeMs || c.s !== st.size || c.i !== st.ino) {
        let rec = null; Inbox.io.parses++; try { rec = JSON.parse(readFileSync(join(dir, f), 'utf-8')); } catch {}
        c = { m: st.mtimeMs, s: st.size, i: st.ino, rec }; this.scanCache.set(f, c);
      }
      if (c.rec && filter(c.rec)) out.push(c.rec);
    }
    for (const f of this.scanCache.keys()) if (!seen.has(f)) this.scanCache.delete(f);
    return out.sort((a, b) => String(a.receivedAt).localeCompare(String(b.receivedAt)) || a.id.localeCompare(b.id));
  }
  threadControl() {
    if (!this.threads || this.stopped) return;
    this.lastTC = Date.now();
    // COALESCED: at most ONE scan is queued behind the running one, and it first waits a short window so a burst of inbox events
    // (every fs.watch tick, every drain) costs a single scan. Events arriving during the window are covered by that scan.
    if (this.tcQueued) return;
    this.tcQueued = true;
    this.tcchain = this.tcchain.then(() => new Promise((r) => setTimeout(r, 15))).then(() => {
      this.tcQueued = false; if (this.stopped) return;
      for (const r of this.scanInbox((x) => x.state === 'loop_suppressed' && (x.verdict?.kind === 'a2a.thread.sync' || x.verdict?.kind === 'a2a.thread.batch') && !x.applied)) {
        try {
          const res = this.threads.processControl(r);
          this.ib.update(r.id, (x) => { x.applied = true; return x; });
          if (res?.out?.length) this.kickOutbox();
        } catch (e) { this.log(`thread control ${r.id.slice(0, 10)} skipped: ${e.message}`); try { this.ib.update(r.id, (x) => { x.applied = true; x.events.push({ t: iso(), stage: 'control_error', reason: String(e.message).slice(0, 100) }); return x; }); } catch {} }
      }
    }).catch((e) => this.log(`thread control error: ${e.message}`));
  }
  // Send-time authorization for queued thread bytes: authorized AND holds `chat`, read UNCACHED from the registry (a revocation applies to the
  // very next send); the service's own canSendTo must agree. -> {ok, reason}: 'registry_unavailable' (re-armable) vs 'recipient_not_authorized'.
  chatCheck(hex) { return makeCanSendTo({ project: this.project, hooksDir: this.hooksDir, svc: this.threads }).check(hex); }
  // The outbound record a reply answers: plain sends are keyed by the envelope id, thread sends by sha256(mid|recipient) (one record per recipient).
  origOutbound(rec) { try { const k = this.outKeyFor(rec.verdict?.inReplyTo || '', rec.from); return k ? this.ib.outboundGet(k) : null; } catch { return null; } }
  // A message that made NO thread claim while threads are on. (A claimed-but-unusable header is not legacy: it keeps only the Thread note.)
  // A plain reply only counts as legacy when we sent the original inside a thread (convId = 64-hex tid); a reply to our own deliberate --legacy send is expected.
  legacyInfo(rec, isReply) {
    if (!this.threads) return {};
    try {
      if (this.threads.isThreadRecord(rec)) return {};
      if (isReply) { const o = this.origOutbound(rec); let st = false; try { st = !!(o && /^[0-9a-f]{64}$/.test(String(o.convId || '')) && this.threadStore && this.threadStore.getThread(o.convId)); } catch {}
        if (!(o && o.to === rec.from && st)) return {}; }
      let capable = false; try { capable = !!(this.threadStore && this.threadStore.getPeer(rec.from)?.capable); } catch {}
      return { legacy: true, peerCapable: capable };
    } catch { return {}; }
  }
  releaseThread(rec) { try { if (this.threads && rec.envelopeId && this.threads.release(rec.envelopeId)) this.kick(); } catch {} }
  threadPromptInfo(rec, a) {
    if (!a.thread) return a.flags?.length ? { flags: a.flags } : null;
    try { return { ...this.threads.promptContext(rec), flags: a.flags || [], gap: a.thread.gap, inheritedGap: a.thread.inheritedGap, late: a.thread.late }; } catch { return null; }
  }
  // Fan-out reliability for thread messages: the outbound ledger key is sha256(mid|recipient) (one record per recipient)
  outKeyFor(key, from) {
    if (!key || typeof key !== 'string') return null;
    try { if (this.ib.outboundGet(key)) return key; } catch {}
    const k2 = sha(`${key}|${from}`).slice(0, 32);
    try { return this.ib.outboundGet(k2) ? k2 : null; } catch { return null; }
  }

  // ---- event-driven wake ----
  watch() {
    try { this.watcher = watch(this.ib.dirs.inbox, { persistent: true }, () => { this.kick(); this.threadControl(); this.kickOutboxIfAny(); }); } catch (e) { this.log(`fs.watch unavailable (${e.message}) — sweep only`); this.status.degraded.push('fs_watch_unavailable'); }
    this.sweep = setInterval(() => { this.kick(); this.kickOutboxIfAny({ force: true }); this.debrisTick(); }, this.cfg.sweepMs);    // bounded recovery for a missed fs event
    this.kick();
  }
  // Debris directories (staged temps / quarantine copies, adapter.sweepDebris): one bounded record-free pass, at most once a minute (MONOTONIC throttle: a wall-clock step
  // can neither stop nor multiply it), from this timer only - never from the answer-poll path.
  debrisTick() { const t = Number(process.hrtime.bigint() / 1000000n); if (typeof this.adapter.sweepDebris !== 'function' || (this._lastDebris != null && t - this._lastDebris < 60000)) return; this._lastDebris = t; try { this.adapter.sweepDebris(); } catch { /* best effort */ } }
  // drain()/pump() are SERIALIZED through one promise chain each. They are reachable from several
  // triggers (fs watch, sweep, retry timers, `once`, tests); without this two overlapping drains
  // could pick the same queued record and dispatch it twice, or two pumps could send one reply twice.
  // kick() coalesces: at most one pending drain behind the running one.
  drain() { const p = this.dchain.then(() => this._drain()); this.dchain = p.catch((e) => this.log(`drain error: ${e.message}`)); return p; }
  kick() {
    if (this.stopped || this.kickPending) return;
    this.kickPending = true;
    this.dchain = this.dchain.then(() => { this.kickPending = false; return this._drain(); }).catch((e) => this.log(`drain error: ${e.message}`));
  }

  async _drain() {
    this.status.lastLoopAt = iso();
    if (!this.bindingOk()) { this.writeStatus(); return; }
    this.applyInboundControl();
    this.threadControl();
    for (const [p, ts] of [...this.peerStarts]) { const live = ts.filter((t) => t > Date.now() - 60000); if (live.length) this.peerStarts.set(p, live); else this.peerStarts.delete(p); }   // expired peers leave the map
    for (const k of [...this.admitErrs.keys()]) { let st = null; try { st = this.ib.get(k)?.state; } catch {} if (st !== 'queued') this.admitErrs.delete(k); }   // a record that left the queue no longer counts
    for (;;) {
      if (this.stopped || !this.bindingOk()) return;
      const now = Date.now();
      const cand = this.scanInbox((r) => r.state === 'queued' && r.verdict?.wake && !(r.nextAttemptAt > now))[0];
      const next = cand && this.ib.get(cand.id);       // fresh copy of the one record we act on
      if (!next) break;
      if (!(next.state === 'queued' && next.verdict?.wake && !(next.nextAttemptAt > now))) { await new Promise((r) => setImmediate(r)); continue; }   // changed since the cached scan: yield, then rescan (never a hot spin)
      await this.processOne(next);
    }
    this.writeStatus();
  }

  // Apply receipts/replies that arrived for messages WE sent to our outbound ledger (never wakes anything).
  // Each record is applied inside its own try/catch: one malformed/hostile record can never stop the drain loop.
  // A control message only counts if it comes from the peer we actually sent that message to.
  applyInboundControl() {
    const mine = (key, from) => { const k = this.outKeyFor(key, from); const o = k ? this.ib.outboundGet(k) : null; return o && o.to === from ? { ...o, _key: k } : null; };
    // ONE cached stat pass finds both kinds; each candidate is re-read fresh and re-tested before it is applied (a cached object may be stale).
    const isReceipt = (x) => x.state === 'loop_suppressed' && x.verdict?.kind === 'a2a.receipt' && !x.applied;
    const isReply = (x) => x.verdict?.kind === 'a2a.reply' && !x.replyApplied && ['queued', 'leased', 'dispatched', 'started', 'finished'].includes(x.state);
    const fresh = [];
    for (const c of this.scanInbox((x) => isReceipt(x) || isReply(x))) {
      try { const r = this.ib.get(c.id); if (r && (isReceipt(r) || isReply(r))) fresh.push(r); } catch (e) { this.log(`control record ${String(c.id).slice(0, 10)} unreadable: ${e.message}`); }   // one unreadable record never aborts the drain
    }
    for (const r of fresh.filter(isReceipt)) {
      try {
        let env; try { env = JSON.parse(r.body); } catch { env = null; }
        const key = env?.inReplyTo;
        if (typeof key === 'string' && /^[0-9a-f]{64}$/.test(key) && this.threadStore) { try { const f = this.threadStore.findMessage(key); if (f && f.msg?.author === this.selfHex) this.threadStore.markRecipient(f.tid, key, r.from, 'receipted'); } catch {} }
        const m = typeof key === 'string' ? mine(key, r.from) : null;
        if (m) this.ib.outboundStage(m._key, env.stage === 'processing' ? 'processing' : 'receipt_received', { receiptId: r.envelopeId || r.id });
        this.ib.update(r.id, (x) => { x.applied = true; return x; });
      } catch (e) { this.log(`control record ${r.id.slice(0, 10)} skipped: ${e.message}`); try { this.ib.update(r.id, (x) => { x.applied = true; x.events.push({ t: iso(), stage: 'control_error', reason: String(e.message).slice(0, 100) }); return x; }); } catch {} }
    }
    for (const r of fresh.filter(isReply)) {
      try {
        const key = r.verdict?.inReplyTo;
        const m = typeof key === 'string' ? mine(key, r.from) : null;
        if (m) this.ib.outboundStage(m._key, 'reply_received', { replyMsg: r.id });
        this.ib.update(r.id, (x) => { x.replyApplied = true; return x; });
      } catch (e) { this.log(`reply record ${r.id.slice(0, 10)} skipped: ${e.message}`); try { this.ib.update(r.id, (x) => { x.replyApplied = true; return x; }); } catch {} }
    }
  }

  // A FenceError anywhere below means another worker took this record over (our claim token is no longer on it): stop touching it.
  async processOne(rec) {
    try { return await this._processOne(rec); } catch (e) {
      if (e && e.code === 'E_FENCE') { this.log(`fenced ${rec.id.slice(0, 10)}: ${e.message} — dropping this turn without writing`); this.inFlight = null; this.fences.delete(rec.id); return; }
      throw e;
    }
  }

  async _processOne(rec) {
    const id = rec.id; const tag = id.slice(0, 10);
    const chk = await this.recheck(rec);
    // the registry spawn awaited: stop()/lease loss or another worker may have taken the record meanwhile, so nothing below writes until ownership is re-proven
    if (!this.renewNow() || this.ib.get(id)?.state !== 'queued') return;
    if (!chk.ok && chk.transient) { this.setRetry(id, 15000, chk.reason); this.log(`defer ${tag}: ${chk.reason}`); return; }
    if (!chk.ok) { this.ib.stage(id, 'skipped', { reason: chk.reason }); this.log(`skip ${tag}: ${chk.reason}`); return; }

    // per-peer flood guard: defer (never drop) when a peer exceeds the wake rate
    // In-memory (a turn counts once the harness actually started it; busy/spawn-failed retries are free), so the guard costs no spool scan; it resets when the worker restarts.
    const recent = (this.peerStarts.get(rec.from) || []).filter((t) => t > Date.now() - 60000);
    if (recent.length >= this.cfg.maxPerPeerPerMin) { this.setRetry(id, 30000, 'rate_limited'); this.log(`defer ${tag}: peer rate limit`); return; }

    const isReply = rec.verdict?.kind === 'a2a.reply';
    const wantReceipt = this.cfg.receipts && !isReply && rec.verdict?.kind === 'a2a.message' && rec.envelopeId;
    if (wantReceipt) this.emit(rec, 'receipt', 'received');

    // A2A threads: causal gate + wake policy (non-blocking; a held record gets nextAttemptAt, so the drain loop moves on — no spin).
    let tinfo = null;
    const isMerge = rec.verdict?.kind === 'a2a.thread.merge';
    if (this.threads) {
      // An admit that ERRORS (exception, or the service's own `thread_error` fallback verdict) is not a verdict: dispatching on it would run a
      // thread message ungated. Hold with backoff and retry; only a definitive `plain` (or a gate decision) proceeds.
      let a = null; let admitErr = null;
      try { a = this.threads.isThreadRecord(rec) ? this.threads.admit(rec) : null; } catch (e) { admitErr = e; }
      if (!admitErr && a && a.action === 'plain' && (a.flags || []).includes('thread_error')) admitErr = new Error('thread_error');
      if (admitErr) {
        const n = (this.admitErrs.get(id) || 0) + 1; this.admitErrs.set(id, n);
        if (n >= ADMIT_ERR_MAX) {   // a persistent fault (corrupt store file, graph exception, ENOSPC): never dispatched ungated, never dropped, never retried forever
          this.admitErrs.delete(id);
          this.ib.stage(id, 'review', { reason: 'thread_admit_error' }); this.log(`review ${tag}: thread admit failed ${n} times (${String(admitErr.message).slice(0, 100)}) — held for the operator, NOT dispatched`); return;
        }
        const back = Math.min(60000, 1000 * 2 ** Math.min(n, 6));
        this.setRetry(id, back, 'thread_admit_error'); this.log(`hold ${tag}: thread admit error (${String(admitErr.message).slice(0, 100)}), retry ${n} in ${back / 1000}s — NOT dispatched ungated`); return;
      }
      this.admitErrs.delete(id);
      if (a) {
        if (a.action === 'hold') { this.setRetry(id, Math.max(500, (a.until || Date.now() + 5000) - Date.now()), 'thread_hold'); this.log(`hold ${tag}: waiting for thread parents`); return; }
        if (a.action === 'skip') { this.ib.stage(id, 'skipped', { reason: `thread:${(a.flags || [])[0] || 'limit'}`.slice(0, 120) }); this.log(`skip ${tag}: ${(a.flags || []).join(',')}`); return; }
        if (a.action === 'context') { this.ib.stage(id, 'context_only', { reason: `thread:${(a.flags || [])[0] || 'context'}`.slice(0, 120) }); this.log(`context-only ${tag}`); this.releaseThread(rec); return; }
        tinfo = a;
      }
    }
    // A thread MERGE carries no text: it is only ever context. Whatever the admission outcome (threads off/failed, admit error, invalid or
    // missing thread header => 'plain'/null), it must NEVER be dispatched to a model.
    if (isMerge) {   // (an admitted merge already returned as context above)
      this.ib.stage(id, 'context_only', { reason: 'thread:merge_not_admitted' }); this.log(`context-only ${tag}: merge not admitted as thread context`); this.releaseThread(rec); return;
    }

    // session harness: pointers go out without waiting for earlier answers, bounded per session
    if (this.adapter.async && (this.resumes?.size || 0) >= this.adapter.maxInFlight) { this.setRetry(id, 2000, 'session_inflight_cap'); return; }
    if (this.stopped || !this.renewNow()) return;      // never claim (or dispatch) once the lease is lost / the worker is stopping
    if (!this.bindingOk()) return;                      // released/revoked/rebound identity: leave the record queued
    const claim = this.ib.claimOwned(id, { sessionKey: this.cfg.session, leaseToken: this.lease?.token, gen: this.lease?.gen });   // compare-and-set; ownership persisted
    if (!claim) { this.log(`claim lost ${tag} (another actor owns it)`); return; }
    const F = { fence: claim.token }; this.fences.set(id, claim.token);   // every later write on this record is fenced on OUR claim
    const rdy = await this.adapter.ready();
    this.status.adapter = rdy;
    if (!rdy.ok) { this.ib.rewind(id, 'queued', `adapter_not_ready:${rdy.reason}`.slice(0, 160), F); this.fences.delete(id); this.setRetry(id, 15000, 'adapter_not_ready'); this.log(`adapter not ready: ${rdy.reason}`); return; }
    // Re-verify ownership right before the harness sees anything: the lease token on disk must still be ours and the claim token still on
    // the record (a stall past the TTL, or a clock step, may have let another worker recover and re-claim this message meanwhile).
    if (this.stopped || !this.renewNow()) return;
    if (!this.bindingOk()) { this.ib.rewind(id, 'queued', `binding_held:${this.bindHeld}`.slice(0, 160), F); this.fences.delete(id); this.setRetry(id, 15000, 'binding_held'); return; }   // claimed, but the binding changed before the harness saw anything
    if (this.ib.get(id)?.claim?.token !== claim.token) { this.log(`claim on ${tag} was taken over before dispatch — not dispatching`); this.fences.delete(id); return; }

    const tctx = tinfo ? this.threadPromptInfo(rec, tinfo) : null;
    const prompt = buildPrompt({ thread: tctx, threadRules: !!this.threads, ...this.legacyInfo(rec, isReply), replyHow: this.adapter.replyHow ? this.adapter.replyHow(id) : null, msgId: id, kind: isReply ? 'a2a.reply' : 'a2a.message', peerLabel: chk.label, convId: rec.convId, body: rec.body, capabilities: chk.caps, inReplyTo: rec.verdict?.inReplyTo || '', originalText: isReply ? (() => { const o = this.origOutbound(rec); return o && o.to === rec.from ? (o.sent || '') : ''; })() : '' });
    const prior = { attempts: 0, execSession: undefined, had: false };   // what this dispatch persistence overwrote: handed back if the binding moved while it waited
    this.ib.update(id, (r) => { prior.attempts = r.attempts.dispatch || 0; prior.execSession = r.execSession; prior.had = 'execSession' in r; r.attempts.dispatch = prior.attempts + 1; { const { bound, replaced, ...xs } = this.session || {}; r.execSession = xs; } if (this.adapter.tracksProc) { r.procTracked = true; delete r.harnessProc; } return r; }, F);   // attempt counter + pid-tracking marker (a previous attempt's pid is no longer this execution's), fenced; durable before the `dispatched` stamp
    this.ib.stage(id, 'dispatched', { sessionKey: this.cfg.session }, F);   // durable BEFORE the harness sees anything
    const FD = { fence: F.fence, dispatch: (this.ib.get(id).stages || {}).dispatched };   // THIS dispatch, captured once: rollback, giveUp, held reconciliation all run under it
    // INVARIANT: the binding is checked AFTER the last blocking persistence and immediately before the harness can see anything. The two writes above wait on the
    // record lock (and fsync), so the check at the top of this block may be arbitrarily old: a revoke/rebind that landed in the wait is seen HERE. The record goes
    // back to `queued` in one fenced write that also gives back the dispatch attempt (a refused dispatch is not an attempt); nothing reached the harness.
    if (this.stopped || !this.renewNow()) return;      // a stopped worker writes nothing more: the record stays dispatched and recovery reconciles it (the harness never saw it)
    if (!this.bindingOk()) {
      this.ib.rewind(id, 'queued', `binding_held_after_persist:${this.bindHeld}`.slice(0, 160), { fence: F.fence, also: (r) => { r.attempts.dispatch = prior.attempts; if (prior.had) r.execSession = prior.execSession; else delete r.execSession; } });
      this.fences.delete(id); this.setRetry(id, 15000, 'binding_held'); this.log(`${tag}: binding changed while the dispatch was being recorded — not dispatched, dispatch attempt not counted`); return;
    }
    this.releaseThread(rec);                                                // children held on this message may proceed now
    if (wantReceipt) this.emit(rec, 'receipt', 'processing');
    this.inFlight = id; this.writeStatus();
    // The receipt and status writes above persist too, so the checks above are stale again. This is only the FAST-FAIL; the authoritative check is `guard()`, handed to
    // the adapter and called by it synchronously at the irreversible boundary (turn/start, prompt write to the child, prompt publish / delivery creation).
    // `inLock` (called by ensureDelivery while it holds d-<key> AND the answer lock): NEVER renew the lease there (that takes the lease lock, up to 5 s, while delivery/answer
    // locks are held - ensureDelivery's no-other-locks contract). A renewal within the last TTL/3 (the out-of-lock call renews immediately before) is the ownership proof; an
    // older one makes the guard REFUSE with GUARD_RENEWAL_DUE (round 27, item 2): nothing is published, and the caller renews OUTSIDE the locks and retries.
    // round 28 (item 3): outside the locks the guard renews STRICTLY: a renew timeout refuses at once (`guard.reason` = 'lease_renew_timeout'), never "true with a stale stamp".
    const guard = (o) => {
      guard.reason = null;
      if (this.stopped) return false;
      if (o && o.inLock) { if (!(this.lastRenewMono && performance.now() - this.lastRenewMono < this.cfg.leaseTtlMs / 3)) return GUARD_RENEWAL_DUE; }
      else if (!this.renewNow({ strict: true })) { guard.reason = this.stopped ? null : this.renewRefusal || null; return false; }
      return this.bindingOk() && this.ib.get(id)?.claim?.token === claim.token;
    };
    const rollbackOnce = (why) => {
      this.inFlight = null;
      this.ib.rewind(id, 'queued', `${why}:${this.bindHeld || 'claim'}`.slice(0, 160), { ...FD, also: (r) => { r.attempts.dispatch = prior.attempts; if (prior.had) r.execSession = prior.execSession; else delete r.execSession; } });
      this.fences.delete(id); this.setRetry(id, 15000, 'binding_held'); this.writeStatus();
    };
    // A rollback whose ledger write fails (EIO, lock timeout) must not orphan a dispatched record this worker still owns (no waiter, no timer, not in flight): the claim
    // fence is kept and the rollback retried with backoff; after ROLLBACK_TRIES it ends in the explicit, itself-retried `ambiguous` (giveUpAmbiguous). A lost claim
    // (E_FENCE) or a stopped worker is not retried: the record is no longer ours to move.
    const rollback = (why, k = 0) => {
      try { rollbackOnce(why); }
      catch (e) {
        if ((e && e.code === 'E_FENCE') || this.stopped) throw e;
        this.log(`${tag}: rollback write failed (${String(e && e.message).slice(0, 80)}) - retry ${k + 1}/${ROLLBACK_TRIES}, claim kept`);
        if (k + 1 >= ROLLBACK_TRIES) { this.armRetry(id, 0, () => this.giveUpAmbiguous(id, `rollback_persist_failed:${String(e && e.message).slice(0, 80)}`, FD)); return; }
        this.armRetry(id, Math.min((this.resumeRetryBaseMs || 250) * 2 ** k, 5000), () => { let mine = true; try { mine = this.ib.get(id)?.claim?.token === claim.token; } catch { /* unreadable right now: try again */ } if (mine && this.fences.has(id)) rollback(why, k + 1); });
      }
    };
    if (!guard()) {
      if (this.stopped) return;
      const why = guard.reason;   // a lease-renew timeout is a back-off, not a binding change
      try { rollback(why ? `held_before_harness:${why}` : 'binding_held_before_harness'); this.log(`${tag}: ${why ? `lease renewal failed (${why})` : 'binding or claim changed'} before the harness call — not dispatched, dispatch attempt not counted`); }
      catch (e) { this.log(`${tag}: rollback before the harness call failed (${String(e.message).slice(0, 80)}); recovery reconciles it`); }
      return;
    }
    let res;
    try {
      res = await this.adapter.runTurn({
        guard,
        prompt, msgId: id, session: this.session, timeoutMs: this.cfg.timeoutMs, meta: { label: chk.label, peer: rec.from, kind: isReply ? 'a2a.reply' : 'a2a.message' },
        onStarted: (h) => { try { this.ib.stage(id, 'started', { harnessThreadId: h.threadId, harnessTurnId: h.turnId }, F); } catch {} },
        // the harness child's pid is recorded durably BEFORE it receives the prompt: recovery proves "old execution terminated" from it
        onSpawn: (p) => { this.ib.update(id, (r) => { r.harnessProc = { pid: p.pid, host: p.host || hostname(), ...(Number.isFinite(p.startedAtMs) ? { startedAtMs: p.startedAtMs } : {}), at: iso() }; return r; }, F); },
      });
    } catch (e) { res = { status: 'crashed', error: e.message, startedAt: null }; }
    this.inFlight = null;
    if (res.status === 'held' && res.ambiguous === true) {
      // held AFTER publication (the binding/claim changed while awaiting an already-published delivery): the pointer may exist or be about to. This is NOT a definite refusal - no
      // rollback, no dispatch-budget restore, no requeue until RECONCILE proves what happened (the same reconcile-first rule the adapter shim applies to `held, ambiguous`).
      if (this.stopped) return;
      this.log(`${tag}: harness guard refused AFTER the delivery was published (${String(res.error).slice(0, 80)}) - reconciling before anything is restored or re-sent`);
      let rc; try { rc = await this.adapter.reconcile({ marker: markerFor(id), msgId: id, session: this.session, dispatchedAt: this.ib.get(id)?.stages?.dispatched, neverSpawned: false }); } catch (e) { rc = { found: false, verified: false, error: e.message }; }
      const FF = FD;   // the pair captured at dispatch - never the fence as it is now
      try {
        if (rc.found && rc.completed) { this.markConsumed(id, rc.text, { reason: 'recovered_from_held_after_publication', harnessTurnId: rc.turnId, cycle: rc.answerCycle }, FF); await this.afterFinished(this.ib.get(id), rc.text, FF); }
        else if (rc.found && rc.pending && this.adapter.awaitAnswer) this.watchAnswer(id, this.adapter.answerWindowMs(this.cfg.timeoutMs));
        else if (!rc.found && rc.verified) { rollback('binding_held_at_harness_verified_absent'); }   // PROVEN never pointed at the session: now (and only now) the budget is restored
        else this.ib.stage(id, 'ambiguous', { reason: rc.found ? 'held_after_publication_no_terminal_event' : `held_after_publication_cannot_verify${rc.error ? ':' + String(rc.error).slice(0, 60) : ''}` }, FF);
      } catch (e) { this.log(`${tag}: reconcile of a held-after-publication dispatch failed (${String(e.message).slice(0, 80)}); recovery reconciles it`); }
      return;
    }
    if (res.status === 'held') {   // the adapter's own last-moment guard refused: nothing reached the harness; the record goes back as if never dispatched
      if (this.stopped) return;
      try { rollback('binding_held_at_harness'); } catch (e) { this.log(`${tag}: rollback after a held dispatch failed (${String(e.message).slice(0, 80)}); recovery reconciles it`); return; }
      this.log(`${tag}: harness guard refused (${String(res.error).slice(0, 100)}) — not dispatched, dispatch attempt not counted`); return;
    }
    if (res.startedAt) this.peerStarts.set(rec.from, [...(this.peerStarts.get(rec.from) || []), Date.now()]);
    // stopped / lease lost while the turn ran: a turn that finishes now must not write anything (the new owner reconciles from harness history)
    if (this.stopped) { this.log(`${tag}: worker stopped during the turn — result discarded, nothing written`); return; }
    if (res.status === 'pending' && this.adapter.awaitAnswer) {
      // pointer landed; the session answers on its own schedule. Track the wait so later messages are not blocked behind it.
      this.watchAnswer(id, this.adapter.answerWindowMs(this.cfg.timeoutMs), res.delivery);
      return;
    }
    if (res.session && JSON.stringify(this.stampBound(res.session)) !== JSON.stringify(this.session)) { this.session = this.stampBound(res.session); this.ib.sessionPut(this.cfg.session, this.session); }
    await this.settle(id, res);
    this.fences.delete(id);
  }

  watchAnswer(id, ms, delivery) {
    // captured ONCE, here (before the first await): the claim token AND the dispatch stamp. Every later write of this wait - settle, ambiguous, finished, park, queue-answer, marker - runs under exactly this
    // pair through the store's compare-and-set (Inbox.update/updateIf re-check both INSIDE the record lock); a mismatch = a stale actor, which just stops. Nothing here ever reloads the current fence.
    const token = this.fences.get(id) || null;
    let snapD = null; try { snapD = this.ib.get(id)?.stages?.dispatched || null; } catch { /* unknown dispatch: no dispatch check, and no marker will be written */ }
    const F0 = { fence: token, dispatch: snapD || undefined };
    this.resumes = this.resumes || new Set(); this.waitDeadline = this.waitDeadline || new Map();
    if (delivery || !this.waitDeadline.has(id)) this.waitDeadline.set(id, Date.now() + ms);   // the answer window is ONE budget per dispatch: a resume gets what is LEFT of it (remainingWindowMs), never a fresh one
    const pr = this.adapter.awaitAnswer({ msgId: id, timeoutMs: ms, delivery, dispatch: snapD || undefined }).then((res) => (this.stopped ? undefined : this.settle(id, res, F0))).then(() => false).catch((e) => this.onWaitError(id, e, F0))
      .then((handedOver) => { if (!handedOver && this.fences.get(id) === token) this.finishFence(id); })   // a successor waiter / retry timer that took over keeps the fence
      .finally(() => { this.resumes.delete(pr); this.kick(); });
    this.resumes.add(pr);
  }
  finishFence(id) { this.fences.delete(id); this.fenceResumes?.delete(id); this.waitDeadline?.delete(id); }
  remainingWindowMs(id) { const full = this.adapter.answerWindowMs(this.cfg.timeoutMs); const dl = this.waitDeadline?.get(id); return dl ? Math.max(1000, dl - Date.now()) : full; }
  // Is the inbox claim on this record still OURS (the waiter's own fence token) and the record still awaiting an answer?
  captureF(id) { let d; try { d = this.ib.get(id)?.stages?.dispatched; } catch { d = undefined; } return { fence: this.fences.get(id) || null, dispatch: d || undefined }; }
  // Is the record STILL the one this actor captured (claim token + dispatch stamp, judged inside the record lock) and still awaiting an answer?
  // -> true | false (provably NOT ours) | null (UNKNOWN: the check itself failed, e.g. a record-lock timeout - never treated as lost ownership: keep the fence, leave a marker)
  ownedBy(id, F) { try { const r = this.ib.updateIf(id, { expectClaim: F.fence, expectDispatch: F.dispatch }); return !r.stale && !!r.rec && ['dispatched', 'started'].includes(r.rec.state) && this.fences.get(id) === F.fence; } catch { return null; } }
  waitOwned(id) { const cur = this.ib.get(id); const token = this.fences.get(id); return !!(cur && token && cur.claim?.token === token && ['dispatched', 'started'].includes(cur.state)); }

  // An answer wait ended with an error. TWO different E_FENCEs exist and must not be conflated:
  //   * the INBOX claim was taken over (another worker owns the record): this waiter is done - drop it, write nothing;
  //   * the DELIVERY cycle/owner moved under a wait while the inbox claim is STILL OURS (a main-era `sending` delivery re-owned without a new cycle, a restart for a rebind - a
  //     class-fallback re-claim does NOT supersede the cycle: sameCycle ignores `tok`): nothing is lost, the message is still ours to resolve - reconcile against the CURRENT delivery
  //     cycle and either finish, re-watch it (with the REMAINING window budget), re-dispatch or mark it ambiguous with a reason. Never just log and drop: that left the inbox `started` forever.
  // A TRANSIENT persistence failure while resolving (a ledger write that throws) is retried with backoff (resumeCurrentCycle); the fence is kept meanwhile, and the
  // retries end in an explicit `ambiguous` - an owned record is never left with no waiter and no retry.
  // -> true if a successor (waiter or retry timer) now owns the claim fence.
  async onWaitError(id, e, F = null) {
    const tag = id.slice(0, 10);
    F = F || this.captureF(id);   // production always passes the pair captured when the wait started; a direct call captures it ONCE here
    if (!(e && e.code === 'E_FENCE')) {
      // ONE attempt was made; no retry machinery. The failure is surfaced for the operator: a dispatch-keyed marker (doctor: unanswered_park_failed) and the log
      this.log(`answer wait error ${tag}: ${e && e.message}`); this.writeFailMarker(id, F.dispatch); return false;
    }
    if (this.stopped) return false;
    const own = this.ownedBy(id, F);
    if (own === null) { this.log(`${tag}: the ownership check failed (unknown) - fence kept, marker written; NOT treated as lost ownership`); this.writeFailMarker(id, F.dispatch); return true; }
    if (!own) { this.log(`fenced ${tag}: answer discarded (inbox claim taken over; claim/dispatch changed): this stale wait stops - nothing written`); return false; }   // the CURRENT token is never reloaded
    this.log(`${tag}: the delivery cycle changed under the answer wait (${String(e.message).slice(0, 60)}) while the inbox claim is still ours - reconciling the current cycle`);
    this.fenceResumes = this.fenceResumes || new Map();
    const n = (this.fenceResumes.get(id) || 0) + 1; this.fenceResumes.set(id, n);
    return this.resumeCurrentCycle(id, n, F);
  }
  async resumeCurrentCycle(id, n, F = null, tries = 0) {
    const tag = id.slice(0, 10); F = F || this.captureF(id);
    try {
      if (n > 5) { this.ib.stage(id, 'ambiguous', { reason: 'delivery_superseded_repeatedly' }, F); this.log(`AMBIGUOUS ${tag}: the delivery was superseded ${n - 1} times while waiting`); return false; }
      let rc; try { rc = await this.adapter.reconcile({ marker: markerFor(id), msgId: id, session: this.session, dispatchedAt: this.ib.get(id)?.stages?.dispatched, neverSpawned: false }); } catch (e2) { rc = { found: false, verified: false, error: e2.message }; }
      if (this.stopped) return false;
      if (rc.found && rc.completed) { this.markConsumed(id, rc.text, { reason: 'recovered_after_delivery_supersession', harnessTurnId: rc.turnId, cycle: rc.answerCycle }, F); await this.afterFinished(this.ib.get(id), rc.text, F); return false; }
      if (rc.found && rc.pending && this.adapter.awaitAnswer) { this.watchAnswer(id, this.remainingWindowMs(id)); return true; }
      if (!rc.found && rc.verified) { this.ib.rewind(id, 'queued', 'recovered:delivery_superseded_not_pointed', F); return false; }   // the current cycle never reached the session: dispatch again (same delivery record, no second pointer)
      this.ib.stage(id, 'ambiguous', { reason: rc.found ? 'delivery_superseded_answer_window_closed' : `delivery_superseded_cannot_verify${rc.error ? ':' + String(rc.error).slice(0, 80) : ''}` }, F);
      this.log(`AMBIGUOUS ${tag}: delivery superseded and the current cycle cannot be resumed`);
    } catch (e3) {
      if (this.stopped) return false;
      const MAX = 6;
      if (tries < MAX) {
        const base = this.resumeRetryBaseMs || 250; const back = Math.min(base * 2 ** tries, 5000); this.log(`${tag}: resuming after a delivery supersession failed (${String(e3.message).slice(0, 80)}) - retry ${tries + 1}/${MAX} in ${back}ms, fence kept`);
        this.armRetry(id, back, async () => { const o2 = this.ownedBy(id, F); if (o2 === null) { this.writeFailMarker(id, F.dispatch); return; } if (!o2) { if (this.fences.get(id) === F.fence) this.finishFence(id); return; } if (!(await this.resumeCurrentCycle(id, n, F, tries + 1)) && this.fences.get(id) === F.fence) this.finishFence(id); });
        return true;
      }
      this.log(`${tag}: resuming failed ${MAX} times (${String(e3.message).slice(0, 80)}) - giving up to an explicit ambiguous`);
      this.armRetry(id, 0, () => this.giveUpAmbiguous(id, `resume_persist_failed_after_${MAX}_tries:${String(e3.message).slice(0, 80)}`, F));
      return true;
    }
    return false;
  }
  // The ledger write that records the explicit `ambiguous` verdict is itself retried (slowly, until it lands or the worker stops): the owner keeps a retry until the record is resolved.
  async giveUpAmbiguous(id, reason, F = null, k = 0) {
    if (this.stopped) return;
    F = F || { fence: this.fences.get(id) || null, dispatch: this.ib.get(id)?.stages?.dispatched || undefined };   // captured at the FIRST call, then passed unchanged to every retry
    const own = this.ownedBy(id, F); if (own === null) { this.writeFailMarker(id, F.dispatch); return; }
    if (!own) { if (this.fences.get(id) === F.fence) this.finishFence(id); return; }
    try { this.ib.stage(id, 'ambiguous', { reason }, F); this.log(`AMBIGUOUS ${id.slice(0, 10)}: ${reason}`); if (this.fences.get(id) === F.fence) this.finishFence(id); }
    catch (e) { this.log(`${id.slice(0, 10)}: recording ambiguous failed (${String(e.message).slice(0, 80)}) - retrying`); this.armRetry(id, Math.min(1000 * 2 ** k, 30000), () => this.giveUpAmbiguous(id, reason, F, k + 1)); }
  }
  armRetry(id, ms, fn) {
    this.retryTimers = this.retryTimers || new Set();
    const t = setTimeout(() => { this.retryTimers.delete(t); if (this.stopped) return; Promise.resolve().then(fn).catch((e) => this.log(`retry ${id.slice(0, 10)} error: ${String(e && e.message).slice(0, 100)}`)).finally(() => this.kick()); }, ms);
    t.unref?.(); this.retryTimers.add(t);
  }

  // THE ONLY WAY the worker records that it took an answer from a session. It stamps `finished` carrying `answerSha` (sha256(text)[:12]) AND `cycle`: the {inc, gen} named by the
  // ANSWER'S OWN stamp, taken from the single read the adapter validated (extra.cycle = result.answerCycle) - never looked up again from the delivery record, which may have moved
  // on since. `cycle: null` is recorded explicitly for an unstamped (main-era) answer; `extra.cycle === undefined` (a path whose result carries no cycle, e.g. a recorded answer of a
  // finished record) inherits the cycle of the existing `finished` event for the same text, else null. The reply CLI's post-publication check reads exactly this evidence
  // (bridge-lib consumedAnswerMatches). Every path that consumes an answer goes through here. `stage` is idempotent, so the evidence event is appended explicitly when the last
  // `finished` event does not already carry it.
  markConsumed(id, text, extra = {}, F = {}) {
    const answerSha = sha(String(text ?? '')).slice(0, 12); const lastFinished = (r) => { for (let i = r.events.length - 1; i >= 0; i--) { if (r.events[i] && r.events[i].stage === 'finished') return r.events[i]; if (r.events[i] && String(r.events[i].stage).startsWith('rewind:')) break; } return null; };
    let cycle = extra.cycle;
    if (cycle === undefined) { const l = lastFinished(this.ib.get(id) || { events: [] }); cycle = l && l.answerSha === answerSha && l.cycle ? l.cycle : null; }
    cycle = cycle && typeof cycle.inc === 'string' && Number.isInteger(cycle.gen) ? { inc: cycle.inc, gen: cycle.gen } : null;
    const ex = { ...extra, answerSha, cycle };
    this.ib.stage(id, 'finished', ex, F);
    return this.ib.update(id, (r) => {
      if (!['finished', 'reply_queued', 'replied'].includes(r.state)) return r;
      const last = lastFinished(r);
      const same = last && last.answerSha === answerSha && ((!last.cycle && !cycle) || (last.cycle && cycle && last.cycle.inc === cycle.inc && last.cycle.gen === cycle.gen));
      if (!same) { r.events.push({ t: iso(), stage: 'finished', ...redactExtra(ex) }); if (r.events.length > 200) r.events = r.events.slice(-200); }
      return r;
    }, F);
  }

  async settle(id, res, F0) {
    const tag = id.slice(0, 10);
    if (this.stopped) return;                                          // a stopped worker (lease lost / shutdown) settles nothing
    const F = F0 || { fence: this.fences.get(id) || null };    // the claim token + dispatch stamp captured when the wait started; every mutation below is conditional on BOTH (a mismatch is a FenceError = a stale actor that just stops)
    const common = { harnessTurnId: res.turnId || undefined, harnessThreadId: res.threadId || undefined };
    if (res.startedAt && res.status !== 'unanswered') { try { this.ib.stage(id, 'started', common, F); } catch (e) { if (e && (e.name === 'FenceError' || e.code === 'E_FENCE')) throw e; this.log(`${tag}: the redundant started stamp failed (${String(e && e.message).slice(0, 60)}) - continuing with the outcome`); } }          // idempotent: ensures the stage exists (not for `unanswered`: parking accepts dispatched|started, and a lock failure here would drop the fence before the park retry exists)
    switch (res.status) {
      case 'completed':
        // OFF by default. Opt-in for acceptance testing only: keeps the model's answer in the local
        // 0600 spool record so a test can verify the receiver really produced it. Never logged.
        // Written BEFORE `finished` is stamped: recovery of a `finished` record (crash before the outbox)
        // relies on the answer already being there, and an observer must never see `finished` without it.
        if (this.cfg.recordAnswers) this.ib.update(id, (r) => { r.answer = res.text; return r; }, F);
        this.markConsumed(id, res.text, { ...common, cycle: res.answerCycle }, F);
        return this.afterFinished(this.ib.get(id), res.text, F);
      case 'needs_approval':
        this.ib.stage(id, 'needs_approval', { ...common, reason: String(res.error).slice(0, 200) }, F);
        this.log(`NEEDS APPROVAL ${tag}: ${res.error} (declined; operator action required)`); return;
      case 'busy':
        this.ib.rewind(id, 'queued', 'harness_busy', F); this.setRetry(id, 5000, 'harness_busy'); return;
      case 'unanswered': {   // clean answer-window timeout (our own close won): parked + visible, not an unprovable ambiguity. ONE attempt: a failure leaves a marker for the operator.
        try { const cur = this.ib.get(id); const kind = cur && (cur.verdict?.kind === 'a2a.reply' || cur.verdict?.noReply) ? 'reply' : 'message'; this.parkUnanswered(id, kind, F, tag); }
        catch (e) { if (e && (e.name === 'FenceError' || e.code === 'E_FENCE')) throw e; this.log(`${tag}: parking failed (${String(e && e.message).slice(0, 80)}) - not retried; marker written`); this.writeFailMarker(id, F.dispatch); }
        return;
      }
      case 'timeout': case 'crashed':
        this.ib.stage(id, 'ambiguous', { ...common, reason: `${res.status}:${String(res.error).slice(0, 120)}` }, F);
        this.log(`AMBIGUOUS ${tag}: ${res.status} after the harness started — not re-run`); return;
      default: {  // failed | spawn_failed
        const a = this.ib.get(id).attempts.dispatch || 1;
        if (!res.startedAt) {   // the model never saw it: safe to retry with backoff
          if (a < this.cfg.maxDispatchAttempts) {
            const back = this.cfg.backoffSec[Math.min(a - 1, this.cfg.backoffSec.length - 1)] * 1000;
            this.ib.rewind(id, 'queued', `retry:${res.status}:${String(res.error).slice(0, 100)}`, F); this.setRetry(id, back, 'dispatch_retry');
            this.log(`retry ${tag} in ${back / 1000}s (${res.status})`); return;
          }
          this.ib.stage(id, 'failed', { reason: `dispatch_failed_after_${a}_attempts:${String(res.error).slice(0, 120)}` }, F); this.log(`FAILED ${tag}`); return;
        }
        this.ib.stage(id, 'failed', { ...common, reason: `harness_error:${String(res.error).slice(0, 160)}` }, F);   // started → never auto-re-run
        this.log(`FAILED ${tag}: harness error after start`);
      }
    }
  }

  // Park a cleanly timed-out message. The cause (read/unread) is derived INSIDE the record lock by Inbox.parkUnanswered; the log line only when something was parked.
  parkUnanswered(id, kind, F, tag) {
    const r = this.ib.parkUnanswered(id, { kind }, F);
    if (r.state === 'unanswered_timeout') this.log(`UNANSWERED ${tag}: the answer window ended with no answer (${r.attention?.cause === 'window_expired_read' ? 'read' : 'unread'}); parked, visible in a2a-session pending - not re-run`);
  }
  // A write of this wait's OUTCOME failed (once; nothing is retried): leave a marker the doctor reports (unanswered_park_failed) while the record is still open in the SAME dispatch.
  // Keyed by (message, dispatch) so a second failure after a redispatch is not hidden by the first. Written through a verified directory handle; never re-reads the record.
  writeFailMarker(id, dispatched) {
    if (!dispatched) { this.log(`${id.slice(0, 10)}: no dispatch stamp is known - no marker is written (fail closed: the stranded-record doctor check remains)`); return false; }
    try {
      const h = openSafeDir(join(inboxRootFor(this.project), 'park-failed'), { root: inboxRootFor(this.project), create: true });
      try {
        const fd = openSync(h.join(`${id}.${sha(String(dispatched)).slice(0, 12)}.json`), FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | O_NOFOLLOW, 0o600);
        try { writeSync(fd, JSON.stringify({ id, at: iso(), dispatched })); } finally { closeSync(fd); }
      } catch (e2) { if (e2.code !== 'EEXIST') throw e2; } finally { h.close(); }
    } catch { /* the worker log + the stranded-record doctor check remain */ }
  }

  async afterFinished(rec, text, F = null) {
    if (!rec || rec.state === 'unanswered_timeout' || rec.state === 'dismissed') return;   // parked / dismissed: nothing is relayed
    if (rec.verdict?.noReply || rec.verdict?.kind === 'a2a.reply') {
      // Terminal delivery of a peer's reply: the originating harness just READ it. Never reply.
      const key = this.outKeyFor(rec.verdict?.inReplyTo, rec.from); if (key) this.ib.outboundStage(key, 'reply_read_by_harness', { replyMsg: rec.id });
      this.log(`reply ${rec.id.slice(0, 10)} read by harness (terminal, no reply sent)`); return;
    }
    let out = String(text || '').trim();
    if (!out) { this.ib.stage(rec.id, 'failed', { reason: 'empty_answer' }, F || {}); return; }   // under the captured pair: a stale actor cannot fail a successor's record
    if (out.length > MAX_REPLY_CHARS) out = out.slice(0, MAX_REPLY_CHARS) + '\n[truncated]';
    this.emit(rec, 'reply', out, F);
  }

  // Persist an outbox record (stable id) BEFORE any send. reply: one per inbound message, so a retry
  // or a replayed `finished` can never produce a second confirmed reply.
  emit(rec, kind, payload, F = null) {
    // a stale actor (claim/dispatch no longer ours, judged inside the record lock) queues NOTHING: not a signed reply, not a plain one, not a delayed retry
    if (F && this.ib.updateIf(rec.id, { expectClaim: F.fence, expectDispatch: F.dispatch }).stale) { this.log(`emit ${rec.id.slice(0, 10)}: stale actor (claim/dispatch changed) - nothing queued`); return; }
    // thread-aware reply: the signed reply is PINNED create-once (same bytes after any crash/recover) and fanned out per recipient.
    if (kind === 'reply' && this.threads && this.threads.isThreadRecord(rec)) {
      try {
        const r = this.threads.prepareReply(rec, payload);
        if (!this.ib.get(rec.id).stages.reply_queued) this.ib.stage(rec.id, 'reply_queued', { replyId: r.mid }, F || {});
        this.kickOutbox(); return;
      } catch (e) {
        const code = e.code || '';
        // an authorization refusal is final: a revoked author/participant must not receive a plain reply either
        if (code === 'unauthorized_participants' || code === 'not_participant') {
          this.log(`thread reply to ${rec.id.slice(0, 10)} refused (${code}) — no reply sent`);
          try { this.ib.update(rec.id, (x) => { x.replyFailed = true; x.events.push({ t: iso(), stage: 'reply_refused', reason: `thread_reply_refused:${code}`.slice(0, 160) }); return x; }, F || {}); } catch {}
          return;
        }
        // once the signed reply is pinned there is exactly ONE reply identity: never downgrade to a plain reply, repair the thread path
        const pc = this.threads.replyPinChecked(rec);
        // a pin we cannot READ is unknown, never "no signed reply": a plain fallback could be a SECOND reply with a distinct id - stop (the operator sees the stranded record)
        if (pc.unreadable) { this.log(`thread reply for ${rec.id.slice(0, 10)}: the reply pin could not be read after a failure - NOT downgrading to a plain reply`); return; }
        const pin = pc.pin;
        if (pin) {
          this.log(`thread reply for ${rec.id.slice(0, 10)} failed after pinning (${code || e.message}) — healing, not downgrading`);
          try { this.threads.heal(); } catch (e2) { this.log(`thread heal failed: ${e2.message}`); }
          try { if (pin.mid && !this.ib.get(rec.id).stages.reply_queued) this.ib.stage(rec.id, 'reply_queued', { replyId: pin.mid }, F || {}); } catch (e2) { if (e2 && (e2.name === 'FenceError' || e2.code === 'E_FENCE')) { this.log(`emit ${rec.id.slice(0, 10)}: stale actor - pin healing stamps nothing`); return; } }
          this.kickOutbox(); return;
        }
        // A thread-lock TIMEOUT is transient (a CLI send briefly holds the thread lock): retry the signed reply a few times instead of
        // permanently downgrading to an unsigned plain reply that falls out of the thread. Only definitive failures downgrade.
        if (/lock timeout/i.test(String(e && e.message))) {
          this.replyRetries = this.replyRetries || new Map(); const n = (this.replyRetries.get(rec.id) || 0) + 1;
          if (n <= 6) {
            this.replyRetries.set(rec.id, n); this.log(`thread reply for ${rec.id.slice(0, 10)}: thread lock busy, retry ${n}/6`);
            const tm = setTimeout(() => { try { this.emit(this.ib.get(rec.id) || rec, kind, payload, F); } catch (e3) { this.log(`thread reply retry error: ${e3.message}`); } }, 1500 * n); tm.unref?.();
            return;
          }
        }
        this.log(`thread reply failed (${code || e.message}) — falling back to a plain reply`);
      }
    }
    const inReplyTo = rec.envelopeId || rec.id;
    const base = { a2a: 1, correlationId: rec.convId, inReplyTo };
    let id; let env;
    if (kind === 'reply') { id = sha(`reply|${rec.id}`).slice(0, 32); env = { ...base, kind: 'a2a.reply', id, text: payload }; }
    else { id = sha(`rcpt|${rec.id}|${payload}`).slice(0, 32); env = { ...base, kind: 'a2a.receipt', id, stage: payload }; }
    const put = this.ib.outboxPut({ id, kind, to: rec.from, convId: rec.convId, msgId: rec.id, body: JSON.stringify(env), ...(F && F.fence ? { fence: { claim: F.fence, dispatch: F.dispatch || null } } : {}) });   // the entry carries the pair it was queued under: the PUMP re-validates it immediately before publication
    if (kind === 'reply' && put.status === 'new') this.ib.stage(rec.id, 'reply_queued', { replyId: id }, F || {});
    this.kickOutbox();
  }

  // ---- outbox pump: bounded retries, backoff, stable id, relay-acknowledged sends only ----
  pump() { const p = this.pchain.then(() => this._pump()); this.pchain = p.catch((e) => this.log(`outbox error: ${e.message}`)); return p; }
  kickOutbox() {
    if (this.stopped || this.pumpPending) return;
    this.pumpPending = true;
    this.pchain = this.pchain.then(() => { this.pumpPending = false; return this._pump(); }).catch((e) => this.log(`outbox error: ${e.message}`)).finally(() => this.scheduleOutbox());
  }
  // An operator re-arm (`a2a-thread.sh resend <id>`) only writes the outbox record, and no timer exists when every record was held, so a sweep /
  // inbox-watch tick pumps. Watcher events fire per inbox file: the first arms one trailing timer, later events coalesce into it (at most one
  // kick per OB_KICK_MIN_GAP_MS). The sweep passes { force: true }: kicks at once and cancels the pending timer. A kick only pumps; the pump
  // does the single outbox scan, so no event ever lists the outbox itself.
  kickOutboxIfAny({ force = false } = {}) {
    if (this.stopped) return;
    if (force) { if (this.obKickTimer) { clearTimeout(this.obKickTimer); this.obKickTimer = null; } this.obLastKick = Date.now(); this.kickOutbox(); return; }
    if (this.obKickTimer) return;   // a trailing kick is already scheduled: coalesce
    const wait = Math.max(OB_KICK_TRAILING_MS, (this.obLastKick || 0) + OB_KICK_MIN_GAP_MS - Date.now());
    this.obKickTimer = setTimeout(() => { this.obKickTimer = null; if (this.stopped) return; this.obLastKick = Date.now(); this.kickOutbox(); }, wait);
    this.obKickTimer.unref?.();
  }
  // ONE listing of the outbox per pump. Terminal records (sent / failed / held) are cached by file identity (mtime+ino+size; every update is a
  // rename) and re-parsed only when it changes. Identity is not proof (a same-tick A->B->A rewrite of equal size could keep it), so pending /
  // sending records are ALWAYS re-read and every OB_REPARSE_EVERY-th scan re-parses terminal ones too. -> active records sorted by createdAt.
  outboxScan() {
    const st = (this.obStats ||= { scans: 0, parses: 0 }); st.scans++;
    const cache = (this.obCache ||= new Map()); const dir = this.ib.dirs.outbox;
    const full = st.scans % OB_REPARSE_EVERY === 0;   // safety net: re-parse terminal records too
    const all = readdirSync(dir); Inbox.io.outDirents += all.length; const names = all.filter((f) => f.endsWith('.json')); const seen = new Set(names); const active = [];
    for (const f of names) {
      const c = cache.get(f);
      if (c && !full) { let key = null; try { const x = statSync(join(dir, f)); key = `${x.mtimeMs}:${x.ino}:${x.size}`; } catch { cache.delete(f); continue; } if (key === c.key) continue; }
      let rec = null; let key = null;
      try { const x = statSync(join(dir, f)); key = `${x.mtimeMs}:${x.ino}:${x.size}`; st.parses++; Inbox.io.outParses++; rec = JSON.parse(readFileSync(join(dir, f), 'utf-8')); } catch { cache.delete(f); continue; }
      if (!rec || typeof rec !== 'object' || typeof rec.state !== 'string') {   // not an outbox record (null, array, number, no state): skip, cached like a terminal one, logged once per file version
        cache.set(f, { key }); const bad = (this.obBad ||= new Set()); if (bad.size > 2000) bad.clear(); if (!bad.has(`${f}:${key}`)) { bad.add(`${f}:${key}`); this.log(`outbox ${f.slice(0, 10)}: not a valid outbox record — skipped`); } continue;
      }
      if (rec.state === 'sent' || rec.state === 'failed' || rec.state === 'held') cache.set(f, { key }); else { cache.delete(f); if (rec.state === 'pending' || rec.state === 'sending') active.push(rec); }
    }
    for (const f of [...cache.keys()]) if (!seen.has(f)) cache.delete(f);
    return active.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  }
  obGet(id) { try { return this.ib.outboxGet(id); } catch { return null; } }
  // The relay confirmed the reply: the record MUST end in `replied`. A failed stamp (e.g. a record-lock timeout) is kept in memory and retried
  // by the outbox timer / next pump (a crash meanwhile is covered by recover()). Never resends anything.
  stampReplied(msgId, extra, F = undefined) {
    const forget = () => this.unstamped?.delete(msgId);
    try { this.ib.stage(msgId, 'replied', extra, F || {}); forget(); return true; } catch (e) {
      if (/no such message/.test(String(e && e.message))) { forget(); return false; }
      if (e && (e.name === 'FenceError' || e.code === 'E_FENCE')) { forget(); this.log(`reply ${String(msgId).slice(0, 10)}: relay-confirmed, but the record is no longer the dispatch it was queued for - NOT stamped`); return false; }
      // Bounded: a corrupt record must not log every backoff forever. The reply is already durable in the outbox as `sent`; startup recovery re-stamps it.
      const ent = (this.unstamped ||= new Map()).get(msgId) || { extra, F, n: 0, next: 0 }; ent.n += 1;
      if (ent.n >= STAMP_MAX_TRIES) { forget(); this.log(`reply ${String(msgId).slice(0, 10)}: replied stamp failed ${ent.n} times (${String(e.message).slice(0, 100)}) — giving up (the reply is sent; startup recovery re-stamps it)`); return false; }
      ent.next = Date.now() + Math.min(300000, Math.max(250, this.cfg.replyBackoffMs) * 2 ** (ent.n - 1)); this.unstamped.set(msgId, ent);
      if (ent.n === 1) this.log(`reply ${String(msgId).slice(0, 10)}: replied stamp failed (${e.message}) — retrying`); return false;
    }
  }
  // Due times come from the snapshot the last pump took (obActive, refreshed per processed record): no rescan.
  scheduleOutbox() {
    clearTimeout(this.obTimer);
    const due = [...(this.obActive?.values() || [])].map((o) => outboxDueAt(o));
    for (const ent of (this.unstamped?.values() || [])) due.push(ent.next);
    if (!due.length || this.stopped) return;
    this.obTimer = setTimeout(() => this.kickOutbox(), Math.max(250, Math.min(...due) - Date.now()));
  }
  async _pump() {
    if (!this.bindingOk()) { this.obActive = new Map(); return; }   // no timer is armed from a stale snapshot; the sweep re-kicks
    for (const [mid, ent] of [...(this.unstamped || new Map())]) { if (this.stopped) return; if (ent.next > Date.now()) continue; this.stampReplied(mid, ent.extra, ent.F); }
    const claimable = (x) => outboxClaimable(x, Date.now());
    const active = this.outboxScan();
    this.obActive = new Map(active.map((o) => [o.id, o]));   // the one listing: claimable now AND next due time (scheduleOutbox) both come from it
    const touched = new Set();
    try { await this._pumpRecords(active.filter(claimable), claimable, touched); }
    finally { for (const id of touched) { const r = this.obGet(id); if (r && (r.state === 'pending' || r.state === 'sending')) this.obActive.set(id, r); else this.obActive.delete(id); } }
  }
  async _pumpRecords(list, claimable, touched) {
    for (const o0 of list) {
      if (this.stopped) return;
      touched.add(o0.id);
      const o1 = this.obGet(o0.id);         // re-read: never act on a stale snapshot
      if (!o1 || !claimable(o1)) continue;
      await new Promise((r) => setImmediate(r));   // yield between records: a deep backlog never starves lease renewal / other peers' timers
      const gv = isGuardedOutbox(o1) ? await this.sifVerdict(o1) : { allow: true };
      if (this.stopped || !this.renewNow()) return;   // stop()/lease loss while the guard was pending: never hold, claim or send (the record stays untouched)
      if (!gv.allow) {
        const o2 = this.obGet(o0.id); if (!o2 || !claimable(o2)) continue;   // the guard awaited: another sender may have claimed/finished it meanwhile
        if (gv.unavailable) { this.deferGuardUnavailable(o1, gv); continue; }   // an OUTAGE is not a verdict on the content: defer like a transient send failure, no review stage
        const hr = holdOutbox({ inbox: this.ib, store: this.threadStore, o: o1, reason: GUARD_HELD_REASON, why: 'worker pump', log: this.log });
        if (hr === 'lock_timeout') { rearmAfterHoldTimeout(this.ib, o1); continue; }   // hold NOT applied (manifest lock timeout): postpone + retry, never a terminal review
        if (hr === 'held' && o1.kind === 'reply') { try { this.ib.stage(o1.msgId, 'review', { reason: 'outbound_reply_held_by_content_guard' }); } catch {} }   // reply_cc's msgId is the reply mid, not an inbox record
        continue;
      }
      // send-time authorization: a recipient revoked since queueing must not receive the bytes
      const cc = isThreadOutbox(o1) ? this.chatCheck(o1.to) : { ok: true };
      if (!cc.ok) {
        const hr = holdOutbox({ inbox: this.ib, store: this.threadStore, o: o1, reason: cc.reason, log: this.log });
        if (hr === 'lock_timeout') { rearmAfterHoldTimeout(this.ib, o1); continue; }
        if (hr === 'held' && o1.kind === 'reply') { try { this.ib.update(o1.msgId, (x) => { x.events.push({ t: iso(), stage: 'reply_held', reason: cc.reason }); return x; }); } catch {} }
        continue;
      }
      const pc = publishCheck(this.project, o1);   // a proactive message whose policy was revoked / expired (or whose binding changed) since it was materialized is held, not published
      if (!pc.ok) { if (holdOutbox({ inbox: this.ib, store: this.threadStore, o: o1, reason: pc.reason, log: this.log }) === 'lock_timeout') rearmAfterHoldTimeout(this.ib, o1); continue; }
      if (!this.bindingOk()) return;   // binding released/revoked/rebound while the guard/auth checks ran: never claim, never send
      const o = claimOutbox(this.ib, o1.id, { states: ['pending'], requireDue: true });   // pending|stale-sending -> sending{sendingAt, claimToken}; null = another sender owns it
      if (!o) continue;
      const pc2 = publishCheck(this.project, o, { afterClaim: true });   // the CLAIMED record, read fresh: a revoke or an earlier unconfirmed attempt that landed after the check above
      if (!pc2.ok) { if (holdOutbox({ inbox: this.ib, store: this.threadStore, o, reason: pc2.reason, log: this.log }) === 'lock_timeout') rearmAfterHoldTimeout(this.ib, o); continue; }
      // A CLI-created thread message is keyed in the OUTBOUND LEDGER by its outbox id, and the CLI skips that bookkeeping when it sees `sent`:
      // the sender that actually transmits must make sure the ledger record exists (idempotent: stages are stamped once) BEFORE the bytes go out.
      const ledger = o.kind === 'thread-msg' || o.kind === 'plain-msg';   // plain-msg: a2a-send's guard-held message re-armed by `resend` has no ledger record yet
      if (ledger) { try { let text = ''; try { text = String(JSON.parse(o.body).text ?? ''); } catch {} this.ib.outboundStage(o.id, 'publish_attempted', { to: o.to, convId: o.convId }, { to: o.to, convId: o.convId, sent: text.slice(0, 4000) }); } catch (e) { this.log(`outbound ledger for ${o.id.slice(0, 10)}: ${e.message}`); } }
      if (o.fence && this.staleOutbox(o)) { finalizeOutbox(this.ib, o.id, o.claimToken, (x) => { x.state = 'failed'; x.lastError = 'stale_fence_dropped'; clearClaim(x); return x; }); this.log(`outbox ${o.id.slice(0, 10)}: stale (the message's claim/dispatch changed since it was queued) - dropped, NOT published`); continue; }
      const r = await this.send(o);
      if (r.bindingHeld) { releaseForBinding(this.ib, o.id, o.claimToken, r); if (ledger) { try { this.ib.outboundStage(o.id, 'publish_failed', { reason: 'binding_held', outcome: 'unknown', ...lastAttemptExtra(r) }); } catch {} } this.log(`outbox ${o.id.slice(0, 10)}: binding changed during the send — nothing published, record stays pending`); continue; }
      if (ledger) { try { if (r.ok) this.ib.outboundStage(o.id, 'relay_accepted', { relayEventId: r.eventId, relay: r.relay, outcome: 'accepted', evidence: r.evidence }); else this.ib.outboundStage(o.id, 'publish_failed', { reason: String(r.error).slice(0, 160), outcome: r.outcome, ...lastAttemptExtra(r) }); } catch {} }
      const tok = o.claimToken;   // every finalising update is conditional on OUR claim: a sender whose claim expired never overwrites the new owner
      if (r.ok) {
        const own = finalizeOutbox(this.ib, o.id, tok, (x) => { x.state = 'sent'; x.sentAt = iso(); x.relayEventId = r.eventId; x.attempts += 1; clearClaim(x); delete x.guardDeferrals; if (x.lastError === GUARD_UNAVAILABLE_REASON) delete x.lastError; return mergeSendAttempts(x, r); });
        if (this.threadStore && ['thread-msg', 'reply', 'reply_cc'].includes(o.kind)) { try { const e = JSON.parse(o.body); if (e?.thread?.tid && /^[0-9a-f]{64}$/.test(e.id || '')) this.threadStore.markRecipient(e.thread.tid, e.id, o.to, 'relay_accepted'); } catch {} }
        if (!own) { this.log(`outbox ${o.id.slice(0, 10)}: claim lost during send (delivered anyway; the new owner records the outcome)`); continue; }
        if (o.kind === 'reply') { this.stampReplied(o.msgId, { replyId: o.id, relayEventId: r.eventId }, o.fence ? { fence: o.fence.claim, dispatch: o.fence.dispatch || undefined } : undefined); this.log(`reply ${o.msgId.slice(0, 10)} sent (relay-confirmed)`); }
      } else {
        const att = o.attempts + 1;
        if (att >= this.cfg.maxReplyAttempts) {
          if (!finalizeOutbox(this.ib, o.id, tok, (x) => { x.state = 'failed'; x.attempts = att; x.lastError = r.error; delete x.guardDeferrals; clearClaim(x); return mergeSendAttempts(x, r); })) { this.log(`outbox ${o.id.slice(0, 10)}: claim lost during send — outcome left to the new owner`); continue; }
          if (o.kind === 'reply') this.ib.update(o.msgId, (x) => { x.replyFailed = true; x.events.push({ t: iso(), stage: 'reply_failed', reason: String(r.error).slice(0, 160) }); return x; });
          this.log(`OUTBOX FAILED ${o.id.slice(0, 10)} after ${att} attempts: ${r.error}`);
        } else {
          const back = Math.min(300000, this.cfg.replyBackoffMs * 2 ** att);
          if (!finalizeOutbox(this.ib, o.id, tok, (x) => { x.state = 'pending'; x.attempts = att; x.lastError = r.error; delete x.guardDeferrals; x.nextAttemptAt = Date.now() + back; clearClaim(x); return mergeSendAttempts(x, r); })) this.log(`outbox ${o.id.slice(0, 10)}: claim lost during send — outcome left to the new owner`);
        }
      }
    }
  }
  // The pair an outbox entry was queued under, re-read inside the record lock immediately before publication. Unreadable = stale (fail closed: the entry is dropped, never published on a guess).
  staleOutbox(o) { try { return this.ib.updateIf(o.msgId, { expectClaim: o.fence.claim, expectDispatch: o.fence.dispatch || undefined }).stale; } catch { return true; } }
  async sifVerdict(o) {   // shared contract (lib/a2a-outbound-guard.mjs): only an explicit one-line pass allows the send; async, never blocks the loop
    const text = outboundTextOf(o); if (!text) return { allow: true };
    return outboundGuardCheckAsync({ project: this.project, hooksDir: this.hooksDir, to: o.to, text, warn: (m) => this.log(m) });
  }
  // The guard could not ANSWER (deadline / breaker / spawn failure / error-failclosed) while sif is required: not a content verdict. Keep the record
  // pending with a retry time (at least the breaker window, else the worker's exponential backoff); after maxGuardDeferrals hold it as the
  // re-armable `guard_unavailable` (never content_guard_quarantine, never a terminal `review` on the inbox record).
  deferGuardUnavailable(o, v) {
    const breakerMs = guardBreakerSec(this.project) * 1000; let n = 0;
    try {
      this.ib.outboxUpdate(o.id, (x) => {
        if (!outboxClaimable(x, Date.now()) || (x.state !== 'pending' && x.state !== 'sending')) return x;   // never touch a live claim
        if (x.state === 'sending') { x.state = 'pending'; clearClaim(x); }   // stale claim of a dead sender: back to the deferral path
        n = (x.guardDeferrals || 0) + 1; x.guardDeferrals = n; x.lastError = GUARD_UNAVAILABLE_REASON;
        x.nextAttemptAt = Date.now() + Math.max(breakerMs, Math.min(300000, this.cfg.replyBackoffMs * 2 ** n)); return x;
      });
    } catch (e) { this.log(`outbox ${o.id.slice(0, 10)}: guard-unavailable deferral failed (${String(e.message).slice(0, 80)})`); return; }
    if (!n) return;
    if (n > this.cfg.maxGuardDeferrals) { if (holdOutbox({ inbox: this.ib, o, reason: GUARD_UNAVAILABLE_REASON, why: `${v.reason} x${n}`, log: this.log }) === 'lock_timeout') rearmAfterHoldTimeout(this.ib, o); return; }
    this.log(`outbox ${o.id.slice(0, 10)} deferred: outbound content guard unavailable (${v.reason}), attempt ${n}/${this.cfg.maxGuardDeferrals}`);
  }
  send(o) {
    return relaySend({ helper: this.helper, identityFile: this.identityFile, relays: this.relays, to: o.to, body: o.body, priorAttempts: o.sendAttempts, onHeartbeat: () => touchClaim(this.ib, o.id, o.claimToken), singleAttempt: !!(o.provenance && o.provenance.proactive), onAttempt: (a) => recordInFlight(this.ib, o.id, o.claimToken, a), gate: () => this.bindingOk() && publishCheck(this.project, o, { afterClaim: true }).ok });   // checked again before EVERY relay attempt (a proactive record whose grant was revoked meanwhile is handed back, not published)
  }

  setRetry(id, ms, why) { this.ib.update(id, (r) => { r.nextAttemptAt = Date.now() + ms; r.events.push({ t: iso(), stage: `defer:${why}`, ms }); return r; }); setTimeout(() => this.kick(), ms + 50).unref?.(); }

  writeStatus() {
    try {
      const f = join(this.ib.root, 'worker-status.json'); const tmp = `${f}.${process.pid}`;
      // diagnostics (round 23, item 9): bridge-managed workers discard stdout/stderr, so refused directories, debris refusals and stuck entries are surfaced HERE
      // (read by a2a-doctor / a2a-wake.sh status as a `debris_refused` degraded line)
      // round 25 (item 9): lock leftovers (planted symlinks / stray files at lock paths, parked guards) are included too - stderr is discarded under the bridge
      let debris = null; try { const ad = typeof this.adapter.debrisDiagnostics === 'function' ? this.adapter.debrisDiagnostics() : null; const ev = unsafeDirEvents(); const ll = lockLeftoverReports().slice(-10); debris = (ad || ev.count || ll.length) ? { ...(ad || {}), unsafeDirs: ev, ...(ll.length ? { lockLeftovers: ll } : {}) } : null; } catch { debris = null; }
      const doc = JSON.stringify({ pid: process.pid, proc: { exec: process.execPath, script: fileURLToPath(import.meta.url), args: process.argv.slice(2), project: this.project, startedAtMs: this.startedAtMs, ...(this.procCreation ? { creation: this.procCreation } : {}) }, harness: this.cfg.harness, session: this.cfg.session, workspace: this.cfg.workspace, adapter: this.status.adapter, contract: { capabilities: this.contract.capabilities, problems: this.contract.problems }, lastLoopAt: this.status.lastLoopAt, inFlight: this.inFlight, degraded: this.status.degraded, ...(debris ? { debris } : {}), updatedAt: iso(), ts: Math.floor(Date.now() / 1000) });
      // the temporary is opened O_NOFOLLOW (round 23, item 10): a symlink planted at its name is refused (ELOOP), never written through
      let fd; try { fd = openSync(tmp, FS.O_WRONLY | FS.O_CREAT | FS.O_TRUNC | O_NOFOLLOW, 0o600); }
      catch (e) { if (e.code === 'ELOOP' && !this._statusLoopReported) { this._statusLoopReported = true; this.log(`worker-status: refusing to write through a symlink at ${tmp} (ELOOP) - status not updated; remove it`); } return; }
      try { writeSync(fd, doc); } finally { closeSync(fd); }
      renameRetry(tmp, f);
    } catch {}
  }

  // reason: 'signal' (operator SIGINT/SIGTERM) | undefined (lease lost, tests); handed to the adapter, which may act only on a deliberate shutdown
  stop(reason) { if (this.stopped) return; this.stopped = true; try { this.watcher && this.watcher.close(); } catch {} clearInterval(this.sweep); for (const t of this.retryTimers || []) clearTimeout(t); clearTimeout(this.obKickTimer); clearInterval(this.threadTimer); clearInterval(this.leaseTimer); clearInterval(this.hb); clearTimeout(this.obTimer); try { this.adapter.close && this.adapter.close({ reason }); } catch {} if (this.lease) this.ib.releaseLease(this.lease); }
}

// ------------------------------------------------------------------------------------------------
// realpath BOTH sides: a symlinked invocation (macOS $TMPDIR is under /var -> /private/var) must still run the CLI, not exit 0 silently
function isMain() { try { return realpathSync(process.argv[1] || '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } }
if (isMain()) {
  const a = process.argv.slice(2); const cmd = a.shift(); const opt = {}; const pos = [];
  for (let i = 0; i < a.length; i++) { if (a[i].startsWith('--')) { opt[a[i].slice(2)] = a[i + 1]; i++; } else pos.push(a[i]); }
  const project = resolve(opt.project || process.env.CLAUDE_PROJECT_DIR || process.cwd());
  const log = (m) => console.log(`[${iso()}] ${m}`);
  installJqShim(join(project, '.claude', 'hooks'));   // win32, before ANY verb: `rollback` runs agent-registry.sh too (the configured hooksDir is added again below)
  // Explicit command list: an unknown/empty command must NEVER fall through to "run the worker" (a newer hook calling a verb this lib lacks
  // would otherwise start a second worker). Exit 64 (usage) is distinct from 2 (check-workspace: workspace refused) and 3 (run: wake disabled).
  if (!['run', 'once', 'requeue', 'clear-park-failed', 'check-workspace', 'check-harness', 'rollback'].includes(cmd)) {
    console.error(`usage: a2a-worker.mjs run|once|requeue <id>|check-workspace|check-harness|rollback [--project <dir>]${cmd ? `\na2a-worker: unknown command '${String(cmd).slice(0, 40).replace(/[^\x20-\x7e]/g, '?')}'` : ''}`);
    process.exit(64);
  }
  if (cmd === 'clear-park-failed') {   // OPERATOR: remove the park-failed markers of one message (the doctor/reply refusal for a dispatch whose outcome could not be recorded)
    const id0 = pos[0]; if (!/^[0-9a-f]{12,64}$/.test(String(id0 || ''))) { console.error('usage: a2a-worker.mjs clear-park-failed <message id or prefix> --project <dir>'); process.exit(2); }
    const dir = join(inboxRootFor(project), 'park-failed'); let n = 0; try { for (const f of readdirSync(dir)) if (f.startsWith(id0) && f.endsWith('.json')) { rmSync(join(dir, f), { force: true }); n++; } } catch { /* none */ }
    console.log(JSON.stringify({ cleared: n })); process.exit(0);
  }
  if (cmd === 'requeue') {
    const ib = new Inbox(inboxRootFor(project)); const cur = ib.get(pos[0]);
    if (!cur) { console.error('no such message'); process.exit(1); }
    if (!cur.verdict?.wake) { console.error(`not a wake item (state=${cur.state}); for a message whose intake hook failed use: a2a-inbox.mjs rewind ${pos[0]} received`); process.exit(1); }
    let r; try { r = ib.rewind(pos[0], 'queued', opt.reason || 'operator_requeue'); } catch (e) { console.error(`a2a-worker: ${String(e.message).slice(0, 300)}`); process.exit(1); }
    ib.update(pos[0], (x) => { delete x.nextAttemptAt; x.attempts.dispatch = 0; return x; }); console.log(JSON.stringify({ id: r.id, state: 'queued' })); process.exit(0);
  }
  if (cmd === 'check-workspace') {   // the ONE implementation of the workspace rules (a2a-wake.sh enable calls this): exit 0 allowed, 2 refused (rule on stderr), 64 = unknown command
    const ws = opt.workspace || '';
    if (!isAbsPath(ws)) { console.error('workspace must be an absolute path'); process.exit(2); }
    if (!existsSync(ws)) { console.error(`workspace does not exist: ${ws}`); process.exit(2); }
    const v = workspaceRuleViolation(ws, project);
    if (v) { console.error(v); process.exit(2); }
    process.exit(0);
  }
  if (cmd === 'check-harness') {   // the ONE list of harnesses `a2a-wake.sh enable` accepts (lib/a2a-harnesses.mjs): exit 0 accepted, 2 refused, 64 = unknown command
    if (!enableableNames().includes(opt.harness || '')) { console.error(`--harness ${enableableNames().join('|')} required`); process.exit(2); }
    process.exit(0);
  }
  if (cmd === 'rollback') { const n = rollbackToManual(project, log); console.log(JSON.stringify({ rolledBack: n })); await exitFlush(0); }
  const lc = loadWakeConfig(project);
  if (!lc.ok) { console.error(`a2a-worker: config invalid:\n  - ${lc.errors.join('\n  - ')}`); process.exit(2); }
  if (!lc.cfg.enabled) { console.error('a2a-worker: a2a-wake.json has enabled:false — nothing to do (manual processing mode)'); process.exit(3); }
  installJqShim(lc.cfg.hooksDir || join(project, '.claude', 'hooks'));   // win32: the registry/guard/thread hooks this process spawns get the jq -b shim (once, here)
  if (cmd === 'once' && lc.cfg.harness === 'codex-desktop') { console.error("a2a-worker: 'once' is not supported for harness codex-desktop (it would exit right after queueing, while the Desktop thread still has to read and answer); use 'run'"); process.exit(2); }
  const w = new Worker({ project, cfg: lc.cfg, log });
  const shutdown = () => { log('shutting down'); w.stop('signal'); process.exit(0); };
  process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
  try { await w.start(); } catch (e) { console.error(`a2a-worker: ${e.message}`); process.exit(4); }
  log(`worker up: harness=${lc.cfg.harness} session=${lc.cfg.session} adapter=${JSON.stringify(w.status.adapter)}`);
  w.hb = setInterval(() => w.writeStatus(), 5000);
  if (cmd === 'once') {
    await w.drain(); await w.pump(); while (w.bindingOk() && w.ib.outboxList((o) => o.state === 'pending' || o.state === 'sending').length) { await new Promise((r) => setTimeout(r, 500)); await w.pump(); }
    w.stop(); await exitFlush(0);
  } else { w.watch(); w.kickOutbox(); }
}
