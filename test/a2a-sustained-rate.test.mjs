#!/usr/bin/env node
// Sustained legitimate-rate gate for the thread layer (owner requirement: free real-time conversation between AUTHORIZED agents at
// up to 10 msg/min per direction with >= 3x headroom, nothing throttled/skipped/flagged/struck by a limiter; abuse by unauthorized peers
// and floods stays bounded). Hermetic: real ThreadService/ThreadStore/Inbox, injected virtual clock, fake registry.
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { makeRegistry } from '../lib/a2a-thread-runtime.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { Inbox } from '../lib/a2a-inbox.mjs';
import { ThreadStore } from '../lib/a2a-thread-store.mjs';
import { ThreadService } from '../lib/a2a-thread-service.mjs';
import { buildMessage } from '../lib/a2a-thread.mjs';
import { sha256hex, pubkeyXOnly } from '../lib/a2a-thread-crypto.mjs';

process.env.A2A_UNAUTH_PER_SENDER = '0';      // the inbox intake quota for unauthorized senders is a different layer (tested elsewhere); here only the thread limiters
const roots = [];
const T0 = 1800000000000;
const MIN = 60000;
let seq = 0;
const stat = { maxMsgPerMinPerDir: 0, maxMsgPerMinPerThread: 0, maxNewThreadsPerHour: 0, maxNewThreadsPerMin: 0, threadsTotal: 0, maxInvalidPerMin: 0, messages: 0 };

function mkAgent(name, clk, authorized = [], cfg = {}) {
  const base = mkdtempSync(join(tmpdir(), 'a2a-rate-')); roots.push(base); const root = join(base, 'a2a');
  const priv = sha256hex(`rate-priv-${name}`); const hex = pubkeyXOnly(priv);
  const inbox = new Inbox(root); const store = new ThreadStore(root, { now: () => clk.t });
  const reg = { set: new Set(authorized), status(h) { return { authorized: this.set.has(h), caps: ['chat'] }; } };
  Object.defineProperty(reg, 'add', { value(h) { this.set.add(h); } });
  const regFile = join(base, 'agent-registry.json');
  const syncReg = () => { try { writeFileSync(regFile, JSON.stringify({ agents: Object.fromEntries([...reg.set].map((h) => [h, { status: 'authorized', pubkey: h }])) })); } catch { /* ignore */ } };
  syncReg();
  const svc = new ThreadService({ a2aRoot: root, inbox, store, selfHex: hex, privHex: priv, cfg, registry: reg, now: () => clk.t, log: () => {} });
  return { name, root, syncReg, priv, hex, inbox, store, reg, svc, clk, results: [] };
}
function recv(A, fromHex, built, route = 'live') {
  const id = route === 'live' ? sha256hex(`wrap${++seq}`) : built.mid;
  const r = A.inbox.put({ id, type: 'dm', from: fromHex, to: A.hex, content: built.json, wrap_created_at: Math.floor(A.clk.t / 1000) }, { route, to: A.hex });
  if (r.status !== 'new') return null;          // a duplicate envelope never reaches the thread layer (inbox dedup)
  A.inbox.stage(r.id, 'classified');
  A.inbox.stage(r.id, 'queued', { verdict: { wake: true, kind: JSON.parse(built.json).kind, skill: '', inReplyTo: '' } });
  return r.id;
}
function step(A, id) {
  const rec = A.inbox.get(id);
  const r = A.svc.admit(rec);
  if (r.action === 'hold') A.inbox.update(id, (x) => { x.nextAttemptAt = r.until; return x; });
  else if (r.action === 'skip') A.inbox.stage(id, 'skipped', { reason: 'thread' });
  else if (r.action === 'context') A.inbox.update(id, (x) => { x.state = 'context_only'; return x; });
  else A.inbox.stage(id, 'dispatched');
  A.results.push({ id, r });
  if (['deliver', 'context'].includes(r.action) && r.thread) A.svc.release(r.thread.mid);
  return r;
}
function drain(A) {
  for (let i = 0; i < 5000; i++) {
    const next = A.inbox.list((r) => r.state === 'queued' && r.verdict && r.verdict.wake && !(r.nextAttemptAt > A.clk.t))[0];
    if (!next) break;
    step(A, next.id);
  }
}
const deliver = (R, from, built) => { const id = recv(R, from.hex, built); if (id) step(R, id); drain(R); };
const badFlags = (r) => (r.flags || []).filter((f) => /^(thread_limit|thread_budget|thread_invalid|gap|inherited_gap|gap_budget|gap_cap)/.test(f) || /rate|flood/.test(f));
const mkPeer = (name) => { const priv = sha256hex(`rate-priv-${name}`); return { name, priv, hex: pubkeyXOnly(priv) }; };
const strikesOf = (A) => A.svc.stats().strikesTotal;

