// a2a-intake-sched.test.mjs - the intake scheduler (one entry per record, hint-only priority, aging, bounds, blocked/unblock), the receipt hint, the verdict
// time and the intake log, with an injected clock. Hermetic and fast. Run: node test/a2a-intake-sched.test.mjs
import assert from 'node:assert/strict';
import { IntakeScheduler, IntakeLog, receiptHint, verdictTime, H_BURST } from '../lib/a2a-intake-sched.mjs';

let failed = 0;
async function t(name, fn) { try { await fn(); console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 5).join('\n        ')}`); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const id = (n) => n.toString(16).padStart(64, '0');
// a scheduler whose run() consumes `cost` ms of a fake clock and records the order
function mk({ cost = 8000, ...opts } = {}) {
  const clock = { t: 1_000_000 }; const order = []; const hold = new Map();
  const s = new IntakeScheduler({ now: () => clock.t, run: async (e) => { order.push(e.id); clock.t += cost; if (hold.has(e.id)) return hold.get(e.id); return { status: 'done' }; }, ...opts });
  return { s, clock, order, hold };
}

console.log('==============================================================');
console.log(' A2A INTAKE SCHEDULER (hermetic, injected clock)');
console.log('==============================================================');
await t('one entry per canonical record: a second offer while queued, running or blocked is a dup', async () => {
  const { s, hold } = mk(); hold.set(id(1), { status: 'blocked' });
  assert.equal(s.offer(id(1), { cls: 'H' }), 'queued'); assert.equal(s.offer(id(1), { cls: 'H' }), 'dup', 'running');
  await s.idle(); assert.equal(s.has(id(1)), true, 'blocked entries stay'); assert.equal(s.offer(id(1), { cls: 'L' }), 'dup', 'blocked');
  hold.delete(id(1)); assert.equal(s.unblock(id(1)), true); await s.idle(); await sleep(5); await s.idle(); assert.equal(s.has(id(1)), false, 'done: gone');
});
await t('a termination proven BEFORE the run returns blocked is not lost', async () => {
  const clock = { t: 0 }; let s; const order = [];
  s = new IntakeScheduler({ now: () => clock.t, run: async (e) => { order.push(e.id); if (order.length === 1) { s.unblock(e.id, { delayMs: 0 }); return { status: 'blocked' }; } return { status: 'done' }; } });
  s.offer(id(1)); await s.idle(); await sleep(20); await s.idle();
  assert.deepEqual(order, [id(1), id(1)], 'it ran again'); assert.equal(s.has(id(1)), false);
});
await t('the bound counts EVERY entry (queued, running, BLOCKED); an overflow drops from MEMORY only (the record stays in the spool for replay)', async () => {
  const over = []; const { s, hold } = mk({ maxQueue: 3, onOverflow: (i) => over.push(i) }); hold.set(id(0), { status: 'blocked' }); hold.set(id(1), { status: 'blocked' });
  s.offer(id(0)); await s.idle(); s.offer(id(1)); await s.idle();   // two held runs occupy memory
  const r = [2, 3, 4, 5].map((n) => s.offer(id(n)));
  assert.deepEqual(r, ['queued', 'overflow', 'overflow', 'overflow'], 'blocked entries count against the bound'); assert.deepEqual(over, [id(3), id(4), id(5)]);
  assert.equal(s.has(id(4)), false, 'not tracked: a later replay offers it again'); assert.equal(s.offer(id(4)), 'overflow');
});
await t('close() refuses offers (shutdown) and starts nothing new', async () => {
  const { s, order } = mk(); s.close(); assert.equal(s.offer(id(1)), 'closed'); await s.idle(); assert.deepEqual(order, []);
});
await t('class H runs before class L; the reply behind a running hook runs next; L is FIFO', async () => {
  const { s, order, hold } = mk(); hold.set(id(1), { status: 'done' });
  s.offer(id(1), { cls: 'L' });          // idle: runs at once
  s.offer(id(2), { cls: 'L' }); s.offer(id(3), { cls: 'H' }); s.offer(id(4), { cls: 'L' });
  await s.idle(); await sleep(5); await s.idle();
  assert.deepEqual(order, [id(1), id(3), id(2), id(4)]);
});
await t('fairness: 20 class-H records from unknown senders plus 1 receipt: the receipt runs after at most 3 H picks (and within the aging limit)', async () => {
  const { s, order } = mk();
  s.offer(id(100), { cls: 'H' });         // runs at once
  s.offer(id(999), { cls: 'L' }); for (let n = 1; n <= 20; n++) s.offer(id(n), { cls: 'H' });
  for (let i = 0; i < 60; i++) { await s.idle(); await sleep(1); }
  const at = order.indexOf(id(999)); assert.ok(at > 0 && at <= 1 + H_BURST + 1, `receipt ran at position ${at}`);
  assert.equal(order.length, 22);
});
await t('aging: an L entry that waited past the limit is picked even before the H burst count is reached', async () => {
  const { s, order, clock } = mk({ cost: 100, ageMs: 5000 }); s.agingMs = () => 5000;
  s.offer(id(1), { cls: 'H' });            // runs at once
  s.offer(id(2), { cls: 'L' }); clock.t += 6000; s.offer(id(3), { cls: 'H' });
  for (let i = 0; i < 10; i++) { await s.idle(); await sleep(1); }
  assert.deepEqual(order, [id(1), id(2), id(3)]); assert.equal(s.stats.agedPicks, 1);
});

await t('40 s hooks (Windows): the measured duration feeds the aging limit, so a reply queued behind a running hook still runs BEFORE the receipt queued ahead of it', async () => {
  const run = (feed) => {
    const clock = { t: 1_000_000 }; const order = [];
    const s = new IntakeScheduler({ now: () => clock.t, run: async (e) => { order.push(e.id); await null; clock.t += 40000; return feed ? { status: 'done', ranMs: 40000 } : { status: 'done' }; } });
    s.offer(id(1), { cls: 'L' });   // receipt 1: runs at once
    s.offer(id(2), { cls: 'L' }); s.offer(id(3), { cls: 'H' });   // receipt 2, then the reply
    return s.idle().then(() => sleep(5)).then(() => s.idle()).then(() => ({ order, s }));
  };
  const fed = await run(true); assert.deepEqual(fed.order, [id(1), id(3), id(2)], 'reply before receipt 2'); assert.equal(fed.s.agingMs(), 80000);
  const unfed = await run(false); assert.deepEqual(unfed.order, [id(1), id(2), id(3)], 'without the duration feed the 30 s floor ages receipt 2 first (the defect)');
});
await t('a hook that did not exit on its own (no ranMs) never feeds the aging limit', async () => {
  const { s } = mk({ cost: 1000 }); s.offer(id(1)); await s.idle(); assert.equal(s.durations.length, 0);
});
await t('sustained backlog: an aged L entry never runs twice in a row while H waits, and every H entry still runs', async () => {
  const clock = { t: 0 }; const order = [];
  const s = new IntakeScheduler({ now: () => clock.t, run: async (e) => { order.push(e.id); await null; clock.t += 40000; return { status: 'done', ranMs: 40000 }; } });
  s.offer(id(900), { cls: 'H' });   // runs at once
  for (let n = 1; n <= 30; n++) s.offer(id(n), { cls: 'L' }); for (let n = 101; n <= 112; n++) s.offer(id(n), { cls: 'H' });
  for (let i = 0; i < 80; i++) { await s.idle(); await sleep(1); }
  assert.equal(order.length, 43);
  let hLeft = 12; let lRun = 0; let maxLWhileH = 0;
  for (const x of order.slice(1)) { const n = Number.parseInt(x.slice(-3), 16); const isH = n >= 0x65 && n <= 0x70; if (isH) { hLeft--; lRun = 0; } else if (hLeft > 0) { lRun++; maxLWhileH = Math.max(maxLWhileH, lRun); } }
  assert.ok(maxLWhileH <= 1, `consecutive L picks while H waits: ${maxLWhileH}`); assert.equal(hLeft, 0);
});
await t('frozen: no hook starts while the predicate holds (offers are still admitted); poke() resumes', async () => {
  let frozen = true; const order = []; const s = new IntakeScheduler({ frozen: () => frozen, run: async (e) => { order.push(e.id); return { status: 'done' }; } });
  assert.equal(s.offer(id(1)), 'queued'); assert.equal(s.offer(id(2)), 'queued'); await sleep(50); assert.deepEqual(order, []);
  frozen = false; s.poke(); await s.idle(); await sleep(5); await s.idle(); assert.deepEqual(order, [id(1), id(2)]);
});
await t('a retried entry ages from its re-queue, not from its first offer', async () => {
  const clock = { t: 0 }; const order = []; let first = true;
  const s = new IntakeScheduler({ now: () => clock.t, ageMs: 1000, run: async (e) => { order.push(e.id); clock.t += 10; if (e.id === id(1) && first) { first = false; return { status: 'retry', delayMs: 5000 }; } return { status: 'done' }; } });
  s.offer(id(1), { cls: 'L' }); await s.idle(); clock.t += 4000; s.offer(id(2), { cls: 'H' }); clock.t += 1000; s.offer(id(3), { cls: 'L' });
  assert.ok(s.entries.get(id(1)).enqueuedAt >= 5000, 'enqueuedAt moved to the re-queue time');
});
await t('an UNBLOCKED entry (after a termination) ages from the unblock, not from its first offer', async () => {
  const clock = { t: 0 }; const order = []; let gate; const gated = new Promise((r) => { gate = r; });
  const s = new IntakeScheduler({ now: () => clock.t, ageMs: 1000, run: async (e) => { order.push(e.id); if (e.id === id(1) && order.length === 1) return { status: 'blocked' }; if (e.id === id(3)) await gated; return { status: 'done' }; } });
  s.offer(id(1), { cls: 'L' }); await s.idle();                      // L1 runs and is blocked since t=0
  s.offer(id(3), { cls: 'H' });                                      // a long H run occupies the slot
  clock.t = 50000; s.unblock(id(1)); s.offer(id(2), { cls: 'H' });    // L1 comes back (50 s after its first offer), H2 queues
  assert.equal(s.entries.get(id(1)).enqueuedAt, 50000, 'enqueuedAt = the unblock time');
  gate(); await s.idle(); await sleep(5); await s.idle(); assert.deepEqual(order, [id(1), id(3), id(2), id(1)], 'H2 is not jumped by a long-blocked L record');
});
await t('IntakeLog: a timed-out run\'s duration (the termination close) enters the hook statistics once', () => {
  const l = new IntakeLog(); const i = 'cd'.repeat(32); l.start(i, { rx: 1, spool: 2, cls: 'H' }); l.set(i, { queued: 3, spawn: 100 });
  l.line(i, { term: 'terminating', rc: 'hook_timeout', timeoutMs: 500 }); assert.equal(l.win.hook.length, 0, 'no close yet');
  l.set(i, { close: 700 }); l.line(i, { term: 'released', rc: 'hook_timeout', count: false }); l.line(i, { term: 'released', rc: 'hook_timeout', count: false });
  assert.deepEqual(l.win.hook, [600]); assert.equal(l.counts.timeouts, 1, 'counted once');
});
await t('the default aging limit is 2x the median hook duration, between 30 s and 300 s', () => {
  const { s } = mk(); assert.equal(s.agingMs(), 30000); for (let i = 0; i < 9; i++) s.noteDuration(40000); assert.equal(s.agingMs(), 80000); for (let i = 0; i < 20; i++) s.noteDuration(400000); assert.equal(s.agingMs(), 300000);
});
await t('retry: the entry waits its delay and runs again; a drop/done ends it', async () => {
  let n = 0; const s = new IntakeScheduler({ run: async () => (++n === 1 ? { status: 'retry', delayMs: 40 } : { status: 'done' }) });
  s.offer(id(1)); await s.idle(); assert.equal(n, 1); assert.equal(s.has(id(1)), true);
  await sleep(120); await s.idle(); assert.equal(n, 2); assert.equal(s.has(id(1)), false);
});
await t('a run that throws becomes a retry, never a lost entry', async () => {
  let n = 0; const s = new IntakeScheduler({ run: async () => { if (++n === 1) throw new Error('boom'); return { status: 'done' }; } });
  s.offer(id(1)); await s.idle(); assert.equal(s.has(id(1)), true);
});
await t('receiptHint: only a strictly parsed {kind:"a2a.receipt"} DM is class L; it is a hint, never trust', () => {
  const r = (body, type = 'dm') => ({ type, body });
  assert.equal(receiptHint(r('{"a2a":1,"kind":"a2a.receipt","stage":"received"}')), true);
  assert.equal(receiptHint(r('{"a2a":1,"kind":"a2a.receipt","stage":"received","extra":1}')), true, 'a hint: the exact shape is not demanded here');
  assert.equal(receiptHint(r('{"a2a":1,"kind":"a2a.message"}')), false);
  assert.equal(receiptHint(r('{"kind":"a2a.receipt","kind":"a2a.message"}')), false, 'duplicate member: strict parse refuses');
  assert.equal(receiptHint(r('[{"kind":"a2a.receipt"}]')), false); assert.equal(receiptHint(r('not json')), false); assert.equal(receiptHint(r('')), false);
  assert.equal(receiptHint(r('{"kind":"a2a.receipt"}', 'group')), false); assert.equal(receiptHint(null), false);
  assert.equal(receiptHint(r(`{"kind":"a2a.receipt","pad":"${'x'.repeat(70000)}"}`)), false, 'over 64 KB: class H');
});
await t('verdictTime: the classifier event of THIS run, never the daemon\'s own events', () => {
  const ev = (stage, t, extra = {}) => ({ t: new Date(t).toISOString(), stage, ...extra });
  const rec = { events: [ev('queued', 1000), ev('classified', 1500), ev('failed', 1600, { reason: 'hook_failed:hook_timeout' }), ev('loop_suppressed', 5000)] };
  assert.equal(verdictTime(rec, 0), 1000); assert.equal(verdictTime(rec, 2000), 5000); assert.equal(verdictTime({ events: [ev('classified', 1000), ev('skipped', 2000)] }, 0), null, 'owner message: n/a');
  assert.equal(verdictTime({ events: [ev('failed', 3000, { reason: 'hook_failed:x' })] }, 0), null); assert.equal(verdictTime({ events: [ev('failed', 3000, { reason: 'classify_failed_repeatedly' })] }, 0), 3000);
});
await t('IntakeLog: one parseable line per run; a verdict on time with a late close is counted as a termination failure', () => {
  const l = new IntakeLog(); l.start('ab'.repeat(32), { rx: 1000, spool: 1004, route: 'live', cls: 'H' }, { sample: true }); l.set('ab'.repeat(32), { queued: 1005, spawn: 1100, verdict: 5000, close: 190000 });
  const line = l.line('ab'.repeat(32), { term: 'released', rc: 'hook_timeout', attempts: 1, timeoutMs: 180000, timing: [{ src: 'cls', fields: { secs: '3', verdicts: 'x:queued' } }] });
  assert.match(line, /^intake id=abababab\w\w class=H route=live rx_ms=1000 spool_ms=1004 queued_ms=1005 hook_spawn_ms=1100 verdict_ms=5000 hook_close_ms=190000 rx_to_spool=4 queue=95 hook=188900 verdict_lat=3996 term=released hook_rc=hook_timeout attempts=1 verdict_on_time_close_late=1 cls_secs=3 cls_verdicts=x:queued$/);
  assert.equal(l.counts.verdictOnTimeCloseLate, 1); assert.equal(l.summary().rxToSpoolMs.n, 1);
});

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
