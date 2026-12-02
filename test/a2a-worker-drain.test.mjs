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

console.log(failed ? `\n${failed} FAILED` : '\nall passed'); process.exit(failed ? 1 : 0);