let failed = 0;
const tests = [];
const t = (name, fn) => tests.push([name, fn]);

t('1. 20 msg/min each direction for 30 virtual minutes (1200 msgs), branching replies, rotating threads: nothing limited/flagged/struck', () => {
  const clk = { t: T0 };
  const A = mkAgent('A', clk); const B = mkAgent('B', clk, [A.hex]); A.reg.set.add(B.hex); A.syncReg();
  const tids = [];
  const queue = [];                                   // in-flight deliveries (3.5 s latency => concurrent branches)
  const flush = () => { queue.sort((x, y) => x.due - y.due); while (queue.length && queue[0].due <= clk.t) { const q = queue.shift(); deliver(q.to, q.from, q.m); } };
  const sendFrom = (S, R, n) => {
    flush();
    let tid = null;
    if (n % 100 === 0 || !tids.length || !tids.some((x) => S.store.hasThread(x))) { const g = S.svc.createMessage({ topic: `t${tids.length}`, to: [R.hex], text: 'start' }); tids.push(g.tid); queue.push({ due: clk.t + 3500, to: R, from: S, m: g }); return g; }
    const usable = tids.filter((x) => S.store.hasThread(x)); tid = usable[n % usable.length];
    const m = S.svc.createMessage({ tid, to: [R.hex], text: `msg ${n}` });
    queue.push({ due: clk.t + 3500, to: R, from: S, m });
    return m;
  };
  let n = 0; const perMinDir = new Map(); const perMinThread = new Map();
  for (let i = 0; i < 600; i++) {
    clk.t = T0 + i * 3000;
    const m1 = sendFrom(A, B, n++); const m2 = (clk.t += 1500, sendFrom(B, A, n++));
    for (const [S, m] of [[A, m1], [B, m2]]) {
      const k = `${S.name}|${Math.floor((clk.t - T0) / MIN)}`; perMinDir.set(k, (perMinDir.get(k) || 0) + 1);
      const k2 = `${m.tid}|${Math.floor((clk.t - T0) / MIN)}`; perMinThread.set(k2, (perMinThread.get(k2) || 0) + 1);
    }
  }
  clk.t += 10000; flush(); drain(A); drain(B);
  stat.maxMsgPerMinPerDir = Math.max(stat.maxMsgPerMinPerDir, ...perMinDir.values());
  stat.maxMsgPerMinPerThread = Math.max(stat.maxMsgPerMinPerThread, ...perMinThread.values());
  stat.messages += 1200; stat.threadsTotal += tids.length;
  for (const R of [A, B]) {
    assert.ok(R.results.length >= 600, `${R.name} processed ${R.results.length}`);
    for (const { r } of R.results) { assert.equal(r.action, 'deliver', `unexpected action ${r.action} ${JSON.stringify(r.flags)}`); assert.deepEqual(badFlags(r), []); }
    const st = R.svc.stats();
    assert.equal(st.limitHits, 0); assert.equal(st.ignoredPeers, 0); assert.equal(st.strikesTotal, 0); assert.equal(st.lostPlaceholders, 0);
    assert.equal(R.inbox.list((x) => x.state === 'skipped').length, 0);
    assert.equal(R.inbox.list((x) => x.state === 'queued').length, 0, 'nothing left held');
    assert.equal(R.svc._counters.invalidControl, 0);
  }
  // convergence: both sides hold the same message sets per thread
  for (const tid of tids) {
    const a = A.store.listMessages(tid).map((r) => r.msg.mid).sort(); const b = B.store.listMessages(tid).map((r) => r.msg.mid).sort();
    assert.deepEqual(a, b, 'graph converges');
  }
  assert.ok(A.store.listMessages(tids[0]).length > 100);
  assert.ok(stat.maxMsgPerMinPerDir >= 20);
});

