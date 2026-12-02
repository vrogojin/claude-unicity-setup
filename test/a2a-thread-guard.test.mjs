#!/usr/bin/env node
// Round 12 regression tests: (1) recovery batches are screened per requester, (2) holds are compare-and-set, (3) `release --reviewed`.
// Hermetic: real service + store + Inbox + runtime hold helpers, fake guard function, fake registry.
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';
import { ThreadStore } from '../lib/a2a-thread-store.mjs';
import { ThreadService } from '../lib/a2a-thread-service.mjs';
import { holdContentGuard, holdUnauthorized, claimOutbox, holdTestSeam, sendOutboxRecord, HOLD_LOCK_TIMEOUT } from '../lib/a2a-thread-runtime.mjs';
import { runCli } from '../lib/a2a-thread-cli.mjs';
import { outboundGuardCheck, resetGuardBreaker } from '../lib/a2a-outbound-guard.mjs';
import { sha256hex, pubkeyXOnly } from '../lib/a2a-thread-crypto.mjs';

const SECRET = 'SECRET-PAYLOAD';
const mkPeer = (n) => { const priv = sha256hex(`priv-${n}`); return { priv, hex: pubkeyXOnly(priv) }; };
let seq = 0;
function mk(guard, opts = {}) {
  const clk = { t: Date.now() }; const B = mkPeer('B'); const C = mkPeer('C');
  const root = mkdtempSync(join(tmpdir(), 'a2a-tguard-'));
  const priv = sha256hex('priv-A'); const hex = pubkeyXOnly(priv);
  const inbox = new Inbox(root); const store = new ThreadStore(root, { now: () => clk.t });
  const reg = { status: (h) => ({ authorized: [B.hex, C.hex].includes(h), caps: ['chat'] }) };
  const logs = [];
  const svc = new ThreadService({ a2aRoot: root, inbox, store, selfHex: hex, privHex: priv, cfg: opts.cfg || {}, registry: reg, now: () => clk.t, log: (m) => logs.push(m), outboundGuard: guard, ...(opts.guardEnabled ? { guardEnabled: opts.guardEnabled } : {}) });
  for (const p of [B, C]) store.setPeer(p.hex, { capable: true });
  const made = svc.createMessage({ topic: 't', to: [B.hex, C.hex], text: SECRET });
  return { clk, A: { hex, inbox, store, svc, logs, root }, B, C, made };
}
const outboxFor = (X, to) => X.A.inbox.outboxList((o) => o.to === to.hex && o.kind === 'thread-msg')[0];
const sync = (X, who) => { X.clk.t += 11000; return X.A.svc.processControl({ id: sha256hex(`c${++seq}`), from: who.hex, body: JSON.stringify({ a2a: 1, kind: 'a2a.thread.sync', rid: `rid${String(++seq).padStart(8, '0')}`, tid: X.made.tid, heads: [], want: [] }) }); };
const served = (o) => o.out.flatMap((d) => JSON.parse(d.body).messages).length;
const tests = []; const t = (n, f) => tests.push([n, f]);

t('G1 batch: allow for B, quarantine for C -> C gets no entry, B unaffected, id-only log', () => {
  const X = mk(({ to }) => (to === X_C ? { allow: false, reason: 'quarantine' } : { allow: true, reason: 'pass' }));
  X_C = X.C.hex;
  // A message that already reached B (relay_accepted) and is quarantined for C only (no manifest hold: the guard alone must stop it)
  X.A.store.markRecipient(X.made.tid, X.made.mid, X.B.hex, 'relay_accepted');
  const rc = sync(X, X.C); assert.equal(served(rc), 0, 'C must not receive the screened message via sync');
  assert.ok(!X.A.logs.join('\n').includes(SECRET), 'text never logged');
  const rb = sync(X, X.B); assert.equal(served(rb), 1, "B's copy unaffected");
});
let X_C = null;

t('G1b batch: manifest-held copy is never served to that recipient', () => {
  const X = mk(null);
  X.A.store.markRecipient(X.made.tid, X.made.mid, X.B.hex, 'relay_accepted');
  X.A.store.markRecipient(X.made.tid, X.made.mid, X.C.hex, 'held');
  assert.equal(served(sync(X, X.C)), 0, 'held for C: not served to C');
  assert.equal(served(sync(X, X.B)), 1);
});

