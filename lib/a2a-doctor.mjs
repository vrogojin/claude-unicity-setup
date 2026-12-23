#!/usr/bin/env node
// a2a-doctor.mjs — READ-ONLY health/status for the A2A wake pipeline. Never writes, never sends,
// never prints a message body, token or key. Exit: 0 healthy · 4 degraded · 3 not running.
//
//   node a2a-doctor.mjs --project <dir> [--json] [--messages N]
//
// Reports: relay/subscription health, last confirmed event, queue depth + oldest age, adapter
// readiness, worker liveness, and the last confirmed lifecycle stage per message id — each degraded
// condition comes with the concrete thing to do about it.

import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exitFlush } from './exit-flush.mjs';
import { execFileSync } from 'node:child_process';
import { hookBashArgs, hookSpawnEnv } from './a2a-hook-env.mjs';
import { Inbox, inboxRootFor, npubToHex } from './a2a-inbox.mjs';
import { stateDirFor, readHeartbeat, heartbeatStale } from './sphere-daemon.mjs';
import { loadWakeConfig } from './a2a-worker.mjs';
import { bridgeRoot } from './a2a-bridge-lib.mjs';
import { bindingDiagnosis } from './a2a-binding.mjs';
import { headlessHarnessNote } from './a2a-harnesses.mjs';
import { runDoctorChecks, doctorFindings } from './a2a-plugins.mjs';
import { proactiveHealth } from './a2a-proactive-store.mjs';
import { proactiveAclFinding } from './a2a-proactive-acl.mjs';