t('2. burst: 30 messages in one virtual minute from one authorized peer (and 60/min in one thread) are all admitted', () => {
  const clk = { t: T0 }; const X = mkPeer('X'); const A = mkAgent('A', clk, [X.hex]);
  const g = buildMessage({ privHex: X.priv, ts: clk.t, kind: 'a2a.message', tid: null, topic: 'b', participants: [A.hex, X.hex].sort(), to: [A.hex], text: 'g' });
  deliver(A, X, g);
  let prev = g.mid;
  for (let i = 0; i < 60; i++) {
    clk.t += 1000;
    const m = buildMessage({ privHex: X.priv, ts: clk.t, kind: 'a2a.message', tid: g.mid, parents: [prev], to: [A.hex], text: `b${i}` });
    deliver(A, X, m); prev = m.mid;
  }
  stat.maxMsgPerMinPerDir = Math.max(stat.maxMsgPerMinPerDir, 60); stat.maxMsgPerMinPerThread = Math.max(stat.maxMsgPerMinPerThread, 60);
  assert.equal(A.results.length, 61);
  for (const { r } of A.results) { assert.equal(r.action, 'deliver'); assert.deepEqual(badFlags(r), []); }
  assert.equal(A.svc.stats().limitHits, 0);
});

t('3. 300 threads with one peer over virtual days (beyond the old lifetime cap of 200) are all admitted; 100 threads in one hour too', () => {
  const clk = { t: T0 }; const X = mkPeer('X'); const A = mkAgent('A', clk, [X.hex]);
  for (let i = 0; i < 300; i++) {
    clk.t = T0 + i * 3 * 3600000;                                     // one thread / 3 h => ~37 virtual days
    const g = buildMessage({ privHex: X.priv, ts: clk.t, kind: 'a2a.message', tid: null, topic: `d${i}`, participants: [A.hex, X.hex].sort(), to: [A.hex], text: 'g' });
    deliver(A, X, g);
  }
  assert.equal(A.results.length, 300);
  for (const { r } of A.results) { assert.equal(r.action, 'deliver'); assert.deepEqual(badFlags(r), []); }
  assert.equal(A.svc.stats().limitHits, 0);
  stat.threadsTotal += 300;
  for (let i = 0; i < 100; i++) {
    clk.t += 30000;                                                   // 120/hour
    const g = buildMessage({ privHex: X.priv, ts: clk.t, kind: 'a2a.message', tid: null, topic: `h${i}`, participants: [A.hex, X.hex].sort(), to: [A.hex], text: 'g' });
    deliver(A, X, g);
  }
  stat.maxNewThreadsPerHour = Math.max(stat.maxNewThreadsPerHour, 100); stat.maxNewThreadsPerMin = Math.max(stat.maxNewThreadsPerMin, 2);
  assert.equal(A.results.length, 400);
  for (const { r } of A.results) assert.equal(r.action, 'deliver');
  assert.equal(A.svc.stats().limitHits, 0);
});

