// a2a-time.test.mjs - the canonical time module and the intake accounting store (pure / filesystem only; no daemon, no relay).
// The incident shape: a diagnostic filter did Date.parse(<signed thread ts, unix ms>), got NaN and silently skipped five valid replies.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, statSync, utimesSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signedTimeProblem, parseTime, requireMs, msOr, isoOf, TimeError, MAX_UNIX_MS, MAX_UNIX_S, TIME_V } from '../lib/a2a-time.mjs';
import { LIMITS, commitOf } from '../lib/a2a-thread.mjs';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, symlinkSync, chmodSync } from 'node:fs';
import { quarantineInput, recordCycle, statusReport, ingest, recordFailure, readStatus, formatStatus, listRejected, safeExcerpt, MAX_FILES, MAX_AGE_MS, EXCERPT_MAX } from '../lib/a2a-intake-account.mjs';

let failed = 0;
const t = (name, fn) => { try { fn(); console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 4).join('\n        ')}`); } };
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-time-')));
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch { /* temp */ } });
let n = 0; const proj = () => join(TMP, `p${n++}`);

// seeded PRNG (mulberry32): the property tests are reproducible
const rng = (seed) => () => { seed = (seed + 0x6D2B79F5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };

t('MAX_UNIX_MS equals the thread protocol limit; version is 1', () => { assert.equal(MAX_UNIX_MS, LIMITS.MAX_TS); assert.equal(MAX_UNIX_S * 1000, MAX_UNIX_MS); assert.equal(TIME_V, 1); });

t('INCIDENT: Date.parse(number) is NaN, the normalizer parses the same value (1798032457660)', () => {
  assert.ok(Number.isNaN(Date.parse(1798032457660)), 'the failing idiom');
  const r = parseTime(1798032457660, 'unix_ms');
  assert.deepEqual(r, { ok: true, ms: 1798032457660, kind: 'unix_ms', v: 1 });
  assert.equal(isoOf(r.ms), new Date(1798032457660).toISOString());
  assert.equal(requireMs(1798032457660, 'unix_ms'), 1798032457660);
});

t('unix_ms / unix_s bounds', () => {
  for (const v of [0, 1, 1798032457660, MAX_UNIX_MS]) assert.equal(parseTime(v, 'unix_ms').ok, true, String(v));
  assert.equal(parseTime(1700000000, 'unix_s').ms, 1700000000000);
  assert.equal(parseTime(MAX_UNIX_S, 'unix_s').ok, true);
  assert.equal(parseTime(MAX_UNIX_S + 1, 'unix_s').reason, 'time_out_of_range');
  assert.equal(parseTime(MAX_UNIX_MS + 1, 'unix_ms').reason, 'time_out_of_range');
});

t('ISO is version-authorized: explicit zone, calendar-valid, in range', () => {
  assert.equal(parseTime('2026-12-23T10:00:00Z', 'iso').ms, Date.UTC(2026, 11, 23, 10));
  assert.equal(parseTime('2026-12-23T10:00:00.123Z', 'iso').ms, Date.UTC(2026, 11, 23, 10, 0, 0, 123));
  assert.equal(parseTime('2026-12-23T12:00:00+02:00', 'iso').ms, Date.UTC(2026, 11, 23, 10));
  assert.equal(parseTime('2026-12-23T08:30:00-01:30', 'iso').ms, Date.UTC(2026, 11, 23, 10));
  for (const bad of ['2026-12-23', '2026-12-23T10:00:00', '2026-02-31T10:00:00Z', '2026-13-01T10:00:00Z', '2026-12-23T24:00:00Z', 'yesterday', '', '1798032457660', ' 2026-12-23T10:00:00Z', '2026-12-23T10:00:00+25:00']) {
    assert.equal(parseTime(bad, 'iso').ok, false, JSON.stringify(bad));
  }
  assert.equal(parseTime('1969-12-31T23:59:59Z', 'iso').reason, 'time_out_of_range');
  assert.equal(parseTime('2100-01-01T00:00:01Z', 'iso').reason, 'time_out_of_range');
});

t('malformed / unsupported values are rejected with a reason, never NaN', () => {
  const kinds = ['unix_ms', 'unix_s'];
  const bad = [NaN, Infinity, -Infinity, -1, -0, 1.5, 1798032457660.5, '1798032457660', '', null, undefined, {}, [], [1], true, 10n ** 20n, 2 ** 53, Number.MAX_VALUE, { valueOf: () => 5 }, new Date(5)];
  for (const k of kinds) for (const v of bad) { const r = parseTime(v, k); assert.equal(r.ok, false, `${k} ${String(v)}`); assert.match(r.reason, /^time_/); assert.ok(!('ms' in r)); }
  for (const v of [NaN, 0, null, {}, 10n, 1798032457660]) assert.equal(parseTime(v, 'iso').ok, false);
  assert.equal(parseTime(1, 'unix_ms', 2).reason, 'time_unsupported_version');
  assert.equal(parseTime(1, 'rfc2822').reason, 'time_unsupported_kind');
  assert.equal(parseTime(1, undefined).reason, 'time_unsupported_kind');
  assert.throws(() => requireMs(NaN, 'unix_ms'), (e) => e instanceof TimeError && e.code === 'time_not_integer');
  assert.equal(msOr('junk', 'iso'), null); assert.equal(msOr('junk', 'iso', 7), 7);
  assert.equal(isoOf(NaN), null); assert.equal(isoOf(-1), null); assert.equal(isoOf(MAX_UNIX_MS + 1), null);
});

t('signed thread ts stays strict (commitOf bad_ts) and agrees with the normalizer', () => {
  const h = (c) => c.repeat(64);
  const ok = { author: h('a'), kind: 'a2a.message', tid: h('c'), topic: '', participants: [], to: [], parents: [h('d')], re: '', ts: 5, skill: '', receipts: true, text: '' };
  const code = (ts) => { try { commitOf({ ...ok, ts }); return 'OK'; } catch (e) { return e.code; } };
  for (const ts of [0, 5, 1798032457660, MAX_UNIX_MS]) { assert.equal(code(ts), 'OK'); assert.equal(parseTime(ts, 'unix_ms').ok, true); }
  for (const ts of [1.5, '1798032457660', NaN, -1, -0, MAX_UNIX_MS + 1, null, 10n]) { assert.equal(code(ts), 'bad_ts', String(ts)); assert.equal(parseTime(ts, 'unix_ms').ok, false, String(ts)); }
});

t('property (seeded): every valid unix_ms round-trips; random garbage is never ok-with-NaN', () => {
  const r = rng(20261223);
  for (let i = 0; i < 2000; i++) {
    const ms = Math.floor(r() * MAX_UNIX_MS);
    const p = parseTime(ms, 'unix_ms'); assert.ok(p.ok && p.ms === ms);
    const back = parseTime(isoOf(ms), 'iso'); assert.ok(back.ok && back.ms === ms, `${ms}`);
    const s = Math.floor(ms / 1000); assert.equal(parseTime(s, 'unix_s').ms, s * 1000);
    const garbage = [r() * 1e18, -r() * 1e6, String(ms), [ms], { ms }, r() < 0.5 ? NaN : -0, ms + 0.25, BigInt(ms)][i % 8];
    const g = parseTime(garbage, 'unix_ms');
    if (g.ok) assert.ok(Number.isSafeInteger(g.ms) && g.ms >= 0 && g.ms <= MAX_UNIX_MS); else assert.match(g.reason, /^time_/);
  }
});

t('same timestamps with distinct ids and out-of-order arrival: a total order on (ms, id), none lost', () => {
  const r = rng(7); const msgs = [];
  for (let i = 0; i < 50; i++) msgs.push({ id: (1000 + i).toString(16).padStart(64, '0'), ts: 1798032457660 + Math.floor(r() * 3) });
  const shuffled = msgs.slice().sort(() => r() - 0.5);
  const order = (a) => a.slice().sort((x, y) => requireMs(x.ts, 'unix_ms') - requireMs(y.ts, 'unix_ms') || (x.id < y.id ? -1 : 1)).map((m) => m.id);
  assert.deepEqual(order(shuffled), order(msgs)); assert.equal(new Set(order(shuffled)).size, 50);
});

// ---- accounting store ----
t('quarantine: create-once, private, bounded excerpt, deduped by (type,id)', () => {
  const p = proj(); const hostile = `AB\n‮\u0000\x1b[31mrm -rf ${'A'.repeat(500)}`;   // control characters INSIDE the bounded excerpt
  const a = quarantineInput(p, { id: 'e'.repeat(64), type: 'dm', reason: 'time_not_integer', from: 'f'.repeat(64), body: hostile });
  assert.deepEqual(a, { ok: true, isNew: true });
  assert.deepEqual(quarantineInput(p, { id: 'e'.repeat(64), type: 'dm', reason: 'time_not_integer', body: 'other' }), { ok: true, isNew: false });
  assert.equal(quarantineInput(p, { id: 'e'.repeat(64), type: 'group', reason: 'x' }).isNew, true, 'a different type is a different input');
  const l = listRejected(p); assert.equal(l.length, 2);
  const rec = l.find((x) => x.type === 'dm'); assert.ok(rec.excerpt.length <= EXCERPT_MAX); assert.match(rec.excerpt, /^[\x20-\x7e]*$/); assert.equal(rec.reason, 'time_not_integer');
  assert.equal(safeExcerpt(hostile).length, EXCERPT_MAX);
  const dir = join(p, '.claude', 'agent', 'a2a', 'intake', 'rejected');
  if (process.platform !== 'win32') { assert.equal(statSync(dir).mode & 0o777, 0o700); for (const f of readdirSync(dir)) assert.equal(statSync(join(dir, f)).mode & 0o777, 0o600); }
  assert.ok(!readdirSync(join(p, '.claude', 'agent', 'a2a')).includes('inbox'), 'never an inbox record: no spool, no hook, no model');
});

t('quarantine is size- and age-bounded', () => {
  const p = proj(); let now = Date.now();
  for (let i = 0; i < MAX_FILES + 25; i++) quarantineInput(p, { id: `id${i}`, type: 'dm', reason: 'r' }, { now: () => now + i });
  assert.ok(listRejected(p).length <= MAX_FILES);
  const dir = join(p, '.claude', 'agent', 'a2a', 'intake', 'rejected');
  const old = new Date(Date.now() - MAX_AGE_MS - 60000); for (const f of readdirSync(dir)) utimesSync(join(dir, f), old, old);
  quarantineInput(p, { id: 'fresh', type: 'dm', reason: 'r' });
  assert.equal(listRejected(p).length, 1, 'aged entries are pruned, the fresh one stays');
});

t('cycle status: rejected / incomplete input is never reported as an empty success', () => {
  const p = proj();
  assert.equal(readStatus(p), null); assert.match(formatStatus(null), /no poll cycle/);
  assert.equal(recordCycle(p, {}).outcome, 'empty');
  assert.equal(recordCycle(p, { received: 3, valid: 3 }).outcome, 'ok');
  assert.equal(recordCycle(p, { received: 1, rejected: 1 }).outcome, 'rejected');
  assert.equal(recordCycle(p, {}, { complete: false }).outcome, 'incomplete');
  assert.equal(recordCycle(p, {}, { durable: false }).outcome, 'incomplete');
  assert.equal(recordCycle(p, { incomplete: 1 }).outcome, 'incomplete');
  const st = readStatus(p); assert.equal(st.cycles, 6); assert.equal(st.totals.received, 4); assert.equal(st.totals.rejected, 1);
  assert.match(formatStatus(st), /received=0.*incomplete=1/s);
  assert.equal(recordCycle(p, { received: -5, valid: 1.5, rejected: NaN }).last.received, 0, 'bad counts are zero, never NaN');
  assert.equal(JSON.parse(readFileSync(join(p, '.claude', 'agent', 'a2a', 'intake', 'status.json'), 'utf-8')).v, 1);
});

const rdir = (p) => join(p, '.claude', 'agent', 'a2a', 'intake', 'rejected');
const finalOf = (p, type, id) => join(rdir(p), `${createHash('sha256').update(`${type}:${id}`).digest('hex').slice(0, 32)}.json`);
const sfile = (p) => join(p, '.claude', 'agent', 'a2a', 'intake', 'status.json');

t('quarantine: an incomplete file under the final name is NOT acknowledged as a duplicate; it is replaced by a complete record', () => {
  const p = proj(); quarantineInput(p, { id: 'zz', type: 'dm', reason: 'r' });
  writeFileSync(finalOf(p, 'dm', 'zz'), '{"v":1,"id":"z');   // an interrupted write
  assert.equal(quarantineInput(p, { id: 'zz', type: 'dm', reason: 'r' }).isNew, true);
  assert.equal(JSON.parse(readFileSync(finalOf(p, 'dm', 'zz'), 'utf-8')).id, 'zz');
  assert.equal(quarantineInput(p, { id: 'zz', type: 'dm', reason: 'r' }).isNew, false);
  assert.ok(!readdirSync(rdir(p)).some((f) => f.startsWith('.tmp.')), 'no temp debris');
});
t('quarantine: a symlinked directory is refused, a loose one is tightened to 0700, expiry also runs on read', () => {
  if (process.platform === 'win32') return;
  const p = proj(); quarantineInput(p, { id: 'a', type: 'dm', reason: 'r' });
  chmodSync(rdir(p), 0o755); quarantineInput(p, { id: 'b', type: 'dm', reason: 'r' });
  assert.equal(statSync(rdir(p)).mode & 0o777, 0o700, '0700 enforced');
  const old = new Date(Date.now() - MAX_AGE_MS - 60000); for (const f of readdirSync(rdir(p))) utimesSync(join(rdir(p), f), old, old);
  assert.equal(listRejected(p).length, 0, 'aged records pruned on read');
  const q = proj(); mkdirSync(join(q, '.claude', 'agent', 'a2a', 'intake'), { recursive: true }); mkdirSync(join(TMP, 'elsewhere'), { recursive: true });
  symlinkSync(join(TMP, 'elsewhere'), rdir(q));
  assert.throws(() => quarantineInput(q, { id: 'a', type: 'dm', reason: 'r' }));
  assert.equal(readdirSync(join(TMP, 'elsewhere')).length, 0, 'nothing written through the symlink');
});

await (async () => { const name = 'status interface: four states, lastSuccess survives failed and partial cycles, reading is read-only'; try {
  const p = proj(); let r = await statusReport(p);
  assert.deepEqual([r.state, r.lastSuccess], ['unavailable', null]);
  recordCycle(p, {}); r = await statusReport(p); assert.equal(r.state, 'empty'); const ok1 = r.lastSuccess; assert.ok(ok1);
  recordCycle(p, { received: 2, valid: 2 }, { now: () => Date.now() + 5000 }); r = await statusReport(p); assert.equal(r.state, 'ok'); const ok2 = r.lastSuccess; assert.notEqual(ok2, ok1);
  recordCycle(p, { received: 1, rejected: 1 }); r = await statusReport(p); assert.equal(r.state, 'partial'); assert.equal(r.lastSuccess, ok2, 'rejection keeps lastSuccess');
  recordCycle(p, {}, { complete: false }); r = await statusReport(p); assert.equal(r.state, 'partial'); assert.equal(r.lastSuccess, ok2);
  assert.equal(recordFailure(p), true); r = await statusReport(p); assert.equal(r.state, 'unavailable'); assert.equal(r.lastSuccess, ok2, 'a failure never overwrites lastSuccess'); assert.equal(r.outcome, 'unavailable');
  const before = readFileSync(sfile(p), 'utf-8'); await statusReport(p); await statusReport(p);
  assert.equal(readFileSync(sfile(p), 'utf-8'), before, 'reading writes nothing');
  const q = proj(); mkdirSync(join(q, '.claude', 'agent', 'a2a', 'intake'), { recursive: true }); writeFileSync(sfile(q), '{garbage');
  assert.equal((await statusReport(q)).state, 'unavailable', 'unreadable status');
  const i1 = ingest(p, { messages: [], complete: true }); assert.deepEqual([i1.out.state, i1.code], ['empty', 0]);
  const i2 = ingest(p, { messages: [{ id: 'm' }], complete: true }); assert.deepEqual([i2.out.state, i2.code], ['ok', 0]);
  const i3 = ingest(p, { messages: [], complete: false }); assert.deepEqual([i3.out.state, i3.code], ['partial', 4]);
  const i4 = ingest(p, { messages: [], complete: true, rejected_total: 1, rejected: [{ id: 'x', type: 'dm', reason: 'time_not_integer', body: 'secret'.repeat(40) }] });
  assert.deepEqual([i4.out.state, i4.code], ['partial', 4]); assert.ok(!('rejected' in i4.out), 'rejected records are not echoed to the caller');
  console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 5).join('\n        ')}`); } })();