const a = process.argv.slice(2); const opt = {};
for (let i = 0; i < a.length; i++) { if (a[i].startsWith('--')) { const k = a[i].slice(2); if (k === 'json') opt[k] = true; else { opt[k] = a[i + 1]; i++; } } }
const project = resolve(opt.project || process.env.CLAUDE_PROJECT_DIR || process.cwd());
const nowS = Math.floor(Date.now() / 1000);
// round 26 (item 5): only a positive integer NUMBER is a pid (kill(0, 0) / kill(-1, 0) signal the caller's process group / every process: never "alive"); strings
// and objects are never coerced (an object's valueOf/toString could throw or lie)
const alive = (pid) => { if (!(typeof pid === 'number' && Number.isInteger(pid) && pid > 0)) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
// a finite NUMBER primitive, else null (status files are written by other processes: never coerce)
const fin = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const plain = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : null);
const ageS = (iso) => (iso ? Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000)) : null);
const degraded = []; const down = [];
const rep = { project, generatedAt: new Date().toISOString() };
// which framework release this clone is (package.json "version" is the single source; the git revision is best effort and read-only)
rep.version = (() => {
  try {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const release = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf-8')).version;
    let revision = ''; try { revision = execFileSync('git', ['-C', root, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).trim(); } catch {}
    return { release, revision };
  } catch { return null; }
})();

// ---- config ----
const lc = existsSync(resolve(project, '.claude/agent/a2a-wake.json')) ? loadWakeConfig(project) : null;
rep.config = lc ? { present: true, valid: lc.ok, enabled: lc.ok ? lc.cfg.enabled : null, harness: lc.ok ? lc.cfg.harness : null, session: lc.ok ? lc.cfg.session : null, errors: lc.errors } : { present: false };
if (!lc) degraded.push({ code: 'wake_not_configured', fix: 'create .claude/agent/a2a-wake.json (see docs/a2a-wake.md) — until then DMs follow the manual /process-agent-requests path' });
else if (!lc.ok) degraded.push({ code: 'wake_config_invalid', detail: lc.errors, fix: 'fix the listed a2a-wake.json errors' });
else if (!lc.cfg.enabled) degraded.push({ code: 'wake_disabled', fix: 'set "enabled": true to opt in (currently in manual-processing mode; queued work is preserved)' });

// ---- daemon / relay ----
// the heartbeat is written by the daemon: every field used below is type-checked (a malformed-but-valid JSON document never crashes the doctor)
const hb = (() => {
  const h = plain(readHeartbeat(project)); if (!h) return null;
  const b = (x) => (typeof x === 'boolean' ? x : null); const sstr = (x) => (typeof x === 'string' ? x.slice(0, 64) : null);
  return { ts: fin(h.ts), effectiveIntervalSecs: fin(h.effectiveIntervalSecs), live: b(h.live), watcher: b(h.watcher), lastEventAt: sstr(h.lastEventAt), lastPollAt: sstr(h.lastPollAt),
    lastPollOk: b(h.lastPollOk), lastPollComplete: b(h.lastPollComplete), putFailures: fin(h.putFailures) ?? 0, hookFailures: fin(h.hookFailures) ?? 0,
    hookFlags: Array.isArray(h.degraded) ? h.degraded.filter((x) => typeof x === 'string' && /^(hook_termination_unproven:[0-9a-f]{1,16}|hook_freeze_prolonged:[0-9a-f]{1,16}|hook_lock_no_evidence:[0-9a-f]{1,16}|hook_lock_unresolved:(?:[0-9a-f]{1,16}|dir)|sched_overflow)$/.test(x)).slice(0, 20) : [],
    lastPollRelays: Array.isArray(h.lastPollRelays) ? h.lastPollRelays.filter((r) => plain(r)).map((r) => ({ relay: typeof r.relay === 'string' ? r.relay.slice(0, 200) : null, eose: r.eose === true })) : null };
})();
const sd = stateDirFor(project);
let daemonPid = null; try { daemonPid = parseInt(readFileSync(`${sd}/sphere-daemon.pid`, 'utf-8'), 10); if (!Number.isInteger(daemonPid) || daemonPid <= 0) daemonPid = null; } catch {}
const daemonAlive = daemonPid ? alive(daemonPid) : false;
rep.daemon = { running: daemonAlive, pid: daemonAlive ? daemonPid : null, heartbeatAgeS: hb && hb.ts !== null ? nowS - hb.ts : null, live: hb?.live ?? null, watcher: hb?.watcher ?? null,
  lastEventAt: hb?.lastEventAt ?? null, lastPollAt: hb?.lastPollAt ?? null, lastPollOk: hb?.lastPollOk ?? null, lastPollComplete: hb?.lastPollComplete ?? null,
  relays: hb?.lastPollRelays ?? null, putFailures: hb?.putFailures ?? 0, hookFailures: hb?.hookFailures ?? 0 };
if (!daemonAlive) down.push({ code: 'daemon_not_running', fix: 'start the daemon: node lib/sphere-daemon.mjs start --project <dir> --live (or the systemd unit — docs/a2a-wake.md)' });
else {
  if (heartbeatStale(hb, nowS)) degraded.push({ code: 'daemon_heartbeat_stale', detail: `${rep.daemon.heartbeatAgeS}s`, fix: 'daemon is alive but wedged; restart it (messages are durable, nothing is lost)' });
  if (hb?.live && hb.watcher === false) degraded.push({ code: 'live_subscription_down', fix: 'live relay watcher is not connected; delivery falls back to the 60s poll. Check relay reachability; the daemon respawns it automatically' });
  if (hb?.lastPollOk === false) degraded.push({ code: 'poll_failing', fix: 'relay poll is failing — check network/relay URL in .claude/agent/config.json' });
  if (hb?.lastPollComplete === false) degraded.push({ code: 'relay_partial', detail: (hb.lastPollRelays || []).filter((r) => !r.eose).map((r) => r.relay), fix: 'at least one configured relay did not answer. The replay cursor is held for 5 polls; after that it advances to a bounded 2-hour lookback (only while some relay still answers), so a relay that stays dead for long will not backfill older traffic when it returns' });
  for (const f of hb?.hookFlags || []) {
    const [kind, id] = f.split(':');
    const file = `<spool>/locks/hook-${id}*.hooklock`;   // the hash prefix is the lock file's own name (the daemon's id -> file mapping)
    const verb = `node <clone>/lib/sphere-daemon.mjs hook-release --project . --id ${id} --yes`;
    if (kind === 'sched_overflow') degraded.push({ code: 'sched_overflow', fix: 'the intake queue was full: excess records stay received in the spool and are re-offered by the next replay; nothing is lost (a2a-wake.md "Hook pipeline")' });
    else if (kind === 'hook_termination_unproven') degraded.push({ code: 'hook_termination_unproven', detail: id, fix: `a timed-out or orphaned hook run could not be proven gone: ALL intake hooks are frozen (messages are still spooled, nothing is lost) until it is proven dead or released. Lock file ${file} names its execTag; kill the processes carrying --a2a-exec=<execTag> (the daemon notices within 60 s). Residual: an untagged survivor of that run (an exec'd helper, a forked subshell on Windows) cannot be found by its tag: stop it by hand. Only if you VERIFIED that no process of that run is alive: ${verb} (a2a-wake.md "Hook pipeline: operator steps")` });
    else if (kind === 'hook_lock_no_evidence') degraded.push({ code: 'hook_lock_no_evidence', detail: id, fix: `a hook lock holds NO evidence of its run (no pid, no group, no execution tag: a pre-upgrade or damaged lock): nothing can be observed, so nothing is proven and ALL intake hooks stay frozen. Lock file ${file}. If its run is not alive (check by hand: bash on-dm.sh / classify-inbound.sh / node a2a-inbox.mjs / agent-registry.sh of that time): ${verb} (a2a-wake.md "Hook pipeline: operator steps")` });
    else if (kind === 'hook_freeze_prolonged') degraded.push({ code: 'hook_freeze_prolonged', detail: id, fix: `the freeze has lasted 3x the hook timeout and nothing changed (it never lifts by itself): lock file ${file}. Find and stop the run (processes carrying its --a2a-exec=<execTag>, or untagged survivors of its process group), or, only after verifying that none is alive: ${verb}` });
    else degraded.push({ code: 'hook_lock_unresolved', detail: id, fix: id === 'dir' ? 'the hook-lock directory cannot be listed, read or trusted (unreadable, a symlink, not owned by this user, or group/world-writable): no hook starts and nothing is touched until it is a plain private directory again (check <spool>/locks); the daemon retries every minute' : `a hook lock found at startup cannot be resolved (its owner pid looks alive, possibly a REUSED pid, or the file is unreadable): no hook starts and nothing is killed. Lock file ${file}. If its run is not alive: ${verb}` });
  }
  if (hb?.putFailures > 0) degraded.push({ code: 'spool_write_failures', detail: hb.putFailures, fix: 'the durable spool could not be written (disk full / permissions on .claude/agent/a2a); the cursor is held, nothing is marked seen' });
}

// ---- spool / queue ----
let ib = null; try { ib = new Inbox(inboxRootFor(project)); } catch (e) { degraded.push({ code: 'spool_unreadable', detail: e.message, fix: 'check permissions of .claude/agent/a2a' }); }
// Slim records only: the doctor must never hold every message body in memory (an attacker-filled spool is hundreds of MB).
const msgs = []; let spoolBytes = 0;
// kind / skill of a message body for the classified_not_dispatched check (plain text -> kind '', skill ''); never keeps text
const envOf = (b) => { try { const o = JSON.parse(b); if (o && typeof o === 'object') { const sk = o.thread && typeof o.thread === 'object' && !Array.isArray(o.thread) ? (typeof o.thread.skill === 'string' ? o.thread.skill : '') : [o.skill, o.capability, o.skillId, o.method].find((v) => v != null && v !== false); const flat = (x, n) => Buffer.from(String(x).slice(0, n)).toString(); return { kind: flat(o.kind == null || o.kind === false ? '' : typeof o.kind === 'string' ? o.kind : JSON.stringify(o.kind), 128), skill: flat(sk == null ? '' : typeof sk === 'string' ? sk : (typeof sk === 'object' ? JSON.stringify(sk) : String(sk)), 256) }; } } catch {} return { kind: '', skill: '' }; };
if (ib) {
  ib.scan((m, bytes) => {
    spoolBytes += bytes;
    const last = (m.events || [])[(m.events || []).length - 1] || {};
    msgs.push({ id: m.id, priority: m.raw?.priority === true, env: m.state === 'classified' && !m.skeleton && typeof m.body === 'string' && m.body !== '' ? envOf(m.body) : null, synthetic: !!m.synthetic, skeleton: !!m.skeleton, from: m.from || '', type: m.type, state: m.state, receivedAt: m.receivedAt, stages: m.stages || {}, attempts: m.attempts, nextAttemptAt: m.nextAttemptAt,
      verdict: m.verdict ? { kind: m.verdict.kind, noReply: m.verdict.noReply, reason: typeof m.verdict.reason === 'string' ? m.verdict.reason.slice(0, 64) : undefined } : undefined,
      events: [{ stage: last.stage, reason: last.reason }], reason: [...(m.events || [])].reverse().find((e) => e.reason)?.reason });
  });
  msgs.sort((a, b) => String(a.receivedAt).localeCompare(String(b.receivedAt)) || a.id.localeCompare(b.id));
}
const byState = {}; for (const m of msgs) byState[m.state] = (byState[m.state] || 0) + 1;
const waiting = msgs.filter((m) => m.state === 'queued');
const oldest = waiting.length ? Math.max(...waiting.map((m) => ageS(m.stages.queued || m.receivedAt))) : 0;
rep.queue = { total: msgs.length, byState, depthQueued: waiting.length, oldestQueuedAgeS: oldest, lastReceivedAt: msgs.length ? msgs[msgs.length - 1].receivedAt : null };
const outbox = ib ? ib.outboxList() : []; const ob = {}; for (const o of outbox) ob[o.state] = (ob[o.state] || 0) + 1; rep.outbox = ob;
if ((byState.received || 0) > 0) degraded.push({ code: 'intake_hook_pending', detail: byState.received, fix: 'messages are durable but the legacy hook has not processed them; the daemon retries with backoff — check hook stderr in the daemon log' });
for (const [st, fix] of [['failed', 'inspect with a2a-inbox.mjs get <id> (the recorded reason says why). Wake item: a2a-worker.mjs requeue <id>. Intake hook failure (reason hook_failed:*): a2a-inbox.mjs rewind <id> received'], ['ambiguous', 'a crash left the outcome unprovable — review what the harness did, then requeue or dismiss'], ['needs_approval', 'the harness asked for approval (declined); approve the action in the harness out-of-band, then requeue'], ['review', 'sender not authorized / content-guard hold — decide via /list-agents + /authorize-agent']])
  if (byState[st]) degraded.push({ code: `messages_${st}`, detail: byState[st], fix });
// Contacts the pending cap held out of /list-agents (ledger review/pending_cap_full): list each sender (full pubkey, never a body) and the exact commands.
{
  const heldBy = new Map();
  for (const m of msgs) if (m.state === 'review' && !m.skeleton && (m.verdict?.reason || m.reason) === 'pending_cap_full' && /^[0-9a-f]{64}$/.test(m.from)) heldBy.set(m.from, (heldBy.get(m.from) || 0) + 1);
  if (heldBy.size) {
    const senders = [...heldBy].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([pubkey, count]) => ({ pubkey, count }));
    rep.pending_cap_held = { senders: heldBy.size, messages: [...heldBy.values()].reduce((x, y) => x + y, 0), top: senders };
    const shq = (x) => `'${String(x).replace(/'/g, `'\\''`)}'`;
    const rc = `CLAUDE_PROJECT_DIR=${shq(project)} bash ${shq(resolve(project, '.claude/hooks/agent-registry.sh'))}`;
    degraded.push({ code: 'pending_cap_held', detail: rep.pending_cap_held, fix: `the pending-contact list was full of fresh entries, so these senders are NOT in /list-agents. Run these from any shell (the registry command takes the project from CLAUDE_PROJECT_DIR, or from its own location). To accept one: ${rc} authorize <pubkey> <capabilities> --owner (authorize re-evaluates that sender's held messages itself; the same re-evaluation alone: ${rc} requeue-held <pubkey>). To list them: ${rc} held. Raise AR_MAX_PENDING or /deny-agent the flooders to free slots. The reserved slice reduces, but does not eliminate, the chance that a flood displaces a genuine new contact`  });
  }
}
// Unauthorized-sender quota (see Inbox.quotaDecision): senders past the cap are kept as body-less skeletons (stored) or, far past it, only a
// per-sender counter is bumped (no record). Only the LAST 7 DAYS count: retention deletes skeletons after 2x A2A_SPOOL_REDACT_DAYS.
{
  const qs = ib ? ib.quotaStats() : []; const RECENT = 7 * 86400;
  const skels = msgs.filter((m) => m.skeleton && ageS(m.receivedAt) <= RECENT);
  const aggQ = qs.filter((q) => q.aggregate && q.last && ageS(q.last) <= RECENT);
  const skel = skels.length; const agg = aggQ.reduce((x, q) => x + q.aggregate, 0);
  const bySender = new Map(); for (const m of skels) bySender.set(m.from.slice(0, 16), (bySender.get(m.from.slice(0, 16)) || 0) + 1);
  for (const q of aggQ) bySender.set(q.from, (bySender.get(q.from) || 0) + q.aggregate);
  const oldest = Math.max(0, ...skels.map((m) => ageS(m.receivedAt)), ...aggQ.map((q) => ageS(q.last)));
  rep.spool = { bytes: spoolBytes, records: msgs.length, quotaSenders: bySender.size, quotaSkeletons: skel, quotaAggregate: agg, quotaOldestAgeS: oldest };
  if (skel || agg) degraded.push({ code: 'spool_unauth_quota', detail: { senders: bySender.size, skeletons: skel, counted: agg, oldestAgeS: oldest, top: [...bySender].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([f, n]) => `${f}:${n}`) }, fix: 'unauthorized sender(s) exceeded A2A_UNAUTH_PER_SENDER (default 200) records in the last 7 days; the excess is stored as body-less skeletons (deleted by retention after 2x A2A_SPOOL_REDACT_DAYS) or only counted. Review /list-agents; /deny-agent the flooder. Raise the cap only if the traffic is legitimate. The owner, peers and authorized agents are exempt' });
  const warnMb = Number(process.env.A2A_SPOOL_WARN_MB ?? 200);
  if (spoolBytes > warnMb * 1048576) degraded.push({ code: 'spool_bytes', detail: `${Math.round(spoolBytes / 1048576)} MB`, fix: `the spool is larger than ${warnMb} MB; retention redacts old unauthorized/terminal records (A2A_SPOOL_REDACT_DAYS, default 7) hourly while the daemon runs. Check for a flooding sender (spool_unauth_quota) and that the daemon is running` });
}
if (ob.failed) degraded.push({ code: 'outbox_failed', detail: ob.failed, fix: 'replies could not be delivered after bounded retries; check relay, then re-arm the outbox record' });
const stuckCreating = outbox.filter((o) => o.state === 'creating' && Date.now() - Date.parse(o.createdAt || 0) > 300000).length;
if (stuckCreating) degraded.push({ code: 'outbox_creating_stuck', detail: stuckCreating, fix: 'a thread message was being created when its process died; the worker commits or aborts it on its next heal pass (restart the worker if this persists)' });
// Records held because the outbound content guard could not answer (outage while sif is required): re-armable, not a content verdict.
const guardHeld = outbox.filter((o) => o.state === 'held' && o.lastError === 'guard_unavailable').length;
const guardDeferred = outbox.filter((o) => o.state === 'pending' && (o.guardDeferrals || 0) > 0).length;
rep.guard_outage = { held: guardHeld, deferring: guardDeferred };
if (guardHeld) degraded.push({ code: 'outbox_guard_unavailable', detail: guardHeld, fix: 'outbound replies are held because the content guard (sif-guard) could not answer while sif is required; fix the guard (script missing / timing out / breaker open), then a2a-thread.sh resend re-screens and sends them' });
else if (guardDeferred) rep.guard_outage.note = 'records are being deferred while the guard is unavailable; they hold after maxGuardDeferrals';
if (ob.held) degraded.push({ code: 'outbox_held', detail: ob.held, fix: 'an outbound reply was held by the content guard; review it' });
// In-flight states with no live owner: a crash can strand a record at leased/dispatched/started/finished. The worker
// reconciles these on start, so an OLD one with nothing in flight means the worker is down or recovery is stuck.
const stranded = msgs.filter((m) => ['leased', 'dispatched', 'started', 'finished'].includes(m.state) && !(m.verdict?.noReply) && ageS(Object.values(m.stages).sort().pop()) > 180);
if (stranded.length) degraded.push({ code: 'inflight_stranded', detail: stranded.map((m) => `${m.id.slice(0, 10)}:${m.state}`), fix: 'records stuck mid-flight; start/restart the worker (it reconciles them against harness history and flags ambiguous ones)' });
if ((rep.daemon.hookFailures || 0) > 0) degraded.push({ code: 'intake_hook_failures_seen', detail: rep.daemon.hookFailures, fix: 'the legacy intake hook failed at least once since the daemon started (retried from the spool); check the daemon log for the hook stderr line' });
// Messages the thread gate could not admit because of an internal fault (retried with backoff, then held as `review`): not a peer problem.
const admitErr = msgs.filter((m) => { const e = m.events[m.events.length - 1] || {}; return (m.state === 'queued' && e.stage === 'defer:thread_admit_error') || (m.state === 'review' && e.reason === 'thread_admit_error'); });
if (admitErr.length) degraded.push({ code: 'thread_admit_errors', detail: admitErr.map((m) => `${m.id.slice(0, 10)}:${m.state}`), fix: 'the thread gate failed internally for these messages (corrupt thread store file, disk full, ...); they are held, never dispatched ungated. Check the worker log and .claude/agent/a2a/threads, then a2a-worker.mjs requeue <id>' });
// Thread-held records (`nextAttemptAt` in the future: waiting for a missing parent) are intentionally idle, not stalled.
const stalledQ = waiting.filter((m) => !(Number(m.nextAttemptAt) > Date.now()));
const oldestStalled = stalledQ.length ? Math.max(...stalledQ.map((m) => ageS(m.stages.queued || m.receivedAt))) : 0;
if (stalledQ.length && oldestStalled > 120 && lc?.ok && lc.cfg.enabled) degraded.push({ code: 'queue_stalled', detail: `oldest queued ${oldestStalled}s`, fix: 'messages are queued but not being processed — is the worker running and is the adapter ready?' });

