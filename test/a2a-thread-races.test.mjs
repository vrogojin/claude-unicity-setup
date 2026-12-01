#!/usr/bin/env node
// Hermetic regression tests for the thread service/store race audit (docs/a2a-concurrency-audit.md, Astra #10/#13/#14/#15/#16/#25, Fable #8).
// Each interleaving is forced deterministically by a hook that runs "the other process" between the two racing steps.
// Real core + store + Inbox + crypto, injected clock, fake registry (same style as a2a-thread-service.test.mjs).
import fs, { mkdtempSync, readFileSync, readlinkSync, realpathSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { Inbox } from '../lib/a2a-inbox.mjs';
import { ThreadStore } from '../lib/a2a-thread-store.mjs';
import { ThreadService } from '../lib/a2a-thread-service.mjs';
import { claimOutbox, finalizeOutbox } from '../lib/a2a-thread-runtime.mjs';
import { buildMessage, validateEnvelope } from '../lib/a2a-thread.mjs';
import { sha256hex, pubkeyXOnly } from '../lib/a2a-thread-crypto.mjs';

function mkAgent(name, clk, opts = {}) {
  const root = opts.root || mkdtempSync(join(tmpdir(), 'a2a-trace-'));
  const priv = sha256hex(`priv-${name}`); const hex = pubkeyXOnly(priv);
  const inbox = new Inbox(root); const store = new ThreadStore(root, { now: () => clk.t });
  const reg = { set: new Set(opts.authorized || []), caps: new Map(), status(h) { return { authorized: this.set.has(h), caps: this.caps.get(h) || ['chat'] }; } };
  const logs = [];
  const svc = new ThreadService({ a2aRoot: root, inbox, store, selfHex: hex, privHex: priv, cfg: opts.cfg || {}, registry: reg, now: () => clk.t, log: (m) => logs.push(m) });
  return { name, root, priv, hex, inbox, store, reg, svc, logs, clk };
}
const mkPeer = (name) => { const priv = sha256hex(`priv-${name}`); return { name, priv, hex: pubkeyXOnly(priv) }; };
let seq = 0; const T0 = 1700000000000;
const bm = (peer, o) => buildMessage({ privHex: peer.priv, ts: T0 + (seq++) * 10, ...o });
const outboxBy = (A) => A.inbox.outboxList();
function pair(cfg) {
  const clk = { t: Date.now() }; const X = mkPeer('X');
  const A = mkAgent('A', clk, { authorized: [X.hex], cfg });
  A.store.setPeer(X.hex, { capable: true });
  return { clk, X, A };
}
// a second "process" over the same on-disk state
const other = (A, X) => { const B = mkAgent('A', A.clk, { root: A.root, authorized: [X.hex] }); B.store.setPeer(X.hex, { capable: true }); return B; };
const tests = []; const t = (n, f) => tests.push([n, f]);

t('R1 (Astra #10, Fable #8) heal() cannot resurrect an own message whose creation is aborting', () => {
  const { A, X } = pair(); const B = other(A, X);
  const orig = A.store.putMessage.bind(A.store); let healRes = null;
  A.store.putMessage = () => { healRes = B.svc.heal(); throw Object.assign(new Error('no space left'), { code: 'ENOSPC' }); };   // another process heals mid-creation
  assert.throws(() => A.svc.createMessage({ to: [X.hex], text: 'fails' }), /no space/); A.store.putMessage = orig;
  const man = A.store.listOutManifests()[0];
  assert.ok(man && man.aborted > 0);
  assert.equal(A.store.hasMessage(man.tid, man.mid), false, 'aborted message must not exist');
  assert.ok(outboxBy(A).every((o) => o.state === 'held'), `no claimable outbox after abort: ${JSON.stringify(outboxBy(A).map((o) => o.state))}`);
  assert.deepEqual(healRes && { ...healRes }, { messages: 0, outbox: 0, pins: 0 });
  assert.deepEqual({ ...B.svc.heal() }, { messages: 0, outbox: 0, pins: 0 });
  assert.equal(claimOutbox(A.inbox, sha256hex(`${man.mid}|${X.hex}`).slice(0, 32)), null);
});

t('R2 (Astra #10) a partially created outbox set is unclaimable until creation commits', () => {
  const { A, X } = pair(); const Y = mkPeer('Y'); A.reg.set.add(Y.hex); for (const p of [X, Y]) A.store.setPeer(p.hex, { capable: true });
  const orig = A.inbox.outboxPut.bind(A.inbox); let n = 0; let pumpClaim = 'unset';
  A.inbox.outboxPut = (r) => {
    if (++n === 2) { const first = outboxBy(A)[0]; pumpClaim = claimOutbox(A.inbox, first.id); throw new Error('disk full'); }   // the pump runs between the 1st and the failing 2nd
    return orig(r);
  };
  assert.throws(() => A.svc.createMessage({ to: [X.hex], participants: [Y.hex], text: 'c' }), /disk full/); A.inbox.outboxPut = orig;
  assert.equal(pumpClaim, null, 'the pump must not be able to claim a record of an uncommitted creation');
  assert.ok(outboxBy(A).every((o) => o.state === 'held' && o.lastError === 'message_aborted'));
});

t('R2b a crash mid-creation leaves records unclaimable; heal completes the set and commits it', () => {
  const { A, X } = pair(); const Y = mkPeer('Y'); A.reg.set.add(Y.hex); for (const p of [X, Y]) A.store.setPeer(p.hex, { capable: true });
  const orig = A.inbox.outboxPut.bind(A.inbox); let n = 0;
  A.inbox.outboxPut = (r) => { if (++n === 2) throw Object.assign(new Error('crash'), { crash: true }); return orig(r); };
  assert.throws(() => A.svc.createMessage({ to: [X.hex], participants: [Y.hex], text: 'c' }), /crash/); A.inbox.outboxPut = orig;
  assert.equal(outboxBy(A).length, 1); assert.equal(claimOutbox(A.inbox, outboxBy(A)[0].id), null, 'creating is not claimable');
  const B = other(A, X); const h = B.svc.heal();
  assert.equal(h.outbox, 1); assert.equal(outboxBy(A).length, 2); assert.ok(outboxBy(A).every((o) => o.state === 'pending'));
});

t('R3 (Astra #10) abort holds an unclaimed record, is refused while a record is being SENT (review #4: was: cancelled the live claim) and once it reached a relay', () => {
  const { A, X } = pair();
  const m = A.svc.createMessage({ to: [X.hex], text: 'hi' }); const id = m.outboxIds[0];
  assert.equal(A.svc._abortOwn(m.tid, m.mid, new Error('x')), true);
  const o = outboxBy(A)[0]; assert.equal(o.state, 'held'); assert.equal(o.claimToken, undefined);
  assert.equal(claimOutbox(A.inbox, id), null, 'a held record is not claimable');
  const m1 = A.svc.createMessage({ to: [X.hex], text: 'live' }); const c = claimOutbox(A.inbox, m1.outboxIds[0]); assert.ok(c);
  assert.equal(A.svc._abortOwn(m1.tid, m1.mid, new Error('x')), false, 'the pump may already have put it on the wire: not aborted');
  assert.equal(A.inbox.outboxList((x) => x.id === m1.outboxIds[0])[0].claimToken, c.claimToken);
  assert.equal(finalizeOutbox(A.inbox, m1.outboxIds[0], c.claimToken, (x) => { x.state = 'sent'; return x; }), true, 'the live claim still finalizes');
  const m2 = A.svc.createMessage({ to: [X.hex], text: 'two' }); const id2 = m2.outboxIds[0];
  const c2 = claimOutbox(A.inbox, id2); finalizeOutbox(A.inbox, id2, c2.claimToken, (x) => { x.state = 'sent'; return x; });
  assert.equal(A.svc._abortOwn(m2.tid, m2.mid, new Error('x')), false, 'already on a relay: the message is real');
  assert.equal(A.store.hasMessage(m2.tid, m2.mid), true);
});

t('R4 (Fable #8) a discarded own message leaves the cached graph', () => {
  const { A, X } = pair();
  const m = A.svc.createMessage({ to: [X.hex], text: 'hi' });
  assert.equal(A.svc._graph(m.tid).g.has(m.mid), true);
  A.store.discardMessage(m.tid, m.mid);               // another process aborted the creation
  assert.equal(A.svc._graph(m.tid).g.has(m.mid), false, 'stale cache entry must be dropped');
});

t('R5 (Astra #13) the receipt-resend timer never overwrites a live outbox claim', () => {
  const { A, X, clk } = pair();
  const m = A.svc.createMessage({ to: [X.hex], text: 'hi' }); const id = m.outboxIds[0];
  const c = claimOutbox(A.inbox, id); finalizeOutbox(A.inbox, id, c.claimToken, (x) => { x.state = 'sent'; x.attempts = 1; return x; });
  A.store.markRecipient(m.tid, m.mid, X.hex, 'relay_accepted');
  const cli = claimOutbox(A.inbox, id, { states: ['sent'] });          // a CLI resend claims it
  assert.ok(cli && cli.state === 'sending');
  clk.t += 200 * 1000; const r = A.svc.tick();
  assert.equal(r.resent, 0, 'no resend while a live claim exists');
  const o = outboxBy(A)[0]; assert.equal(o.state, 'sending'); assert.equal(o.claimToken, cli.claimToken);
  // once the claim is finalized as sent again, the timer re-arms normally
  finalizeOutbox(A.inbox, id, cli.claimToken, (x) => { x.state = 'sent'; delete x.claimToken; delete x.sendingAt; return x; });
  clk.t += 5 * 1000; assert.equal(A.svc.tick().resent, 1); assert.equal(outboxBy(A)[0].state, 'pending');
});

t('R6 (Astra #16) placeholder read-modify-write is serialized: no lost reference between two runtimes', () => {
  const { A, X } = pair(); const B = other(A, X);
  const tid = sha256hex('tid-r6'); const P1 = sha256hex('p1'); const P2 = sha256hex('p2');
  const ent = (mid) => ({ mid, kind: 'parent', firstReferencedAt: 1, deadline: 9e15, citedBy: [], citer: X.hex, citers: [X.hex], asks: {}, total: 0 });
  A.store.putThreadMeta(tid, { topic: 't', participants: [A.hex, X.hex].sort(), author: X.hex, ts: 1 });
  const bump = (S, mid, to) => { try { if (S.store.updatePlaceholders) S.store.updatePlaceholders(tid, (ph) => { ph[mid] = ent(mid); return true; }, { timeoutMs: 150 }); else { const ph = S.store.loadPlaceholders(tid); ph[mid] = ent(mid); S.store.savePlaceholders(tid, ph); } return true; } catch { return false; } };
  const origSave = A.store.savePlaceholders.bind(A.store); let bOk = null;
  A.store.savePlaceholders = (id, obj) => { if (bOk === null) bOk = bump(B, P2); origSave(id, obj); };   // B writes between A's read and A's write
  assert.ok(bump(A, P1));
  A.store.savePlaceholders = origSave;
  if (!bOk) assert.ok(bump(B, P2), 'B retries after A released the lock');
  const fin = A.store.loadPlaceholders(tid);
  assert.ok(fin[P1] && fin[P2], `both references survive: ${Object.keys(fin).map((k) => k.slice(0, 4))}`);
});

t('R7 (Astra #15) the outbound ledger exists before the outbox becomes claimable (and again after heal)', () => {
  const { A, X } = pair();
  const orig = A.inbox.outboxUpdate.bind(A.inbox); const seen = [];
  A.inbox.outboxUpdate = (id, fn) => { seen.push(!!A.inbox.outboundGet(id)); return orig(id, fn); };   // the commit flips creating -> pending
  const m = A.svc.createMessage({ to: [X.hex], text: 'hello ledger' }); A.inbox.outboxUpdate = orig;
  assert.ok(seen.length && seen.every(Boolean), 'ledger exists at commit time');
  const l = A.inbox.outboundGet(m.outboxIds[0]); assert.ok(l && l.to === X.hex && l.convId === m.tid && l.sent === 'hello ledger');
});

t('R8 (Astra #14) heal reconciles an outbox that is `sent` into the manifest without retransmitting', () => {
  const { A, X } = pair();
  const m = A.svc.createMessage({ to: [X.hex], text: 'hi' }); const id = m.outboxIds[0];
  const c = claimOutbox(A.inbox, id); finalizeOutbox(A.inbox, id, c.claimToken, (x) => { x.state = 'sent'; x.relayEventId = 'ev'; return x; });   // crash before markRecipient
  assert.equal(A.store.getOutManifest(m.tid, m.mid).state[X.hex].state, 'pending');
  const B = other(A, X); B.svc.heal();
  assert.equal(A.store.getOutManifest(m.tid, m.mid).state[X.hex].state, 'relay_accepted');
  assert.equal(outboxBy(A).length, 1); assert.equal(outboxBy(A)[0].state, 'sent', 'never re-armed');
});

t('R9 (Astra #25) store duplicate-success paths fsync the existing record and the creation makes directories durable', () => {
  const clk = { t: Date.now() }; const root = mkdtempSync(join(tmpdir(), 'a2a-trace-')); const s = new ThreadStore(root, { now: () => clk.t });
  const X = mkPeer('X'); const g = bm(X, { kind: 'a2a.message', tid: null, topic: 'tp', participants: [X.hex, sha256hex('o')].sort(), to: [], text: 'g' });
  const msg = validateEnvelope(g.json).msg;
  s.putThreadMeta(msg.tid, { topic: 'tp', participants: msg.participants, author: msg.author, ts: msg.ts });
  s.putMessage(msg, g.json, { route: 'x', receivedAt: 1 });
  let n = 0; const orig = s._fsyncFile.bind(s); s._fsyncFile = (p) => { n++; return orig(p); };
  assert.equal(s.putMessage(msg, g.json, { route: 'x', receivedAt: 1 }).status !== 'new', true);
  assert.ok(n >= 1, 'the duplicate path fsynced the existing file');
  // directory durability: spy on fsync of every directory (fd -> path via /proc; Linux only, the claim is checked where it can be observed)
  if (existsSync('/proc/self/fd')) {
    const synced = new Set(); const realFsync = fs.fsyncSync;
    fs.fsyncSync = (fd) => { try { synced.add(readlinkSync(`/proc/self/fd/${fd}`)); } catch {} return realFsync(fd); }; syncBuiltinESMExports();
    try {
      const target = join(root, 'threads', 'deep', 'a', 'b', 'f.json');
      s._createOnce(target, '{}'); assert.equal(readFileSync(target, 'utf-8'), '{}');
      for (const d of [join(root, 'threads', 'deep'), join(root, 'threads', 'deep', 'a'), join(root, 'threads', 'deep', 'a', 'b')]) assert.ok(synced.has(realpathSync(d)), `new directory ${d} was fsynced`);
      for (const d of [join(root, 'threads'), join(root, 'threads', 'deep'), join(root, 'threads', 'deep', 'a')]) assert.ok(synced.has(realpathSync(d)), `parent ${d} (which gained an entry) was fsynced`);
    } finally { fs.fsyncSync = realFsync; syncBuiltinESMExports(); }
  }
});

t('R10 (review #4) a commit that fails PARTWAY never aborts: the sent record is not turned into held, the rest is healed to pending', () => {
  const { A, X } = pair(); const Y = mkPeer('Y'); A.reg.set.add(Y.hex); for (const p of [X, Y]) A.store.setPeer(p.hex, { capable: true });
  const orig = A.inbox.outboxUpdate.bind(A.inbox); let calls = 0; let claimed = null; let inClaim = false;
  A.inbox.outboxUpdate = (id, fn, o) => {
    if (!A._armed || inClaim) return orig(id, fn, o);
    if (++calls === 1) { const r = orig(id, fn, o); inClaim = true; try { claimed = claimOutbox(A.inbox, id); } finally { inClaim = false; } return r; }   // the 1st record becomes pending and the pump claims it at once
    throw new Error('lock timeout: ob-x');                                                             // committing the 2nd fails
  };
  A._armed = true; let res;
  try { res = A.svc.createMessage({ to: [X.hex], participants: [Y.hex], text: 'c' }); } finally { A._armed = false; A.inbox.outboxUpdate = orig; }
  assert.ok(res && res.mid, 'the user is told the message was created (it is on its way)');
  assert.ok(claimed, 'the first record was claimed'); const cur = A.inbox.outboxList((o) => o.id === claimed.id)[0];
  assert.equal(cur.state, 'sending', 'a record being sent is never flipped to held'); assert.equal(cur.claimToken, claimed.claimToken);
  const man = A.store.listOutManifests()[0]; assert.ok(!man.aborted, 'manifest not aborted'); assert.equal(A.store.hasMessage(man.tid, man.mid), true);
  const states = outboxBy(A).map((o) => o.state).sort(); assert.deepEqual(states, ['creating', 'sending']);
  const h = other(A, X).svc.heal(); assert.ok(h.outbox >= 0);
  assert.deepEqual(outboxBy(A).map((o) => o.state).sort(), ['pending', 'sending'], 'heal committed the leftover record');
});

t('R10b _abortOwn refuses while a recipient record is being sent', () => {
  const { A, X } = pair();
  const r = A.svc.createMessage({ to: [X.hex], text: 'x' }); const o = outboxBy(A)[0]; assert.ok(claimOutbox(A.inbox, o.id));
  assert.equal(A.svc._abortOwn(r.tid, r.mid, new Error('late')), false); assert.equal(A.inbox.outboxList((x) => x.id === o.id)[0].state, 'sending');
});

t('R11 (review #5) a placeholder is resolved on the `stored` retry path after its first update failed', () => {
  const { A, X } = pair(); const Y = mkPeer('Y'); A.reg.set.add(Y.hex); for (const p of [X, Y]) A.store.setPeer(p.hex, { capable: true });
  const gen = bm(X, { kind: 'a2a.message', tid: null, topic: 't', participants: [X.hex, A.hex].sort(), to: [A.hex], text: 'g' });
  const v = validateEnvelope(gen.json, { transportSender: X.hex }); assert.ok(v.ok);
  const mk = (json) => ({ id: sha256hex(json).slice(0, 64), type: 'dm', from: X.hex, to: A.hex, body: json, route: 'live' });
  assert.ok(A.svc.admit(mk(gen.json)));
  const child = bm(X, { kind: 'a2a.message', tid: v.msg.tid, to: [A.hex], parents: [v.msg.mid], text: 'c', topic: undefined });
  const cv = validateEnvelope(child.json, { transportSender: X.hex }); assert.ok(cv.ok);
  A.store.updatePlaceholders(v.msg.tid, (ph) => { ph[cv.msg.mid] = { since: 1 }; return true; });
  const orig = A.store.updatePlaceholders.bind(A.store); let first = true;
  A.store.updatePlaceholders = (...a) => { if (first) { first = false; throw new Error('lock timeout: ph'); } return orig(...a); };
  const c = A.svc._graph(v.msg.tid);
  assert.throws(() => A.svc._ingest(mk(child.json), cv.msg, child.json, false), /lock timeout/);
  assert.ok(A.store.hasMessage(v.msg.tid, cv.msg.mid), 'message stored'); assert.ok(A.store.loadPlaceholders(v.msg.tid)[cv.msg.mid], 'placeholder still there');
  A.svc._ingest(mk(child.json), cv.msg, child.json, false);   // the retry
  A.store.updatePlaceholders = orig; assert.equal(A.store.loadPlaceholders(v.msg.tid)[cv.msg.mid], undefined, 'resolved by the retry');
});

let failed = 0;
for (const [name, fn] of tests) {
  const t0 = Date.now();
  try { await fn(); console.log(`PASS ${name} (${Date.now() - t0} ms)`); } catch (e) { failed++; console.log(`FAIL ${name}\n  ${(e && e.stack) || e}`); }
}
console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
process.exit(failed ? 1 : 0);
