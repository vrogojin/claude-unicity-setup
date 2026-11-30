#!/usr/bin/env node
// Hermetic tests for lib/a2a-thread-store.mjs (multi-process, crash injection, corruption tolerance).
import { mkdtempSync, rmSync, statSync, writeFileSync, readFileSync, readdirSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { ThreadStore } from '../lib/a2a-thread-store.mjs';

const SELF = fileURLToPath(import.meta.url);
const hex = (c) => c.repeat(64);
const H = (n) => n.toString(16).padStart(64, '0');
const TID = hex('a'), A = hex('1'), B = hex('2');
const mk = (mid, extra = {}) => ({ mid, tid: TID, genesis: false, author: A, kind: 'msg', topic: 't', participants: [A, B], to: [B], parents: [], re: null, skill: null, ts: 1000, text: 'hello', receipts: [], sig: 'ff', bytes: 5, ...extra });
const prov = { route: 'direct', carrier: 'dm', receivedAt: 1, recordId: hex('9'), direct: true };

// ---------------- child mode ----------------
if (process.argv[2] === '--child') {
  const [, , , mode, root, arg] = process.argv;
  const s = new ThreadStore(root);
  if (mode === 'put') { const r = s.putMessage(mk(hex('c'), { text: 'x'.repeat(200000) + `by${process.pid}` }), 'raw' + process.pid, prov); console.log(r.status); }
  else if (mode === 'pin') { const r = s.pinReply(TID, hex('d'), { mid: hex('e'), json: `pid${process.pid}` }); console.log(`${r.pinned}:${r.pin.json}`); }
  else if (mode === 'counter') {
    const f = join(root, 'counter.txt');
    for (let i = 0; i < 30; i++) s.withThreadLock(TID, () => writeFileSync(f, String(Number(readFileSync(f, 'utf-8')) + 1)), { timeoutMs: 30000 });
    console.log('done');
  } else if (mode === 'loop') {
    for (let i = 1; ; i++) { const mid = H(i + Number(arg) * 100000); s.putMessage(mk(mid, { ts: i, text: 'y'.repeat(5000) }), 'raw', prov); if (i % 50 === 0) s.markRecipient(TID, hex('f'), B, 'failed'); }
  }
  process.exit(0);
}

const run = (mode, root, arg = '') => new Promise((res, rej) => {
  const c = spawn(process.execPath, [SELF, '--child', mode, root, arg], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = ''; c.stdout.on('data', (d) => { out += d; });
  c.on('exit', (code) => (code === 0 ? res(out.trim()) : rej(new Error(`child exit ${code}`))));
});

let failed = 0; const tests = [];
const t = (name, fn) => tests.push([name, fn]);
const fresh = () => { const root = mkdtempSync(join(tmpdir(), 'a2a-ts-')); return { root, s: new ThreadStore(root) }; };

t('create-once putMessage + dup + get/has', () => {
  const { s } = fresh();
  assert.equal(s.putMessage(mk(hex('b')), 'RAW', prov).status, 'new');
  assert.equal(s.putMessage(mk(hex('b'), { text: 'other' }), 'RAW2', prov).status, 'dup');
  assert.equal(s.getMessage(TID, hex('b')).msg.text, 'hello');
  assert.equal(s.getMessage(TID, hex('b')).raw, 'RAW');
  assert.ok(s.hasMessage(TID, hex('b'))); assert.ok(!s.hasMessage(TID, hex('c')));
  assert.equal(s.getMessage(TID, hex('c')), null);
});
t('concurrent putMessage from 6 processes: one winner, untorn file', async () => {
  const { root } = fresh();
  const outs = await Promise.all([1, 2, 3, 4, 5, 6].map(() => run('put', root)));
  assert.equal(outs.filter((o) => o === 'new').length, 1); assert.equal(outs.filter((o) => o === 'dup').length, 5);
  const rec = new ThreadStore(root).getMessage(TID, hex('c'));
  assert.ok(rec.msg.text.endsWith(rec.raw.slice(3).replace(/^/, 'by')), 'raw and msg from the same writer');
  assert.equal(readdirSync(join(root, 'threads', 'tmp')).length, 0, 'no leftover tmp');
});
t('pinReply exactly-once across 6 processes, never overwritten', async () => {
  const { root, s } = fresh();
  const outs = await Promise.all([1, 2, 3, 4, 5, 6].map(() => run('pin', root)));
  assert.equal(outs.filter((o) => o.startsWith('new:')).length, 1);
  assert.equal(new Set(outs.map((o) => o.split(':')[1])).size, 1, 'everyone sees the same bytes');
  const again = s.pinReply(TID, hex('d'), { mid: hex('e'), json: 'different' });
  assert.equal(again.pinned, 'existing'); assert.equal(again.pin.json, outs[0].split(':')[1]);
  assert.equal(s.getReplyPin(TID, hex('d')).json, again.pin.json);
  assert.equal(s.getReplyPin(TID, hex('0')), null);
});
t('thread lock mutual exclusion across 6 processes (6x30 = 180)', async () => {
  const { root } = fresh(); writeFileSync(join(root, 'counter.txt'), '0');
  await Promise.all([1, 2, 3, 4, 5, 6].map(() => run('counter', root)));
  assert.equal(readFileSync(join(root, 'counter.txt'), 'utf-8'), '180');
});
t('bad keys / path traversal rejected', () => {
  const { s } = fresh();
  for (const bad of ['../x', 'abc', hex('A'), hex('a') + '/', '', null, undefined, 5, `${hex('a').slice(1)}/..`]) {
    assert.throws(() => s.hasThread(bad), (e) => e.code === 'bad_key');
    assert.throws(() => s.getMessage(bad, hex('b')), (e) => e.code === 'bad_key');
    assert.throws(() => s.getMessage(TID, bad), (e) => e.code === 'bad_key');
    assert.throws(() => s.pinReply(TID, bad, { mid: hex('e'), json: '' }), (e) => e.code === 'bad_key');
    assert.throws(() => s.putMessage(mk(hex('b'), { tid: bad }), 'r', prov), (e) => e.code === 'bad_key');
    assert.throws(() => s.getPeer(bad), (e) => e.code === 'bad_key');
    assert.throws(() => s.withThreadLock(bad, () => 1), (e) => e.code === 'bad_key');
  }
  assert.throws(() => s.findMessage('../../etc/passwd'), (e) => e.code === 'bad_key');
});
t('file modes 0600 and dir modes 0700', () => {
  const { root, s } = fresh();
  s.putThreadMeta(TID, { topic: 't' }); s.putMessage(mk(hex('b')), 'r', prov);
  s.putOutManifest(TID, hex('b'), { recipients: [B], json: '{}', createdAt: 1 }); s.pinReply(TID, hex('d'), { mid: hex('e'), json: 'j' });
  s.savePlaceholders(TID, {}); s.setPeer(A, { capable: true });
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); const m = statSync(p).mode & 0o777;
    if (e.isDirectory()) { assert.equal(m, 0o700, p); walk(p); } else assert.equal(m, 0o600, p); } };
  walk(join(root, 'threads'));
});
t('thread meta create-once, idempotent, conflict', () => {
  const { s } = fresh();
  assert.ok(!s.hasThread(TID)); assert.deepEqual(s.listThreads(), []);
  assert.equal(s.putThreadMeta(TID, { topic: 't', participants: [A, B], genesisMid: hex('b'), createdAt: 5 }).status, 'new');
  assert.equal(s.putThreadMeta(TID, { createdAt: 5, genesisMid: hex('b'), participants: [A, B], topic: 't' }).status, 'dup');
  assert.throws(() => s.putThreadMeta(TID, { topic: 'other' }), (e) => e.code === 'conflict');
  assert.ok(s.hasThread(TID)); assert.deepEqual(s.listThreads(), [TID]); assert.equal(s.getThread(TID).topic, 't');
  assert.equal(s.getThread(hex('5')), null);
});
t('listMessages ordering by (ts, mid)', () => {
  const { s } = fresh();
  s.putMessage(mk(hex('9'), { ts: 5 }), 'r', prov); s.putMessage(mk(hex('3'), { ts: 5 }), 'r', prov);
  s.putMessage(mk(hex('7'), { ts: 1 }), 'r', prov); s.putMessage(mk(hex('1'), { ts: 9 }), 'r', prov);
  assert.deepEqual(s.listMessages(TID).map((r) => r.msg.mid), [hex('7'), hex('3'), hex('9'), hex('1')]);
  assert.deepEqual(s.listMessages(hex('5')), []);
});
t('index: findMessage, rebuild, loss, fallback', () => {
  const { root, s } = fresh();
  const T2 = hex('b');
  s.putMessage(mk(hex('4')), 'r', prov); s.putMessage(mk(hex('5'), { tid: T2 }), 'r', prov);
  assert.equal(s.findMessage(hex('5')).tid, T2); assert.equal(s.findMessage(hex('4')).msg.mid, hex('4'));
  assert.equal(s.findMessage(hex('6')), null);
  writeFileSync(join(root, 'threads', 'index.json'), '{"trunc');   // corrupt index
  assert.equal(s.findMessage(hex('5')).tid, T2, 'falls back to scan when index corrupt');
  assert.equal(s.rebuildIndex(), 2);
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'threads', 'index.json'), 'utf-8')), { [hex('4')]: TID, [hex('5')]: T2 });
  writeFileSync(join(root, 'threads', 'index.json'), '{}');       // stale/empty index
  assert.equal(s.findMessage(hex('4')).tid, TID, 'miss falls back to probe and heals');
  assert.equal(JSON.parse(readFileSync(join(root, 'threads', 'index.json'), 'utf-8'))[hex('4')], TID);
});
t('manifests, markRecipient, pendingRecipients', () => {
  const { s } = fresh(); let now = 100; const s2 = new ThreadStore(s.a2aRoot, { now: () => now });
  const R = [A, B];
  assert.equal(s2.putOutManifest(TID, hex('b'), { recipients: R, json: '{"j":1}', createdAt: 50 }).status, 'new');
  assert.equal(s2.putOutManifest(TID, hex('b'), { recipients: [A], json: 'x', createdAt: 60 }).status, 'dup');
  assert.equal(s2.getOutManifest(TID, hex('b')).json, '{"j":1}');
  assert.equal(s2.pendingRecipients().length, 2);
  assert.deepEqual(s2.pendingRecipients().find((p) => p.recipient === A), { tid: TID, mid: hex('b'), recipient: A, state: 'pending', since: 50, attempts: 0 });
  now = 200; s2.markRecipient(TID, hex('b'), A, 'relay_accepted', { relayEventId: 'e1' });
  assert.equal(s2.getOutManifest(TID, hex('b')).state[A].relayEventId, 'e1');
  assert.equal(s2.pendingRecipients().find((p) => p.recipient === A).attempts, 1);
  s2.markRecipient(TID, hex('b'), A, 'receipted'); s2.markRecipient(TID, hex('b'), A, 'failed');  // sticky
  assert.equal(s2.getOutManifest(TID, hex('b')).state[A].state, 'receipted');
  s2.markRecipient(TID, hex('b'), B, 'failed', { final: true });
  assert.deepEqual(s2.pendingRecipients(), []);
  assert.equal(s2.listOutManifests().length, 1); assert.equal(s2.listOutManifests(TID).length, 1); assert.equal(s2.listOutManifests(hex('5')).length, 0);
  assert.throws(() => s2.markRecipient(TID, hex('b'), A, 'bogus'), (e) => e.code === 'bad_arg');
  assert.throws(() => s2.markRecipient(TID, hex('b'), hex('7'), 'pending'), (e) => e.code === 'bad_arg');
  assert.throws(() => s2.markRecipient(TID, hex('c'), A, 'pending'), (e) => e.code === 'enoent');
});
t('redactOld keeps skeleton, skips pending/keep/young', () => {
  const { s } = fresh(); const DAY = 86400000; const now = 1.7e12; const s2 = new ThreadStore(s.a2aRoot, { now: () => now });
  const old = now - 60 * DAY;
  s2.putMessage(mk(hex('1'), { ts: old, parents: [hex('0')] }), 'RAW', prov);
  s2.putMessage(mk(hex('2'), { ts: old }), 'RAW', prov);          // pending
  s2.putMessage(mk(hex('3'), { ts: old }), 'RAW', prov);          // keep
  s2.putMessage(mk(hex('4'), { ts: now - DAY }), 'RAW', prov);    // young
  s2.putMessage(mk(hex('5'), { ts: Math.floor(old / 1000) }), 'RAW', prov); // seconds-style ts
  s2.putOutManifest(TID, hex('2'), { recipients: [B], json: 'J', createdAt: 1 });
  s2.putOutManifest(TID, hex('1'), { recipients: [B], json: 'J', createdAt: 1 }); s2.markRecipient(TID, hex('1'), B, 'receipted');
  s2.pinReply(TID, hex('8'), { mid: hex('1'), json: 'PINNED' });
  assert.equal(s2.redactOld(30, { keep: new Set([hex('3')]) }), 2);
  const r1 = s2.getMessage(TID, hex('1'));
  assert.equal(r1.raw, ''); assert.equal(r1.msg.text, ''); assert.ok(r1.redacted); assert.equal(r1.msg.author, A);
  assert.deepEqual(r1.msg.parents, [hex('0')]); assert.equal(r1.msg.ts, old); assert.equal(r1.msg.sig, undefined);
  assert.equal(s2.getOutManifest(TID, hex('1')).json, ''); assert.equal(s2.getReplyPin(TID, hex('8')).json, '');
  assert.equal(s2.getMessage(TID, hex('2')).raw, 'RAW'); assert.equal(s2.getMessage(TID, hex('3')).raw, 'RAW'); assert.equal(s2.getMessage(TID, hex('4')).raw, 'RAW');
  assert.equal(s2.getMessage(TID, hex('5')).raw, '');
  assert.equal(s2.putMessage(mk(hex('1')), 'again', prov).status, 'dup', 'dedup survives redaction');
  assert.equal(s2.redactOld(30, { keep: new Set([hex('3')]) }), 0, 'idempotent');
  s2.markRecipient(TID, hex('2'), B, 'receipted');
  assert.equal(s2.redactOld(30), 2);
});
t('budget accounting', () => {
  const { s } = fresh();
  s.putMessage(mk(hex('1'), { text: 'x'.repeat(10000) }), 'r', prov);
  s.putMessage(mk(hex('2'), { author: B, text: 'x'.repeat(100) }), 'r', prov);
  const u = s.usage();
  assert.ok(u.totalBytes > 10000 && u.perThread[TID] > 10000);
  assert.ok(u.perAuthor[A] > 10000 && u.perAuthor[B] > 100 && u.perAuthor[B] < 2000);
  assert.deepEqual(s.budgetOk({}, A), { ok: true });
  assert.equal(s.budgetOk({ authorMax: 5000 }, A).reason, 'author');
  assert.equal(s.budgetOk({ authorMax: 5000 }, B).ok, true);
  assert.equal(s.budgetOk({ totalMax: 5000 }, B).reason, 'total');
  assert.equal(s.budgetOk({ totalMax: u.totalBytes + 10, addBytes: 50 }, B).reason, 'total');
  assert.equal(s.usage().totalBytes, u.totalBytes, 'cached recompute stable');
});
t('placeholders and peers round trip', () => {
  const { s } = fresh();
  assert.deepEqual(s.loadPlaceholders(TID), {});
  const ph = { [hex('7')]: { firstReferencedAt: 5, citedBy: [hex('8')], strikes: 1 } };
  s.savePlaceholders(TID, ph); assert.deepEqual(s.loadPlaceholders(TID), ph);
  s.savePlaceholders(TID, {}); assert.deepEqual(s.loadPlaceholders(TID), {});
  assert.throws(() => s.savePlaceholders(TID, { '../x': {} }), (e) => e.code === 'bad_key');
  assert.equal(s.getPeer(A), null);
  const p = s.setPeer(A, { lastSeen: 7 });
  assert.deepEqual([p.capable, p.strikes, p.ignoredUntil, p.lastSeen], [false, 0, 0, 7]);
  s.setPeer(A, { capable: true }); s.setPeer(B, { strikes: 3 });
  assert.equal(s.getPeer(A).capable, true); assert.equal(s.getPeer(A).lastSeen, 7); assert.equal(s.getPeer(B).strikes, 3);
});
t('corrupt files: get* throws code corrupt, list* skips and reports', () => {
  const { root, s } = fresh();
  s.putThreadMeta(TID, { topic: 't' }); s.putMessage(mk(hex('1')), 'r', prov); s.putMessage(mk(hex('2')), 'r', prov);
  s.putOutManifest(TID, hex('1'), { recipients: [B], json: 'j', createdAt: 1 }); s.pinReply(TID, hex('3'), { mid: hex('4'), json: 'j' });
  const trunc = (p) => { const d = readFileSync(p, 'utf-8'); writeFileSync(p, d.slice(0, Math.floor(d.length / 2))); };
  const td = join(root, 'threads', TID);
  trunc(join(td, 'msgs', `${hex('1')}.json`)); trunc(join(td, 'thread.json')); trunc(join(td, 'out', `${hex('1')}.json`)); trunc(join(td, 'replies', `${hex('3')}.json`));
  writeFileSync(join(td, 'placeholders.json'), '{"x'); writeFileSync(join(root, 'threads', 'peers.json'), 'nope');
  for (const f of [() => s.getMessage(TID, hex('1')), () => s.getThread(TID), () => s.getOutManifest(TID, hex('1')), () => s.getReplyPin(TID, hex('3')),
    () => s.loadPlaceholders(TID), () => s.getPeer(A)]) assert.throws(f, (e) => e.code === 'corrupt');
  const errors = [];
  const list = s.listMessages(TID, errors);
  assert.deepEqual(list.map((r) => r.msg.mid), [hex('2')]); assert.equal(errors.length, 1); assert.equal(errors[0].mid, hex('1')); assert.equal(errors[0].code, 'corrupt');
  assert.deepEqual(s.listOutManifests(), []); assert.deepEqual(s.pendingRecipients(), []);
  assert.equal(s.redactOld(0.0000001), 1, 'redaction skips corrupt records instead of throwing');
  assert.equal(s.hasMessage(TID, hex('1')), true);
});
t('crash injection: failure before rename/link leaves store consistent', () => {
  const { root, s } = fresh();
  s.putMessage(mk(hex('1')), 'r', prov); s.setPeer(A, { capable: true });
  s._beforeRename = (p) => { throw new Error('boom ' + p); };
  assert.throws(() => s.putMessage(mk(hex('2')), 'r', prov), /boom/);
  assert.throws(() => s.setPeer(A, { strikes: 9 }), /boom/);
  assert.throws(() => s.savePlaceholders(TID, {}), /boom/);
  s._beforeRename = () => {};
  assert.ok(!s.hasMessage(TID, hex('2'))); assert.equal(s.getPeer(A).strikes, 0);
  assert.equal(s.putMessage(mk(hex('2')), 'r', prov).status, 'new', 'retry succeeds after the failed attempt');
  assert.equal(readdirSync(join(root, 'threads', 'tmp')).length, 0, 'tmp cleaned on failure');
  // crash AFTER the message was created but BEFORE the index update: simulate by deleting the index entry
  writeFileSync(join(root, 'threads', 'index.json'), JSON.stringify({}));
  assert.equal(s.findMessage(hex('1')).tid, TID); assert.equal(s.putMessage(mk(hex('1')), 'r', prov).status, 'dup');
  // lock released after fn throws
  assert.throws(() => s.withThreadLock(TID, () => { throw new Error('inner'); }), /inner/);
  assert.equal(s.withThreadLock(TID, () => 7, { timeoutMs: 500 }), 7);
});
t('SIGKILL a writer mid-loop: store reads cleanly, rebuildIndex restores lookups', async () => {
  const { root, s } = fresh();
  s.putOutManifest(TID, hex('f'), { recipients: [B], json: 'j', createdAt: 1 });
  const kids = [0, 1, 2].map((i) => spawn(process.execPath, [SELF, '--child', 'loop', root, String(i)], { stdio: 'ignore' }));
  await new Promise((r) => setTimeout(r, 1500));
  for (const k of kids) k.kill('SIGKILL');
  await Promise.all(kids.map((k) => new Promise((r) => k.on('exit', r))));
  const errors = []; const list = s.listMessages(TID, errors);
  assert.ok(list.length > 20, `writers made progress (${list.length})`); assert.deepEqual(errors, [], 'no torn records');
  for (const r of list) { assert.equal(r.msg.text.length, 5000); }
  assert.ok(s.getOutManifest(TID, hex('f')).state[B]);   // manifest intact (atomic replace)
  const n = s.rebuildIndex(); assert.equal(n, list.length);
  for (const r of list.slice(0, 30)) assert.equal(s.findMessage(r.msg.mid).tid, TID);
  // killed holder's lock (if any) must be recoverable
  assert.equal(s.withThreadLock(TID, () => 1, { timeoutMs: 2000 }), 1);
  s.markRecipient(TID, hex('f'), B, 'receipted');
});

const t0 = Date.now();
t('receipts:false messages are not "pending" once the relay accepted them (no receipt will ever come)', () => {
  const root = mkdtempSync(join(tmpdir(), 'ts-nr-')); const st = new ThreadStore(root); const tid = 'a'.repeat(64);
  const mk = (mid, receipts) => { st.putOutManifest(tid, mid, { recipients: ['b'.repeat(64)], json: JSON.stringify({ receipts }), createdAt: Date.now() }); st.markRecipient(tid, mid, 'b'.repeat(64), 'relay_accepted'); };
  mk('1'.repeat(64), false); mk('2'.repeat(64), true);
  const p = st.pendingRecipients(); assert.equal(p.length, 1); assert.equal(p[0].mid, '2'.repeat(64));
  rmSync(root, { recursive: true, force: true });
});

for (const [name, fn] of tests) {
  try { await fn(); console.log(`PASS ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n  ${e.stack || e}`); }
}
console.log(`${tests.length - failed}/${tests.length} passed in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
if (failed) process.exit(1);
console.log('ALL PASSED');
