// a2a-codex-model.test.mjs — bounded model exploration + seeded random traces of the Codex delivery state machine (docs/a2a-codex-session.md).
// The REAL transition code runs (codexTransition / codexStep / codexPolicy / restartCycle) over an in-memory store with the same compare-and-set contract as
// BridgeStore.casDelivery; the environment (App Server queue with dequeue and lagging history, the session's authenticated reads, lost requests/responses,
// crashes, persistence failures) is modelled around it. After EVERY transition the safety oracle runs; at the end of every explored path a fault-free
// recovery driver must reach an allowed terminal (liveness under eventual dependency recovery). The oracle itself is validated first on known-bad traces.
//   node test/a2a-codex-model.test.mjs [--depth N] [--seeds N] [--len N]
import assert from 'node:assert/strict';
import { codexTransition, codexPolicy } from '../lib/a2a-codex-delivery.mjs';
import { restartCycle, fenceOf, ensureInc } from '../lib/a2a-bridge-lib.mjs';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? Number(process.argv[i + 1]) : d; };
const DEPTH = arg('depth', 16); const SEEDS = arg('seeds', 300); const LEN = arg('len', 60);
const KEY = `${'1'.repeat(64)}.${'2'.repeat(16)}`; const MSG = '1'.repeat(64);
let failed = 0; let passed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e && e.stack).split('\n').slice(0, 8).join('\n        ')}`); } }

// in-memory store: casDelivery has BridgeStore's contract (fresh copy, expect, fn, ensureInc, write); `failNext` makes the write throw (persistence failure)
class MemStore {
  constructor(rec) { this.rec = rec; this.failNext = false; }
  casDelivery(key, expect, fn) { const r = this.rec ? JSON.parse(JSON.stringify(this.rec)) : null; if (!r || !expect(r)) return { applied: false, rec: r }; const out = fn(r) || r; ensureInc(out); if (this.failNext) { this.failNext = false; throw Object.assign(new Error('EIO'), { code: 'EIO' }); } this.rec = out; return { applied: true, rec: out }; }
}
const newWorld = () => {
  const rec = { key: KEY, msgId: MSG, pubkey: '2'.repeat(64), project: '/p', inc: 'inc0', gen: 1, events: [] };
  codexPolicy('T1').init(rec);
  return { store: new MemStore(rec), items: [], op: null, reads: [], log: [] };
};
const clone = (w) => { const c = JSON.parse(JSON.stringify({ rec: w.store.rec, items: w.items, op: w.op, reads: w.reads })); return { store: new MemStore(c.rec), items: c.items, op: c.op, reads: c.reads, log: [...w.log] }; };
const cycleOf = (r) => `${r.inc}:${r.gen}`;
const curItem = (w) => w.items.find((i) => i.cycle === cycleOf(w.store.rec));
const ctxOf = (w) => ({ key: KEY, fence: fenceOf(w.store.rec) });
const tr = (w, ev, data, ctx = ctxOf(w)) => { try { return codexTransition(w.store, ctx, ev, data); } catch { return { applied: false, threw: true }; } };

// ---- SAFETY ORACLE (checked after every transition) ----
function oracle(w) {
  const r = w.store.rec; const it = curItem(w);
  const ran = w.items.filter((i) => i.ran);
  if (ran.length > 1) return `two pointers RAN (${ran.map((i) => i.cycle).join(', ')}): duplicate execution`;
  if (r.state === 'prepared' && it) return 'prepared but an add for this cycle reached the server';
  if (r.state === 'queued' && !it) return 'queued without an accepted item for this cycle';
  if (r.state === 'retracted' && (!it || it.status !== 'deleted' || it.ran)) return 'retracted without a confirmed deletion of a never-run item';
  if (r.state === 'retracted' && w.reads.some((x) => x === cycleOf(r))) return 'retracted although a read of this cycle was recorded';
  if (r.state === 'started' && !(it && it.ran) && !w.reads.includes(cycleOf(r))) return 'started without start evidence';
  for (const i of w.items) if (i.cycle !== cycleOf(r) && i.status === 'queued') return `an older cycle's item (${i.cycle}) is still runnable under cycle ${cycleOf(r)}`;
  return null;
}

