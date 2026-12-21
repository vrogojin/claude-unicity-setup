// a2a-proactive-store.mjs — the INTENT store, budget, audit log and health of the proactive send (docs/a2a-proactive-send.md). Grants and tool contract: lib/a2a-proactive.mjs.
//
//   intent  `<a2a root>/proactive/p-<sendId>.json`, create-once by the front end, advanced only by the worker under `pi-<sendId>`; sendId = sha256(grantId | caller thread | turn)[:32]: ONE send per turn PER GRANT
//   budget  rate / interval / unanswered limits counted over THIS GRANT's non-refused intents (never another grant's), under `Inbox.withLock('proactive-budget-<grantId>')`; an intent file that cannot be read is NOT absence:
//           admission is refused while the accounting is incomplete (one helper, `budgetState`, serves the front end, the CLI and the status views)
//   audit   `proactive/audit.jsonl`, append-only, one line per intent / refusal / hold / cancel / policy change; no message text (hash + length) unless the operator opted in for an unattended window
// Nothing here touches the network or the identity key. Intent writes go through the repository's directory-safety primitive (openSafeDir / stageFile), like every create-once publication.

import { openSync, writeSync, fsyncSync, closeSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, constants as FS } from 'node:fs';
import { join } from 'node:path';
import { Inbox, inboxRootFor, fsyncDir } from './a2a-inbox.mjs';
import { createOnceFileEx, stageFile } from './a2a-bridge-lib.mjs';
import { openSafeDir, O_NOFOLLOW } from './a2a-safe-dir.mjs';
import { ThreadStore } from './a2a-thread-store.mjs';
import { ledgerRecordFor, stateOutcome } from './a2a-thread-service.mjs';
import { outboxIdFor } from './a2a-thread.mjs';
import { renameRetry } from './a2a-platform.mjs';
import { sha, grantFingerprint, policyExists, readPolicyFile, grantStatus, unattendedState, effectiveLimits } from './a2a-proactive.mjs';

export const INTENT_STATES = Object.freeze(['intent', 'materializing', 'materialized', 'held', 'refused']);
export const proactiveDirOf = (project) => join(inboxRootFor(project), 'proactive');
export const intentFileOf = (project, sendId) => join(proactiveDirOf(project), `p-${sendId}.json`);
export const sendIdOf = ({ grantId, threadId, turnId }) => sha(`proactive|${grantId}|${threadId}|${turnId}`).slice(0, 32);

