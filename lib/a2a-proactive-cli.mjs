#!/usr/bin/env node
// a2a-proactive-cli.mjs — the OPERATOR's verbs for the proactive send GRANTS (docs/a2a-proactive-send.md). Run through hooks/a2a-proactive.sh.
//
// A grant lets ONE authenticated session (the Codex Desktop thread bound to this identity) send proactively to ONE peer in ONE conversation, through an opaque ROUTE id the operator hands to that session.
// This version holds exactly ONE grant (`--grant <id|prefix>` is optional); the file format is a list so that more routes can follow without a migration.
//
//   allow --peer <hex|npub|name> --thread <tid|prefix> [--label L] [--caller-thread <uuid>] [--max-chars N --per-hour N --per-day N --min-interval-sec N --max-unanswered N]
//         --expires <=8h --yes      (the expiry is mandatory) add THE grant; prints its grant id, its ROUTE and the config.toml block of the prompt-mode `_send` entry
//   allow --peer <hex|npub|name> --new-thread [--topic T] [--label L] --expires <=2h --yes   ONE-SHOT create-thread grant: the model's first a2a_send creates the thread with that peer (topic fixed here); no existing thread
//   show [--grant G] [--json]       the grants, shortened, with each one's remaining budget
//   revoke (--grant G | --all) --yes   disable one grant (tombstone) or all; queued intents are refused and unpublished messages held by the worker
//   status [--grant G] [--send-id X] [--json]   intents and their stages (never text)
//   audit [--grant G] [--json]      the append-only audit log (hash + length per event; text only for an unattended window that opted in)
//   reset-budget --grant G --yes    the grant's rate counters count from now
//   resolve --send-id X (--dismiss | --adopt <mid>) --yes   MANUAL end of an intent left `materializing` (crash / createMessage error): nothing is ever retried automatically
//   unattended-on --grant G --expires <=8h [--per-hour N --per-day N --max-unanswered N --max-chars N] [--log-text] --workspace DIR --yes
//   doctor-acl                      read-only: is the policy / intent state private to this user? On Windows prints the `icacls` command the OPERATOR runs (never run by us); `allow` and
//                                   `unattended-on` are REFUSED (exit 4) while it fails
//   unattended-off --grant G --yes  end the window; REFUSED while the Desktop project config still holds the per-tool approve table (remove it first; the grant stays closed meanwhile)
// This is the ONLY writer of `.claude/agent/a2a-proactive.json`; every mutation runs under the `proactive-policy` lock and reads the
// CURRENT file inside it (a concurrent revoke can never be undone by a stale read-modify-write). Exit: 0 ok / 2 refusal or usage / 4 policy file unusable.