t('G2 holdUnauthorized cannot overwrite a content_guard_quarantine (worker paused, CLI quarantines, worker resumes)', () => {
  const X = mk(null);
  const stale = outboxFor(X, X.C);                 // the worker's snapshot (pending), taken before the CLI acts
  holdContentGuard({ inbox: X.A.inbox, store: X.A.store, o: stale });   // CLI quarantines
  holdUnauthorized({ inbox: X.A.inbox, store: X.A.store, o: stale });   // worker resumes with the stale snapshot
  const cur = X.A.inbox.outboxGet(stale.id);
  assert.equal(cur.state, 'held'); assert.equal(cur.lastError, 'content_guard_quarantine');
  assert.equal(claimOutbox(X.A.inbox, stale.id, { states: ['pending', 'held'] }), null, 'quarantine is never re-armed by a claim');
});

t('G2b a stale hold does not touch a record another sender already claimed/sent', () => {
  const X = mk(null);
  const stale = outboxFor(X, X.C);
  const mine = claimOutbox(X.A.inbox, stale.id); assert.ok(mine);
  holdUnauthorized({ inbox: X.A.inbox, store: X.A.store, o: stale });   // stale snapshot has no claimToken of the owner
  assert.equal(X.A.inbox.outboxGet(stale.id).state, 'sending');
  holdUnauthorized({ inbox: X.A.inbox, store: X.A.store, o: mine });    // the owner itself may hold
  assert.equal(X.A.inbox.outboxGet(stale.id).state, 'held');
});

function cliProject(X) {
  const project = mkdtempSync(join(tmpdir(), 'a2a-tguard-proj-'));
  mkdirSync(join(project, '.claude', 'agent'), { recursive: true });
  return project;
}
t('G3 release: guard still blocks -> nothing changes; guard passes -> pending + audit; needs --reviewed', async () => {
  const X = mk(null);
  const project = cliProject(X);
  // point the CLI at the SAME a2a root as X by using the same project dir
  const root = inboxRootFor(project);
  const inbox = new Inbox(root); const store = new ThreadStore(root);
  const clk = { t: Date.now() }; const priv = sha256hex('priv-A'); const hex = pubkeyXOnly(priv);
  const svc = new ThreadService({ a2aRoot: root, inbox, store, selfHex: hex, privHex: priv, cfg: {}, registry: { status: () => ({ authorized: true, caps: ['chat'] }) }, now: () => Date.now() });
  store.setPeer(X.C.hex, { capable: true });
  const made = svc.createMessage({ topic: 't', to: [X.C.hex], text: SECRET });
  const o = inbox.outboxList((x) => x.kind === 'thread-msg')[0];
  holdContentGuard({ inbox, store, o });
  const errs = []; const outs = [];
  const run = (argv, guard) => runCli(argv, { out: (s) => outs.push(s), err: (s) => errs.push(s), guard });
  assert.equal(await run(['release', o.id, '--project', project], () => ({ allow: true })), 2, 'needs --reviewed');
  assert.equal(inbox.outboxGet(o.id).state, 'held');
  assert.equal(await run(['release', o.id, '--reviewed', '--project', project], () => ({ allow: false, reason: 'quarantine' })), 2);
  assert.equal(inbox.outboxGet(o.id).state, 'held', 'guard still blocks: unchanged');
  assert.equal(await run(['release', o.id, '--reviewed', '--project', project], () => ({ allow: true, reason: 'pass' })), 0);
  const cur = inbox.outboxGet(o.id); assert.equal(cur.state, 'pending'); assert.equal(cur.lastError, undefined);
  assert.equal(store.getOutManifest(made.tid, made.mid).state[X.C.hex].state, 'pending');
  assert.ok(errs.some((e) => /AUDIT/.test(e)) && !errs.concat(outs).join('\n').includes(SECRET));
  // a non-quarantined record is refused
  assert.equal(await run(['release', o.id, '--reviewed', '--project', project], () => ({ allow: true })), 2);
});