// ------------------------------------------------------------------ intents
const validIntent = (j, id) => !!j && typeof j === 'object' && j.sendId === id && INTENT_STATES.includes(j.state) && Number.isFinite(Date.parse(j.at)) && typeof j.grantId === 'string' && typeof j.peer === 'string' && typeof j.tid === 'string';
const parseCache = new Map();   // path -> { m, s, i, intent|null }: a file is re-parsed only when it changed (every rewrite is a rename: new inode)
// -> { intents, unreadable }: `unreadable` counts intent files that exist but cannot be read or are not valid intents (and an unlistable directory): the accounting is then INCOMPLETE.
export function scanIntents(project) {
  const dir = proactiveDirOf(project); let names;
  try { names = readdirSync(dir); } catch (e) { return e && e.code === 'ENOENT' ? { intents: [], unreadable: 0 } : { intents: [], unreadable: 1 }; }
  const intents = []; let unreadable = 0; const seen = new Set();
  for (const n of names) {
    const m = /^p-([0-9a-f]{32})\.json$/.exec(n); if (!m) continue; const p = join(dir, n); seen.add(p);
    let st; try { st = statSync(p); } catch { unreadable++; continue; }
    let c = parseCache.get(p);
    if (!c || c.m !== st.mtimeMs || c.s !== st.size || c.i !== st.ino) { let j = null; try { j = JSON.parse(readFileSync(p, 'utf-8')); } catch { j = null; } c = { m: st.mtimeMs, s: st.size, i: st.ino, intent: validIntent(j, m[1]) ? j : null }; parseCache.set(p, c); }
    if (c.intent) intents.push(c.intent); else unreadable++;
  }
  for (const p of parseCache.keys()) if (p.startsWith(dir) && !seen.has(p)) parseCache.delete(p);
  intents.sort((a, b) => String(a.at).localeCompare(String(b.at)) || a.sendId.localeCompare(b.sendId));
  return { intents, unreadable };
}
export const listIntents = (project) => scanIntents(project).intents;
export function readIntent(project, sendId) {
  if (!/^[0-9a-f]{32}$/.test(String(sendId))) return null;
  try { const j = JSON.parse(readFileSync(intentFileOf(project, sendId), 'utf-8')); return validIntent(j, sendId) ? j : null; } catch { return null; }
}
// Replace a file of `proactive/` atomically: staged through the verified staging directory, renamed inside a verified `proactive/` (never through a symlink). Intents and the genesis record go through it.
export function replaceStateFile(project, f, content) {
  const dir = proactiveDirOf(project); const tmp = stageFile(f, content);
  const h = openSafeDir(dir, { root: inboxRootFor(project) });
  try { renameRetry(tmp, f); } catch (e) { try { unlinkSync(tmp); } catch { /* staged copy already gone */ } throw e; } finally { h.close(); }
  fsyncDir(dir);
}
// Rewrite an intent. Only the WORKER (and the operator's `resolve`) calls this, under `withIntentLock`.
export const writeIntent = (project, intent) => replaceStateFile(project, intentFileOf(project, intent.sendId), JSON.stringify(intent));
// A revoke is remembered OUTSIDE the policy file: `proactive/revoked-<grantId>.json` (create-once, written by the operator CLI before the policy changes). Restoring the old policy file or flipping `enabled` back
// never revives a grantId that has a tombstone; only a NEW grant (fresh id) does.
export const revokedFileOf = (project, grantId) => join(proactiveDirOf(project), `revoked-${grantId}.json`);
// STRICT sync: any error is a failure (the lenient `fsyncDir` ignores EPERM / EINVAL). A directory is not syncable on win32 (it cannot be opened): skipped there, the file is.
let strictSync = (p, isDir) => { if (isDir && process.platform === 'win32') return; const fd = openSync(p, isDir || process.platform !== 'win32' ? FS.O_RDONLY : FS.O_RDWR); try { fsyncSync(fd); } finally { closeSync(fd); } };
export const _setStrictSyncForTest = (f) => { const old = strictSync; strictSync = f || old; return old; };
export function markRevoked(project, grantId, at) {   // THROWS unless the tombstone exists AND file and directory are durably synced (also for an existing one: a retry proves it)
  const dir = proactiveDirOf(project); mkdirSync(dir, { recursive: true, mode: 0o700 }); const f = revokedFileOf(project, grantId);
  const r = createOnceFileEx(f, JSON.stringify({ v: 1, grantId, revokedAt: at }));
  if (r.created && r.durable === false) throw Object.assign(new Error(r.warning || 'tombstone not durable'), { code: 'EDURABLE' });
  strictSync(f, false); strictSync(dir, true);
}
// every grant id the proactive store has ever seen (intents, genesis records, tombstones, audit): what `revoke --all` closes when the policy file cannot be read
export function knownGrantIds(project) {
  const ids = new Set(); try { for (const n of readdirSync(proactiveDirOf(project))) { const m = /^(?:genesis|revoked)-([0-9a-f]{16})\.json$/.exec(n); if (m) ids.add(m[1]); } } catch { /* no directory: nothing known there */ }
  for (const i of scanIntents(project).intents) ids.add(i.grantId); for (const e of readAudit(project)) if (typeof e.grantId === 'string' && /^[0-9a-f]{16}$/.test(e.grantId)) ids.add(e.grantId);
  return [...ids];
}
export const isRevoked = (project, grantId) => { try { statSync(revokedFileOf(project, grantId)); return true; } catch (e) { return !(e && e.code === 'ENOENT'); } };   // unreadable = revoked (fail closed)
export const withIntentLock = (project, sendId, fn) => new Inbox(inboxRootFor(project)).withLock(`pi-${sendId}`, fn);

