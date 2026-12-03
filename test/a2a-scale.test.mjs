#!/usr/bin/env node
// a2a-scale.test.mjs — per-message cost must not grow with the settled history (hermetic; asserts on Inbox.io counters, never on time).
// A ~3000-record spool is generated on disk; the worker's drain/tick paths may stat it but must not parse it again.
// Run:  node test/a2a-scale.test.mjs
import { mkdtempSync, rmSync, statSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { Inbox } from '../lib/a2a-inbox.mjs';
import { ThreadService } from '../lib/a2a-thread-service.mjs';
import { mkAgent } from './lib/thread-fixture.mjs';
import { scaleProject, historyRecord, hexId, PEER, SELF } from './lib/scale-spool.mjs';

const TMP = mkdtempSync(join(tmpdir(), 'a2a-scale-'));
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
let failed = 0;
async function t(name, fn) { try { await fn(); console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.message).split('\n').slice(0, 4).join('\n        ')}`); } }
const N = 3000;
const io = () => ({ ...Inbox.io });
const delta = (a) => ({ parses: Inbox.io.parses - a.parses, dirents: Inbox.io.dirents - a.dirents, outParses: Inbox.io.outParses - a.outParses, outDirents: Inbox.io.outDirents - a.outDirents });
function spy(obj, name) { const orig = obj[name]; const s = { calls: 0, args: [] }; obj[name] = function (...a) { s.calls++; s.args.push(a); return orig.apply(this, a); }; s.restore = () => { obj[name] = orig; }; return s; }

console.log('== A2A scale: per-message cost independent of settled history ==');
const OB = 1000; const OBP = 3;
const P = scaleProject(join(TMP, 'big'), { n: N, outboxSent: OB, outboxPending: OBP });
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
  assert.ok(d.dirents >= N && d.dirents <= 12 * N, `dirents ${d.dirents}: a handful of directory listings, not one per record`);
});

await t('an idle tick (drain + pump) parses zero settled records', async () => {
  await w.drain(); const before = io();
  await w.drain(); await w.pump();
  assert.equal(delta(before).parses, 0);
  assert.equal(lists.calls, 0);
});

await t('an idle tick parses no settled OUTBOX record except on the documented every-30th full reparse', async () => {
  while (w.obStats.scans % 30 !== 0) await w.pump();
  for (let i = 0; i < 29; i++) {
    const before = io(); await w.drain(); await w.pump(); const d = delta(before);
    assert.ok(d.outParses <= OBP, `tick ${i}: ${d.outParses} outbox parses (only the ${OBP} pending records may be re-read)`);
    assert.ok(d.outDirents >= OB && d.outDirents <= 2 * (OB + OBP), `tick ${i}: outbox dirents ${d.outDirents}`);
  }
  const before = io(); await w.pump(); assert.ok(delta(before).outParses >= OB, 'the 30th pump re-parses terminal records too');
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

await t('a busy harness (turn never started) does not consume the per-peer flood budget; started turns still do', async () => {
  const Q = scaleProject(join(TMP, 'busy'), { n: 20, maxPerPeerPerMin: 2 }); const bw = Q.worker(); await bw.start();
  const ids = [Q.queue(), Q.queue(), Q.queue()]; const real = bw.adapter.runTurn; bw.adapter.runTurn = async () => ({ status: 'busy', startedAt: null });
  await bw.drain(); bw.adapter.runTurn = real;
  for (const id of ids) assert.ok(!Q.ib.get(id).events.some((e) => e.stage === 'defer:rate_limited'), 'busy retries are never rate limited');
  assert.equal(bw.peerStarts.get(PEER), undefined, 'nothing counted');
  bw.stop();
});

await t('expired peers are evicted from the flood map', async () => {
  const Q = scaleProject(join(TMP, 'evict'), { n: 5 }); const ew = Q.worker(); ew.peerStarts.set('x'.repeat(64), [Date.now() - 120000]); ew.peerStarts.set(PEER, [Date.now()]);
  await ew.drain(); assert.deepEqual([...ew.peerStarts.keys()], [PEER]); ew.stop();
});

await t('stop() or a takeover during the registry re-check: the record is not written (no skip, retry, receipt or admit)', async () => {
  for (const verdict of [{ ok: false, reason: 'authorization_revoked(x)' }, { ok: false, transient: true, reason: 'registry_unavailable' }]) {
    for (const takeover of [false, true]) {
      const Q = scaleProject(join(TMP, `stop${takeover}${!!verdict.transient}`), { n: 3 }); const sw = Q.worker(); await sw.start();
      const id = Q.queue(); const rec = Q.ib.get(id);
      const wr = [spy(sw, 'emit'), spy(sw, 'setRetry')]; let snap;
      sw.recheck = async () => { if (takeover) Q.ib.stage(id, 'dispatched', {}); else sw.stop(); snap = readFileSync(Q.ib.path(id), 'utf-8'); return verdict; };
      try { await sw.processOne(rec); } finally { for (const x of wr) x.restore(); }
      assert.deepEqual(wr.map((x) => x.calls), [0, 0], 'no receipt/retry'); assert.equal(readFileSync(Q.ib.path(id), 'utf-8'), snap, 'record untouched after the re-check');
      assert.equal(Q.ib.get(id).state, takeover ? 'dispatched' : 'queued');
      sw.stop();
    }
  }
});

await t('applyInboundControl: one unreadable record never aborts the drain', async () => {
  const Q = scaleProject(join(TMP, 'unreadable'), { n: 3 }); const uw = Q.worker(); await uw.start(); await uw.drain();
  const mk = (i, key) => { const id = hexId('e', i); Q.ib.put({ id, type: 'dm', from: PEER, to: SELF, body: JSON.stringify({ a2a: 1, kind: 'a2a.receipt', id: `r${i}`, inReplyTo: key, stage: 'received' }), wrap_created_at: 1 }, { route: 'live' }); Q.ib.stage(id, 'classified'); Q.ib.stage(id, 'loop_suppressed', { verdict: { wake: false, kind: 'a2a.receipt' } }); return id; };
  const k1 = 'd'.repeat(64); Q.ib.outboundStage(k1, 'sent', { to: PEER });
  const bad = mk(1, k1); const good = mk(2, k1); uw.scanInbox(() => false);      // warm the cache with both records
  const realGet = Q.ib.get.bind(Q.ib); uw.ib.get = (id) => { if (id === bad) throw new Error('EACCES'); return realGet(id); };
  try { await uw.drain(); } finally { delete uw.ib.get; }
  assert.equal(Q.ib.get(good).applied, true, 'the readable record was still applied'); assert.ok(!Q.ib.get(bad).applied);
  uw.stop();
});

await t('queued thread records come from scanInbox oldest-first, and the worker feeds the thread service from it (never inbox.list)', async () => {
  const T = scaleProject(join(TMP, 'threads'), { n: 50, outboxSent: 20, threads: true }); const tw = T.worker(); await tw.start();
  assert.ok(tw.threads, 'thread service enabled');
  const tid = 't'.repeat(64); const ids = [];
  for (let i = 0; i < 70; i++) {   // ids descend while receivedAt ascends: directory/name order is the opposite of age
    const r = { ...historyRecord(i), id: hexId('f', 100 - i), state: 'queued', verdict: { wake: true, kind: 'a2a.message' }, body: JSON.stringify({ a2a: 1, thread: { tid }, correlationId: tid, text: `m${i}` }) };
    delete r.stages.replied; writeFileSync(T.ib.path(r.id), JSON.stringify(r)); ids.push(r.id);
  }
  const lst = spy(Inbox.prototype, 'list'); const scan = spy(tw, 'scanInbox');
  try {
    tw.threads._queuedIdx = null; const idx = tw.threads._queuedIndex().get(tid);
    assert.deepEqual(idx.map((r) => r.id), ids, 'oldest first'); assert.equal(scan.calls, 1, 'index built from the worker scan');
    await tw.drain();
    assert.equal(lst.calls, 0, 'inbox.list is never called by an admit/drain');
  } finally { lst.restore(); scan.restore(); }
  tw.stop();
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