// ---- round 13: a hanging guard cannot freeze the serve path ----
const DL = 700;
function hangingGuardProject() {
  const d = mkdtempSync(join(tmpdir(), 'a2a-hang-')); mkdirSync(join(d, '.claude', 'hooks'), { recursive: true }); mkdirSync(join(d, '.claude', 'agent'), { recursive: true });
  writeFileSync(join(d, '.claude', 'hooks', 'sif-guard.sh'), '#!/bin/bash\ncat >/dev/null\nsleep 60\n', { mode: 0o755 });
  writeFileSync(join(d, '.claude', 'agent', 'config.json'), JSON.stringify({ sif: { enabled: true, required: true } }));
  return d;
}
function mkMany(n) {
  const d = hangingGuardProject(); resetGuardBreaker();
  const X = mk(({ to, text }) => outboundGuardCheck({ project: d, to, text, timeoutMs: DL }));
  const mids = [X.made.mid];
  for (let i = 1; i < n; i++) mids.push(X.A.svc.createMessage({ tid: X.made.tid, text: `m${i}`, to: [X.B.hex, X.C.hex] }).mid);
  for (const m of mids) { X.A.store.markRecipient(X.made.tid, m, X.B.hex, 'relay_accepted'); X.A.store.markRecipient(X.made.tid, m, X.C.hex, 'relay_accepted'); }
  return X;
}
t('H1 hanging guard + 50 serve requests finish in < 3 deadlines in total (breaker); requester sees nothing leaked', () => {
  delete process.env.A2A_GUARD_BREAKER_SEC; const X = mkMany(4); const t0 = Date.now();
  for (let i = 0; i < 50; i++) assert.equal(served(sync(X, X.B)), 0);
  const el = Date.now() - t0; assert.ok(el < 3 * DL, `50 serves took ${el} ms (limit ${3 * DL})`);
});
t('H2 breaker disabled: one serve call is bounded by the per-call budget (2 expirations), rest omitted', () => {
  process.env.A2A_GUARD_BREAKER_SEC = '0';
  try {
    const X = mkMany(8); const t0 = Date.now(); const r = sync(X, X.B); const el = Date.now() - t0;
    assert.equal(served(r), 0); assert.ok(el < 3 * DL, `serve call took ${el} ms with 8 entries (limit ${3 * DL})`);
    assert.ok(X.A.logs.some((l) => /omitted \(gap\)/.test(l)), X.A.logs.join('\n')); assert.ok(!X.A.logs.join('\n').includes(SECRET));
  } finally { delete process.env.A2A_GUARD_BREAKER_SEC; }
});

// ---- round 14: bounded serve screening ----
function mkN(n, guard, opts) {
  const X = mk(guard, opts); const mids = [X.made.mid];
  for (let i = 1; i < n; i++) mids.push(X.A.svc.createMessage({ tid: X.made.tid, text: `m${i}`, to: [X.B.hex, X.C.hex] }).mid);
  for (const m of mids) { X.A.store.markRecipient(X.made.tid, m, X.B.hex, 'relay_accepted'); X.A.store.markRecipient(X.made.tid, m, X.C.hex, 'relay_accepted'); }
  return X;
}
t('R14-1 guard not enabled: zero guard calls, serve completes quickly', () => {
  let calls = 0; const X = mkN(60, () => { calls++; return { allow: true, reason: 'pass' }; }, { guardEnabled: () => false });
  const t0 = Date.now(); const r = sync(X, X.B); assert.equal(calls, 0); assert.equal(served(r), 60); assert.ok(Date.now() - t0 < 2000);
});
t('R14-2 only entries that fit the batch are screened (capacity 2 parts x 4 msgs)', () => {
  let calls = 0; const X = mkN(40, () => { calls++; return { allow: true, reason: 'pass' }; }, { cfg: { batchMaxMsgs: 4, batchMaxParts: 2 } });
  const r = sync(X, X.B); assert.equal(served(r), 8); assert.ok(calls <= 8, `screened ${calls}`);
});
t('R14-3 verdict cache: repeated syncs do not grow the call count; quarantine stays omitted', () => {
  let calls = 0; let X;
  X = mkN(6, ({ to, text }) => { calls++; return text.includes('m3') ? { allow: false, reason: 'quarantine' } : { allow: true, reason: 'pass' }; });
  assert.equal(served(sync(X, X.B)), 5); const c1 = calls; assert.ok(c1 >= 6);
  assert.equal(served(sync(X, X.B)), 5); assert.equal(calls, c1, 'cached');
});
t('R14-4 unavailable/expired verdicts are not cached', () => {
  let calls = 0; const X = mkN(2, () => { calls++; return { allow: false, reason: 'guard_unavailable', unavailable: true }; });
  sync(X, X.B); const c1 = calls; sync(X, X.B); assert.ok(calls > c1);
});
t('R14-5 slow guard (400 ms each): serve stops after the 1500 ms budget; cooldown blocks an immediate repeat', () => {
  let calls = 0; let X;
  X = mkN(12, () => { calls++; X.clk.t += 400; return { allow: true, reason: 'pass' }; });
  const r = sync(X, X.B); assert.equal(calls, 4); assert.equal(served(r), 4);
  assert.ok(X.A.logs.some((l) => /omitted \(gap\)/.test(l)));
  const r2 = sync(X, X.B); assert.equal(calls, 4, 'cooldown: no new guard call'); assert.equal(served(r2), 4, 'cached verdicts still served');
  X.clk.t += 31000; sync(X, X.B); assert.ok(calls > 4, 'cooldown over');
});