// ------------------------------------------------------------------ audit (append-only)
// One JSON line per event, never message text (hash + length) unless `text` is passed (the unattended window's explicit opt-in). Throws when the line cannot be made durable.
export function appendAudit(project, rec) {
  const dir = proactiveDirOf(project); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const h = openSafeDir(dir, { root: inboxRootFor(project) });
  try {
    const fd = openSync(h.join('audit.jsonl'), FS.O_WRONLY | FS.O_APPEND | FS.O_CREAT | O_NOFOLLOW, 0o600);
    try { writeSync(fd, `${JSON.stringify({ t: new Date().toISOString(), ...rec })}\n`); fsyncSync(fd); } finally { closeSync(fd); }
  } finally { h.close(); }
}
// The audit line of an intent's state change or cancellation (hash + length only). Best effort: the state change it describes stands, and the doctor and `status` show it.
export const auditIntent = (project, ev, i, reason) => { try { appendAudit(project, { ev, sendId: i.sendId, grantId: i.grantId, peer: String(i.peer).slice(0, 8), tid: String(i.tid).slice(0, 8), textSha: String(i.textSha || '').slice(0, 16), textLen: String(i.text || '').length, ...(reason ? { reason } : {}) }); } catch { /* see above */ } };
export const auditFields = (grant, text, now = Date.now()) => ({ grantId: grant.grantId, peer: grant.peer.slice(0, 8), tid: String(grant.tid || 'new').slice(0, 8), mode: unattendedState(grant, now) === 'live' ? 'unattended' : 'prompt',
  ...(text !== undefined ? { textSha: sha(text).slice(0, 16), textLen: text.length, ...(grant.unattended && grant.unattended.logText === true && unattendedState(grant, now) === 'live' ? { text } : {}) } : {}) });
export function readAudit(project) {
  let s; try { s = readFileSync(join(proactiveDirOf(project), 'audit.jsonl'), 'utf-8'); } catch { return []; }
  return s.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return { ev: 'corrupt_line' }; } });
}

