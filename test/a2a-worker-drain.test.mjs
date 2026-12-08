#!/usr/bin/env node
// a2a-worker-drain.test.mjs — a relay-confirmed reply must always end in state `replied`, with no further inbound event.
//
// Root cause of the a2a-conversation-soak flake (1 of N messages left `reply_queued` with its reply outbox `sent`):
//   1. Inbox.withLock judged a LIVE holder's lock stale on WALL-CLOCK age alone (absoluteStaleMs vs the owner's `t`, ownerlessMs vs the
//      dir mtime). Any clock disagreement — the soak's virtual clock runs >1 h ahead in-process; in production a forward clock step —
//      made the worker steal a lock held for milliseconds by a classify-inbound.sh ledger CLI child.
//   2. classify-inbound re-stamps `queued` on a record late (concurrent classify runs pick the same unclassified message); Inbox.update
//      rewrites the record from its read even when the stage is a no-op. With mutual exclusion broken, that stale copy landed AFTER the
//      worker's `replied` stamp: the stamp was lost, the outbox said `sent`, and nothing ever re-stamped it.
//   3. Independently, the worker swallowed a failed `replied` stamp (`catch {}`) after a relay-confirmed send: a transient lock
//      timeout left the record `reply_queued` until the next restart's recovery.
// Hermetic: temp dirs, fake harness + fake transport helper, real child processes only as lock holders. No CPU burners.
//
// Run:  node test/a2a-worker-drain.test.mjs
import { mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';
import { Worker, loadWakeConfig } from '../lib/a2a-worker.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..'); const INBOX = join(REPO, 'lib', 'a2a-inbox.mjs');
const TMP = mkdtempSync(join(tmpdir(), 'a2a-drain-'));
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
const hex = (n) => n.toString(16).padStart(64, '0');
const PEER = 'a'.repeat(64); const SELF = 'b'.repeat(64);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
async function t(name, fn) { try { await fn(); console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.message).split('\n').slice(0, 4).join('\n        ')}`); } }
async function until(cond, ms) { const end = performance.now() + ms; while (performance.now() < end) { if (cond()) return true; await sleep(25); } return cond(); }

// Run fn with this process's wall clock skewed by `ms` (the soak's virtual clock; a forward clock step). Restored afterwards.
async function withSkew(ms, fn) { const real = Date.now; Date.now = () => real() + ms; try { return await fn(); } finally { Date.now = real; } }

// A REAL child process that takes a record lock through Inbox.update and holds it for `holdMs` inside the mutation, returning the
// record UNCHANGED (exactly what a late, no-op `a2a-inbox.mjs stage <id> queued` from classify-inbound.sh does). It writes `ready`
// once it holds the lock and `done` just before releasing it.
const CHILD = `
import { Inbox } from ${JSON.stringify(INBOX)};
import { writeFileSync } from 'node:fs';
const [root, id, holdMs, ready, done] = process.argv.slice(1);
const ib = new Inbox(root);
ib.update(id, (r) => { writeFileSync(ready, '1'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(holdMs)); writeFileSync(done, '1'); return r; });
`;
function holder(root, id, holdMs, tag) {
  const ready = join(TMP, `${tag}.ready`); const done = join(TMP, `${tag}.done`);
  const exit = new Promise((res) => { const c = spawn(process.execPath, ['--input-type=module', '-e', CHILD, root, id, String(holdMs), ready, done], { stdio: ['ignore', 'ignore', 'pipe'] }); let err = ''; c.stderr.on('data', (d) => { err += d; }); c.on('exit', (code) => res({ code, err })); });
  return { ready, done, exit };
}

console.log('==============================================================');
console.log(' A2A WORKER DRAIN: replied stamp never lost (hermetic)');
console.log('==============================================================');

console.log('\n── 1. Inbox.withLock: a clock disagreement never steals a LIVE holder\'s lock ──');
// Hold durations of 3 s and 6 s: longer than the 2 s observation window of round 13, which stole a live holder's lock after 2 s of an
// unchanged owner token once the wall clock disagreed by more than an hour (Astra round-13 review, HIGH). A live same-host holder is now
// only reclaimed after liveHolderStaleMs (5 min) of monotonic observation, far above any critical section.
for (const [label, skew, holdMs] of [['in-process clock 2 h AHEAD of the holder (soak virtual clock / forward clock step), 3 s hold', 2 * 3600000, 3000], ['in-process clock 2 h ahead, 6 s hold', 2 * 3600000, 6000], ['in-process clock 10 min ahead, 3 s hold', 600000, 3000]]) {
  await t(`${label}: the waiter runs only after the holder released`, async () => {
    const root = join(TMP, `skew${skew}-${holdMs}`); const ib = new Inbox(root); const id = hex(1);
    ib.put({ id, type: 'dm', from: PEER, to: SELF, body: 'x', wrap_created_at: 1 }, { route: 'live' });
    const h = holder(root, id, holdMs, `skew${skew}-${holdMs}`);
    assert.ok(await until(() => existsSync(h.ready), 10000), 'child took the lock');
    let overlapped = null;
    await withSkew(skew, () => ib.withLock(`rec-${id}`, () => { overlapped = !existsSync(h.done); }, { timeoutMs: holdMs + 6000 }));
    const ex = await h.exit; assert.equal(ex.code, 0, ex.err);
    assert.equal(overlapped, false, 'the waiter entered the critical section while the live holder was still inside it (lock stolen)');
  });
}
await t('lost-update reproduction: replied stamped while a live child holds a no-op update → replied survives the child\'s write', async () => {
  const root = join(TMP, 'lost'); const ib = new Inbox(root); const id = hex(2);
  ib.put({ id, type: 'dm', from: PEER, to: SELF, body: 'x', wrap_created_at: 1 }, { route: 'live' });
  for (const s of ['classified', 'queued', 'leased', 'dispatched', 'started', 'finished', 'reply_queued']) ib.stage(id, s);
  const h = holder(root, id, 3000, 'lost');   // 3 s: past round 13's 2 s observation window (stage() waits up to its default 5 s)
  assert.ok(await until(() => existsSync(h.ready), 10000), 'child took the lock');
  await withSkew(2 * 3600000, () => ib.stage(id, 'replied', { replyId: 'r' }));
  const ex = await h.exit; assert.equal(ex.code, 0, ex.err);
  assert.equal(ib.get(id).state, 'replied', `state after the child's no-op write: ${ib.get(id).state}`);
});
await t('liveness kept: a dead holder is reclaimed at once; an ownerless dir is reclaimed after ~2 s of observation even with a skewed clock', async () => {
  const ib = new Inbox(join(TMP, 'live'));
  const d1 = join(ib.dirs.locks, 'rec-dead.lock'); mkdirSync(d1, { recursive: true });
  writeFileSync(join(d1, 'owner'), JSON.stringify({ pid: 2 ** 22 + 12345, host: (await import('node:os')).hostname(), t: Date.now(), token: 'gone' }));
  let t0 = performance.now(); let ran = false; ib.withLock('rec-dead', () => { ran = true; }, { timeoutMs: 3000 }); assert.ok(ran && performance.now() - t0 < 1000, 'dead holder reclaimed at once');
  const d2 = join(ib.dirs.locks, 'rec-own.lock'); mkdirSync(d2, { recursive: true });
  t0 = performance.now(); ran = false;
  await withSkew(2 * 3600000, () => ib.withLock('rec-own', () => { ran = true; }, { timeoutMs: 8000 }));
  const dt = performance.now() - t0; assert.ok(ran && dt >= 1500 && dt < 6000, `ownerless reclaimed after ${Math.round(dt)} ms (want ~2 s, not instantly)`);
});

