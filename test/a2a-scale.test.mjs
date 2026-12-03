#!/usr/bin/env node
// a2a-scale.test.mjs — per-message cost must not grow with the settled history (hermetic; asserts on Inbox.io counters, never on time).
// A ~3000-record spool is generated on disk; the worker's drain/tick paths may stat it but must not parse it again.
// Run:  node test/a2a-scale.test.mjs
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { Inbox } from '../lib/a2a-inbox.mjs';
import { ThreadService } from '../lib/a2a-thread-service.mjs';
import { mkAgent } from './lib/thread-fixture.mjs';
import { scaleProject, historyRecord, hexId, PEER } from './lib/scale-spool.mjs';

const TMP = mkdtempSync(join(tmpdir(), 'a2a-scale-'));
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
let failed = 0;
async function t(name, fn) { try { await fn(); console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.message).split('\n').slice(0, 4).join('\n        ')}`); } }
const N = 3000;
const io = () => ({ ...Inbox.io });
const delta = (a) => ({ parses: Inbox.io.parses - a.parses, dirents: Inbox.io.dirents - a.dirents });
function spy(obj, name) { const orig = obj[name]; const s = { calls: 0, args: [] }; obj[name] = function (...a) { s.calls++; s.args.push(a); return orig.apply(this, a); }; s.restore = () => { obj[name] = orig; }; return s; }

console.log('== A2A scale: per-message cost independent of settled history ==');
const P = scaleProject(join(TMP, 'big'), { n: N });
const w = P.worker();
await w.start();
await w.drain();                        // warms the worker's scan cache (the one history parse a process pays)
let lists = spy(Inbox.prototype, 'list');

await t('one drain of one queued message makes no list() call and parses a handful of records, not the history', async () => {
  const before = io(); const id = P.queue();
  await w.drain();
  assert.equal(P.ib.get(id).state, 'reply_queued', `message processed: ${P.ib.get(id).state}`);
  const d = delta(before);
  assert.equal(lists.calls, 0, 'no full list() of the spool');
  assert.ok(d.parses <= 40, `parses ${d.parses} (history ${N})`);
  assert.ok(d.dirents >= N, 'it still stats the directory (O(records), cheap)');
});

await t('an idle tick (drain + pump) parses zero settled records', async () => {
  await w.drain(); const before = io();
  await w.drain(); await w.pump();
  assert.equal(delta(before).parses, 0);
  assert.equal(lists.calls, 0);
});

await t('applyInboundControl applies a receipt exactly once across two drains, even from a stale cached record', async () => {
  const key = 'd'.repeat(64); const rid = hexId('e', 1);
  P.ib.outboundStage(key, 'sent', { to: PEER });
  P.ib.put({ id: rid, type: 'dm', from: PEER, to: 'b'.repeat(64), body: JSON.stringify({ a2a: 1, kind: 'a2a.receipt', id: 'r1', inReplyTo: key, stage: 'received' }), wrap_created_at: 1 }, { route: 'live' });
  P.ib.stage(rid, 'classified'); P.ib.stage(rid, 'loop_suppressed', { verdict: { wake: false, kind: 'a2a.receipt' } });
  const stages = spy(Inbox.prototype, 'outboundStage');
  try {
    const stale = w.scanInbox((x) => x.id === rid);            // the cached object as the first drain sees it (applied unset)
    await w.drain(); await w.drain();
    assert.equal(stages.calls, 1, 'outbound stage written once');
    assert.equal(P.ib.get(rid).applied, true);
    w.scanInbox = () => stale; w.applyInboundControl();        // a stale cache must not apply it again
    assert.equal(stages.calls, 1, 'stale cached record is re-read and skipped');
  } finally { stages.restore(); delete w.scanInbox; }
});

await t('the per-peer flood guard keeps no spool scan: the 3rd turn in a minute is deferred, not dropped', async () => {
  const Q = scaleProject(join(TMP, 'flood'), { n: 200, maxPerPeerPerMin: 2 }); const fw = Q.worker(); await fw.start(); await fw.drain();
  const ids = [Q.queue(), Q.queue(), Q.queue()];
  const before = io(); lists.calls = 0;
  await fw.drain();
  assert.equal(fw.turns, 2, 'two turns ran');
  const left = Q.ib.get(ids[2]); assert.equal(left.state, 'queued'); assert.ok(left.nextAttemptAt > Date.now(), 'deferred with a retry time'); assert.ok(left.events.some((e) => e.stage === 'defer:rate_limited'));
  assert.ok(delta(before).parses <= 40 && lists.calls === 0, `guard parsed ${delta(before).parses}`);
  fw.stop();
});

await t('worker restart with 500 finished reply records performs no record writes', async () => {
  const Q = scaleProject(join(TMP, 'restart'), { n: N, kinds: (i) => (i < 500 ? 'finishedReply' : 'replied') });
  const sig = () => { const m = new Map(); for (let i = 0; i < 500; i++) { const s = statSync(Q.ib.path(Q.history(i))); m.set(i, `${s.ino}:${s.mtimeMs}:${s.size}`); } return m; };
  const before = sig(); const adopt = spy(Inbox.prototype, 'adopt'); const stage = spy(Inbox.prototype, 'stage'); const rw = Q.worker();
  try { await rw.start(); } finally { adopt.restore(); stage.restore(); rw.stop(); }
  assert.equal(adopt.calls, 0, 'nothing adopted'); assert.equal(stage.calls, 0);
  assert.deepEqual([...sig()], [...before], 'no file rewritten');
});

await t('ThreadService builds its queued index from the injected scan, not inbox.list', () => {
  const clk = { t: Date.now() }; const a = mkAgent('scale', clk); a.inbox.list = () => { throw new Error('inbox.list must not be used'); };
  const tid = 't'.repeat(64); const rec = { ...historyRecord(1), state: 'queued', body: JSON.stringify({ a2a: 1, thread: { tid }, correlationId: tid, text: 'x' }) };
  let scans = 0; const svc = new ThreadService({ a2aRoot: a.root, inbox: a.inbox, store: a.store, selfHex: a.hex, registry: a.reg, now: () => clk.t, queuedScan: (f) => { scans++; return [rec].filter(f); } });
  assert.deepEqual(svc._queuedIndex().get(tid), [rec]); assert.equal(scans, 1);
  svc._queuedIndex(); assert.equal(scans, 1, 'cached within the TTL while the directory is unchanged');
  a.inbox.put({ id: hexId('9', 1), type: 'dm', from: PEER, to: a.hex, body: 'x', wrap_created_at: 1 }, { route: 'live' });
  svc._queuedIndex(); assert.equal(scans, 2, 'a new record in the directory invalidates it');
});

w.stop(); lists.restore();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED'); process.exit(failed ? 1 : 0);
