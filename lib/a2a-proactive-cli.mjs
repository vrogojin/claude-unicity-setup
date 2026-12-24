#!/usr/bin/env node
// a2a-proactive-cli.mjs — the OPERATOR's verbs for the proactive send GRANTS (docs/a2a-proactive-send.md). Run through hooks/a2a-proactive.sh.
//
// A grant lets ONE authenticated session (the Codex Desktop thread bound to this identity) send proactively to ONE peer in ONE conversation, through an opaque ROUTE id the operator hands to that session.
// This version holds exactly ONE grant (`--grant <id|prefix>` is optional); the file format is a list so that more routes can follow without a migration.
//
//   allow --peer <hex|npub|name> --thread <tid|prefix> [--label L] [--caller-thread <uuid>] [--max-chars N --per-hour N --per-day N --min-interval-sec N --max-unanswered N]
//         --expires <=8h --yes      (the expiry is mandatory) add THE grant; prints its grant id, its ROUTE and the config.toml block of the prompt-mode `_send` entry
//   allow --peer <hex|npub|name> --new-thread (--text - | --text-file F) [--topic T] [--label L] --expires <=2h --yes   ONE-SHOT new-thread grant: the owner approves the EXACT text here; this process then STAYS in the foreground
//         as the grant's only publisher (it holds the signed message in memory), waits for the Desktop call and sends once. It dies with the grant: no durable authority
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