console.log('\n── 2. Worker: a failed `replied` stamp after a relay-confirmed send is retried without any new event ──');
function mkProject(tag) {
  const base = join(TMP, tag); const project = join(base, 'project'); const ws = join(base, 'ws');
  mkdirSync(join(project, '.claude', 'agent'), { recursive: true }); mkdirSync(ws, { recursive: true });
  cpSync(join(REPO, 'claude_conf', 'hooks'), join(project, '.claude', 'hooks'), { recursive: true });
  writeFileSync(join(project, '.claude/agent/identity.json'), JSON.stringify({ public_key: '02' + SELF }));
  writeFileSync(join(project, '.claude/agent/config.json'), JSON.stringify({ group: { relays: ['ws://127.0.0.1:1'] } }));
  const env = { CLAUDE_PROJECT_DIR: project, AGENT_REGISTRY_FILE: join(project, '.claude/agent/agent-registry.json'), TEAM_SPHERE_HELPER: join(HERE, 'lib/fake-helper.mjs'),
    FAKE_LOG: join(base, 'fake.log'), FAKE_CTL: join(base, 'ctl.json'), FAKE_STORE: join(base, 'store'), FAKE_HELPER_LOG: join(base, 'sent.jsonl'), FAKE_HELPER_COUNT: join(base, 'sent.count'), FAKE_HELPER_FAIL_FIRST: '0' };
  Object.assign(process.env, env);
  const reg = (...a) => execFileSync('bash', [join(project, '.claude/hooks/agent-registry.sh'), ...a], { encoding: 'utf-8', env: process.env });
  reg('upsert-pending', '--pubkey', PEER, '--name', 'peer-bee', '--intro', 'hi'); reg('authorize', PEER, 'chat');
  writeFileSync(env.FAKE_CTL, '{}');
  const cfg = { version: 1, enabled: true, harness: 'claude', workspace: ws, session: 'a2a-drain', timeoutSec: 30, sweepSec: 3600, backoffSec: [0.01], replyBackoffMs: 10, maxDispatchAttempts: 2, maxReplyAttempts: 3,
    claude: { bin: join(HERE, 'lib/fake-claude.mjs'), projectsDir: join(base, 'projects') }, codex: { bin: join(HERE, 'lib/fake-codex.mjs') } };
  writeFileSync(join(project, '.claude/agent/a2a-wake.json'), JSON.stringify(cfg));
  const sent = () => (existsSync(env.FAKE_HELPER_LOG) ? readFileSync(env.FAKE_HELPER_LOG, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { project, ib: new Inbox(inboxRootFor(project)), sent };
}
function queue(P, n, text) {
  const id = hex(n);
  P.ib.put({ id, type: 'dm', from: PEER, to: SELF, body: JSON.stringify({ a2a: 1, kind: 'a2a.message', id: `e${n}`, correlationId: `c${n}`, text }), wrap_created_at: 1 }, { route: 'live' });
  P.ib.stage(id, 'classified'); P.ib.stage(id, 'queued', { verdict: { wake: true, kind: 'a2a.message', skill: '', inReplyTo: '', noReply: false } });
  return id;
}
for (const fails of [1, 3]) {
  await t(`the 'replied' stamp throws a lock timeout ${fails}x after the relay confirmed the send → record reaches replied on its own, reply sent exactly once`, async () => {
    const P = mkProject(`stamp${fails}`); const id = queue(P, 7, 'hello');
    const lc = loadWakeConfig(P.project); assert.ok(lc.ok, String(lc.errors));
    const logs = []; const w = new Worker({ project: P.project, cfg: lc.cfg, log: (m) => logs.push(m) });
    let left = fails; const orig = w.ib.stage.bind(w.ib);
    w.ib.stage = (mid, name, ...rest) => { if (name === 'replied' && left > 0) { left--; throw new Error(`lock timeout: rec-${mid}`); } return orig(mid, name, ...rest); };
    await w.start(); await w.drain();          // dispatch → fake harness → settle → emit → outbox pump (event-driven); then NO further calls
    const ok = await until(() => P.ib.get(id).state === 'replied', 8000);
    const ob = P.ib.outboxList((o) => o.msgId === id && o.kind === 'reply');
    const st = P.ib.get(id).state; w.stop();
    assert.ok(ok, `record stuck in ${st}; reply outbox ${JSON.stringify(ob.map((o) => o.state))}; log: ${logs.filter((l) => /reply|stamp/.test(l)).slice(-4).join(' | ')}`);
    assert.equal(left, 0, 'every injected failure was hit');
    assert.equal(P.sent().filter((s) => { try { return JSON.parse(s.body).kind === 'a2a.reply'; } catch { return false; } }).length, 1, 'the reply was transmitted exactly once (a stamp retry never resends)');
    assert.equal(ob.length, 1); assert.equal(ob[0].state, 'sent');
  });
}


console.log('\n── 3. Stale `sending` record + guard outage: bounded deferral, never an endless guard-spawn loop; a live holder is never touched ──');
{
  const { hostname } = await import('node:os'); const { resetGuardBreaker } = await import('../lib/a2a-outbound-guard.mjs');
  const { outboxClaimable, outboxDueAt, CLAIM_STALE_MS, CLAIM_HARD_MS } = await import('../lib/a2a-thread-runtime.mjs');
  const oid = (c) => c.repeat(32); const body = JSON.stringify({ a2a: 1, kind: 'a2a.thread.msg', id: 'e'.repeat(64), text: 'hello', thread: { tid: 'f'.repeat(64) } });
  function guardProject(tag) {
    const P = mkProject(tag); const sl = join(P.project, '.claude', 'agent', 'spawns.log');
    writeFileSync(join(P.project, '.claude/agent/config.json'), JSON.stringify({ group: { relays: ['ws://127.0.0.1:1'] }, sif: { enabled: true, required: true, breaker_sec: 30 } }));
    writeFileSync(join(P.project, '.claude/hooks/sif-guard.sh'), `#!/bin/bash\ncat >/dev/null\necho x >> "${sl}"\necho '{"status":"error-failclosed","decision":"quarantine","reasons":["guard-unreachable"]}'\nexit 10\n`, { mode: 0o755 });
    return { ...P, spawns: () => (existsSync(sl) ? readFileSync(sl, 'utf-8').trim().split('\n').filter(Boolean).length : 0) };
  }
  await t('predicate: pending due / stale sending (dead holder, other host, live holder only after CLAIM_HARD_MS); due time matches', () => {
    const now = Date.now(); const base = { kind: 'thread-msg' };
    assert.equal(outboxClaimable({ ...base, state: 'pending', nextAttemptAt: now - 1 }, now), true);
    assert.equal(outboxClaimable({ ...base, state: 'pending', nextAttemptAt: now + 5000 }, now), false);
    const other = { ...base, state: 'sending', claimHost: 'elsewhere', claimPid: 1, sendingAt: now - CLAIM_STALE_MS - 1000 };
    assert.equal(outboxClaimable(other, now), true); assert.equal(outboxClaimable({ ...other, sendingAt: now - 1000 }, now), false);
    const live = { ...base, state: 'sending', claimHost: hostname(), claimPid: process.pid, sendingAt: now - CLAIM_STALE_MS - 1000 };
    assert.equal(outboxClaimable(live, now), false, 'a live same-host holder is not reclaimable at CLAIM_STALE_MS');
    assert.equal(outboxClaimable({ ...live, sendingAt: now - CLAIM_HARD_MS - 1000 }, now), true);
    assert.ok(outboxDueAt(live) >= live.sendingAt + CLAIM_HARD_MS, 'scheduler waits for the hard limit for a live holder');
    assert.ok(outboxDueAt(other) < live.sendingAt + CLAIM_HARD_MS);
  });
  await t('stale sending record (dead sender) + guard outage: ONE spawn per breaker window, deferral counted, then a re-armable guard_unavailable hold', async () => {
    resetGuardBreaker(); const P = guardProject('guardout1'); const id = oid('1');
    P.ib.outboxPut({ id, kind: 'thread-msg', to: PEER, convId: 'f'.repeat(64), msgId: 'e'.repeat(64), body, state: 'sending', sendingAt: Date.now() - CLAIM_STALE_MS - 5000, claimToken: 'dead', claimPid: 4242, claimHost: 'otherhost', claimBoot: 'old' });
    const lc = loadWakeConfig(P.project); assert.ok(lc.ok, String(lc.errors)); const wl = []; const w = new Worker({ project: P.project, cfg: lc.cfg, log: (m) => wl.push(m) });
    await w.start(); await w.drain(); w.kickOutbox();
    assert.ok(await until(() => (P.ib.outboxGet(id).guardDeferrals || 0) >= 1, 8000), JSON.stringify(P.ib.outboxGet(id)) + wl.join('|') + ' spawns=' + P.spawns());
    let r = P.ib.outboxGet(id); assert.equal(r.state, 'pending'); assert.equal(r.guardDeferrals, 1); assert.equal(r.lastError, 'guard_unavailable'); assert.ok(!r.claimToken && !r.sendingAt && !r.claimPid);
    assert.ok(r.nextAttemptAt > Date.now() + 20000, 'deferred by (at least) the breaker window');
    await w.pump(); await w.pump(); assert.equal(P.spawns(), 1, 'kicks inside the window never respawn the guard'); assert.equal(P.ib.outboxGet(id).guardDeferrals, 1);
    P.ib.outboxUpdate(id, (x) => { x.guardDeferrals = lc.cfg.maxGuardDeferrals; x.nextAttemptAt = 0; return x; });   // budget exhausted: the next outage verdict holds it
    w.kickOutbox(); assert.ok(await until(() => P.ib.outboxGet(id).state === 'held', 8000), JSON.stringify(P.ib.outboxGet(id)));
    r = P.ib.outboxGet(id); w.stop(); assert.equal(r.lastError, 'guard_unavailable'); assert.equal(P.spawns(), 2);
    const { claimOutbox } = await import('../lib/a2a-thread-runtime.mjs');
    const c = claimOutbox(P.ib, id, { states: ['held'] }); assert.ok(c, 're-armable'); assert.equal(c.guardDeferrals, undefined, 're-arm resets the deferral budget');
  });
  const PASS_GUARD = `#!/bin/bash\ncat >/dev/null\necho '{"decision":"pass"}'\n`;
  const plainBody = JSON.stringify({ a2a: 1, kind: 'a2a.message', id: 'd'.repeat(32), correlationId: 'c1', text: 'hello plain' });
  await t('R19-A1/A5/A6: idle worker, held guard_unavailable plain-msg, CLI resend -> sent via the sweep with no other event; ledger written; deferral state cleared', async () => {
    resetGuardBreaker(); const P = guardProject('r19a1'); const id = oid('a');
    P.ib.outboxPut({ id, kind: 'plain-msg', to: PEER, convId: 'c1', msgId: id, body: plainBody, state: 'held', lastError: 'guard_unavailable', attempts: 0, guardDeferrals: 5 });
    writeFileSync(join(P.project, '.claude/hooks/sif-guard.sh'), PASS_GUARD, { mode: 0o755 });
    const lc = loadWakeConfig(P.project); lc.cfg.sweepMs = 300; const w = new Worker({ project: P.project, cfg: lc.cfg, log: () => {} });
    await w.start(); w.watch(); await w.drain(); await w.pump();   // one COMPLETE pump pass, not a sleep
    assert.equal(P.ib.outboxGet(id).state, 'held', 'nothing sends while held');
    const { runCli } = await import('../lib/a2a-thread-cli.mjs');
    assert.equal(await runCli(['resend', id.slice(0, 12), '--project', P.project], { out() {}, err() {} }), 0);
    assert.ok(await until(() => P.ib.outboxGet(id).state === 'sent', 6000), JSON.stringify(P.ib.outboxGet(id)));
    w.stop();
    const r = P.ib.outboxGet(id); assert.equal(r.guardDeferrals, undefined); assert.equal(r.lastError, undefined);
    const led = P.ib.outboundGet(id); assert.ok(led && led.stages.publish_attempted && led.stages.relay_accepted, 'plain-msg ledger stages written by the worker');
    assert.equal(P.sent().length, 1);
  });
  await t('R19-A3: a record postponed while the guard awaits is never claimed/sent (claimOutbox requireDue)', async () => {
    const { claimOutbox } = await import('../lib/a2a-thread-runtime.mjs'); const P = guardProject('r19a3'); const id = oid('b');
    P.ib.outboxPut({ id, kind: 'thread-msg', to: PEER, convId: 'f'.repeat(64), msgId: 'e'.repeat(64), body, state: 'pending', nextAttemptAt: Date.now() + 60000 });
    assert.equal(claimOutbox(P.ib, id, { states: ['pending'], requireDue: true }), null, 'postponed: not claimed');
    assert.equal(P.ib.outboxGet(id).state, 'pending');
    assert.ok(claimOutbox(P.ib, id, { states: ['pending'] }), 'default still claims immediately (CLI sends)');
    const id2 = oid('c'); P.ib.outboxPut({ id: id2, kind: 'plain-msg', to: PEER, convId: 'c1', msgId: id2, body: plainBody, state: 'pending', nextAttemptAt: 0 });
    writeFileSync(join(P.project, '.claude/hooks/sif-guard.sh'), `#!/bin/bash\ncat >/dev/null\nsleep 0.6\necho '{"decision":"pass"}'\n`, { mode: 0o755 });
    const lc = loadWakeConfig(P.project); const w = new Worker({ project: P.project, cfg: lc.cfg, log: () => {} });
    await w.start(); w.kickOutbox(); await sleep(200);
    P.ib.outboxUpdate(id2, (x) => { x.nextAttemptAt = Date.now() + 600000; return x; });
    await sleep(1800); w.stop();
    assert.equal(P.ib.outboxGet(id2).state, 'pending'); assert.equal(P.sent().length, 0, 'postponed record not sent');
  });
  await t('R19-A6/R20-L7: doctor (run for real, --json) counts deferring only for pending records and reports guard_outage', async () => {
    const P = guardProject('r20doc');
    const rec = (c, o) => ({ id: c.repeat(32), kind: 'plain-msg', to: PEER, convId: 'c1', msgId: c.repeat(32), body: plainBody, attempts: 0, ...o });
    P.ib.outboxPut(rec('1', { state: 'pending', guardDeferrals: 2, nextAttemptAt: Date.now() + 600000 }));
    P.ib.outboxPut(rec('2', { state: 'pending', guardDeferrals: 1, nextAttemptAt: Date.now() + 600000 }));
    P.ib.outboxPut(rec('3', { state: 'sent', guardDeferrals: 4, sentAt: new Date().toISOString() }));      // stale deferral counters on terminal records
    P.ib.outboxPut(rec('4', { state: 'failed', guardDeferrals: 3 }));
    P.ib.outboxPut(rec('5', { state: 'held', lastError: 'guard_unavailable' }));
    let out = ''; try { out = execFileSync(process.execPath, [join(REPO, 'lib', 'a2a-doctor.mjs'), '--project', P.project, '--json'], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], env: process.env }); } catch (e) { out = String(e.stdout || ''); }   // exit 3/4 (degraded/down) is expected
    const rep = JSON.parse(out);
    assert.deepEqual(rep.guard_outage.held, 1); assert.equal(rep.guard_outage.deferring, 2, 'only the 2 pending records are deferring (sent/failed history ignored)');
    assert.equal(rep.outbox.sent, 1); assert.equal(rep.outbox.pending, 2);
  });
  await t('R20-M3: 100 inbox events + 2000 historical sent records + one future-due pending record: O(1) outbox parses per sweep, never O(events); guard not spawned', async () => {
    resetGuardBreaker(); const P = guardProject('r20scan');
    const dir = P.ib.dirs.outbox;
    for (let i = 0; i < 2000; i++) { const id = i.toString(16).padStart(32, '0'); writeFileSync(join(dir, `${id}.json`), JSON.stringify({ v: 1, id, kind: 'reply', to: PEER, convId: 'c', msgId: id, body: '{}', state: 'sent', attempts: 1, createdAt: new Date(1000 + i).toISOString() })); }
    const fid = oid('f'); P.ib.outboxPut({ id: fid, kind: 'plain-msg', to: PEER, convId: 'c1', msgId: fid, body: plainBody, state: 'pending', nextAttemptAt: Date.now() + 600000 });
    const lc = loadWakeConfig(P.project); lc.cfg.sweepMs = 3600000; const w = new Worker({ project: P.project, cfg: lc.cfg, log: () => {} });
    const { Inbox: IB } = await import('../lib/a2a-inbox.mjs'); const origList = IB.prototype.outboxList; let lists = 0; IB.prototype.outboxList = function (...a) { lists++; return origList.apply(this, a); };
    try {
    await w.start(); w.watch(); await w.pump();
    assert.ok(w.obStats.parses >= 2001, 'first scan parses history once'); const base = { ...w.obStats };
    for (let i = 0; i < 100; i++) { writeFileSync(join(P.ib.dirs.inbox, `evt${i}.tmp`), 'x'); w.kickOutboxIfAny(); if (i % 10 === 0) await sleep(20); }
    await sleep(1600); await w.pump();   // at least one scan has happened, whatever the host load did to the timers
    const scans = w.obStats.scans - base.scans; const parses = w.obStats.parses - base.parses;
    // Load-robust: no timing bound on the NUMBER of scans. What matters is that no scan re-parsed the history: the cost is the live set (1 record)
    // per scan, never the 2000 terminal records (the every-30th-scan safety re-parse cannot be reached in so few scans).
    assert.ok(scans >= 1 && scans < 30, `scan count sane: ${scans}`); assert.ok(parses <= scans * 2, `history is not re-parsed: ${parses} parses in ${scans} scans`); assert.ok(parses < 1000, 'no full parse of the history');
    assert.equal(lists, 0, 'a due-backlog-free pump never lists the whole outbox (Inbox.outboxList) at all');
    assert.equal(P.spawns(), 0, 'not-yet-due record never reaches the guard');
    // a state change on a cached terminal record is seen by the next (sweep) scan: a re-armed sent record is pumped
    const sid = (7).toString(16).padStart(32, '0');
    P.ib.outboxUpdate(sid, (x) => { x.state = 'pending'; x.nextAttemptAt = 0; return x; });
    writeFileSync(join(P.project, '.claude/hooks/sif-guard.sh'), PASS_GUARD, { mode: 0o755 });
    w.kickOutboxIfAny({ force: true });
    assert.ok(await until(() => P.ib.outboxGet(sid).state === 'sent' && P.sent().length === 1, 6000), JSON.stringify(P.ib.outboxGet(sid)));
    assert.equal(lists, 0, 'claiming and sending a re-armed record never lists the outbox either (single-record read)');
    w.stop();
    } finally { IB.prototype.outboxList = origList; }
  });
  await t('R21: a full safety re-parse happens on every 30th scan (identity cache is not a proof)', async () => {
    resetGuardBreaker(); const P = guardProject('r21reparse'); const dir = P.ib.dirs.outbox;
    for (let i = 0; i < 40; i++) { const id = i.toString(16).padStart(32, '0'); writeFileSync(join(dir, `${id}.json`), JSON.stringify({ v: 1, id, kind: 'reply', to: PEER, convId: 'c', msgId: id, body: '{}', state: 'sent', attempts: 1, createdAt: new Date(1000 + i).toISOString() })); }
    const lc = loadWakeConfig(P.project); const w = new Worker({ project: P.project, cfg: lc.cfg, log: () => {} });
    w.outboxScan(); const p1 = w.obStats.parses; assert.equal(p1, 40);
    w.outboxScan(); assert.equal(w.obStats.parses, p1, 'cached: no parse on the second scan');
    while (w.obStats.scans < 29) w.outboxScan(); assert.equal(w.obStats.parses, p1);
    w.outboxScan(); assert.equal(w.obStats.scans, 30); assert.equal(w.obStats.parses, p1 + 40, 'the 30th scan re-parses every terminal record');
  });
  await t('R24-M4: a malformed outbox file (null, array, number, no state) never stops the pump scan or outboxList; logged once per file version', async () => {
    resetGuardBreaker(); const P = guardProject('r24m4'); const dir = P.ib.dirs.outbox; const logs = [];
    const good = 'c'.repeat(32);
    writeFileSync(join(dir, `${good}.json`), JSON.stringify({ v: 1, id: good, kind: 'reply', to: PEER, convId: 'c', msgId: good, body: '{}', state: 'pending', attempts: 0, createdAt: new Date(1).toISOString() }));
    for (const [n, c] of [['a', 'null'], ['b', '[1,2]'], ['d', '42'], ['e', '{"id":"x"}'], ['f', '{"state":7}']]) writeFileSync(join(dir, `${n.repeat(32)}.json`), c);
    const lc = loadWakeConfig(P.project); const w = new Worker({ project: P.project, cfg: lc.cfg, log: (m) => logs.push(m) });
    for (let i = 0; i < 3; i++) assert.deepEqual(w.outboxScan().map((x) => x.id), [good]);
    assert.equal(logs.filter((m) => /not a valid outbox record/.test(m)).length, 5, 'one line per bad file, not per scan');
    assert.equal(P.ib.outboxList().length, 3, 'outboxList skips null / array / number files (object files stay, filterable by callers)');
  });
  await t('a LIVE same-host holder\'s sending record is never touched, never screened', async () => {
    resetGuardBreaker(); const P = guardProject('guardout2'); const id = oid('2');
    const rec = { id, kind: 'thread-msg', to: PEER, convId: 'f'.repeat(64), msgId: 'e'.repeat(64), body, state: 'sending', sendingAt: Date.now() - 600000, claimToken: 'live', claimPid: process.pid, claimHost: hostname() };
    P.ib.outboxPut(rec);
    const lc = loadWakeConfig(P.project); const w = new Worker({ project: P.project, cfg: lc.cfg, log: () => {} });
    await w.start(); await w.drain(); await w.pump(); w.stop();
    const r = P.ib.outboxGet(id); assert.equal(r.state, 'sending'); assert.equal(r.claimToken, 'live'); assert.ok(!r.guardDeferrals); assert.equal(P.spawns(), 0);
  });
}

console.log(failed ? `\n${failed} FAILED` : '\nall passed'); process.exit(failed ? 1 : 0);