// ---- ACTIONS: [name, enabled(w), apply(w) -> violation|null] ----
const ACTIONS = [
  ['w_intent', (w) => w.store.rec.state === 'prepared' && !w.op, (w) => { const res = tr(w, 'add_intent'); if (res.applied) w.op = { cycle: cycleOf(w.store.rec), cuid: w.store.rec.cuid, fence: fenceOf(w.store.rec), sent: null }; return null; }],
  ['w_intent_fail', (w) => w.store.rec.state === 'prepared' && !w.op, (w) => { w.store.failNext = true; tr(w, 'add_intent'); w.store.failNext = false; return null; }],
  // the add reaches the server (applied) - the durable intent MUST precede it
  ['w_send', (w) => w.op && w.op.sent === null, (w) => { const r = w.store.rec; if (r.state !== 'adding' || cycleOf(r) !== w.op.cycle) return 'an add was sent without a durable add intent of this cycle'; w.items.push({ cycle: w.op.cycle, status: 'queued', ran: false, visible: false }); w.op.sent = 'applied'; return null; }],
  ['w_send_lost', (w) => w.op && w.op.sent === null, (w) => { w.op.sent = 'lost'; return null; }],
  ['w_send_rejected', (w) => w.op && w.op.sent === null, (w) => { w.op.sent = 'rejected'; return null; }],
  ['w_not_sent', (w) => w.op && w.op.sent === null, (w) => { tr(w, 'add_not_sent', {}, { key: KEY, fence: w.op.fence }); w.op = null; return null; }],
  ['w_resp_accepted', (w) => w.op && w.op.sent === 'applied', (w) => { tr(w, 'add_accepted', { submissionId: 'q1' }, { key: KEY, fence: w.op.fence }); w.op = null; return null; }],
  ['w_resp_rejected', (w) => w.op && w.op.sent === 'rejected', (w) => { tr(w, 'add_rejected', {}, { key: KEY, fence: w.op.fence }); w.op = null; return null; }],
  ['w_resp_unknown', (w) => w.op && (w.op.sent === 'applied' || w.op.sent === 'lost'), (w) => { tr(w, 'add_unknown', {}, { key: KEY, fence: w.op.fence }); w.op = null; return null; }],
  ['w_resp_persist_fail', (w) => w.op && w.op.sent === 'applied', (w) => { w.store.failNext = true; tr(w, 'add_accepted', { submissionId: 'q1' }, { key: KEY, fence: w.op.fence }); w.store.failNext = false; w.op = null; return null; }],
  ['crash', (w) => !!w.op, (w) => { w.op = null; return null; }],
  ['s_dequeue', (w) => w.items.some((i) => i.status === 'queued'), (w) => { const i = w.items.find((x) => x.status === 'queued'); i.status = 'running'; i.ran = true; return null; }],
  ['s_history', (w) => w.items.some((i) => i.ran && !i.visible), (w) => { w.items.find((x) => x.ran && !x.visible).visible = true; return null; }],
  // the session reads with the nonce of the item that RAN (only that pointer's turn exists)
  ['m_read', (w) => w.items.some((i) => i.ran), (w) => { const i = w.items.find((x) => x.ran); if (i.cycle !== cycleOf(w.store.rec)) return null; const res = tr(w, 'auth_read', {}); if (res.applied) w.reads.push(i.cycle); return null; }],
  ['w_lookup', (w) => ['adding', 'queued'].includes(w.store.rec.state), (w) => { const it = curItem(w); if (it && it.status === 'queued') tr(w, 'seen_queued', { submissionId: 'q1' }); else if (it && it.ran && it.visible) tr(w, 'seen_started', { turnId: 't' }); return null; }],
  ['w_delete', (w) => w.store.rec.state === 'queued', (w) => { const it = curItem(w); if (it && it.status === 'queued') { it.status = 'deleted'; tr(w, 'delete_confirmed'); } else tr(w, 'delete_unproven'); return null; }],
  ['w_delete_confirm_lost', (w) => w.store.rec.state === 'queued' && curItem(w)?.status === 'queued', (w) => { curItem(w).status = 'deleted'; w.store.failNext = true; tr(w, 'delete_confirmed'); w.store.failNext = false; return null; }],
  ['w_redispatch', (w) => !w.op, (w) => { const pol = codexPolicy('T1'); const r = JSON.parse(JSON.stringify(w.store.rec)); if (pol.restart(r)) { restartCycle(r, 'reset_by_worker_retry', null); pol.onRestart(r); w.store.rec = r; } return null; }],
];