t('4. fast conversation with duplicates, an out-of-order pair and a lost-then-recovered message: no strike, no ignore, all delivered', () => {
  const clk = { t: T0 };
  const A = mkAgent('A', clk); const B = mkAgent('B', clk, [A.hex]); A.reg.set.add(B.hex); A.syncReg();
  const accepted = (m) => { B.store.markRecipient(m.tid, m.mid, A.hex, 'relay_accepted'); return m; };
  const g = accepted(B.svc.createMessage({ topic: 'x', to: [A.hex], text: 'g' })); deliver(A, B, g);
  const mk = (txt) => { clk.t += 2000; return accepted(B.svc.createMessage({ tid: g.tid, to: [A.hex], text: txt })); };
  const m1 = mk('1'); deliver(A, B, m1); deliver(A, B, m1); deliver(A, B, m1);                // duplicates
  const m2 = mk('2'); const m3 = mk('3');
  deliver(A, B, m3); assert.ok(A.inbox.list((x) => x.state === 'queued').length >= 1, 'child held'); clk.t += 1000; deliver(A, B, m2);   // out of order
  assert.equal(A.inbox.list((x) => x.state === 'queued').length, 0);
  const m4 = mk('4'); const m5 = mk('5');                                                      // m4 is LOST, m5 arrives
  deliver(A, B, m5);
  assert.equal(A.inbox.list((x) => x.state === 'queued').length, 1);
  clk.t += 20000;
  const tk = A.svc.tick(); clk.t += 20000; const tk2 = A.svc.tick();
  assert.ok(tk.sent + tk2.sent >= 1, 'recovery asked');
  if (process.env.RATE_DEBUG) console.log('dbg', tk, tk2, A.inbox.outboxList((x) => true).map((x) => x.kind));
  let served = 0;
  for (const o of A.inbox.outboxList((x) => x.kind === 'thread-ctl')) {
    const out = B.svc.processControl({ id: sha256hex(`c${++seq}`), from: A.hex, body: o.body });
    for (const ob of (out.out || [])) {
      const bo = A.svc.processControl({ id: sha256hex(`c${++seq}`), from: B.hex, body: ob.body });
      if (process.env.RATE_DEBUG) console.log('dbg out', JSON.stringify(out).slice(0,200), JSON.stringify(bo).slice(0,200));
      if (bo.ingested) served += bo.ingested;
    }
  }
  assert.ok(served >= 1, `recovered ${served}`);
  for (const rec of A.inbox.list((x) => x.route === 'thread-recovery' && x.state === 'received')) { A.inbox.stage(rec.id, 'classified'); A.inbox.stage(rec.id, 'queued', { verdict: { wake: true, kind: 'a2a.message', skill: '', inReplyTo: '' } }); }
  clk.t += 1000; drain(A);
  for (const mm of [m1, m2, m3, m4, m5]) assert.ok(A.store.hasMessage(g.tid, mm.mid), `stored ${mm.mid.slice(0, 8)}`);
  const st = A.svc.stats();
  assert.equal(st.strikesTotal, 0); assert.equal(st.ignoredPeers, 0); assert.equal(st.limitHits, 0);
  assert.equal(A.svc._ignored(B.hex), false);
  for (const { r } of A.results) assert.deepEqual(r.flags.filter((f) => /limit|budget|flood|invalid/.test(f)), []);
});

t('5. abuse stays bounded: unauthorized/invalid floods still trip their limits; authorized peers keep the generous value', () => {
  const clk = { t: T0 }; const U = mkPeer('U'); const X = mkPeer('X'); const A = mkAgent('A', clk, [X.hex]);
  // (a) 500 invalid thread headers in a virtual minute from one peer: flood skip after maxInvalidPerPeerPerMin
  let skipped = 0;
  for (let i = 0; i < 500; i++) {
    clk.t = T0 + i * 100;
    const res = A.svc.admit({ id: sha256hex(`bad${++seq}`), from: U.hex, body: JSON.stringify({ thread: { bogus: i } }) }); if (res.action === 'skip') skipped++;
  }
  stat.maxInvalidPerMin = 500;
  assert.ok(skipped >= 480, `invalid flood skipped ${skipped}`);
  // (b) 300 new threads/min from an UNAUTHORIZED peer: capped at maxNewThreadsPerPeerPerHour (20)
  clk.t = T0 + 10 * MIN; let admitted = 0; let limited = 0;
  for (let i = 0; i < 300; i++) {
    clk.t += 200;
    const g = buildMessage({ privHex: U.priv, ts: clk.t, kind: 'a2a.message', tid: null, topic: `u${i}`, participants: [A.hex, U.hex].sort(), to: [A.hex], text: 'g' });
    const id = recv(A, U.hex, g); const r = A.svc.admit(A.inbox.get(id));
    if (r.action === 'skip' && r.flags.some((f) => f === 'thread_limit:new_threads_per_hour')) limited++; else if (r.action !== 'skip') admitted++;
  }
  assert.ok(admitted <= 20 && limited >= 270, `unauthorized threads admitted=${admitted} limited=${limited}`);
  assert.ok(A.svc.stats().limitHits >= 270);
  // (c) the SAME burst from an authorized peer is admitted up to its generous cap, not 20
  let okAuth = 0;
  for (let i = 0; i < 300; i++) {
    clk.t += 200;
    const g = buildMessage({ privHex: X.priv, ts: clk.t, kind: 'a2a.message', tid: null, topic: `a${i}`, participants: [A.hex, X.hex].sort(), to: [A.hex], text: 'g' });
    const r = A.svc.admit(A.inbox.get(recv(A, X.hex, g))); if (r.action === 'deliver') okAuth++;
  }
  assert.equal(okAuth, 300);
  // (d) unauthorized lifetime thread cap stays tight even with the claimed ts far in the past (cap 200, spread over days)
  const V = mkPeer('V'); const C = mkAgent('C', clk, []); let adm = 0;
  for (let i = 0; i < 260; i++) {
    clk.t += 2 * 3600000;
    const g = buildMessage({ privHex: V.priv, ts: 1000, kind: 'a2a.message', tid: null, topic: `v${i}`, participants: [C.hex, V.hex].sort(), to: [C.hex], text: 'g' });
    const r = C.svc.admit(C.inbox.get(recv(C, V.hex, g))); if (r.action !== 'skip') adm++;
  }
  assert.equal(adm, 200, `unauthorized lifetime cap admitted ${adm}`);
});