// ------------------------------------------------------------------ budget
// THE one budget computation (front end admission, CLI show, status), PER GRANT: -> { incomplete, mine, newest, used:{hour,day}, left:{hour,day}, limits }
export function budgetState(project, grant, t, scan = scanIntents(project)) {
  const limits = effectiveLimits(grant, t); const reset = Date.parse(grant.budgetResetAt || 0) || 0;
  const mine = scan.intents.filter((i) => i.grantId === grant.grantId && i.state !== 'refused');
  const n = (ms) => mine.filter((i) => Date.parse(i.at) > Math.max(t - ms, reset)).length;
  const used = { hour: n(3600000), day: n(86400000) };
  return { incomplete: scan.unreadable > 0, mine, newest: mine.length ? Date.parse(mine[mine.length - 1].at) : 0, reset, used, left: { hour: Math.max(0, limits.perHour - used.hour), day: Math.max(0, limits.perDay - used.day) }, limits };
}
// newest LOCAL delivery time (ms; 0 = none) of a message the peer sent in the policy's thread that this host actually delivered: the peer's own `ts` is a claim and never evidence
export function lastInboundMs(project, grant) {
  const a2a = inboxRootFor(project); const store = new ThreadStore(a2a); const inbox = new Inbox(a2a); const errors = []; let last = 0;
  const msgs = store.listMessages(grant.tid, errors); if (errors.length) throw new Error('thread store has unreadable records');
  for (const r of msgs) {
    if (r.msg.author !== grant.peer) continue;
    const rec = ledgerRecordFor(inbox, r.msg.mid, [grant.peer], grant.self); if (!rec || stateOutcome(rec) !== 'delivered') continue;
    const at = Date.parse((rec.stages && rec.stages.dispatched) || rec.receivedAt || ''); if (Number.isFinite(at) && at > last) last = at;
  }
  return last;
}
const refuse = (code, error) => ({ ok: false, code, error });
// Budget + idempotency + audit + create-once intent, ALL under one lock. `inboundMs` is injectable for tests.
// -> { ok: true, created, sendId, intent, left } | { ok: false, code, error }   (codes as the MCP server's: 2 refused, 4 duplicate, 5 busy)
export function submitIntent({ project, grant, caller, text, re = null, pin = null, now = Date.now, inboundMs = lastInboundMs }) {
  const sendId = sendIdOf({ grantId: grant.grantId, threadId: caller.threadId, turnId: caller.turnId }); const textSha = sha(text);
  const run = () => {
    const t = now(); const scan = scanIntents(project); const b = budgetState(project, grant, t, scan); const lim = b.limits;
    const denied = (code, error, ev = 'refused') => { try { appendAudit(project, { ev, reason: error.slice(0, 80), ...auditFields(grant, text, t) }); } catch { /* a refusal stays a refusal */ } return refuse(code, error); };
    if (b.incomplete) return denied(2, 'the proactive send accounting is incomplete (an intent record is unreadable): refused until the operator checks `a2a-proactive.sh status` and a2a-doctor');
    const existing = scan.intents.find((i) => i.sendId === sendId);
    if (existing && existing.grantHash !== grantFingerprint(grant)) return refuse(4, 'this turn already sent through a different grant');
    if (existing) return existing.textSha === textSha ? { ok: true, created: false, sendId, intent: existing, left: b.left } : refuse(4, 'one a2a_send per turn: this turn already sent a different message');
    if (b.used.hour >= lim.perHour) return denied(2, `rate limit: at most ${lim.perHour} proactive sends per hour; do not retry now, tell the operator if it matters`);
    if (b.used.day >= lim.perDay) return denied(2, `rate limit: at most ${lim.perDay} proactive sends per day; do not retry now, tell the operator if it matters`);
    if (lim.minIntervalSec > 0 && t - b.newest < lim.minIntervalSec * 1000 && b.newest > b.reset) return denied(2, `too soon: wait at least ${lim.minIntervalSec} seconds between proactive sends`);
    if (!grant.tid && scan.intents.some((i) => i.grantId === grant.grantId && i.genesis && i.state !== 'refused' && i.state !== 'held')) return denied(2, 'this new-thread route is one-shot: its thread is already being created; wait for it, then send normally (use a2a_send_status)');
    let inbound; try { inbound = grant.tid ? inboundMs(project, grant) : 0; } catch { return refuse(5, 'busy: the thread store could not be read; nothing was recorded; retry the same call in a few seconds'); }
    if (grant.tid && b.mine.filter((i) => Date.parse(i.at) > inbound).length >= lim.maxUnanswered) return denied(2, `wait for the peer to answer: ${lim.maxUnanswered} proactive message(s) are still unanswered`);
    mkdirSync(proactiveDirOf(project), { recursive: true, mode: 0o700 });
    const intent = { v: 2, sendId, grantId: grant.grantId, grantHash: grantFingerprint(grant), tid: grant.tid || '', ...(grant.tid ? {} : { genesis: { topic: grant.genesis.topic } }), peer: grant.peer, re, text, textSha, callerThread: caller.threadId, turnId: caller.turnId, harness: caller.harness, pin, at: new Date(t).toISOString(), state: 'intent' };
    try { appendAudit(project, { ev: 'intent', sendId, ...auditFields(grant, text, t) }); } catch { return refuse(5, 'busy: the audit log could not be written; nothing was recorded; retry the same call in a few seconds'); }   // audit BEFORE the intent: no send without its record
    const r = createOnceFileEx(intentFileOf(project, sendId), JSON.stringify(intent));
    if (!r.created) { const cur = readIntent(project, sendId); return cur && cur.textSha === textSha ? { ok: true, created: false, sendId, intent: cur, left: b.left } : refuse(4, 'one a2a_send per turn: this turn already sent a different message'); }
    return { ok: true, created: true, sendId, intent, left: { hour: Math.max(0, b.left.hour - 1), day: Math.max(0, b.left.day - 1) } };
  };
  return new Inbox(inboxRootFor(project)).withLock(`proactive-budget-${grant.grantId}`, run);
}

