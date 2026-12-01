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
  } else if (mode === 'rebuild2') {            // another process: drop every message, add 5 new ones, rebuild (replaces index.lines: new inode)
    for (const f of readdirSync(join(root, 'threads', TID, 'msgs'))) rmSync(join(root, 'threads', TID, 'msgs', f));
    for (let i = 100; i < 105; i++) s.putMessage(mk(H(i), { ts: i }), 'raw', prov);
    console.log(s.rebuildIndex());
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
t('index: findMessage, rebuild, loss, fallback (append-only index.lines)', () => {
  const { root, s } = fresh();
  const T2 = hex('b'); const ip = join(root, 'threads', 'index.lines');
  s.putMessage(mk(hex('4')), 'r', prov); s.putMessage(mk(hex('5'), { tid: T2 }), 'r', prov);
  assert.equal(s.findMessage(hex('5')).tid, T2); assert.equal(s.findMessage(hex('4')).msg.mid, hex('4'));
  assert.equal(s.findMessage(hex('6')), null);
  assert.equal(readFileSync(ip, 'utf-8'), `${hex('4')} ${TID}\n${hex('5')} ${T2}\n`, 'one appended line per message');
  const s2 = new ThreadStore(root);
  writeFileSync(ip, 'garbage line\n');                                  // corrupt index
  assert.equal(s2.findMessage(hex('5')).tid, T2, 'falls back to scan when index corrupt');
  assert.equal(readFileSync(ip, 'utf-8'), `${hex('4')} ${TID}\n${hex('5')} ${T2}\n`, 'rebuilt from msgs/ on corruption');
  assert.equal(s.rebuildIndex(), 2);
  const s3 = new ThreadStore(root);
  writeFileSync(ip, `${hex('4')} ${TID}\n`);                            // truncated: lost the second entry
  assert.equal(s3.findMessage(hex('4')).tid, TID);
  writeFileSync(ip, '');                                               // truncated to nothing
  assert.equal(s3.findMessage(hex('5')).tid, T2, 'miss falls back to probe and heals');
  assert.ok(readFileSync(ip, 'utf-8').includes(`${hex('5')} ${T2}`));
  rmSync(ip);                                                           // index lost entirely
  assert.equal(new ThreadStore(root).findMessage(hex('4')).tid, TID);
  // a put does NOT rewrite the file: size grows by exactly one line
  const before = statSync(ip).size; s.putMessage(mk(hex('6')), 'r', prov);
  assert.equal(statSync(ip).size - before, 130);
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
  const po = { ...prov, receivedAt: old }; const py = { ...prov, receivedAt: now - DAY };   // retention ages by when WE stored it
  s2.putMessage(mk(hex('1'), { ts: old, parents: [hex('0')] }), 'RAW', po);
  s2.putMessage(mk(hex('2'), { ts: old }), 'RAW', po);          // pending
  s2.putMessage(mk(hex('3'), { ts: old }), 'RAW', po);          // keep
  s2.putMessage(mk(hex('4'), { ts: now - DAY }), 'RAW', py);    // young
  s2.putMessage(mk(hex('5'), { ts: Math.floor(old / 1000) }), 'RAW', po); // seconds-style ts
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
  writeFileSync(join(root, 'threads', 'index.lines'), '');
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


t('FIX12 redactOld ages by when WE stored it, never by the sender-claimed ts (ts:0 is not blanked)', () => {
  const { s } = fresh(); const DAY = 86400000; const now = 1.7e12; const s2 = new ThreadStore(s.a2aRoot, { now: () => now });
  s2.putMessage(mk(hex('1'), { ts: 0 }), 'RAW', { ...prov, receivedAt: now - 1000 });            // peer claims ts:0, arrived a second ago
  s2.putMessage(mk(hex('2'), { ts: now }), 'RAW', { ...prov, receivedAt: now - 40 * DAY });        // claims "now", stored 40 days ago
  s2.putMessage(mk(hex('3'), { ts: 0 }), 'RAW', { ...prov, receivedAt: now - 40 * DAY });
  s2.putOutManifest(TID, hex('3'), { recipients: [B], json: 'J', createdAt: now - 40 * DAY }); s2.markRecipient(TID, hex('3'), B, 'receipted');
  assert.equal(s2.redactOld(30), 2);
  assert.equal(s2.getMessage(TID, hex('1')).raw, 'RAW', 'ts:0 young message survives');
  assert.equal(s2.getMessage(TID, hex('2')).raw, '', 'old by storage time => redacted');
  assert.equal(s2.getMessage(TID, hex('3')).raw, '');
});
t('FIX12 ONE completion predicate: a receipts:false message is done at relay_accepted for pendingRecipients AND redactOld', () => {
  const { s } = fresh(); const DAY = 86400000; const now = 1.7e12; const s2 = new ThreadStore(s.a2aRoot, { now: () => now }); const old = { ...prov, receivedAt: now - 60 * DAY };
  const env = (r) => JSON.stringify({ a2a: 1, receipts: r });
  for (const [m, r] of [[hex('1'), false], [hex('2'), true]]) {
    s2.putMessage(mk(hex(m[0]), { ts: now }), env(r), old); s2.putOutManifest(TID, m, { recipients: [B], json: env(r), createdAt: now - 60 * DAY }); s2.markRecipient(TID, m, B, 'relay_accepted');
  }
  assert.deepEqual(s2.pendingRecipients().map((p) => p.mid), [hex('2')]);
  assert.equal(s2.redactOld(30), 1, 'the receipts:false one is complete => redactable (old code kept it forever)');
  assert.equal(s2.getMessage(TID, hex('1')).raw, ''); assert.equal(s2.getMessage(TID, hex('2')).raw, env(true));
  assert.deepEqual(s2.pendingRecipients().map((p) => p.mid), [hex('2')], 'cache invalidated/consistent after redaction');
  s2.markRecipient(TID, hex('2'), B, 'failed', { final: true });
  assert.equal(s2.redactOld(30), 1); assert.deepEqual(s2.pendingRecipients(), []);
});
t('FIX16b usage() is a running counter (bumped by writes) that matches a fresh disk walk; redaction invalidates it', () => {
  const { root, s } = fresh(); const now = 1.7e12; const DAY = 86400000; const s2 = new ThreadStore(root, { now: () => now });
  s2.usage();                                                                                    // start counting
  for (let i = 1; i <= 50; i++) s2.putMessage(mk(H(i), { text: 'x'.repeat(2000 + i), author: i % 2 ? A : B }), 'r', { ...prov, receivedAt: now - 60 * DAY });
  s2.putThreadMeta(TID, { topic: 't' }); s2.putOutManifest(TID, H(1), { recipients: [B], json: 'j', createdAt: 1 }); s2.pinReply(TID, H(2), { mid: H(3), json: 'pin' });
  const fresh1 = new ThreadStore(root, { now: () => now }).usage(); const u = s2.usage();
  assert.deepEqual(u.perAuthor, fresh1.perAuthor); assert.deepEqual(u.perThread, fresh1.perThread);
  assert.equal(u.totalBytes, fresh1.totalBytes, 'running counter == disk walk');
  const before = s2.usage().totalBytes;
  assert.ok(s2.redactOld(30) > 0); assert.ok(s2.usage().totalBytes < before, 'recomputed after redaction');
  // hourly recompute picks up another process' writes
  let n2 = now; const s3 = new ThreadStore(root, { now: () => n2 }); const base = s3.usage().totalBytes;
  new ThreadStore(root).putMessage(mk(H(99), { text: 'y'.repeat(5000) }), 'r', prov);
  assert.equal(s3.usage().totalBytes, base, 'not rescanned within the hour'); n2 += 3600001; assert.ok(s3.usage().totalBytes >= base + 5000);
});
t('FIX16c pendingRecipients() cost does not grow with the number of manifests EVER written (2,000 manifests)', () => {
  const root = mkdtempSync(join(tmpdir(), 'ts-pend-')); let now = 1.7e12; const st = new ThreadStore(root, { now: () => now });
  const td = join(root, 'threads', TID, 'out'); mkdirSync(td, { recursive: true });
  const done = (mid) => JSON.stringify({ v: 1, tid: TID, mid, recipients: [B], json: '{"receipts":true}', createdAt: 1, state: { [B]: { state: 'receipted', since: 1, attempts: 1 } } });
  for (let i = 1; i <= 2000; i++) writeFileSync(join(td, `${H(i)}.json`), done(H(i)));              // 2,000 completed manifests on disk
  for (let i = 5001; i <= 5005; i++) st.putOutManifest(TID, H(i), { recipients: [A], json: '{"receipts":true}', createdAt: 5 });
  const t0 = process.hrtime.bigint(); const first = st.pendingRecipients(); const msFirst = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.equal(first.length, 5);
  const t1 = process.hrtime.bigint(); for (let i = 0; i < 20; i++) st.pendingRecipients(); const msTick = Number(process.hrtime.bigint() - t1) / 1e6 / 20;
  // what the old implementation paid on EVERY tick: parse every manifest
  const t2 = process.hrtime.bigint(); const all = st.listOutManifests(); const msOld = Number(process.hrtime.bigint() - t2) / 1e6;
  console.log(`   timing: rescan ${msFirst.toFixed(1)} ms, cached tick ${msTick.toFixed(2)} ms, old-style full parse ${msOld.toFixed(1)} ms (${all.length} manifests)`);
  assert.ok(msTick < 20, `cached pendingRecipients ${msTick} ms`);
  // freshness: a state change by another instance shows up immediately for cached manifests; new manifests after the rescan interval
  new ThreadStore(root).markRecipient(TID, H(5001), A, 'receipted');
  assert.equal(st.pendingRecipients().length, 4);
  new ThreadStore(root).putOutManifest(TID, H(5100), { recipients: [A], json: '{"receipts":true}', createdAt: 5 });
  assert.equal(st.pendingRecipients().length, 4, 'another process\' new manifest is picked up by the next rescan');
  now += 61000; assert.equal(st.pendingRecipients().length, 5);
  st.markRecipient(TID, H(5002), A, 'receipted'); assert.equal(st.pendingRecipients().length, 4, 'own markRecipient updates the cache at once');
  rmSync(root, { recursive: true, force: true });
});
t('FIX16a put cost is O(1): appending to the index never rewrites it (1,500 messages)', () => {
  const root = mkdtempSync(join(tmpdir(), 'ts-idx-')); const st = new ThreadStore(root);
  const t0 = Date.now(); for (let i = 1; i <= 1500; i++) st.putMessage(mk(H(i), { text: 'z' }), 'r', prov); const ms = Date.now() - t0;
  console.log(`   timing: 1,500 putMessage in ${ms} ms (index lines ${readFileSync(join(root, 'threads', 'index.lines'), 'utf-8').split('\n').length - 1})`);
  assert.equal(readFileSync(join(root, 'threads', 'index.lines'), 'utf-8').split('\n').length - 1, 1500);
  assert.equal(new ThreadStore(root).findMessage(H(1234)).tid, TID);
  rmSync(root, { recursive: true, force: true });
});


// ---------------- second review pass ----------------
t('FIX7 index offset across a rebuild by ANOTHER process: inode change => full reload (old: only the tail past the stale offset was read)', async () => {
  const { root, s } = fresh();
  s.putMessage(mk(H(1)), 'raw', prov); s.putMessage(mk(H(2)), 'raw', prov);
  assert.equal(s._indexSync().map.size, 2);
  const ino0 = statSync(join(root, 'threads', 'index.lines')).ino;
  assert.equal(await run('rebuild2', root), '5');
  assert.notEqual(statSync(join(root, 'threads', 'index.lines')).ino, ino0, 'the file was replaced');
  const ix = s._indexSync();
  const lines = readFileSync(join(root, 'threads', 'index.lines'), 'utf-8').trim().split('\n').map((l) => l.split(' ')[0]);
  assert.equal(lines.length, 5);
  for (const mid of lines) assert.equal(ix.map.get(mid), TID, `indexed ${mid.slice(-3)} straight from the new file`);
  assert.equal(ix.map.has(H(1)), false, 'stale entries of the replaced file are gone');
  rmSync(root, { recursive: true, force: true });
});

t('FIX6 recipient state `held`: accepted, counts as DONE for pending/redact, re-armable by an explicit resend, listed by heldRecipients()', () => {
  const { s } = fresh(); const DAY = 86400000; const now = 1.7e12; const s2 = new ThreadStore(s.a2aRoot, { now: () => now }); const old = { ...prov, receivedAt: now - 60 * DAY };
  const json = JSON.stringify({ a2a: 1, receipts: true });
  s2.putMessage(mk(hex('1'), { ts: now }), json, old); s2.putOutManifest(TID, hex('1'), { recipients: [B], json, createdAt: now - 60 * DAY });
  assert.equal(s2.pendingRecipients().length, 1);
  const r = s2.markRecipient(TID, hex('1'), B, 'held', { lastError: 'recipient_not_authorized' });
  assert.equal(r.state, 'held'); assert.equal(r.attempts, 0, 'a hold is not a send attempt');
  assert.deepEqual(s2.pendingRecipients(), [], 'held is done for pendingRecipients');
  assert.deepEqual(s2.heldRecipients(), [{ tid: TID, mid: hex('1'), recipient: B }]);
  assert.equal(s2.redactOld(30), 1, 'held no longer blocks retention (old: failed non-final blocked forever)');
  // re-arm (what an explicit CLI resend does once authorized again)
  const s3 = new ThreadStore(s.a2aRoot, { now: () => now }); s3.putMessage(mk(hex('2'), { ts: now }), json, old); s3.putOutManifest(TID, hex('2'), { recipients: [B], json, createdAt: now });
  s3.markRecipient(TID, hex('2'), B, 'held'); assert.equal(s3.pendingRecipients().length, 0);
  s3.markRecipient(TID, hex('2'), B, 'pending'); assert.equal(s3.pendingRecipients().length, 1, 'held -> pending re-arms');
  assert.throws(() => s3.markRecipient(TID, hex('2'), B, 'bogus'), (e) => e.code === 'bad_arg');
});

t('FIX5 abortManifest: aborted manifests are never outstanding/retained-blocking; refused once a recipient reached a relay; discardMessage', () => {
  const { s } = fresh(); const json = JSON.stringify({ a2a: 1 });
  s.putMessage(mk(hex('1')), json, prov); s.putOutManifest(TID, hex('1'), { recipients: [B], json });
  assert.equal(s.pendingRecipients().length, 1);
  assert.equal(s.abortManifest(TID, hex('1'), 'enospc'), true); assert.equal(s.abortManifest(TID, hex('1')), true, 'idempotent');
  assert.equal(s.getOutManifest(TID, hex('1')).aborted > 0, true);
  assert.deepEqual(s.pendingRecipients(), []); assert.deepEqual(s.outstandingManifests(), []);
  assert.throws(() => s.markRecipient(TID, hex('1'), B, 'relay_accepted'), (e) => e.code === 'aborted');
  s.putOutManifest(TID, hex('2'), { recipients: [B], json }); s.markRecipient(TID, hex('2'), B, 'relay_accepted');
  assert.equal(s.abortManifest(TID, hex('2')), false, 'a message that reached a relay is real: cannot be aborted');
  assert.equal(s.abortManifest(TID, hex('3')), false, 'no manifest');
  assert.equal(s.discardMessage(TID, hex('1')), true); assert.equal(s.hasMessage(TID, hex('1')), false); assert.equal(s.discardMessage(TID, hex('1')), false);
});

for (const [name, fn] of tests) {
  try { await fn(); console.log(`PASS ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n  ${e.stack || e}`); }
}
console.log(`${tests.length - failed}/${tests.length} passed in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
if (failed) process.exit(1);
console.log('ALL PASSED');