t('signedTimeProblem: decided on the signed ts VALUE alone (an unknown field cannot mask it; a plain JSON message is never flagged)', () => {
  const th = (ts, more = {}) => JSON.stringify({ a2a: 1, kind: 'a2a.message', id: 'x', text: 't', thread: { v: 1, ts, ...more } });
  for (const bad of ['1798032457660', 1.5, -1, null, 4102444800001, true, {}]) assert.equal(signedTimeProblem(th(bad)), 'bad_ts', JSON.stringify(bad));
  assert.equal(signedTimeProblem(th('1', { unknown: 1 })), 'bad_ts', 'masked by an unknown_key in the full validator, still caught');
  assert.equal(signedTimeProblem(th(1798032457660)), null); assert.equal(signedTimeProblem(th(0)), null);
  assert.equal(signedTimeProblem('{"thread":"manual","value":1.2,"text":"report"}'), null, 'plain JSON with a thread STRING and a float');
  assert.equal(signedTimeProblem('{"thread":{"topic":"x"}}'), null, 'no ts at all is another validation error, not a time problem');
  assert.equal(signedTimeProblem('not json'), null); assert.equal(signedTimeProblem(undefined), null);
});

t('status publication that is not durable never leaves a successful status visible, never advances lastSuccess', () => {
  const p = proj(); recordCycle(p, { received: 1, valid: 1 }, { now: () => Date.now() - 5000 }); const before = readStatus(p);
  assert.throws(() => recordCycle(p, {}, { syncDir: () => { throw Object.assign(new Error('fsync failed'), { code: 'EIO' }); } }), /not durable/);
  const after = readStatus(p);
  assert.equal(after.durable, false); assert.equal(after.outcome, 'incomplete'); assert.equal(after.lastSuccess, before.lastSuccess); assert.deepEqual(after.totals, before.totals);
});