import { resolve, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { readFileSync, unlinkSync, mkdirSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { readThreadConfig, readSelfHex, resolvePeer, makeRegistry, openStores } from './a2a-thread-runtime.mjs';
import { bindingOf } from './a2a-binding.mjs';
import { Inbox, inboxRootFor, fsyncDir, writeFileDurable } from './a2a-inbox.mjs';
import { renameRetry, isAbsPath } from './a2a-platform.mjs';
import { parseDuration } from './a2a-share-lib.mjs';
import { proactiveCaller } from './a2a-plugins.mjs';
import { exitFlush } from './exit-flush.mjs';
import { policyFileOf, readPolicyFile, policyProblems, grantStatus, unattendedState, DEFAULT_LIMITS, BOUNDS, UNATT_DEFAULT_LIMITS, UNATT_BOUNDS, MAX_EXPIRY_MS, MAX_UNATTENDED_MS, MAX_GENESIS_EXPIRY_MS, genesisTopicProblem } from './a2a-proactive.mjs';
import { readGenesis, settleGenesis } from './a2a-proactive-genesis.mjs';
import { markRevoked, knownGrantIds, scanIntents, readIntent, writeIntent, withIntentLock, deliveryStage, budgetState, appendAudit, readAudit } from './a2a-proactive-store.mjs';
import { outboxIdFor } from './a2a-thread.mjs';
import { proactiveAclReport, aclReportLines } from './a2a-proactive-acl.mjs';

// the Desktop caller type of the proactive send (declared by the codex plugin; the only caller type this version supports)
const DESKTOP = proactiveCaller('codex-desktop');
const { ownerGate, mcpSendBlock, sendEntryProblems } = DESKTOP;

class Refusal extends Error { constructor(m, code = 2) { super(m); this.code = code; } }
const BOOL = new Set(['yes', 'json', 'log-text', 'all', 'dismiss', 'new-thread']);
const LIMIT_FLAGS = { 'max-chars': 'maxChars', 'per-hour': 'perHour', 'per-day': 'perDay', 'min-interval-sec': 'minIntervalSec', 'max-unanswered': 'maxUnanswered' };
function parse(argv) { const o = { _: [] }; for (let i = 0; i < argv.length; i++) { const a = argv[i]; if (!a.startsWith('--')) { o._.push(a); continue; } const k = a.slice(2); if (BOOL.has(k)) o[k] = true; else { if (argv[i + 1] === undefined) throw new Refusal(`--${k} needs a value`); o[k] = argv[++i]; } } return o; }
const short = (h) => (h ? `${h.slice(0, 8)}...` : 'none');
const agentDir = (project) => join(project, '.claude', 'agent');
const withPolicyLock = (project, fn) => new Inbox(inboxRootFor(project)).withLock('proactive-policy', fn);
const audit = (project, rec) => { appendAudit(project, rec); };
// Private-state gate: a grant (and above all an unattended window) is never opened while the state is not private to this user; the operator is told the exact command to run themselves.
function aclGate(project) { const r = proactiveAclReport(project); if (r.problems.length) throw new Refusal([...aclReportLines(r), 'then re-run `a2a-proactive.sh doctor-acl`'].join('\n'), 4); }
// `doctor-acl`: read-only; prints the verdict and, when it fails on Windows, the icacls command for the OPERATOR to run (we never change an ACL).
function doctorAcl(project) { aclGate(project); return ['private state: ok (only this user, SYSTEM and Administrators can write it; every existing child was checked)']; }   // a policy change without its audit line is a failed change: it throws

function writeFile(project, grants) {   // atomic, 0600; the one writer; call under the policy lock
  const file = { v: 2, grants }; const problems = policyProblems(file); if (problems.length) throw new Refusal(`refusing to write an invalid policy: ${problems.join(', ')}`);
  const f = policyFileOf(project); const tmp = `${f}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  mkdirSync(agentDir(project), { recursive: true, mode: 0o700 });
  writeFileDurable(tmp, `${JSON.stringify(file, null, 2)}\n`, 0o600);
  try { renameRetry(tmp, f); } catch (e) { try { unlinkSync(tmp); } catch { /* temp already gone */ } throw e; }
  fsyncDir(agentDir(project));
}
// Does the Desktop project config recorded on the grant still hold ANY send-entry problem (an approve table above all, or a form we cannot read)? -> list of problems ([] when there is no workspace / no file).
const configProblems = (g) => { if (!g || !g.workspace) return []; let t = ''; try { t = readFileSync(join(g.workspace, '.codex', 'config.toml'), 'utf-8'); } catch (e) { if (e && e.code === 'ENOENT') return []; return [`cannot read ${join(g.workspace, '.codex', 'config.toml')} (${e && e.code}): cannot prove it holds no approve entry`]; } return sendEntryProblems(t, { unattendedOk: false }); };
const readWake = (project) => { try { return JSON.parse(readFileSync(join(agentDir(project), 'a2a-wake.json'), 'utf-8')); } catch { return null; } };
// which Codex thread is bound to this identity? Only Codex DESKTOP is supported. -> { harness, threadId } | null
function boundCaller(project, self) {
  const w = readWake(project); if (!w || w.harness !== 'codex-desktop') return null;
  const t = w.codexDesktop?.bindings?.[self]; return typeof t === 'string' && t ? { harness: 'codex-desktop', threadId: t.toLowerCase() } : null;
}
// the CURRENT grants (call inside the lock for a mutation): a missing file is an empty set, an unusable one is refused
const grantsNow = (project) => { const r = readPolicyFile(project); if (r.kind === 'missing') return []; if (r.kind === 'corrupt') throw new Refusal(`the policy file is unusable (${r.problems.join(', ')}): fix it, or \`revoke --all --yes\` moves it aside`, 4); return r.policy.grants; };
function pick(grants, o) {
  if (!grants.length) throw new Refusal('there are no proactive send grants (run allow first)');
  if (o.grant === undefined) { if (grants.length === 1) return grants[0]; throw new Refusal(`there are ${grants.length} grants: pass --grant <id> (see show)`); }
  const p = String(o.grant).toLowerCase(); const hits = grants.filter((g) => g.grantId.startsWith(p));
  if (!/^[0-9a-f]{4,16}$/.test(p) || hits.length !== 1) throw new Refusal(hits.length > 1 ? `--grant ${p} is ambiguous` : `no such grant: ${o.grant}`);
  return hits[0];
}
const replaceGrant = (grants, g) => grants.map((x) => (x.grantId === g.grantId ? g : x));

function allow(project, o, now) {
  if (!o.yes) throw new Refusal('allow changes what the model may send: re-run with --yes after checking the peer and the thread');
  if (!readThreadConfig(project).enabled) throw new Refusal('threads are disabled ("thread": {"enabled": true} in a2a-wake.json): the proactive send is a thread message');
  const fresh = o['new-thread'] === true;   // ONE-SHOT create-thread grant: the thread slot is "to be created" by the worker, exactly once
  if (fresh && o.thread !== undefined) throw new Refusal('--new-thread and --thread are exclusive');
  if (!fresh && o.topic !== undefined) throw new Refusal('--topic belongs to --new-thread');
  if (!o.peer || (!fresh && !o.thread)) throw new Refusal('--peer and (--thread or --new-thread) are required');
  let self; try { self = readSelfHex(project); } catch (e) { throw new Refusal(e.message); }
  const hooksDir = join(project, '.claude', 'hooks'); const peer = resolvePeer(project, hooksDir, o.peer);
  if (!peer) throw new Refusal(`cannot resolve "${o.peer}" (hex, npub or authorized-agents registry name)`);
  if (peer === self) throw new Refusal('the peer is this identity');
  const st = makeRegistry({ project, hooksDir, staleOnError: false, ttlMs: 0 }).status(peer);
  if (!st.authorized || !st.caps.includes('chat')) throw new Refusal('the peer is not an authorized agent with the "chat" capability (/authorize-agent first)');
  let tid = null;
  if (!fresh) {
    const { store } = openStores(project); const prefix = String(o.thread).toLowerCase();
    if (!/^[0-9a-f]{4,64}$/.test(prefix)) throw new Refusal('--thread needs a thread id (hex, unique prefix allowed)');
    const hits = store.listThreads().filter((t) => t.startsWith(prefix));
    if (hits.length !== 1) throw new Refusal(hits.length ? `thread prefix ${prefix} is ambiguous` : `no such thread locally: ${prefix}`);
    tid = hits[0]; const meta = store.getThread(tid); const parts = meta && Array.isArray(meta.participants) ? [...meta.participants].sort() : [];
    if (parts.length !== 2 || !parts.includes(self) || !parts.includes(peer)) throw new Refusal('the thread must have exactly two participants: this identity and the peer (no group or cc thread)');
    let first = null; let man = null; try { const os = openStores(project); first = os.inbox.outboxGet(outboxIdFor(tid, peer)); man = os.store.getOutManifest(tid, tid); } catch { throw new Refusal('the first message of that thread cannot be read: cannot prove it was delivered'); }
    const proactiveFirst = !!((first && first.provenance && first.provenance.proactive) || (man && man.ob && man.ob[peer] && man.ob[peer].provenance && man.ob[peer].provenance.proactive));
    let led = null; try { led = openStores(project).inbox.outboundGet(outboxIdFor(tid, peer)); } catch { /* unreadable ledger: not confirmed */ }
    const mHeld = !!(man && man.state && man.state[peer] && man.state[peer].state === 'held');
    const confirmed = (first && first.state === 'sent') || !!(led && led.stages && led.stages.relay_accepted) || !!(man && man.state && man.state[peer] && ['relay_accepted', 'receipted'].includes(man.state[peer].state));
    if (!confirmed && (proactiveFirst || mHeld || (first && first.state === 'held'))) throw new Refusal(`the first message of that thread (ours, proactive or HELD) is not delivered (${first ? first.state : "no outbox record"}${first && first.lastError ? `: ${first.lastError}` : ''}): a grant would let follow-ups cite a message the peer never got; resolve or send it first`);
  }
  const caller = boundCaller(project, self); if (!caller) throw new Refusal('no Codex Desktop thread is bound to this identity (a2a-desktop-cli.mjs enable); the Codex session harness is not supported by a2a_send');
  if (o['caller-thread'] !== undefined && String(o['caller-thread']).toLowerCase() !== caller.threadId) throw new Refusal('--caller-thread is not the thread bound to this identity');
  const b = bindingOf(project);
  if (b && (b.corrupt || b.state !== 'active')) throw new Refusal('the identity profile binding is not active');
  if (!ownerGate(project, caller.threadId).ok) throw new Refusal('the caller thread is not the native owner of the active identity binding');
  const limits = { ...DEFAULT_LIMITS };
  for (const [flag, key] of Object.entries(LIMIT_FLAGS)) if (o[flag] !== undefined) { const v = Number(o[flag]); if (!Number.isInteger(v) || v < BOUNDS[key][0] || v > BOUNDS[key][1]) throw new Refusal(`--${flag} must be an integer in ${BOUNDS[key][0]}..${BOUNDS[key][1]}`); limits[key] = v; }
  if (o.expires === undefined) throw new Refusal('--expires is mandatory (at most 8h): there is no default window');
  let ttl; try { ttl = parseDuration(o.expires); } catch (e) { throw new Refusal(e.message); }
  const maxTtl = fresh ? MAX_GENESIS_EXPIRY_MS : MAX_EXPIRY_MS;
  if (ttl <= 0 || ttl > maxTtl) throw new Refusal(`--expires must be greater than 0 and at most ${fresh ? '2h (a new-thread grant)' : '8h'}`);
  const label = o.label === undefined ? `peer-${peer.slice(0, 6)}` : String(o.label);
  const topic = fresh ? (o.topic === undefined ? label : String(o.topic)) : null; if (fresh) { const tp = genesisTopicProblem(topic); if (tp) throw new Refusal(`--topic: ${tp}`); }
  aclGate(project);
  return withPolicyLock(project, () => {
    const grants = grantsNow(project);
    if (grants.some((g) => g.enabled && Date.parse(g.expiresAt) > now)) throw new Refusal('a live grant already exists: this version holds ONE route; revoke it (or let it expire) first');
    for (const g of grants) { const cp = configProblems(g); if (cp.length) throw new Refusal(`the Desktop project config of the previous grant still holds a send entry that would make a2a_send click-free: ${cp.join('; ')}. Remove it first (runbook step 8)`); }
    const grant = { grantId: randomBytes(8).toString('hex'), route: randomBytes(8).toString('hex'), label, enabled: true, self, bindingId: b ? b.id : null, peer, tid, ...(fresh ? { genesis: { topic } } : {}), caller, limits,
      expiresAt: new Date(now + ttl).toISOString(), createdAt: new Date(now).toISOString(), createdBy: `uid:${typeof process.getuid === 'function' ? process.getuid() : 'win'}:${userInfo().username}` };
    const next = [grant]; const problems = policyProblems({ v: 2, grants: next }); if (problems.length) throw new Refusal(`invalid grant: ${problems.join(', ')}`);
    audit(project, { ev: 'allow', grantId: grant.grantId, label, peer: short(peer), tid: short(tid), ...(fresh ? { newThread: true, topic } : {}) }); writeFile(project, next);
    const w = readWake(project); const out = [`proactive send ALLOWED: grant ${grant.grantId} (${label}), ROUTE ${grant.route}: peer ${short(peer)}, ${fresh ? `thread TO BE CREATED by the first a2a_send (one-shot; topic "${topic}")` : `thread ${short(tid)}`}, caller thread ${caller.threadId.slice(0, 8)} (${caller.harness}), expires ${grant.expiresAt}`,
      `  limits: ${Object.entries(limits).map(([k, v]) => `${k}=${v}`).join(' ')}`, `  give the session ONLY the route id (it may omit it: this version has exactly one route)`];
    if (w?.codexDesktop?.stateDir) out.push('the PROMPT-MODE `_send` entry (runbook step 3a: `mcp-config --with-send`; later `--send-only --write` appends it) must exist, with every call prompting:', mcpSendBlock({ name: w.codexDesktop.mcpServerName || 'a2a', project, stateDir: w.codexDesktop.stateDir }));
    return out;
  });
}

const genesisState = (project, g) => { const r = readGenesis(project, g.grantId); return r.kind === 'missing' ? { state: 'not created yet' } : r.kind === 'corrupt' ? { state: `UNREADABLE (${r.problem})` } : { state: r.rec.state, ...(r.rec.tid ? { tid: r.rec.tid, mid: r.rec.mid } : {}) }; };
const genesisView = (project, g) => { const s = genesisState(project, g); return s.tid ? `${s.tid} (created by this grant)` : `to be created (${s.state})`; };
const viewOf = (project, g, now) => { const b = budgetState(project, g, now); return { grantId: g.grantId, route: g.route, label: g.label, status: grantStatus(g, now), peer: short(g.peer), thread: g.genesis ? genesisView(project, g) : short(g.tid), ...(g.genesis ? { genesis: { topic: g.genesis.topic, ...genesisState(project, g) } } : {}), callerThread: g.caller.threadId.slice(0, 8), harness: g.caller.harness, bindingId: g.bindingId, limits: b.limits, left: b.left, expiresAt: g.expiresAt, createdAt: g.createdAt, createdBy: g.createdBy,
  ...(g.unattended ? { unattended: { state: unattendedState(g, now), expiresAt: g.unattended.expiresAt, limits: g.unattended.limits, logText: g.unattended.logText } } : {}), ...(g.workspace ? { workspace: g.workspace } : {}), ...(g.revokedAt ? { revokedAt: g.revokedAt } : {}), ...(g.budgetResetAt ? { budgetResetAt: g.budgetResetAt } : {}), ...(b.incomplete ? { accounting: 'INCOMPLETE (an intent record is unreadable)' } : {}) }; };
function show(project, o, now) {
  const r = readPolicyFile(project);
  if (r.kind === 'missing') return o.json ? [JSON.stringify({ grants: [] })] : ['no proactive send grants: a2a_send is off'];
  if (r.kind === 'corrupt') throw new Refusal(`the policy file is unusable (${r.problems.join(', ')}): a2a_send is refused; fix it or \`revoke --all --yes\``, 4);
  const sel = o.grant === undefined ? r.policy.grants : [pick(r.policy.grants, o)]; const views = sel.map((g) => viewOf(project, g, now));
  if (o.json) return [JSON.stringify({ grants: views, ...(r.policy.legacy ? { legacy: true } : {}) })];
  return [`proactive send: ${views.length} grant(s)${r.policy.legacy ? ' (v1 file: upgraded to v2 on the next change)' : ''}`, ...views.flatMap((v) => [`- grant ${v.grantId} route ${v.route} (${v.label}): ${v.status}`, ...Object.entries(v).filter(([k]) => !['grantId', 'route', 'label', 'status'].includes(k)).map(([k, x]) => `    ${k}: ${typeof x === 'object' && x ? JSON.stringify(x) : x}`)])];
}
function revoke(project, o, now) {
  if (!o.yes) throw new Refusal('re-run with --yes');
  if (!o.all && o.grant === undefined) throw new Refusal('revoke needs --grant <id> (or --all): a revoke names what it ends');
  return withPolicyLock(project, () => {
    const r = readPolicyFile(project);
    if (r.kind === 'missing') return ['no proactive send grants: nothing to revoke'];
    if (r.kind === 'corrupt') {
      if (!o.all) throw new Refusal(`the policy file is unusable (${r.problems.join(', ')}): per-grant revoke is impossible; \`revoke --all --yes\` moves the file aside (a2a_send stays refused)`, 4);
      const ids = knownGrantIds(project);   // the policy cannot say which grants existed: the store can
      for (const gid of ids) { audit(project, { ev: 'revoke', grantId: gid, reason: 'corrupt policy' }); try { markRevoked(project, gid, new Date(now).toISOString()); } catch (e) { throw new Refusal(`the revocation marker of ${gid.slice(0, 8)} could not be written durably (${(e && e.code) || e.message}): nothing was moved; fix the disk and run revoke --all again`, 4); } }
      const f = policyFileOf(project); renameRetry(f, `${f}.corrupt-${now}`); fsyncDir(agentDir(project)); audit(project, { ev: 'revoke', reason: 'corrupt policy moved aside' });
      throw new Refusal(`the policy file was UNREADABLE (${r.problems.join(', ')}): ${ids.length} known grant(s) were revoked by marker and the file was moved aside (${f}.corrupt-${now}); a2a_send stays refused. Exit is non-zero on purpose: inspect the moved file before you allow anything new`, 4);
    }
    const targets = o.all ? r.policy.grants.filter((g) => g.enabled) : [pick(r.policy.grants, o)];
    for (const g of targets) { audit(project, { ev: 'revoke', grantId: g.grantId }); try { markRevoked(project, g.grantId, new Date(now).toISOString()); } catch (e) { throw new Refusal(`the revocation marker could not be written durably (${(e && e.code) || e.message}): NOTHING was changed; fix the disk and run revoke again`, 4); } }   // the line and the tombstone first: a revoke that cannot be recorded is not applied half way, and a restored policy file never revives the grant
    const ids = new Set(targets.map((g) => g.grantId)); writeFile(project, r.policy.grants.map((g) => (ids.has(g.grantId) ? { ...g, enabled: false, revokedAt: new Date(now).toISOString() } : g)));
    return [`proactive send REVOKED: ${targets.length} grant(s) (${targets.map((g) => g.grantId.slice(0, 8)).join(', ') || 'none'}); a2a_send refuses their routes from the next call, queued intents are refused and unpublished messages held by the worker; other grants are untouched. Also remove the _send MCP block (or its per-tool approval) and any approval Desktop recorded when nothing is left (runbook step 8)`];
  });
}
function resetBudget(project, o, now) {
  if (!o.yes) throw new Refusal('re-run with --yes');
  return withPolicyLock(project, () => { const gs = grantsNow(project); const g = pick(gs, o); audit(project, { ev: 'reset_budget', grantId: g.grantId }); writeFile(project, replaceGrant(gs, { ...g, budgetResetAt: new Date(now).toISOString() })); return [`budget counters of grant ${g.grantId.slice(0, 8)} now count from this moment`]; });
}
function unattendedOn(project, o, now) {
  if (!o.yes) throw new Refusal('unattended-on lets a2a_send run WITHOUT an approval click: re-run with --yes');
  if (o.expires === undefined) throw new Refusal('--expires is mandatory (at most 8h): there is no default window');
  let ttl; try { ttl = parseDuration(o.expires); } catch (e) { throw new Refusal(e.message); }
  if (ttl <= 0 || ttl > MAX_UNATTENDED_MS) throw new Refusal('--expires must be greater than 0 and at most 8h');
  const limits = { ...UNATT_DEFAULT_LIMITS };
  for (const [flag, key] of Object.entries(LIMIT_FLAGS)) if (o[flag] !== undefined) {
    if (!(key in UNATT_BOUNDS)) throw new Refusal(`--${flag} does not apply to an unattended window`);
    const v = Number(o[flag]); if (!Number.isInteger(v) || v < UNATT_BOUNDS[key][0] || v > UNATT_BOUNDS[key][1]) throw new Refusal(`--${flag} must be an integer in ${UNATT_BOUNDS[key][0]}..${UNATT_BOUNDS[key][1]} while unattended`); limits[key] = v;
  }
  if (!(typeof o.workspace === 'string' && isAbsPath(o.workspace))) throw new Refusal('--workspace <absolute dir> is mandatory: the Desktop project folder whose .codex/config.toml holds (or will hold) the per-tool approval; the doctor and unattended-off keep checking it after the window ends');
  aclGate(project);
  return withPolicyLock(project, () => {
    const gs = grantsNow(project); const g = pick(gs, o); const st = grantStatus(g, now);
    if (g.genesis) throw new Refusal('a new-thread grant never has an unattended window');
    if (st !== 'ok' && st !== 'unattended_expired') throw new Refusal(`the grant is ${st}: allow it first`);
    if (g.workspace && resolve(g.workspace) !== resolve(o.workspace)) { const cp = configProblems(g); if (cp.length) throw new Refusal(`the previously recorded workspace ${g.workspace} still holds a send entry that would keep a2a_send click-free: ${cp.join('; ')}. Remove it first; the workspace of a grant is not switched while it has problems`); }
    const expiresAt = new Date(now + ttl).toISOString(); if (Date.parse(expiresAt) > Date.parse(g.expiresAt)) throw new Refusal('the unattended window would outlive the grant: shorten --expires or renew the grant');
    const un = { createdAt: new Date(now).toISOString(), expiresAt, limits, logText: o['log-text'] === true };
    audit(project, { ev: 'unattended_on', grantId: g.grantId, expiresAt, logText: un.logText });
    writeFile(project, replaceGrant(gs, { ...g, unattended: un, workspace: resolve(o.workspace) }));
    return [`UNATTENDED window of grant ${g.grantId.slice(0, 8)} open until ${expiresAt}: caps ${Object.entries(limits).map(([k, v]) => `${k}=${v}`).join(' ')}; message text ${un.logText ? 'IS' : 'is not'} written to the audit log`,
      'now emit the per-tool approval for ONLY a2a_send: a2a-desktop-cli.mjs mcp-config --send-only --unattended --write (runbook step 6c), and prove in Desktop that it does not click-prompt; it is a STOP check if Desktop still prompts or if anything else stops prompting',
      'end it with `a2a-proactive.sh unattended-off --yes` or `revoke`; it also ends by itself at the expiry (the grant is then closed until unattended-off)'];
  });
}
function unattendedOff(project, o) {
  if (!o.yes) throw new Refusal('re-run with --yes');
  return withPolicyLock(project, () => {
    const gs = grantsNow(project); const g = pick(gs, o); if (!g.unattended) return ['no unattended window is open on this grant'];
    const cp = configProblems(g); if (cp.length) throw new Refusal(`the Desktop project config still holds a send entry that keeps a2a_send click-free: ${cp.join('; ')}. Remove [mcp_servers.<name>_send.tools.a2a_send] (and anything else listed) FIRST, then run unattended-off: until then the grant stays closed`);
    audit(project, { ev: 'unattended_off', grantId: g.grantId });
    const { unattended, ...rest } = g; writeFile(project, replaceGrant(gs, rest));   // `workspace` stays on the grant: the doctor keeps checking it
    return ['unattended window ended: put the _send entry back to prompt mode (remove [mcp_servers.<name>_send.tools.a2a_send]) and any approval Desktop recorded, unless another grant of this session still has a window'];
  });
}
// MANUAL reconciliation of an intent that was `materializing` when its process died, or whose createMessage failed: the operator checked the thread (a2a-thread.sh) and decides. Never automatic.
// Hold every outbox record of intent `sendId` that no sender owns (CAS inside the outbox update, so a concurrent claim either wins first = refuse, or loses). A `sending` / `sent` record means the message is going or gone.
function holdRecordsOf(project, sendId) {
  const { inbox } = openStores(project); let live = null;
  for (const rec of inbox.outboxList((x) => x.provenance && x.provenance.proactive && x.provenance.proactive.sendId === sendId)) {
    inbox.outboxUpdate(rec.id, (x) => { if (['creating', 'pending', 'failed'].includes(x.state)) { x.state = 'held'; x.lastError = 'dismissed_by_operator'; } else if (x.state === 'sending' || x.state === 'sent') live = x.state; return x; });
  }
  if (live) throw new Refusal(`a message of this intent is ${live}: it is not stuck, dismissing it would lie; revoke the grant to stop what is left`);
}
function resolveIntent(project, o, now) {
  if (!o.yes) throw new Refusal('re-run with --yes');
  const id = String(o['send-id'] || ''); if (!/^[0-9a-f]{4,32}$/.test(id)) throw new Refusal('--send-id <id or unique prefix> is required (see status)');
  if (!o.dismiss && o.adopt === undefined) throw new Refusal('say what you found: --dismiss (no message exists, nothing was sent: it will never be sent) or --adopt <mid> (the message exists in the thread)');
  const hits = scanIntents(project).intents.filter((i) => i.sendId.startsWith(id) && (i.state === 'materializing' || (i.state === 'materialized' && (o.adopt !== undefined || o.dismiss)))); if (hits.length !== 1) throw new Refusal(hits.length ? `--send-id ${id} is ambiguous` : `no intent awaiting manual reconciliation matches ${id}`);
  const i = hits[0];
  return withIntentLock(project, i.sendId, () => {
    const cur = readIntent(project, i.sendId); if (!cur || !(cur.state === 'materializing' || (cur.state === 'materialized' && (o.adopt !== undefined || o.dismiss)))) throw new Refusal('the intent changed meanwhile');
    const gr = cur.genesis ? readGenesis(project, cur.grantId) : null;
    if (o.dismiss && cur.state === 'materialized') {   // give up on a message that was created but is stuck unpublished (`creating` / held): the record is held for good, the intent closed
      holdRecordsOf(project, cur.sendId);
      writeIntent(project, { ...cur, state: 'refused', reason: 'dismissed_by_operator', doneAt: new Date(now).toISOString() }); appendAudit(project, { ev: 'resolve', sendId: cur.sendId, grantId: cur.grantId, how: 'dismiss_materialized' });
      return [`intent ${cur.sendId.slice(0, 8)} dismissed: its message stays held and is never published${cur.genesis ? '; the new-thread grant stays closed for follow-ups (revoke it)' : ''}`];
    }
    if (o.dismiss) {
      if (gr && gr.kind === 'ok' && gr.rec.state === 'bound') throw new Refusal('the one-shot thread of this intent is already BOUND (the message exists): --adopt <mid> it, or revoke the grant; a dismissed intent would leave the grant bound to a thread whose first message never goes out'); if (gr && gr.kind === 'corrupt' && !String(cur.heldReason || '').startsWith('manual_reconcile:claim_')) throw new Refusal('the genesis record of this grant is unreadable: revoke the grant');
      if (gr && gr.kind === 'ok' && gr.rec.sendId === cur.sendId && gr.rec.state === 'claimed') settleGenesis(project, cur.grantId, cur.sendId, { state: 'dismissed', dismissedAt: new Date(now).toISOString() });   // the one-shot is SPENT: revoke and allow anew
      holdRecordsOf(project, cur.sendId);   // a heal that recreated a record before the dismissal must not leave it claimable or `creating`
      writeIntent(project, { ...cur, state: 'refused', reason: 'dismissed_by_operator', doneAt: new Date(now).toISOString() }); appendAudit(project, { ev: 'resolve', sendId: cur.sendId, grantId: cur.grantId, how: 'dismiss' });
      return [`intent ${cur.sendId.slice(0, 8)} dismissed: it will never be sent. Make sure no message for it exists (a2a-thread.sh pending); if one does, adopt it instead`];
    }
    const mid = String(o.adopt).toLowerCase(); if (!/^[0-9a-f]{64}$/.test(mid)) throw new Refusal('--adopt needs the full 64-hex message id');
    if (cur.state === 'materialized' && cur.mid !== mid) throw new Refusal('this intent was already adopted as another message');   // a retry of an interrupted adoption: only the re-arm is left to do
    const { store, inbox } = openStores(project); const tid = cur.genesis ? mid : cur.tid;   // a genesis message's thread id IS its message id
    let have = false; try { have = store.hasMessage(tid, mid); } catch { have = false; }
    if (cur.genesis) {   // the thread must be exactly what the grant promised, and the claim must be this intent's
      let th = null; try { th = store.getThread(tid); } catch { th = null; } let self = null; try { self = readSelfHex(project); } catch { /* refused below */ }
      const ps = th && Array.isArray(th.participants) ? [...th.participants].sort() : [];
      if (!have || !self || th.author !== self || ps.length !== 2 || !ps.includes(self) || !ps.includes(cur.peer) || (th.topic || '') !== cur.genesis.topic) throw new Refusal('that message is not the new-thread genesis this intent promised (author, two participants, topic): nothing adopted');
      if (!(gr && gr.kind === 'ok' && gr.rec.sendId === cur.sendId)) throw new Refusal('the one-shot claim of this grant is not this intent\'s: nothing adopted');
      if (gr.rec.state === 'dismissed') throw new Refusal('this intent was DISMISSED (the one-shot is spent): nothing adopted; finish it with --dismiss');
      let man = null; try { man = store.getOutManifest(tid, mid); } catch { man = null; } if (man && man.aborted) throw new Refusal('that message was ABORTED at creation (its manifest is marked aborted): it will never be published, nothing adopted'); const pv = man && man.ob && man.ob[cur.peer] && man.ob[cur.peer].provenance && man.ob[cur.peer].provenance.proactive;
      if (!(pv && pv.sendId === cur.sendId && pv.grantId === cur.grantId)) throw new Refusal('that message does not carry the provenance of THIS intent and grant in its manifest: nothing adopted');
    }
    if (!have) throw new Refusal('that message is not in the thread store of this intent: nothing adopted');
    const oid = outboxIdFor(mid, cur.peer); let rec = null; try { rec = inbox.outboxGet(oid); } catch { throw new Refusal('the outbox record of that message is unreadable: nothing adopted'); }
    if (rec && !(rec.provenance && rec.provenance.proactive && rec.provenance.proactive.sendId === cur.sendId && rec.provenance.proactive.grantId === cur.grantId)) throw new Refusal('the outbox record of that message does not carry the provenance of this intent (it is not this intent\'s message): nothing adopted');
    if (cur.state === 'materializing') {
    if (cur.genesis) settleGenesis(project, cur.grantId, cur.sendId, { state: 'bound', tid, mid, boundAt: new Date(now).toISOString() });
    writeIntent(project, { ...cur, ...(cur.genesis ? { tid } : {}), state: 'materialized', mid, outboxIds: [outboxIdFor(mid, cur.peer)], adopted: 'operator', materializedAt: new Date(now).toISOString() }); appendAudit(project, { ev: 'resolve', sendId: cur.sendId, grantId: cur.grantId, how: 'adopt', mid: mid.slice(0, 16), ...(cur.genesis ? { tid } : {}) });
    }
    // a record the pump already held as `proactive_unreconciled` is re-armed to pending (STILL behind the publish check: a dead grant or an earlier unconfirmed attempt holds it again)
    let rearmed = false;
    if (rec && ((rec.state === 'held' && rec.lastError === 'proactive_unreconciled') || rec.state === 'creating')) {   // `creating` = a proactive record no heal may commit
      inbox.outboxUpdate(oid, (x) => { if ((x.state === 'held' && x.lastError === 'proactive_unreconciled') || x.state === 'creating') { x.state = 'pending'; delete x.lastError; rearmed = true; } return x; });
      if (rearmed) { try { store.markRecipient(tid, mid, cur.peer, 'pending'); } catch { /* the outbox record is authoritative */ } }
    }
    return [`intent ${cur.sendId.slice(0, 8)} adopted as message ${mid.slice(0, 8)}${rearmed ? ' (its held outbox record was re-armed)' : ''}: the pump delivers it if the grant is live (the publish-time check still applies; an earlier unconfirmed attempt holds it again)`];
  });
}
function status(project, o) {
  const sc = scanIntents(project); const r = readPolicyFile(project); const gid = o.grant !== undefined && r.kind === 'ok' ? pick(r.policy.grants, o).grantId : null;
  const all = sc.intents.filter((i) => (!o['send-id'] || i.sendId.startsWith(String(o['send-id']))) && (!gid || i.grantId === gid));
  const rows = all.map((i) => ({ sendId: i.sendId, grantId: i.grantId, at: i.at, textChars: String(i.text || '').length, mid: i.mid || null, tid: i.tid || null, ...deliveryStage(project, i) }));
  if (o.json) return [JSON.stringify({ intents: rows, unreadable: sc.unreadable })];
  const lines = rows.length ? rows.map((x) => `${x.sendId.slice(0, 12)}  grant ${x.grantId.slice(0, 8)}  ${x.at}  ${x.stage}${x.reason ? `(${x.reason})` : ''}  ${x.textChars} chars${x.mid ? `  mid ${x.mid.slice(0, 8)}` : ''}${x.tid ? `  tid ${x.tid}` : ''}`) : ['no proactive sends'];
  return sc.unreadable ? [...lines, `WARNING: ${sc.unreadable} intent record(s) cannot be read: the budget accounting is incomplete and a2a_send is refused until they are fixed`] : lines;
}
const auditView = (project, o) => { let rows = readAudit(project); if (o.grant !== undefined) { const p = String(o.grant).toLowerCase(); rows = rows.filter((x) => typeof x.grantId === 'string' && x.grantId.startsWith(p)); } return o.json ? [JSON.stringify(rows)] : rows.length ? rows.map((x) => JSON.stringify(x)) : ['audit log is empty']; };

export function runCli(argv, { now = Date.now() } = {}) {
  let o; try { o = parse(argv.slice(1)); } catch (e) { return { code: 2, err: e.message }; }
  const project = resolve(o.project || process.env.CLAUDE_PROJECT_DIR || process.cwd()); const verb = argv[0];
  const verbs = { allow, show, revoke, status, audit: auditView, 'reset-budget': resetBudget, resolve: resolveIntent, 'unattended-on': unattendedOn, 'unattended-off': unattendedOff, 'doctor-acl': doctorAcl };
  if (!Object.hasOwn(verbs, verb)) return { code: 2, err: 'usage: a2a-proactive.sh allow|show|revoke|status|audit|reset-budget|resolve|unattended-on|unattended-off|doctor-acl' };
  try { return { code: 0, out: verbs[verb](project, o, now) }; } catch (e) { if (e instanceof Refusal) return { code: e.code, err: e.message }; throw e; }
}
const isMain = (() => { try { return realpathSync(process.argv[1] || '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  const r = runCli(process.argv.slice(2));
  if (r.out) console.log(r.out.join('\n')); if (r.err) console.error(`a2a-proactive: ${r.err}`);
  await exitFlush(r.code);
}