// ---- round 15: release --reviewed is ordered against a concurrent re-quarantine ----
t('R15-2 release then immediate re-quarantine (fault point after the outbox update): outbox AND manifest stay held', async () => {
  const X = mk(null);
  const project = cliProject(X); const root = inboxRootFor(project);
  const inbox = new Inbox(root); const store = new ThreadStore(root);
  const priv = sha256hex('priv-A'); const hex = pubkeyXOnly(priv);
  const svc = new ThreadService({ a2aRoot: root, inbox, store, selfHex: hex, privHex: priv, cfg: {}, registry: { status: () => ({ authorized: true, caps: ['chat'] }) }, now: () => Date.now() });
  store.setPeer(X.C.hex, { capable: true });
  const made = svc.createMessage({ topic: 't', to: [X.C.hex], text: SECRET });
  const o = inbox.outboxList((x) => x.kind === 'thread-msg')[0];
  holdContentGuard({ inbox, store, o });
  const errs = [];
  const rc = await runCli(['release', o.id, '--reviewed', '--project', project], { out() {}, err: (s) => errs.push(s), guard: () => ({ allow: true }),
    afterOutboxRelease: () => { const cur = inbox.outboxGet(o.id); assert.equal(cur.state, 'pending'); holdContentGuard({ inbox, store, o: cur }); } });
  assert.equal(rc, 0);
  assert.equal(inbox.outboxGet(o.id).state, 'held');
  assert.equal(store.getOutManifest(made.tid, made.mid).state[X.C.hex].state, 'held', 'the newer manifest hold must survive the release');
});
t('R15-2b release CAS: record re-held before the CLI update -> nothing released, manifest untouched', async () => {
  const X = mk(null);
  const project = cliProject(X); const root = inboxRootFor(project);
  const inbox = new Inbox(root); const store = new ThreadStore(root);
  const priv = sha256hex('priv-A'); const hex = pubkeyXOnly(priv);
  const svc = new ThreadService({ a2aRoot: root, inbox, store, selfHex: hex, privHex: priv, cfg: {}, registry: { status: () => ({ authorized: true, caps: ['chat'] }) }, now: () => Date.now() });
  store.setPeer(X.C.hex, { capable: true });
  const made = svc.createMessage({ topic: 't', to: [X.C.hex], text: SECRET });
  const o = inbox.outboxList((x) => x.kind === 'thread-msg')[0];
  holdContentGuard({ inbox, store, o });
  const errs = [];
  // the guard re-screen is the pause point: the record is released+requarantined by someone else meanwhile (state sent)
  const rc = await runCli(['release', o.id, '--reviewed', '--project', project], { out() {}, err: (s) => errs.push(s), guard: () => { inbox.outboxUpdate(o.id, (x) => { x.state = 'pending'; delete x.lastError; return x; }); holdContentGuard({ inbox, store, o: inbox.outboxGet(o.id) }); return { allow: true }; } });
  assert.equal(rc, 2); assert.ok(errs.some((e) => /nothing released/.test(e)));
  assert.equal(inbox.outboxGet(o.id).state, 'held'); assert.ok(inbox.outboxGet(o.id).holdGen > (o.holdGen || 0), 'new hold generation');
  assert.equal(store.getOutManifest(made.tid, made.mid).state[X.C.hex].state, 'held');
});
t('R18-F9 second release + re-quarantine during screening: the first release must not clear the newer hold', async () => {
  const X = mk(null);
  const project = cliProject(X); const root = inboxRootFor(project);
  const inbox = new Inbox(root); const store = new ThreadStore(root);
  const priv = sha256hex('priv-A'); const hex = pubkeyXOnly(priv);
  const svc = new ThreadService({ a2aRoot: root, inbox, store, selfHex: hex, privHex: priv, cfg: {}, registry: { status: () => ({ authorized: true, caps: ['chat'] }) }, now: () => Date.now() });
  store.setPeer(X.C.hex, { capable: true });
  svc.createMessage({ topic: 't', to: [X.C.hex], text: SECRET });
  const o = inbox.outboxList((x) => x.kind === 'thread-msg')[0];
  holdContentGuard({ inbox, store, o });
  const gen1 = inbox.outboxGet(o.id).holdGen; assert.ok(gen1 >= 1);
  const errs = [];
  const rc = await runCli(['release', o.id, '--reviewed', '--project', project], { out() {}, err: (s) => errs.push(s), guard: () => {
    // a second operator releases, then the worker re-quarantines, all while the first screen is pending
    inbox.outboxUpdate(o.id, (x) => { x.state = 'pending'; delete x.lastError; return x; });
    holdContentGuard({ inbox, store, o: inbox.outboxGet(o.id) }); return { allow: true }; } });
  assert.equal(rc, 2); const cur = inbox.outboxGet(o.id);
  assert.equal(cur.state, 'held'); assert.equal(cur.lastError, 'content_guard_quarantine'); assert.equal(cur.holdGen, gen1 + 1);
});
t('R18-F7 plain reply held as guard_unavailable is re-armed by `resend <id>` (CAS, attempts kept)', async () => {
  const X = mk(null);
  const project = cliProject(X); const root = inboxRootFor(project); const inbox = new Inbox(root);
  const id = sha256hex('plain-r1').slice(0, 32);
  inbox.outboxPut({ id, kind: 'reply', to: X.C.hex, convId: 'c', msgId: sha256hex('m1'), body: JSON.stringify({ text: 'hi' }), state: 'held', lastError: 'guard_unavailable', attempts: 2, guardDeferrals: 7 });
  const errs = [];
  assert.equal(await runCli(['resend', id.slice(0, 12), '--project', project], { out() {}, err: (s) => errs.push(s) }), 0);
  const r = inbox.outboxGet(id);
  assert.equal(r.state, 'pending'); assert.equal(r.attempts, 2); assert.equal(r.guardDeferrals, undefined); assert.ok(r.nextAttemptAt <= Date.now());
  // second call: no longer held -> refused, nothing changed
  assert.equal(await runCli(['resend', id, '--project', project], { out() {}, err() {} }), 2);
  // a content quarantine is never re-armed by resend
  const id2 = sha256hex('plain-r2').slice(0, 32);
  inbox.outboxPut({ id: id2, kind: 'reply', to: X.C.hex, convId: 'c', msgId: sha256hex('m2'), body: '{}', state: 'held', lastError: 'content_guard_quarantine' });
  assert.equal(await runCli(['resend', id2, '--project', project], { out() {}, err() {} }), 2);
  assert.equal(inbox.outboxGet(id2).state, 'held');
});