// ---- threads (only when the feature is on; opens the stores read-only in spirit: no signing key, no sends) ----
{
  const { readThreadConfig, openThreadRuntime } = await import('./a2a-thread-runtime.mjs');
  const tcfg = readThreadConfig(project);
  if (tcfg.enabled && existsSync(resolve(inboxRootFor(project), 'threads'))) {
    try {
      const rt = await openThreadRuntime({ project, signing: false });
      rep.threads = rt.svc.stats();
      const ageOf = (p) => Math.max(0, Math.round((Date.now() - (p.since || Date.now())) / 1000));
      const pend = rt.store.pendingRecipients().filter((p) => ageOf(p) > 300);   // younger = normal in-flight / awaiting its first receipt
      const oldestPend = pend.length ? Math.max(...pend.map(ageOf)) : 0;
      rep.threads.oldestPendingAgeS = oldestPend;
      if (pend.length) degraded.push({ code: 'thread_pending_recipients', detail: { count: pend.length, oldestAgeS: oldestPend }, fix: 'some thread messages are not yet acknowledged by every recipient; the worker retries them. To retry now: a2a-thread.sh pending, then a2a-thread.sh resend' });
      if (rep.threads.lostPlaceholders > 0) degraded.push({ code: 'thread_lost_placeholders', detail: rep.threads.lostPlaceholders, fix: 'messages cited by a thread were never recovered (declared lost, delivered flagged). Inspect: a2a-thread.sh gaps; they are re-requested on demand and a late arrival is accepted' });
      if (rep.threads.restrictedThreads > 0) degraded.push({ code: 'thread_restricted', detail: rep.threads.restrictedThreads, fix: 'a thread has a participant that is not an authorized peer; we never send to it. Authorize the peer (/authorize-agent <name> chat) or ignore the thread' });
      if (rep.threads.ignoredPeers > 0) degraded.push({ code: 'thread_ignored_peers', detail: rep.threads.ignoredPeers, fix: 'a peer sent repeated invalid thread data and is temporarily ignored (1 h); check a2a-thread.sh verify <tid> and the sender' });
      rt.close();
    } catch (e) { degraded.push({ code: 'thread_stats_unavailable', detail: e.message.slice(0, 120), fix: 'check .claude/agent/a2a/threads and the thread config' }); }
  }
}