t('an unreadable status is never mistaken for an absent one (totals and lastSuccess are not reset); a structurally invalid one is `unavailable`', () => {
  const p = proj(); recordCycle(p, { received: 2, valid: 2 }); const f = join(p, '.claude', 'agent', 'a2a', 'intake', 'status.json');
  if (process.platform !== 'win32' && process.getuid && process.getuid() !== 0) {
    chmodSync(f, 0o000); assert.throws(() => recordCycle(p, { received: 1, rejected: 1 }), /EACCES/); chmodSync(f, 0o600);
    assert.equal(readStatus(p).totals.valid, 2);
  }
  writeFileSync(f, JSON.stringify({ v: 1, outcome: 'empty' })); assert.equal(readStatus(p), null);
  assert.equal(statusReport(p).state, 'unavailable');
  writeFileSync(f, JSON.stringify({ ...JSON.parse(JSON.stringify({ v: 1, at: new Date().toISOString(), kind: 'poll', outcome: 'ok', complete: true, durable: true, lastSuccess: null, last: { received: 0, valid: 0, duplicate: 0, rejected: 0, delayed: 0, incomplete: 0 }, totals: { received: 0, valid: 0, duplicate: 0, rejected: 0, delayed: 0, incomplete: 0 }, cycles: 1 })), cycles: -3 }));
  assert.equal(statusReport(p).state, 'unavailable');
});

t('quarantine: a record that is a symlink, group-readable or oversized is not acknowledged as a duplicate; the just-written record is never evicted', () => {
  if (process.platform === 'win32') return;
  const p = proj(); quarantineInput(p, { id: 'q1', type: 'dm', reason: 'r' }); const f = finalOf(p, 'dm', 'q1');
  chmodSync(f, 0o644); assert.equal(quarantineInput(p, { id: 'q1', type: 'dm', reason: 'r' }).isNew, true, 'a group-readable record is replaced');
  assert.equal(statSync(f).mode & 0o777, 0o600);
  const q = proj(); const now = Date.now(); for (let i = 0; i < MAX_FILES; i++) quarantineInput(q, { id: `k${i}`, type: 'dm', reason: 'r' }, { now: () => now });
  quarantineInput(q, { id: 'newest', type: 'dm', reason: 'r' }, { now: () => now });   // identical mtimes: the tie-break must not evict the record just acknowledged
  assert.ok(readdirSync(rdir(q)).includes(finalOf(q, 'dm', 'newest').split('/').pop()));
});

if (failed) { console.log(`\n${failed} FAILED`); process.exit(1); } console.log('\nall passed');