// ---- round 19 ----
t('R19-A2 hold + manifest markHeld run under the manifest lock: a release cannot interleave between them', () => {
  const X = mk(null); const o = outboxFor(X, X.B); const mid = X.made.mid;
  let excluded = false;
  holdTestSeam.betweenSteps = () => {
    // mid-hold: the manifest lock is held, so a concurrent release (which takes mf-<mid> first) cannot proceed
    try { X.A.inbox.withLock(`mf-${mid}`, () => {}, { timeoutMs: 150 }); } catch { excluded = true; }
  };
  try { assert.equal(holdContentGuard({ inbox: X.A.inbox, store: X.A.store, o }), true); } finally { holdTestSeam.betweenSteps = null; }
  assert.ok(excluded, 'mf lock held across both steps');
  assert.equal(X.A.inbox.outboxGet(o.id).state, 'held');
  assert.equal(X.A.store.getOutManifest(X.made.tid, mid).state[X.B.hex].state, 'held');
  // lock released afterwards (no inversion / leak)
  X.A.inbox.withLock(`mf-${mid}`, () => {}, { timeoutMs: 150 });
});
t('R19-A4 resend <msg-id> is not made ambiguous by a sibling receipt sharing the msgId', async () => {
  const X = mk(null); const project = cliProject(X); const inbox = new Inbox(inboxRootFor(project));
  const mid = sha256hex('shared-msg').slice(0, 32); const id = sha256hex('plain-a4').slice(0, 32);
  inbox.outboxPut({ id, kind: 'reply', to: X.C.hex, convId: 'c', msgId: mid, body: JSON.stringify({ text: 'hi' }), state: 'held', lastError: 'guard_unavailable' });
  inbox.outboxPut({ id: sha256hex('rcpt-a4').slice(0, 32), kind: 'receipt', to: X.C.hex, convId: 'c', msgId: mid, body: '{}', state: 'sent' });
  assert.equal(await runCli(['resend', mid.slice(0, 12), '--project', project], { out() {}, err() {} }), 0);
  assert.equal(inbox.outboxGet(id).state, 'pending');
});