import { resolve, join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { readFileSync, unlinkSync, mkdirSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { readThreadConfig, readSelfHex, resolvePeer, makeRegistry, openStores, defaultHelper } from './a2a-thread-runtime.mjs';
import { bindingOf } from './a2a-binding.mjs';
import { Inbox, inboxRootFor, fsyncDir, writeFileDurable } from './a2a-inbox.mjs';
import { renameRetry, isAbsPath } from './a2a-platform.mjs';
import { parseDuration } from './a2a-share-lib.mjs';
import { proactiveCaller } from './a2a-plugins.mjs';
import { exitFlush } from './exit-flush.mjs';
import { policyFileOf, readPolicyFile, policyProblems, grantStatus, unattendedState, DEFAULT_LIMITS, BOUNDS, UNATT_DEFAULT_LIMITS, UNATT_BOUNDS, MAX_EXPIRY_MS, MAX_UNATTENDED_MS, MAX_GENESIS_EXPIRY_MS, genesisTopicProblem, grantFingerprint, textProblem, sha } from './a2a-proactive.mjs';
import { proactiveDirOf, scanIntents, readIntent, writeIntent, withIntentLock, deliveryStage, budgetState, appendAudit, readAudit } from './a2a-proactive-store.mjs';
import { outboxIdFor } from './a2a-thread.mjs';
import { proactiveAclReport, aclReportLines } from './a2a-proactive-acl.mjs';
import { GenesisPublisher, prepareGenesis, lastEvidence } from './a2a-genesis-publisher.mjs';
import { ipcPathFor, serveIpc, callIpc } from './a2a-genesis-ipc.mjs';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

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

// Everything `allow` checks before anything is written (shared by the ordinary grant and the one-shot new-thread grant). -> the facts the grant is made of
function allowChecks(project, o, fresh) {
  if (!o.yes) throw new Refusal('allow changes what the model may send: re-run with --yes after checking the peer and the thread');
  if (!readThreadConfig(project).enabled) throw new Refusal('threads are disabled ("thread": {"enabled": true} in a2a-wake.json): the proactive send is a thread message');
  if (fresh && o.thread !== undefined) throw new Refusal('--new-thread and --thread are exclusive');
  if (!fresh && (o.topic !== undefined || o['text-file'] !== undefined || o.text !== undefined)) throw new Refusal('--topic / --text / --text-file belong to --new-thread');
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
  if (ttl <= 0 || ttl > (fresh ? MAX_GENESIS_EXPIRY_MS : MAX_EXPIRY_MS)) throw new Refusal(`--expires must be greater than 0 and at most ${fresh ? '2h (a new-thread grant)' : '8h'}`);
  const label = o.label === undefined ? `peer-${peer.slice(0, 6)}` : String(o.label);
  const topic = fresh ? (o.topic === undefined ? label : String(o.topic)) : null; if (fresh) { const tp = genesisTopicProblem(topic); if (tp) throw new Refusal(`--topic: ${tp}`); }
  aclGate(project);
  return { self, peer, tid, caller, b, limits, ttl, label, topic };
}
function allow(project, o, now) {
  if (o['new-thread']) throw new Refusal('--new-thread runs the foreground publisher: use the asynchronous entry (runCliAsync)');
  const { self, peer, tid, caller, b, limits, ttl, label } = allowChecks(project, o, false);
  return withPolicyLock(project, () => {
    const grants = grantsNow(project);
    if (grants.some((g) => g.enabled && Date.parse(g.expiresAt) > now)) throw new Refusal('a live grant already exists: this version holds ONE route; revoke it (or let it expire) first');
    for (const g of grants) { const cp = configProblems(g); if (cp.length) throw new Refusal(`the Desktop project config of the previous grant still holds a send entry that would make a2a_send click-free: ${cp.join('; ')}. Remove it first (runbook step 8)`); }
    const grant = { grantId: randomBytes(8).toString('hex'), route: randomBytes(8).toString('hex'), label, enabled: true, self, bindingId: b ? b.id : null, peer, tid, caller, limits,
      expiresAt: new Date(now + ttl).toISOString(), createdAt: new Date(now).toISOString(), createdBy: `uid:${typeof process.getuid === 'function' ? process.getuid() : 'win'}:${userInfo().username}` };
    const next = [grant]; const problems = policyProblems({ v: 2, grants: next }); if (problems.length) throw new Refusal(`invalid grant: ${problems.join(', ')}`);
    audit(project, { ev: 'allow', grantId: grant.grantId, label, peer: short(peer), tid: short(tid) }); writeFile(project, next);
    const w = readWake(project); const out = [`proactive send ALLOWED: grant ${grant.grantId} (${label}), ROUTE ${grant.route}: peer ${short(peer)}, thread ${short(tid)}, caller thread ${caller.threadId.slice(0, 8)} (${caller.harness}), expires ${grant.expiresAt}`,
      `  limits: ${Object.entries(limits).map(([k, v]) => `${k}=${v}`).join(' ')}`, `  give the session ONLY the route id (it may omit it: this version has exactly one route)`];
    if (w?.codexDesktop?.stateDir) out.push('the PROMPT-MODE `_send` entry (runbook step 3a: `mcp-config --with-send`; later `--send-only --write` appends it) must exist, with every call prompting:', mcpSendBlock({ name: w.codexDesktop.mcpServerName || 'a2a', project, stateDir: w.codexDesktop.stateDir }));
    return out;
  });
}

const viewOf = (project, g, now) => { const b = budgetState(project, g, now); return { ...(g.genesis ? { genesis: { topic: g.genesis.topic, packet: short(g.genesis.packet), last: lastEvidence(project, g.grantId) } } : {}), grantId: g.grantId, route: g.route, label: g.label, status: grantStatus(g, now), peer: short(g.peer), thread: short(g.tid), callerThread: g.caller.threadId.slice(0, 8), harness: g.caller.harness, bindingId: g.bindingId, limits: b.limits, left: b.left, expiresAt: g.expiresAt, createdAt: g.createdAt, createdBy: g.createdBy,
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
      const f = policyFileOf(project); renameRetry(f, `${f}.corrupt-${now}`); fsyncDir(agentDir(project)); audit(project, { ev: 'revoke', reason: 'corrupt policy moved aside' }); return [`the unusable policy file was moved aside (${f}.corrupt-${now}): a2a_send stays refused`];
    }
    const targets = o.all ? r.policy.grants.filter((g) => g.enabled) : [pick(r.policy.grants, o)];
    for (const g of targets) audit(project, { ev: 'revoke', grantId: g.grantId });   // the line first: a revoke that cannot be recorded is not applied half way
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
function resolveIntent(project, o, now) {
  if (!o.yes) throw new Refusal('re-run with --yes');
  const id = String(o['send-id'] || ''); if (!/^[0-9a-f]{4,32}$/.test(id)) throw new Refusal('--send-id <id or unique prefix> is required (see status)');
  if (!o.dismiss && o.adopt === undefined) throw new Refusal('say what you found: --dismiss (no message exists, nothing was sent: it will never be sent) or --adopt <mid> (the message exists in the thread)');
  const hits = scanIntents(project).intents.filter((i) => i.sendId.startsWith(id) && i.state === 'materializing'); if (hits.length !== 1) throw new Refusal(hits.length ? `--send-id ${id} is ambiguous` : `no intent awaiting manual reconciliation matches ${id}`);
  const i = hits[0];
  return withIntentLock(project, i.sendId, () => {
    const cur = readIntent(project, i.sendId); if (!cur || cur.state !== 'materializing') throw new Refusal('the intent changed meanwhile');
    if (o.dismiss) {
      writeIntent(project, { ...cur, state: 'refused', reason: 'dismissed_by_operator', doneAt: new Date(now).toISOString() }); appendAudit(project, { ev: 'resolve', sendId: cur.sendId, grantId: cur.grantId, how: 'dismiss' });
      return [`intent ${cur.sendId.slice(0, 8)} dismissed: it will never be sent. Make sure no message for it exists (a2a-thread.sh pending); if one does, adopt it instead`];
    }
    const mid = String(o.adopt).toLowerCase(); if (!/^[0-9a-f]{64}$/.test(mid)) throw new Refusal('--adopt needs the full 64-hex message id');
    const { store, inbox } = openStores(project); let have = false; try { have = store.hasMessage(cur.tid, mid); } catch { have = false; }
    if (!have) throw new Refusal('that message is not in the thread store of this intent: nothing adopted');
    const oid = outboxIdFor(mid, cur.peer); let rec = null; try { rec = inbox.outboxGet(oid); } catch { throw new Refusal('the outbox record of that message is unreadable: nothing adopted'); }
    if (rec && !(rec.provenance && rec.provenance.proactive && rec.provenance.proactive.sendId === cur.sendId)) throw new Refusal('the outbox record of that message does not carry the provenance of this intent (it is not this intent\'s message): nothing adopted');
    writeIntent(project, { ...cur, state: 'materialized', mid, outboxIds: [outboxIdFor(mid, cur.peer)], adopted: 'operator', materializedAt: new Date(now).toISOString() }); appendAudit(project, { ev: 'resolve', sendId: cur.sendId, grantId: cur.grantId, how: 'adopt', mid: mid.slice(0, 16) });
    // a record the pump already held as `proactive_unreconciled` is re-armed to pending (STILL behind the publish check: a dead grant or an earlier unconfirmed attempt holds it again)
    let rearmed = false;
    if (rec && rec.state === 'held' && rec.lastError === 'proactive_unreconciled') {
      inbox.outboxUpdate(oid, (x) => { if (x.state === 'held' && x.lastError === 'proactive_unreconciled') { x.state = 'pending'; delete x.lastError; rearmed = true; } return x; });
      if (rearmed) { try { store.markRecipient(cur.tid, mid, cur.peer, 'pending'); } catch { /* the outbox record is authoritative */ } }
    }
    return [`intent ${cur.sendId.slice(0, 8)} adopted as message ${mid.slice(0, 8)}${rearmed ? ' (its held outbox record was re-armed)' : ''}: the pump delivers it if the grant is live (the publish-time check still applies; an earlier unconfirmed attempt holds it again)`];
  });
}
function status(project, o) {
  const sc = scanIntents(project); const r = readPolicyFile(project); const gid = o.grant !== undefined && r.kind === 'ok' ? pick(r.policy.grants, o).grantId : null;
  const all = sc.intents.filter((i) => (!o['send-id'] || i.sendId.startsWith(String(o['send-id']))) && (!gid || i.grantId === gid));
  const rows = all.map((i) => ({ sendId: i.sendId, grantId: i.grantId, at: i.at, textChars: String(i.text || '').length, mid: i.mid || null, ...deliveryStage(project, i) }));
  if (o.json) return [JSON.stringify({ intents: rows, unreadable: sc.unreadable })];
  const lines = rows.length ? rows.map((x) => `${x.sendId.slice(0, 12)}  grant ${x.grantId.slice(0, 8)}  ${x.at}  ${x.stage}${x.reason ? `(${x.reason})` : ''}  ${x.textChars} chars${x.mid ? `  mid ${x.mid.slice(0, 8)}` : ''}`) : ['no proactive sends'];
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
// ---- the one-shot NEW-THREAD grant: the foreground publisher (docs/a2a-proactive-send.md "Foreground publisher") ----
const helperOf = () => defaultHelper();   // the helper the whole thread runtime uses (A2A_THREAD_SIGNING_HELPER / TEAM_SPHERE_HELPER, else lib/sphere-helper.mjs)
// the helper builds the complete NIP-17 gift wrap (no network): -> { event_id, gift_wrap }
function wrapViaHelper(project) { return (json, peer) => { const r = spawnSync(process.execPath, [helperOf(), 'wrap-dm', peer, '--identity', join(agentDir(project), 'identity.json')], { input: json, encoding: 'utf-8', env: { ...process.env, NODE_PATH: `${join(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules')}:${process.env.NODE_PATH || ''}` } }); let j = null; try { j = JSON.parse(r.stdout); } catch { /* below */ } if (r.status !== 0 || !j || !j.gift_wrap) throw new Refusal('the gift wrap could not be built (wrap-dm failed): nothing was allowed', 4); return j; }; }
function readApprovedText(o) {
  let t; try { t = o['text-file'] !== undefined ? readFileSync(resolve(String(o['text-file'])), 'utf-8') : o.text === '-' ? readFileSync(0, 'utf-8') : null; } catch (e) { throw new Refusal(`cannot read the approved text (${e.code || e.message})`); }
  if (t === null) throw new Refusal('--text - (stdin) or --text-file <reviewed draft> is required: the owner approves the EXACT text now, the model sends exactly that');
  return t.replace(/\r?\n$/, '');
}
// `allow --new-thread`: validate, freeze the message (sign, wrap), write the DESCRIPTOR, serve the local channel, wait. -> { code, out, finished } | { code, err }
export async function allowNewThread(project, o, now = Date.now(), deps = {}) {
  if (!o.yes) throw new Refusal('allow changes what the model may send: re-run with --yes after reading the exact text and peer shown by --text');
  const { self, peer, caller, b, limits, ttl, label, topic } = allowChecks(project, o, true); const text = readApprovedText(o); const bad = textProblem(text, limits.maxChars); if (bad) throw new Refusal(`the approved text: ${bad}`);
  const hooksDir = join(project, '.claude', 'hooks'); const rt = deps.rt || await (await import('./a2a-thread-runtime.mjs')).openThreadRuntime({ project, hooksDir, helper: helperOf(), requireSigning: true });
  const pre = readPolicyFile(project); if (pre.kind === 'corrupt') throw new Refusal(`the policy file is unusable (${pre.problems.join(', ')}): fix it or \`revoke --all --yes\``, 4);
  const dead = new Set();   // enabled grants whose publisher is provably gone (a stale descriptor)
  for (const g of pre.kind === 'ok' ? pre.policy.grants : []) { if (!(g.enabled && Date.parse(g.expiresAt) > now)) continue; if (!g.genesis) throw new Refusal('a live grant already exists: this version holds ONE route; revoke it (or let it expire) first'); const rep = await callIpc(g.genesis.ipc, { op: 'status' }, 2000); if (rep.reason !== 'no_publisher') throw new Refusal('a live new-thread grant (with a running publisher) already exists: revoke it first'); dead.add(g.grantId); }
  const grantId = randomBytes(8).toString('hex'); const ipc = ipcPathFor(grantId);
  let prep; try { prep = await prepareGenesis({ rt, peer, topic, text, wrap: deps.wrap || wrapViaHelper(project), now: Date.now() }); } catch (e) { throw e instanceof Refusal ? e : new Refusal(`${e.message}: nothing was allowed`, e.code === 2 ? 2 : 4); }
  const { json, mid, tid, wrapJson, eventId } = prep;
  const grant = { grantId, route: randomBytes(8).toString('hex'), label, enabled: true, self, bindingId: b ? b.id : null, peer, tid: null, genesis: { topic, packet: eventId, textSha: sha(text), ipc }, caller, limits,
    expiresAt: new Date(now + ttl).toISOString(), createdAt: new Date(now).toISOString(), createdBy: `uid:${typeof process.getuid === 'function' ? process.getuid() : 'win'}:${userInfo().username}` };
  const problems = policyProblems({ v: 2, grants: [grant] }); if (problems.length) throw new Refusal(`invalid grant: ${problems.join(', ')}`);
  const pub = new GenesisPublisher({ project, hooksDir, grant, text, rt, json, mid, tid, wrapJson, eventId, fingerprint: grantFingerprint(grant), now: deps.nowFn || Date.now, helper: helperOf(), identityFile: join(agentDir(project), 'identity.json'), ...(deps.pub || {}) });
  await pub.ready();   // the 'prepared' evidence line is flushed BEFORE anyone can trigger
  const server = await (deps.serve || serveIpc)(ipc, (req) => pub.handle(req));
  try { await withPolicyLock(project, () => {   // SERIALISED: the live-grant, config and write steps are one critical section (two concurrent approvals cannot both win)
    const grants = grantsNow(project);
    if (grants.some((g) => g.enabled && Date.parse(g.expiresAt) > now && !dead.has(g.grantId))) throw new Refusal('a live grant already exists: this version holds ONE route; revoke it (or let it expire) first');
    for (const g of grants) { const cp = configProblems(g); if (cp.length) throw new Refusal(`the Desktop project config of the previous grant still holds a send entry that would make a2a_send click-free: ${cp.join('; ')}. Remove it first (runbook step 8)`); }
    const prev = grants.find((g) => g.workspace); if (prev) grant.workspace = prev.workspace;   // the recorded Desktop workspace keeps being checked
    audit(project, { ev: 'allow', grantId, label, peer: short(peer), newThread: true, packet: short(eventId) }); writeFile(project, [grant]); }); } catch (e) { await server.close(); pub.stop('descriptor_not_written'); throw e; }
  const finished = pub.done.then(async (st) => { await server.close(); try { await withPolicyLock(project, () => { const r = readPolicyFile(project); if (r.kind === 'ok' && findGrantOf(r.policy, grantId)) writeFile(project, r.policy.grants.map((g) => (g.grantId === grantId ? { ...g, enabled: false, revokedAt: new Date().toISOString() } : g))); }); } catch { /* the grant is dead with its publisher either way */ } return st; });
  const out = [`NEW-THREAD grant ${grantId} (${label}): ROUTE ${grant.route}, peer ${short(peer)}, topic "${topic}", caller thread ${caller.threadId.slice(0, 8)}, expires ${grant.expiresAt}`, `  APPROVED TEXT (${text.length} chars, sha256 ${sha(text).slice(0, 16)}):`, ...text.split('\n').map((l) => `    | ${l}`),
    '  this process now HOLDS the signed message and waits for the Desktop call; keep it running (a foreground terminal): if it dies the grant is dead (no restart, ask again). Ctrl-C = revoke.', '  tell the session ONLY the route and that text; the call must carry exactly that text'];
  return { code: 0, out, finished, publisher: pub, grant };
}
function findGrantOf(file, id) { return file.grants.find((g) => g.grantId === id); }
// `revoke` of a new-thread grant: the publisher retires its in-memory permission FIRST (a confirmed revoke), then the policy descriptor is disabled by the ordinary revoke. Publishers are found from the descriptor AND
// from the evidence files (the channel path derives from the grant id), so a missing or corrupt descriptor retires nothing less. Arguments are validated BEFORE any side effect; a publisher that cannot be retired
// (unreachable, timeout) or is already past the point of no return is reported loudly (exit 4). -> [problem descriptions]
async function retirePublishers(project, o) {
  const r = readPolicyFile(project); const policyIds = r.kind === 'ok' ? r.policy.grants.map((g) => g.grantId) : []; const ids = new Set(r.kind === 'ok' ? r.policy.grants.filter((g) => g.genesis).map((g) => g.grantId) : []);
  try { for (const n of readdirSync(proactiveDirOf(project))) { const m = /^g-([0-9a-f]{16})\.jsonl$/.exec(n); if (m) ids.add(m[1]); } } catch { /* no proactive directory: nothing ran here */ }
  let sel = [...ids];
  if (!o.all) { const p = String(o.grant).toLowerCase(); if (!/^[0-9a-f]{4,16}$/.test(p)) throw new Refusal('--grant needs 4 to 16 hex characters'); const hits = [...new Set([...policyIds, ...ids])].filter((x) => x.startsWith(p)); if (hits.length !== 1) throw new Refusal(hits.length ? `--grant ${p} is ambiguous` : `no such grant: ${o.grant}`); sel = sel.filter((x) => hits.includes(x)); }
  const late = [];
  for (const id of sel) { const rep = await callIpc(ipcPathFor(id), { op: 'revoke' }, 5000); if (rep.reason === 'no_publisher' || rep.ok) continue; late.push(rep.state ? `${id.slice(0, 8)} is already ${rep.state}: a message that may be on the wire cannot be recalled` : `the publisher of ${id.slice(0, 8)} could not be retired (${rep.reason}): it may still hold its permission`); }
  return late;
}
export async function runCliAsync(argv, opts = {}) {
  let o; try { o = parse(argv.slice(1)); } catch (e) { return { code: 2, err: e.message }; }
  const project = resolve(o.project || process.env.CLAUDE_PROJECT_DIR || process.cwd()); const now = opts.now || Date.now();
  try {
    if (argv[0] === 'allow' && o['new-thread']) return await allowNewThread(project, o, now, opts.deps || {});
    let late = []; if (argv[0] === 'revoke' && o.yes && (o.all || o.grant !== undefined)) late = await retirePublishers(project, o);
    const r = runCli(argv, { now }); if (late.length && r.code === 0) return { code: 4, out: r.out, err: late.join('; ') }; return r;
  } catch (e) { if (e instanceof Refusal) return { code: e.code, err: e.message }; throw e; }
}
const isMain = (() => { try { return realpathSync(process.argv[1] || '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  const r = await runCliAsync(process.argv.slice(2));
  if (r.out) console.log(r.out.join('\n')); if (r.err) console.error(`a2a-proactive: ${r.err}`);
  if (r.finished) {
    const stop = () => { r.publisher.handle({ op: 'revoke' }).catch(() => {}); }; process.on('SIGINT', stop); process.on('SIGTERM', stop);
    const st = await r.finished; console.log(`new-thread grant ended: ${st.state}${st.reason ? ` (${st.reason})` : ''}${st.state === 'UNKNOWN' ? ' - UNKNOWN: MAY HAVE BEEN SENT; it is never retried' : ''}`); await exitFlush(st.state === 'ACCEPTED' ? 0 : 4);
  } else await exitFlush(r.code);
}