// ---- worker ----
// round 26 (item 5): worker-status.json is written by another process: it is reduced to type-checked primitives first (pid: positive integer, ts: finite number;
// a string number, an object with throwing valueOf/toString, ... is treated as missing); a document that still cannot be judged is reported as
// `status unreadable (malformed)`, never thrown.
const notes = [headlessHarnessNote(lc)].filter(Boolean);
let ws = null; let workerAlive = false;
// round 27 (item 3): a MISSING status file (ENOENT) is "no worker status"; a file that cannot be read, is not JSON, is not a JSON object, or lacks a valid pid
// (positive integer) / ts (finite number) is MALFORMED: reported as a `status unreadable (malformed)` note AND a degraded `worker_status_malformed` line, never silently
// turned into "not running".
const malformedStatus = (file, why) => { notes.push({ code: 'status_unreadable', detail: `${file}: status unreadable (malformed): ${String(why).slice(0, 100)}` }); degraded.push({ code: 'worker_status_malformed', detail: String(why).slice(0, 100), fix: `${file} exists but cannot be judged; the worker rewrites it every few seconds while it runs - if this persists, check what else writes it, remove it and restart the worker` }); };
try {
  let raw = null; let text = null;
  try { text = readFileSync(resolve(inboxRootFor(project), 'worker-status.json'), 'utf-8'); } catch (e) { if (!e || e.code !== 'ENOENT') malformedStatus('worker-status.json', `read failed: ${(e && e.code) || 'error'}`); }
  if (text !== null) {
    let j; let ok = true; try { j = JSON.parse(text); } catch (e) { ok = false; malformedStatus('worker-status.json', `invalid JSON: ${e && e.message}`); }
    if (ok) {
      raw = plain(j);
      if (!raw) malformedStatus('worker-status.json', `not a JSON object (${Array.isArray(j) ? 'array' : j === null ? 'null' : typeof j})`);
      else {
        const bad = [];
        if (!(typeof raw.pid === 'number' && Number.isInteger(raw.pid) && raw.pid > 0)) bad.push('pid is not a positive integer');
        if (fin(raw.ts) === null) bad.push('ts is not a finite number');
        if (bad.length) malformedStatus('worker-status.json', `invalid required field(s): ${bad.join(', ')}`);
      }
    }
  }
  if (raw) {
    const ad = plain(raw.adapter);
    ws = { pid: typeof raw.pid === 'number' && Number.isInteger(raw.pid) && raw.pid > 0 ? raw.pid : null, ts: fin(raw.ts), harness: typeof raw.harness === 'string' ? raw.harness : null, session: typeof raw.session === 'string' ? raw.session : null,
      inFlight: typeof raw.inFlight === 'string' ? raw.inFlight : null, degraded: Array.isArray(raw.degraded) ? raw.degraded : null, debris: plain(raw.debris),
      adapter: ad ? Object.fromEntries(Object.entries(ad).filter(([, v]) => typeof v === 'boolean' || typeof v === 'string' || fin(v) !== null).map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, 300) : v])) : null };
    workerAlive = alive(ws.pid) && ws.ts !== null && nowS - ws.ts < 30;
  }
} catch (e) { ws = null; workerAlive = false; notes.push({ code: 'status_unreadable', detail: `worker-status.json: status unreadable (malformed): ${String(e && e.message).slice(0, 100)}` }); }
rep.worker = ws ? { running: workerAlive, pid: ws.pid, harness: ws.harness, session: ws.session, inFlight: ws.inFlight ? ws.inFlight.slice(0, 10) : null, statusAgeS: ws.ts !== null ? nowS - ws.ts : null, adapter: ws.adapter, degraded: ws.degraded } : { running: false };
// round 30: a corrupt / unreadable binding.json holds all delivery and sending for this profile: name the file and the cause
{ const bd = bindingDiagnosis(project); if (bd) degraded.push({ code: 'binding_corrupt', detail: `${bd.path.startsWith(project + '/') ? bd.path.slice(project.length + 1) : bd.path}: ${bd.cause}`, fix: 'repair or remove binding.json; if it is a dotfile-managed symlink make sure its target exists and is readable (a2a-identity.mjs status shows the profile)' }); }
if (lc?.ok && lc.cfg.enabled) {
  if (!workerAlive) down.push({ code: 'worker_not_running', fix: 'start the worker: node lib/a2a-worker.mjs run --project <dir> (or the systemd unit). Queued work is durable and will be processed on start' });
  else if (ws.adapter && ws.adapter.ok === false) degraded.push({ code: 'adapter_not_ready', detail: ws.adapter.reason, fix: 'the harness binary/version/workspace is not usable — see detail' });
  else if (ws.adapter && ws.adapter.versionMatch === false) degraded.push({ code: 'harness_version_untested', detail: `${ws.adapter.version} (tested ${ws.adapter.tested})`, fix: 'protocol shapes were verified on the tested version only; re-run the live acceptance test after upgrading' });
}
// ---- debris / unsafe directories / lock leftovers (round 23, item 9; round 25, items 8-9): bridge-managed workers discard stderr, so the worker records these in
// worker-status.json and the bridge in bridge-status.json. The files are written by other processes: every field is type-checked before use (a malformed-but-valid
// JSON document never crashes the doctor). Totals only grow until a restart, so only RECENT events (latest occurrence within A2A_DOCTOR_RECENT_MIN minutes,
// default 60) raise an alarm; a status file of a dead process is reported as a `stale status` note, never as an alarm. Old-format documents (no timestamps) fall
// back to the counts.
const RECENT_MS = (Number(process.env.A2A_DOCTOR_RECENT_MIN) > 0 ? Number(process.env.A2A_DOCTOR_RECENT_MIN) : 60) * 60000;
const num = (x) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : 0);
const strs = (x, n = 10) => (Array.isArray(x) ? x.filter((v) => typeof v === 'string').map((v) => v.slice(0, 300)).slice(-n) : []);
const objs = (x) => (Array.isArray(x) ? x.filter((v) => v && typeof v === 'object' && !Array.isArray(v)) : []);
const tsOf = (v) => { const t = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : null; };
// -> [{ what, at(ms|null) }] from the three event shapes: debris.recent {what,at} / unsafeDirs.recent {dir,reason,at} / lockLeftovers {path,code,at}
function eventsOf(src) {
  const out = [];
  if (!src || typeof src !== 'object') return out;
  for (const e of objs(src.recent)) if (typeof e.what === 'string') out.push({ what: e.what.slice(0, 300), at: tsOf(e.at) });
  const ud = src.unsafeDirs && typeof src.unsafeDirs === 'object' ? src.unsafeDirs : null;
  if (ud) for (const e of objs(ud.recent)) if (typeof e.dir === 'string' && typeof e.reason === 'string') out.push({ what: `${e.dir.slice(0, 200)}:${e.reason.slice(0, 100)}`, at: tsOf(e.at) });
  for (const e of objs(src.lockLeftovers)) if (typeof e.path === 'string' && typeof e.code === 'string') out.push({ what: `lock ${e.path.slice(0, 200)}:${e.code.slice(0, 60)}`, at: tsOf(e.at) });
  return out;
}
// -> null (nothing to flag) | detail
function recentDetail(evs, legacyCount, legacyReasons) {
  const stamped = evs.filter((e) => e.at !== null);
  if (stamped.length) {
    const rec = stamped.filter((e) => Date.now() - e.at <= RECENT_MS).sort((a, b) => a.at - b.at);
    if (!rec.length) return null;
    return { recentEvents: rec.length, windowMin: RECENT_MS / 60000, latestAt: new Date(rec[rec.length - 1].at).toISOString(), reasons: [...new Set(rec.map((e) => e.what))].slice(-5) };
  }
  if (!legacyCount) return null;   // old-format status (no timestamps): the counts are all there is
  return { count: legacyCount, reasons: [...new Set([...legacyReasons, ...evs.map((e) => e.what)])].slice(-5), note: 'no event timestamps (older worker/bridge): cumulative since its start' };
}
// round 27 (item 6a): a lock path that is a directory owned by ANOTHER uid blocks that lock until its owner releases it or the operator removes it (it is never read,
// renamed or removed). Reported (recently, i.e. still blocking) for longer than A2A_DOCTOR_FOREIGN_LOCK_MIN minutes (default 10) since its first report -> degraded.
const FOREIGN_MS = (Number(process.env.A2A_DOCTOR_FOREIGN_LOCK_MIN) > 0 ? Number(process.env.A2A_DOCTOR_FOREIGN_LOCK_MIN) : 10) * 60000;
let foreignFlagged = false;
function foreignLockCheck(who, list) {
  const hits = objs(list).filter((e) => e.code === 'foreign_owner' && typeof e.path === 'string').map((e) => ({ path: e.path.slice(0, 200), uid: Number.isInteger(e.uid) ? e.uid : null, first: tsOf(e.firstAt) ?? tsOf(e.at), at: tsOf(e.at) }))
    .filter((e) => e.at !== null && e.first !== null && Date.now() - e.at <= RECENT_MS && e.at - e.first >= FOREIGN_MS);
  if (!hits.length) return;
  const detail = { reporter: who, minutes: Math.floor(FOREIGN_MS / 60000), locks: hits.slice(-5).map((e) => `${e.path}${e.uid !== null ? ` (uid ${e.uid})` : ''} since ${new Date(e.first).toISOString()}`) };
  if (foreignFlagged) { const d = degraded.find((x) => x.code === 'lock_foreign_owner'); if (d) d.detail.locks.push(...detail.locks.slice(0, 5)); return; }
  foreignFlagged = true;
  degraded.push({ code: 'lock_foreign_owner', detail, fix: 'a lock directory owned by ANOTHER uid has been blocking this lock (its holder was not inspected: it may be a live process of that user or a crashed one). Check whether a process of that uid still uses this project; if not, the operator must remove the directory (rmdir/rm -r as that user or root) - the worker and the bridge never touch it' });
}
try {
  const dbg = ws ? ws.debris : null;
  if (dbg && !workerAlive) notes.push({ code: 'stale_status', detail: `worker-status.json is ${ws.ts !== null ? `${nowS - ws.ts}s old` : 'undated'} and its worker (pid ${ws.pid ?? '?'}) is not running: its debris/lock diagnostics are ignored` });
  else if (dbg) {
    const ud = dbg.unsafeDirs && typeof dbg.unsafeDirs === 'object' ? dbg.unsafeDirs : {};
    const legacyCount = num(dbg.refusedDirs) + num(dbg.refusedEntries) + num(dbg.stuck) + strs(dbg.migratorRefused).length + num(ud.count) + objs(dbg.lockLeftovers).length;
    const detail = recentDetail(eventsOf(dbg), legacyCount, [...strs(dbg.lastRefusedDirs), ...strs(dbg.migratorRefused)]);
    foreignLockCheck('worker', dbg.lockLeftovers);
    if (detail) degraded.push({ code: 'debris_refused', detail: { ...detail, sinceStart: { refusedDirs: num(dbg.refusedDirs), refusedEntries: num(dbg.refusedEntries), stuck: num(dbg.stuck), unsafeDirRefusals: num(ud.count), lockLeftovers: objs(dbg.lockLeftovers).length } }, fix: 'the worker refused to touch a directory under .claude/agent/a2a (a symlink, foreign owner, group/world-writable mode, or changed while in use), found sub-directories / undeletable files in a debris directory, or found a planted entry at a lock path. Inspect the listed paths, remove planted symlinks/directories by hand (nothing was followed or deleted there), then restart the worker. Only events of the last ' + (RECENT_MS / 60000) + ' minutes are flagged' });
  }
} catch (e) { notes.push({ code: 'status_unreadable', detail: `worker-status.json debris: status unreadable (malformed): ${String(e && e.message).slice(0, 100)}` }); }
// ---- bridge prune / unsafe dirs / lock leftovers (host-wide bridge status, when a bridge runs) ----
try {
  let bs = null; try { bs = JSON.parse(readFileSync(resolve(bridgeRoot(), 'bridge-status.json'), 'utf-8')); } catch { bs = null; /* no bridge on this host */ }
  if (bs && typeof bs === 'object' && !Array.isArray(bs)) {
    const bts = fin(bs.ts); const bpid = typeof bs.pid === 'number' && Number.isInteger(bs.pid) && bs.pid > 0 ? bs.pid : null;
    const bAlive = alive(bpid) && bts !== null && nowS - bts < 60;
    if (!bAlive) { if (bs.prune || bs.unsafeDirs || bs.lockLeftovers) notes.push({ code: 'stale_status', detail: `bridge-status.json is ${bts !== null ? `${nowS - bts}s old` : 'undated'} and its bridge (pid ${bpid ?? '?'}) is not running: its prune/unsafe-directory diagnostics are ignored` }); }
    else {
      const pr = bs.prune && typeof bs.prune === 'object' ? bs.prune : null;
      foreignLockCheck('bridge', bs.lockLeftovers);
      if (pr && strs(pr.unavailableLong, 5).length) degraded.push({ code: 'bridge_prune_project_unavailable', detail: { at: typeof pr.at === 'string' ? pr.at : null, sample: strs(pr.unavailableLong, 5) }, fix: 'delivery records are kept because their project has not been present for 7 days or more (msgId:code:days). Code ENOENT (project directory gone) or A2A_ENOENT (its .claude/agent/a2a is gone): if the project is retired, list the records with `a2a-bridge.sh prune-gone` and delete them with `a2a-bridge.sh prune-gone --yes`; any other code (permission denied / I/O error / dangling symlink): fix the access problem. Nothing is ever dropped automatically for an absent or unavailable project' });
      if (pr && (num(pr.persistErrors) || num(pr.abandoned))) degraded.push({ code: 'bridge_prune_errors', detail: { at: typeof pr.at === 'string' ? pr.at : null, persistErrors: num(pr.persistErrors), abandoned: num(pr.abandoned), sample: strs(pr.sample, 5) }, fix: 'the bridge could not persist delivery prune state (disk full / I/O errors) or abandoned leftovers (see bridge.log); check free space and permissions of the bridge directory and of session-answers/session-prompts' });
      if (pr && num(pr.failed) > 0) { const cnt = new Map(); for (const x of strs(pr.failedSample, 10)) { const lab = String(x).split(':').slice(1).join(':') || String(x); cnt.set(lab, (cnt.get(lab) || 0) + 1); } const lines = [...cnt].map(([l, c]) => `${l} x${c}`); degraded.push({ code: 'bridge_prune_failed', detail: { at: typeof pr.at === 'string' ? pr.at : null, failed: num(pr.failed), labels: lines }, fix: `bridge_prune_failed: ${lines.join(', ') || 'unknown'}${num(pr.failed) > lines.length ? ` (${num(pr.failed)} failed in the last pass)` : ''} - delivery records the bridge could not remove (kept, retried); bridge_lock_dir_missing = the bridge's own state/locks directory is gone (restart the bridge / restore the directory); other labels: see bridge.log` }); }
      const ud = bs.unsafeDirs && typeof bs.unsafeDirs === 'object' ? bs.unsafeDirs : {};
      const detail = recentDetail(eventsOf({ unsafeDirs: ud, lockLeftovers: bs.lockLeftovers }), num(ud.count) + objs(bs.lockLeftovers).length, []);
      if (detail) degraded.push({ code: 'bridge_unsafe_dirs', detail: { ...detail, sinceStart: num(ud.count) }, fix: 'the bridge refused a directory (symlink / foreign owner / unsafe mode) or found a planted entry at a lock path; inspect the listed paths and remove what was planted (a symlink at the bridge directory itself is fine: it is resolved once at startup)' });
    }
  }
} catch (e) { notes.push({ code: 'status_unreadable', detail: `bridge-status.json: status unreadable (malformed): ${String(e && e.message).slice(0, 100)}` }); }
rep.notes = notes;