// ------------------------------------------------------------------ delivery stage, retention
// What happened to the message so far, from the intent + the outbound ledger (never text): { stage, reason? }. Delivery facts are NOT duplicated in the intent.
const LEDGER_ORDER = ['reply_received', 'processing', 'receipt_received', 'relay_accepted'];
export function deliveryStage(project, intent) {
  if (intent.state === 'intent') return { stage: 'queued_waiting_worker', ...(intent.heldReason ? { reason: intent.heldReason } : {}) };
  if (intent.state === 'held' || intent.state === 'refused') return { stage: intent.state, reason: intent.reason };
  if (intent.state === 'materializing') return { stage: 'materializing', ...(intent.heldReason ? { reason: intent.heldReason } : {}) };
  const ib = new Inbox(inboxRootFor(project)); const oid = outboxIdFor(intent.mid, intent.peer);
  let led = null; let ob = null; try { led = ib.outboundGet(oid); ob = ib.outboxGet(oid); } catch { /* unreadable: report what is known */ }
  const stages = (led && led.stages) || {}; const hit = LEDGER_ORDER.find((s) => stages[s]);
  if (hit) return { stage: hit };
  if (ob && ob.state === 'held') return { stage: 'held', reason: ob.lastError || 'held' };
  const ev = led && Array.isArray(led.events) ? led.events.filter((e) => e && e.stage === 'publish_failed').pop() : null;
  if (stages.publish_failed) return { stage: 'publish_failed', reason: (ev && ev.outcome) || 'unknown' };
  return { stage: stages.publish_attempted ? 'publish_attempted' : 'materialized' };
}
// Retention: the TEXT of a finished intent is redacted after `days` (like the thread store's content), the skeleton (ids, times, hashes) is kept for the budget windows and removed after twice that.
// Only intents that are FINISHED are touched: refused / held, or materialized AND already published (a ledger stage past `relay_accepted`); an intent whose message is not delivered keeps its
// association. The directory is opened through the safe-directory primitive: a symlinked or foreign `proactive/` is refused and nothing is read, rewritten or deleted through it.
export const PUBLISHED = new Set(['relay_accepted', 'receipt_received', 'processing', 'reply_received']);
const finished = (project, i) => i.state === 'refused' || i.state === 'held' || (i.state === 'materialized' && PUBLISHED.has(deliveryStage(project, i).stage));
export function retainIntents(project, { now = Date.now(), days = Number(process.env.A2A_RETENTION_DAYS ?? 30) } = {}) {
  if (!(days > 0)) return { redacted: 0, removed: 0 };
  const dir = proactiveDirOf(project); let h; try { h = openSafeDir(dir, { root: inboxRootFor(project) }); } catch (e) { if (e && e.code === 'ENOENT') return { redacted: 0, removed: 0 }; throw e; }
  h.close();   // the gate is the check; every write below goes through writeIntent (staged + verified) and every delete re-opens the directory
  let redacted = 0; let removed = 0;
  for (const i of listIntents(project)) {
    if (!finished(project, i)) continue; const age = now - Date.parse(i.at);
    if (age > 2 * days * 86400000 && i.text === '') {
      withIntentLock(project, i.sendId, () => { const d = openSafeDir(dir, { root: inboxRootFor(project) }); try { unlinkSync(d.join(`p-${i.sendId}.json`)); removed++; } catch { /* already gone */ } finally { d.close(); } });
    } else if (age > days * 86400000 && i.text !== '') withIntentLock(project, i.sendId, () => { const cur = readIntent(project, i.sendId); if (cur && finished(project, cur) && cur.text !== '') { writeIntent(project, { ...cur, text: '', redacted: true }); redacted++; } });
  }
  return { redacted, removed };
}