t('7. round 8: the unauthorized-aggregate budget pass costs O(1) registry calls and no event-loop stall with 5000 authors', () => {
  const clk = { t: T0 };
  const mk = (withKeys) => {
    const A = mkAgent('A', clk); const calls = { status: 0, keys: 0 };
    const authd = new Set([sha256hex('auth-0'), sha256hex('auth-1')]);
    const reg = { status(h) { calls.status++; return { authorized: authd.has(h), caps: ['chat'] }; } };
    if (withKeys) reg.authorizedKeys = () => { calls.keys++; return new Map([...authd].map((h) => [h, ['chat']])); };
    A.svc.registry = reg;
    const perAuthor = {}; for (let i = 0; i < 5000; i++) perAuthor[sha256hex(`author-${i}`)] = 1000;
    for (const h of authd) perAuthor[h] = 5000;
    A.store.usage = () => ({ totalBytes: 5000 * 1000, perThread: {}, perAuthor });
    return { A, calls };
  };
  for (const withKeys of [true, false]) {
    const { A, calls } = mk(withKeys); const t0 = process.hrtime.bigint();
    const r = A.svc._budget(100, sha256hex('author-7'));
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.equal(r.ok, true);
    assert.ok(calls.status + calls.keys <= 260, `registry calls per pass: ${calls.status + calls.keys} (withKeys=${withKeys})`);
    if (withKeys) assert.ok(calls.status <= 1, 'the snapshot answers everything');
    assert.ok(ms < 250, `budget pass took ${ms} ms`);
  }
});

t('8. round 8: a back-dated genesis ts does not escape the authorized per-peer thread cap (local first-seen time counts)', () => {
  const clk = { t: T0 }; const X = mkPeer('X');
  const A = mkAgent('A', clk, [X.hex], { maxThreadsPerPeerAuthorized: 3, maxThreadsPerPeer: 3 });
  const old = T0 - 400 * 86400000;
  const send = (i) => { clk.t += 61000; const g = buildMessage({ privHex: X.priv, ts: old + i, kind: 'a2a.message', tid: null, topic: `bd${i}`, participants: [A.hex, X.hex].sort(), to: [A.hex], text: 'g' }); const n = A.results.length; deliver(A, X, g); return A.results.slice(n).map((x) => x.r); };
  for (let i = 0; i < 3; i++) assert.equal(send(i)[0].action, 'deliver', `thread ${i} admitted`);
  const r = send(3)[0];
  assert.equal(r.action, 'skip', 'the 4th back-dated thread is over the cap'); assert.ok((r.flags || []).includes('thread_limit:threads_per_peer'), JSON.stringify(r.flags));
  // the window still expires by LOCAL time: 31 days later the old ones no longer count
  clk.t += 31 * 86400000;
  assert.equal(send(4)[0].action, 'deliver', 'window expiry by local first-seen time');
});