// ---- harness plugins (lib/a2a-plugins.mjs): per-harness read-only findings (the interactive Codex thread and the experimental Codex Desktop thread live in lib/a2a-plugin-codex.mjs) ----
runDoctorChecks({ project, lc, rep, notes, degraded, ageS });

// ---- operator-allowed proactive send (a2a-proactive.sh; docs/a2a-proactive-send.md): policy, waiting and held intents ----
{ const ph = proactiveHealth(project); notes.push(...ph.notes); degraded.push(...ph.degraded, ...doctorFindings(project)); const af = proactiveAclFinding(project); if (af) degraded.push(af); }

// A peer DM that SHOULD have woken the session (plain a2a.message or consult.request from an authorized peer that passes every wake
// gate: required capability, peer allowlist) but stays `classified` with no dispatch attempt is never answered (issue #140). `classified` is a
// legitimate final state for owner DMs, legacy work items, team events and record-only verbs, so those are NOT counted. Only while wake is
// enabled; warns after CLASSIFIED_STUCK_MIN (default 10) minutes.
const CLASSIFIED_STUCK_MIN = Number.isFinite(Number(process.env.A2A_DOCTOR_CLASSIFIED_STUCK_MIN)) && Number(process.env.A2A_DOCTOR_CLASSIFIED_STUCK_MIN) > 0 ? Number(process.env.A2A_DOCTOR_CLASSIFIED_STUCK_MIN) : 10;
if (lc?.ok && lc.cfg.enabled) {
  // authorization is asked of the registry itself (status --strict / get: the canonical, case-insensitive lookup the classifier uses), once per sender
  const hookRegistry = resolve(project, '.claude/hooks/agent-registry.sh'); const capsCache = new Map();
  const capsOf = (from) => {
    if (capsCache.has(from)) return capsCache.get(from);
    let caps = null;
    try {
      const run = (...a) => execFileSync('bash', hookBashArgs(hookRegistry, a), { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000, env: hookSpawnEnv(process.env, { CLAUDE_PROJECT_DIR: project }) }).trim();
      if (run('status', '--strict', from) === 'authorized') { const e = JSON.parse(run('get', from)); caps = Array.isArray(e.capabilities) ? e.capabilities : null; }
    } catch {}
    capsCache.set(from, caps); return caps;
  };
  let rawPeers; try { rawPeers = JSON.parse(readFileSync(resolve(project, '.claude/agent/a2a-wake.json'), 'utf-8')).peers; } catch { rawPeers = 'unreadable'; }
  const peersOk = rawPeers === undefined || (Array.isArray(rawPeers) && rawPeers.every((k) => typeof k === 'string' && /^[0-9a-f]{64}$/.test(k)));   // a malformed peers value is never "unrestricted" for the consult wake
  const peersBlockAll = rawPeers != null && rawPeers !== false && rawPeers !== 0 && !Array.isArray(rawPeers);   // the classifier blocks every sender on a non-list value
  const peers = Array.isArray(rawPeers) ? rawPeers : [];   // plain DMs: the classifier filters on whatever list is there (a malformed one only ever blocks); consult additionally needs peersOk
  let owner = ''; try { const o = String(JSON.parse(readFileSync(resolve(project, '.claude/agent/config.json'), 'utf-8')).owner_npub || '').trim().toLowerCase(); owner = /^[0-9a-f]{64}$/.test(o) ? o : npubToHex(o) || ''; } catch {}   // npub or hex -> hex (senders are hex)
  let self = ''; try { let k = String(JSON.parse(readFileSync(resolve(project, '.claude/agent/identity.json'), 'utf-8')).public_key || '').toLowerCase(); if (k.length === 66) k = k.slice(2); self = /^[0-9a-f]{64}$/.test(k) ? k : ''; } catch {}   // our own key (self-probes are classified `self`)
  const DESTRUCTIVE = ['rebuild-reload-service', 'review-merge-pr'];   // owner-confirmation caps: never woken headlessly
  // The same shape classify-inbound.sh wakes: an authorized (non-owner) peer on the allowlist; plain a2a.message needs the requested skill (default chat)
  // and it must not be destructive; consult.request needs consult AND chat (any extra skill is ignored, like the classifier does).
  const shouldWake = (m) => {
    if (!m.env || m.priority || (self && m.from.toLowerCase() === self) || (owner && m.from.toLowerCase() === owner)) return false;   // redacted/empty bodies, owner DMs and priority-flagged DMs are never "should have woken"
    if (peersBlockAll || (peers.length && !peers.includes(m.from))) return false;
    const k = m.env.kind || '';
    if (k !== '' && k !== 'a2a.message' && k !== 'consult.request') return false;
    const caps = capsOf(m.from); if (!caps) return false;
    if (k === 'consult.request') return peersOk && caps.includes('chat') && caps.includes('consult');
    if (k !== '' && k !== 'a2a.message') return false;
    const need = m.env.skill || 'chat';
    return !DESTRUCTIVE.includes(need) && caps.includes(need);
  };
  const stuck = msgs.filter((m) => m.state === 'classified' && !m.synthetic && !m.skeleton && m.type === 'dm' && m.from && !(m.attempts?.dispatch > 0) && ageS(m.stages.classified || m.receivedAt) > CLASSIFIED_STUCK_MIN * 60 && shouldWake(m));
  if (stuck.length) degraded.push({ code: 'classified_not_dispatched', detail: { count: stuck.length, oldestAgeS: stuck.reduce((mx, m) => Math.max(mx, ageS(m.stages.classified || m.receivedAt)), 0), ids: stuck.slice(0, 5).map((m) => m.id.slice(0, 10)) }, fix: `message(s) from an authorized peer that passes the wake gates were classified more than ${CLASSIFIED_STUCK_MIN} minutes ago but never dispatched to a worker/session (no wake, no answer). Read them with: bash .claude/hooks/a2a.sh check; check that a worker or a bridge-registered session is running for this project (a2a-doctor worker line) and, for a message that arrived while wake was off or the spool record was missing, handle it manually or re-send` });
}