// ------------------------------------------------------------------ health (read-only; used by the doctor)
// -> { notes, degraded }
export function proactiveHealth(project, now = Date.now()) {
  const notes = []; const degraded = [];
  const sc = scanIntents(project);
  if (sc.unreadable) degraded.push({ code: 'proactive_intent_unreadable', detail: sc.unreadable, fix: 'a proactive intent record cannot be read: budget accounting is incomplete, so a2a_send is refused. Inspect `a2a-proactive.sh status` and the proactive/ directory under the a2a state; restore or remove the damaged record' });
  if (!policyExists(project)) return { notes, degraded };
  const r = readPolicyFile(project);
  if (r.kind !== 'ok') { degraded.push({ code: 'proactive_policy_invalid', detail: r.problems, fix: 'a2a-proactive.json is unusable, so a2a_send is refused (fail closed); re-run `a2a-proactive.sh allow` or `revoke --all --yes`' }); return { notes, degraded }; }
  const age = (i) => now - Date.parse(i.at); const tag = (g) => `${g.label}/${g.grantId.slice(0, 8)}`;
  for (const g of r.policy.grants) {
    const st = grantStatus(g, now);
    notes.push({ code: 'proactive_grant', detail: `${tag(g)} ${st}; peer ${g.peer.slice(0, 8)}, thread ${g.tid ? g.tid.slice(0, 8) : `to be created (${g.genesis ? 'one-shot' : '?'})`}, expires ${g.expiresAt}${g.unattended ? `; unattended ${unattendedState(g, now)} until ${g.unattended.expiresAt}` : ''}` });
    if (st === 'expired') degraded.push({ code: 'proactive_policy_expired', detail: tag(g), fix: `grant ${tag(g)} expired; a2a_send refuses its route. Renew with \`a2a-proactive.sh allow\` or revoke it` });
    if (st === 'unattended_expired') degraded.push({ code: 'proactive_unattended_expired', detail: tag(g), fix: `the unattended window of grant ${tag(g)} ended, so that grant is closed until \`a2a-proactive.sh unattended-off --grant ${g.grantId} --yes\`; put the entry back to prompt mode (runbook step 8)` });
  }
  const mine = (i) => `${i.sendId.slice(0, 8)}`;
  const waiting = sc.intents.filter((i) => i.state === 'intent' && age(i) > 300000);
  if (waiting.length) degraded.push({ code: 'proactive_intent_waiting', detail: waiting.map((i) => `${mine(i)}:${Math.round(age(i) / 1000)}s${i.heldReason ? `:${i.heldReason}` : ''}`), fix: 'a send intent has not been picked up for 5 minutes: the worker is not running, threads or signing are off, or a transient cause (guard, registry) persists. Nothing is lost or duplicated; start the worker' });
  const manual = sc.intents.filter((i) => i.state === 'materializing');
  if (manual.length) degraded.push({ code: 'proactive_intent_manual_reconcile', detail: manual.map((i) => `${mine(i)}:${i.heldReason || 'materializing'}`), fix: 'an intent was being turned into a message when its process died or createMessage failed: it is NEVER retried or resubmitted automatically, and a healed message of it is held by the pump. Look in the thread (`a2a-thread.sh show/pending`), then end it: `a2a-proactive.sh resolve --send-id <id> --dismiss --yes` (nothing was sent: it never will be, the held record stays held) or `--adopt <full mid> --yes` (the message exists: its held outbox record is re-armed to pending, still behind the publish check, and the pump delivers it if the grant is live)' });
  const held = sc.intents.filter((i) => i.state === 'held');
  if (held.length) degraded.push({ code: 'proactive_send_held', detail: held.map((i) => `${mine(i)}:${i.reason}`), fix: 'a proactive send was held (content guard, recipient, binding): review with `a2a-proactive.sh status`; a held intent is never retried, the model may send a new one' });
  return { notes, degraded };
}