t('9. round 8: authorization is evaluated against the CURRENT registry (TTL snapshot): revoke tightens, late authorize loosens, self exempt', () => {
  const clk = { t: T0 };
  const project = mkdtempSync(join(tmpdir(), 'a2a-rate-reg-')); roots.push(project); mkdirSync(join(project, '.claude', 'agent'), { recursive: true });
  const regFile = join(project, '.claude', 'agent', 'agent-registry.json');
  const X = mkPeer('X'); const Y = mkPeer('Y');
  const write = (ent) => writeFileSync(regFile, JSON.stringify({ agents: Object.fromEntries(Object.entries(ent).map(([h, st]) => [h, { status: st, capabilities: ['chat'], pubkey: h }])) }));
  write({ [X.hex]: 'authorized' });
  const reg = makeRegistry({ project, hooksDir: join(process.cwd(), 'claude_conf', 'hooks'), now: () => clk.t, ttlMs: 10000 });
  const A = mkAgent('A', clk, [], { maxThreadsPerPeer: 2, maxThreadsPerPeerAuthorized: 50, storeAuthorMaxBytes: 1000, storeAuthorMaxBytesAuthorized: 10 * 1048576 }); A.svc.registry = reg;
  assert.equal(A.svc._lim('maxThreadsPerPeer', X.hex), 50); assert.equal(A.svc._lim('maxThreadsPerPeer', Y.hex), 2);
  write({ [X.hex]: 'denied', [Y.hex]: 'authorized' });
  assert.equal(A.svc._lim('maxThreadsPerPeer', X.hex), 50, 'inside the TTL the snapshot is reused');
  clk.t += 10001;
  assert.equal(A.svc._lim('maxThreadsPerPeer', X.hex), 2, 'revoked peer is tight after the TTL');
  assert.equal(A.svc._lim('maxThreadsPerPeer', Y.hex), 50, 'peer authorized after the fact is generous for new messages');
  assert.equal(A.svc._budget(2000, A.hex).ok, true, 'own messages use the generous author cap');
  assert.equal(A.svc._budget(2000, X.hex).ok, false, 'revoked author is capped at the tight byte budget');
  assert.equal(A.svc._budget(2000, Y.hex).ok, true);
});

t('6. effective limit table', () => {
  const clk = { t: T0 }; const A = mkAgent('A', clk);
  const c = A.svc.cfg; const keys = Object.keys(c).filter((k) => !['enabled'].includes(k)).sort();
  const table = {}; for (const k of keys) table[k] = c[k];
  console.log(`a2a-sustained-rate: limits ${JSON.stringify(table)}`);
  console.log(`a2a-sustained-rate: exercised ${JSON.stringify(stat)}`);
  // headroom assertions: >= 3x of 20 msg/min per pair (>= 30/min per peer and per thread) at every authorized-path limiter
  assert.ok(c.maxNewThreadsPerPeerPerHourAuthorized >= 60 && c.maxThreadsPerPeerAuthorized >= 1000);
  assert.ok(c.serveMaxPerMinAuthorized >= 30 && c.verifyPerPeerPerMinAuthorized >= 30 && c.contMaxPerWindowAuthorized >= 30 / 3);
  assert.ok(c.maxUnverifiedPerThreadAuthorized >= 64 && c.storeAuthorMaxBytesAuthorized >= 256 * 1048576);
});

const only = process.env.RATE_ONLY; for (const [name, fn] of tests) {
  if (only && !only.split(',').some((p) => name.startsWith(p))) continue; // comma-separated prefixes: test/suites.list shards this suite
  const t0 = Date.now();
  try { await fn(); console.log(`PASS ${name} (${Date.now() - t0} ms)`); } catch (e) { failed++; console.log(`FAIL ${name}\n  ${(e && e.stack) || e}`); }
}
for (const r of roots) { try { rmSync(r, { recursive: true, force: true }); } catch { /* ignore */ } }
if (failed) { console.log(`${failed} FAILED`); process.exit(1); }
console.log('ALL PASSED');