function step(w, a) { const v = a[2](w); w.log.push(a[0]); return v || oracle(w); }

// ---- LIVENESS: a fault-free recovery driver (dependencies recover: history visible, no failures) must reach an allowed terminal ----
function recover(w0) {
  const w = clone(w0); w.op = null;
  for (let i = 0; i < 40; i++) {
    const r = w.store.rec; const it = curItem(w);
    if (r.state === 'started') return { ok: true, end: 'started (await the answer)' };
    if (r.state === 'adding' && !it) return { ok: true, end: 'adding with no item: explicit UNKNOWN (ambiguous)' };
    if (r.state === 'queued' && it && it.status === 'deleted') return { ok: true, end: 'lost deletion confirmation: explicit ambiguous' };
    let v = null;
    if (r.state === 'prepared') { v = step(w, ACTIONS[0]) || step(w, ACTIONS[2]) || step(w, ACTIONS[6]); }
    else if (r.state === 'adding' || r.state === 'queued') {
      // dependencies recover: the session drains the queue and the history catches up; the worker looks (never re-sends)
      if (it && it.status === 'queued') v = step(w, ACTIONS.find((a) => a[0] === 's_dequeue'));
      if (!v && it && it.ran) it.visible = true;
      if (!v) v = step(w, ACTIONS.find((a) => a[0] === 'w_lookup'));
    }
    else if (r.state === 'retracted') v = step(w, ACTIONS.find((a) => a[0] === 'w_redispatch'));
    if (v) return { ok: false, end: `violation during recovery: ${v}` };
  }
  return { ok: false, end: `no terminal reached: ${w.store.rec.state}` };
}

console.log('== oracle validation (known-bad traces must be flagged, known-good must pass) ==');
await t('oracle flags: prepared-with-item, double run, unsound retraction, unproven start, runnable predecessor, send without intent', () => {
  let w = newWorld(); w.items.push({ cycle: cycleOf(w.store.rec), status: 'queued', ran: false }); assert.match(oracle(w), /prepared but/);
  w = newWorld(); w.items.push({ cycle: 'x:1', status: 'running', ran: true }, { cycle: 'x:2', status: 'running', ran: true }); assert.match(oracle(w), /two pointers RAN/);
  w = newWorld(); w.store.rec.state = 'retracted'; w.items.push({ cycle: cycleOf(w.store.rec), status: 'running', ran: true }); assert.match(oracle(w), /retracted without/);
  w = newWorld(); w.store.rec.state = 'started'; assert.match(oracle(w), /without start evidence/);
  w = newWorld(); w.items.push({ cycle: 'old:1', status: 'queued', ran: false }); w.store.rec.gen = 2; assert.match(oracle(w), /older cycle/);
  w = newWorld(); w.op = { cycle: cycleOf(w.store.rec), sent: null }; assert.match(step(w, ACTIONS.find((a) => a[0] === 'w_send')), /without a durable add intent/);
  w = newWorld(); assert.equal(oracle(w), null);
});
await t('oracle catches MUTANT protocols: re-send from adding, retract on an unconfirmed delete, restart from queued', () => {
  // mutant 1: after an unknown add the worker sends again (what the brief forbids) -> duplicate execution must be flagged
  let w = newWorld(); for (const n of ['w_intent', 'w_send', 'w_resp_unknown', 's_dequeue']) assert.equal(step(w, ACTIONS.find((a) => a[0] === n)), null, n);
  w.items.push({ cycle: cycleOf(w.store.rec), status: 'queued', ran: false }); const i2 = w.items[w.items.length - 1]; i2.status = 'running'; i2.ran = true; assert.match(oracle(w), /two pointers RAN/);
  // mutant 2: a deleted:false treated as retracted
  w = newWorld(); for (const n of ['w_intent', 'w_send', 'w_resp_accepted', 's_dequeue']) step(w, ACTIONS.find((a) => a[0] === n)); w.store.rec.state = 'retracted'; assert.match(oracle(w), /retracted without/);
  // mutant 3: a new cycle started while the old item is still queued
  w = newWorld(); for (const n of ['w_intent', 'w_send', 'w_resp_accepted']) step(w, ACTIONS.find((a) => a[0] === n)); const r = w.store.rec; restartCycle(r, 'mutant', null); codexPolicy('T1').onRestart(r); assert.match(oracle(w), /older cycle/);
});