// ---- per-message last confirmed stage ----
const N = Math.max(0, parseInt(opt.messages || '20', 10) || 0);
rep.messages = msgs.slice(-N).map((m) => ({ id: m.id.slice(0, 16), from: m.from.slice(0, 10), kind: m.verdict?.kind || m.type, state: m.state, lastStageAt: Object.entries(m.stages).sort((x, y) => x[1].localeCompare(y[1])).pop()?.[1] || null, stages: Object.keys(m.stages), attempts: m.attempts, reason: m.reason || undefined }));
rep.status = down.length ? 'DOWN' : degraded.length ? 'DEGRADED' : 'OK';
rep.down = down; rep.degraded = degraded;

if (opt.json) console.log(JSON.stringify(rep, null, 2));
else {
  const L = (...x) => console.log(...x);
  L(`A2A wake status: ${rep.status}   (${project})`);
  if (rep.version) L(`  version: a2a-framework ${rep.version.release}${rep.version.revision ? ` (rev ${rep.version.revision})` : ''}`);
  L(`  config : ${lc ? (lc.ok ? `${lc.cfg.harness} / session ${lc.cfg.session} / ${lc.cfg.enabled ? 'ENABLED' : 'disabled'}` : 'INVALID') : 'not configured'}`);
  if (rep.codexDesktop) L(`  desktop: unclaimed ${rep.codexDesktop.unclaimed} (held ${rep.codexDesktop.held.length}, oldest ${rep.codexDesktop.oldestUnclaimedAgeS}s) · claimed ${rep.codexDesktop.claimed} · ambiguous ${rep.codexDesktop.ambiguous} · released ${rep.codexDesktop.released}`);
  L(`  daemon : ${daemonAlive ? `running pid ${daemonPid}, heartbeat ${rep.daemon.heartbeatAgeS}s ago, live watcher ${rep.daemon.watcher}` : 'NOT RUNNING'}   last event: ${rep.daemon.lastEventAt || 'none'}   last poll: ${rep.daemon.lastPollAt || 'none'} (ok=${rep.daemon.lastPollOk}, complete=${rep.daemon.lastPollComplete})`);
  L(`  worker : ${workerAlive ? `running pid ${ws.pid}, adapter ${ws.adapter?.ok ? 'ready ' + (ws.adapter.version || '') : 'NOT READY'}${ws.inFlight ? ', busy with ' + ws.inFlight.slice(0, 10) : ', idle'}` : 'NOT RUNNING'}`);
  L(`  spool  : ${Math.round(spoolBytes / 1048576 * 10) / 10} MB  quota skeletons=${rep.spool.quotaSkeletons} counted=${rep.spool.quotaAggregate}`);
  L(`  queue  : ${msgs.length} messages  states=${JSON.stringify(byState)}  queued=${waiting.length}  oldest=${oldest}s   outbox=${JSON.stringify(ob)}`);
  if (rep.guard_outage && (rep.guard_outage.held || rep.guard_outage.deferring)) L(`  guard  : outbox held(guard_unavailable)=${rep.guard_outage.held} deferring=${rep.guard_outage.deferring}`);
  for (const n of rep.notes || []) L(`  i ${n.code === 'stale_status' ? 'stale status' : n.code}: ${n.detail}`);
  for (const d of [...down, ...degraded]) L(`  ! ${d.code}${d.detail !== undefined ? ' (' + (typeof d.detail === 'string' ? d.detail : JSON.stringify(d.detail)) + ')' : ''}\n      → ${d.fix}`);
  if (rep.messages.length) { L('  last confirmed stage per message (newest last):'); for (const m of rep.messages) L(`    ${m.id}  ${m.kind.padEnd(11)} ${m.state.padEnd(15)} @ ${m.lastStageAt || '-'}${m.reason ? '  [' + m.reason + ']' : ''}`); }
}
exitFlush(down.length ? 3 : degraded.length ? 4 : 0);