// ---- round 18 ----
t('R18-F3b a fail-open pass is never cached (second serve re-asks the guard); a clean pass still is', () => {
  let calls = 0; let mode = 'failopen';
  const X = mk(() => { calls++; return mode === 'failopen' ? { allow: true, reason: 'x_failopen', failopen: true } : { allow: true, reason: 'pass' }; });
  X.A.store.markRecipient(X.made.tid, X.made.mid, X.B.hex, 'relay_accepted');
  assert.equal(served(sync(X, X.B)), 1); const c1 = calls; assert.ok(c1 >= 1);
  assert.equal(served(sync(X, X.B)), 1); assert.ok(calls > c1, 'fail-open verdict must not be cached');
  mode = 'clean'; assert.equal(served(sync(X, X.B)), 1); const c2 = calls;
  assert.equal(served(sync(X, X.B)), 1); assert.equal(calls, c2, 'a clean verdict is cached');
});
const reqSync = (X, who, n, cursor) => { X.clk.t += 11000; return X.A.svc.processControl({ id: sha256hex(`rq${n}${++seq}`), from: who.hex, body: JSON.stringify({ a2a: 1, kind: 'a2a.thread.sync', rid: `rid${String(n).padStart(4, '0')}${String(++seq).padStart(8, '0')}`, tid: X.made.tid, heads: [], want: [], ...(cursor ? { cursor } : {}) }) }); };
t('R19-F8 closure cap: 1300 permanently unservable (redacted) entries then a live one are reached by ONE honest request', () => {
  const X = mk(null);
  const red = new Set([X.made.mid]);
  for (let i = 1; i < 1300; i++) red.add(X.A.svc.createMessage({ tid: X.made.tid, text: `u${i}`, to: [X.B.hex, X.C.hex] }).mid);
  const live = X.A.svc.createMessage({ tid: X.made.tid, text: 'live', to: [X.B.hex, X.C.hex] }).mid;
  X.A.store.markRecipient(X.made.tid, live, X.B.hex, 'relay_accepted');
  const orig = X.A.store.getMessage.bind(X.A.store);
  X.A.store.getMessage = (tid, mid) => { const r = orig(tid, mid); return r && red.has(mid) ? { ...r, redacted: 'x', raw: '' } : r; };
  const o = reqSync(X, X.B, 1);
  assert.ok(o.out.length, 'must answer');
  const b = JSON.parse(o.out.at(-1).body);
  assert.deepEqual(b.messages.map((m) => m.id), [live], 'the live message is reached in one request');
});
t('R19-T1 a temporary skip (slow guard budget) never advances the cursor beyond the skipped entry; a later request serves it', () => {
  let slow = true; let X;
  X = mk(() => { if (slow) { slow = false; X.clk.t += 100000; } return { allow: true, reason: 'pass' }; }, { cfg: { batchMaxMsgs: 1, batchMaxParts: 2 } });
  const mids = [X.made.mid];
  for (let i = 1; i < 12; i++) mids.push(X.A.svc.createMessage({ tid: X.made.tid, text: `m${i}`, to: [X.B.hex, X.C.hex] }).mid);
  for (const m of mids) X.A.store.markRecipient(X.made.tid, m, X.B.hex, 'relay_accepted');
  const o1 = reqSync(X, X.B, 1); const b1 = JSON.parse(o1.out.at(-1).body);
  assert.deepEqual(b1.messages.map((m) => m.id), [mids[0]], 'only the first was screened before the budget ran out');
  assert.equal(b1.cursor, mids[0], 'cursor stops before the first temporarily dropped entry');
  X.clk.t += 1000000;   // cooldown over
  const o2 = reqSync(X, X.B, 2, b1.cursor); const got = o2.out.flatMap((d) => JSON.parse(d.body).messages.map((m) => m.id));
  assert.ok(got.includes(mids[1]), 'the skipped entry is served by the follow-up');
});
t('R19-T1b / R20 a temporary skip as the very first entry of a TRUNCATED answer still yields a continuation cursor (last packed entry), and the rest is reached', () => {
  let X; X = mk(({ text }) => (/SECRET/.test(text) ? { allow: false, reason: 'x', unavailable: true } : { allow: true, reason: 'pass' }), { cfg: { batchMaxMsgs: 1, batchMaxParts: 1 } });
  const mids = [X.made.mid];
  for (let i = 1; i < 5; i++) mids.push(X.A.svc.createMessage({ tid: X.made.tid, text: `m${i}`, to: [X.B.hex, X.C.hex] }).mid);
  for (const m of mids) X.A.store.markRecipient(X.made.tid, m, X.B.hex, 'relay_accepted');
  let cursor; const got = [];
  for (let r = 0; r < 8; r++) {
    const o = reqSync(X, X.B, r + 1, cursor); if (!o.out.length) break;
    const b = JSON.parse(o.out.at(-1).body); got.push(...b.messages.map((m) => m.id));
    if (!b.cursor) break; cursor = b.cursor;
    assert.ok(mids.includes(cursor));
  }
  assert.deepEqual(got, mids.slice(1), 'all later messages are served in bounded steps although the genesis stays unavailable');
});
t('R19-T2 an empty-messages batch (cursor-only) is rejected as bad_messages', async () => {
  const { validateControl } = await import('../lib/a2a-thread.mjs');
  const r = validateControl(JSON.stringify({ a2a: 1, kind: 'a2a.thread.batch', rid: 'r'.repeat(16), tid: 'a'.repeat(64), messages: [], part: 1, of: 1, cursor: 'c'.repeat(64) }), { transportSender: 'b'.repeat(64) });
  assert.equal(r.ok, false); assert.equal(r.reason, 'bad_messages');
});