console.log('== bounded exhaustive exploration ==');
await t(`every interleaving up to depth ${DEPTH}: safety after each transition, liveness from each reached state`, () => {
  const seen = new Set(); let states = 0; let paths = 0; const terminals = new Map();
  const key = (w) => JSON.stringify([w.store.rec.state, w.store.rec.gen, w.items, w.op && { c: w.op.cycle === cycleOf(w.store.rec), s: w.op.sent }, w.reads.length]);
  const dfs = (w, d) => {
    const k = key(w); if (seen.has(`${k}|${d}`)) return; seen.add(`${k}|${d}`); states++;
    const lv = recover(w); if (!lv.ok) throw new Error(`LIVENESS: ${lv.end}\n  trace: ${w.log.join(' > ')}`); terminals.set(lv.end, (terminals.get(lv.end) || 0) + 1);
    if (d === 0) { paths++; return; }
    for (const a of ACTIONS) { if (!a[1](w)) continue; const c = clone(w); const v = step(c, a); if (v) throw new Error(`SAFETY: ${v}\n  trace: ${c.log.join(' > ')}`); dfs(c, d - 1); }
  };
  dfs(newWorld(), DEPTH);
  console.log(`        explored ${states} (state, depth) pairs; liveness terminals: ${[...terminals].map(([k, v]) => `${k}=${v}`).join('; ')}`);
  assert.ok(states > 800, `only ${states} states`); assert.ok([...terminals.keys()].some((k) => k.startsWith('started'))); assert.ok([...terminals.keys()].some((k) => k.startsWith('adding')));
});

console.log('== seeded random traces ==');
await t(`${SEEDS} reproducible seeds x ${LEN} steps: safety after each transition, liveness at the end`, () => {
  const rnd = (seed) => () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  let cycles = 0;
  for (let s = 1; s <= SEEDS; s++) {
    const r = rnd(s); const w = newWorld();
    for (let i = 0; i < LEN; i++) {
      const en = ACTIONS.filter((a) => a[1](w)); if (!en.length) break;
      const v = step(w, en[Math.floor(r() * en.length)]); if (v) throw new Error(`seed ${s} step ${i}: ${v}\n  trace: ${w.log.join(' > ')}`);
    }
    cycles = Math.max(cycles, w.store.rec.gen);
    const lv = recover(w); if (!lv.ok) throw new Error(`seed ${s}: LIVENESS ${lv.end}\n  trace: ${w.log.join(' > ')}`);
  }
  assert.ok(cycles >= 2, 'traces reached at least a second delivery cycle');
});

console.log(`\n${failed ? 'FAILED' : 'ALL PASSED'} (${passed} passed, ${failed} failed)`);
process.exit(failed ? 1 : 0);