// ---- round 20 ----
t('R20-L2 a hold that could not be applied (manifest lock timeout) re-arms the claim to pending, reports hold_lock_timeout, never a hold', async () => {
  const X = mk(null); const o0 = outboxFor(X, X.B); const mid = X.made.mid; const ib = X.A.inbox;
  const o = claimOutbox(ib, o0.id, { states: ['pending'] }); assert.equal(o.state, 'sending');
  let sends = 0; const logs = [];
  holdTestSeam.lockTimeoutMs = 150;
  try {
    const r = await ib.withLock(`mf-${mid}`, () => sendOutboxRecord({ inbox: ib, store: X.A.store, o, helper: 'x', identityFile: 'x', relays: [], send: async () => { sends++; return { ok: true, eventId: 'e' }; }, guard: () => ({ allow: false, reason: 'quarantine' }), log: (m) => logs.push(m) }));
    assert.equal(r.error, HOLD_LOCK_TIMEOUT); assert.equal(r.held, false); assert.equal(r.relayAccepted, false); assert.equal(r.retry, true);
  } finally { holdTestSeam.lockTimeoutMs = 0; }
  const cur = ib.outboxGet(o.id);
  assert.equal(cur.state, 'pending', 'claim released, not stranded in sending'); assert.equal(cur.claimToken, undefined); assert.equal(cur.holdRetries, 1);
  assert.ok(cur.nextAttemptAt > Date.now() && cur.nextAttemptAt <= Date.now() + 6000, 'short retry time');
  assert.equal(sends, 0); assert.notEqual(cur.lastError, 'content_guard_quarantine');
  assert.ok(logs.some((m) => /hold not applied \(manifest lock timeout\)/.test(m)), logs.join('|'));
  // fenced: a record someone else now owns is left alone
  const o2 = claimOutbox(ib, o.id, { states: ['pending'] }); const { rearmAfterHoldTimeout } = await import('../lib/a2a-thread-runtime.mjs');
  assert.equal(rearmAfterHoldTimeout(ib, { ...o2, claimToken: 'someone-else' }), false); assert.equal(ib.outboxGet(o.id).state, 'sending');
});

let failed = 0;
for (const [name, fn] of tests) { try { await fn(); console.log(`PASS ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n  ${(e && e.stack) || e}`); } }
console.log(failed ? `${failed} FAILED` : 'ALL PASSED'); process.exit(failed ? 1 : 0);
