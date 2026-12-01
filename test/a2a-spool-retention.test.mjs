// a2a-spool-retention.test.mjs — an unauthenticated sender must not be able to grow the durable spool without bound:
// TTL redaction of unauthorized terminal states, body stored once, per-sender quota (skeleton records), doctor memory bound.
// Run: node test/a2a-spool-retention.test.mjs
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { Inbox, replayMessage } from '../lib/a2a-inbox.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); const DOCTOR = join(HERE, '..', 'lib', 'a2a-doctor.mjs');
const TMP = mkdtempSync(join(tmpdir(), 'a2a-spool-ret-')); process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
let failed = 0;
const t = async (name, fn) => { try { await fn(); console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 4).join('\n        ')}`); } };
const hex = (n, c = 'a') => String(n).padStart(64, c).slice(-64).replace(/[^0-9a-f]/g, 'a');
const idOf = (n) => n.toString(16).padStart(64, '0');
const fromHex = (n) => (n.toString(16).padStart(8, '0') + 'b').repeat(8).slice(0, 64);
let proj = 0;
const mk = () => { const p = join(TMP, `p${++proj}`); mkdirSync(join(p, '.claude', 'agent'), { recursive: true }); return { p, ib: new Inbox(join(p, '.claude', 'agent', 'a2a')) }; };
const msg = (n, from, body = 'hello', extra = {}) => ({ id: idOf(n), type: 'dm', from, to: hex(1, 'c'), content: body, ...extra });
const DAY = 86400000;
// age a record on disk (receivedAt) and set its state
const setRec = (ib, id, state, ageDays) => ib.update(id, (r) => { r.state = state; r.receivedAt = new Date(Date.now() - ageDays * DAY).toISOString(); return r; });

await t('unauthorized terminal states older than their TTL are redacted (skeleton kept); younger ones untouched', async () => {
  const { ib } = mk(); let n = 100;
  const cases = [['review', 15, true], ['review', 10, false], ['quarantined', 15, true], ['quarantined', 10, false], ['skipped', 8, true], ['skipped', 3, false],
    ['denied', 8, true], ['denied', 3, false], ['failed', 8, true], ['failed', 3, false]];
  const ids = [];
  for (const [st, age, gone] of cases) { const m = msg(++n, fromHex(n), 'secret-body-' + n); ib.put(m); setRec(ib, m.id, st, age); ids.push([m.id, st, age, gone]); }
  const red = await ib.redactOld(30);
  assert.equal(red, cases.filter((c) => c[2]).length);
  for (const [id, st, age, gone] of ids) {
    const r = ib.get(id);
    assert.equal(r.state, st); assert.ok(r.from && r.receivedAt && r.events.length >= 0);
    if (gone) { assert.equal(r.body, ''); assert.equal(r.raw, undefined); assert.ok(r.pruned, `${st}/${age}`); assert.ok(!JSON.stringify(r).includes('secret-body')); }
    else { assert.ok(r.body.startsWith('secret-body'), `${st}/${age} must be untouched`); assert.ok(!r.pruned); }
  }
});

await t('in-flight, ambiguous and needs_approval records are never redacted, however old', async () => {
  const { ib } = mk(); let n = 200; const ids = [];
  for (const st of ['received', 'queued', 'leased', 'dispatched', 'started', 'finished', 'reply_queued', 'ambiguous', 'needs_approval']) {
    const m = msg(++n, fromHex(n), 'keep-' + st); ib.put(m); setRec(ib, m.id, st, 400); ids.push([m.id, st]);
  }
  assert.equal(await ib.redactOld(30), 0);
  for (const [id, st] of ids) assert.equal(ib.get(id).body, 'keep-' + st);
});

await t('the replied/30-day behaviour is unchanged (a young replied record keeps its body, an old one is redacted)', async () => {
  const { ib } = mk();
  ib.put(msg(301, fromHex(301), 'y')); setRec(ib, idOf(301), 'replied', 10);
  ib.put(msg(302, fromHex(302), 'o')); setRec(ib, idOf(302), 'replied', 40);
  assert.equal(await ib.redactOld(30), 1); assert.equal(ib.get(idOf(301)).body, 'y'); assert.equal(ib.get(idOf(302)).body, '');
});

await t('A2A_SPOOL_REDACT_DAYS shortens/lengthens the unauthorized TTL', async () => {
  const { ib } = mk(); ib.put(msg(401, fromHex(401), 'x')); setRec(ib, idOf(401), 'skipped', 2);
  process.env.A2A_SPOOL_REDACT_DAYS = '1';
  try { assert.equal(await ib.redactOld(30), 1); } finally { delete process.env.A2A_SPOOL_REDACT_DAYS; }
});

await t('new records store the body ONCE (size check) and replay verbatim', async () => {
  const { ib } = mk(); const big = 'x'.repeat(40000);
  const m = msg(501, fromHex(501), big, { created_at: 12345, wrap_created_at: 12346, extra: 'e' });
  ib.put(m);
  const size = statSync(ib.path(idOf(501))).size;
  assert.ok(size < 45000, `record is ${size} bytes for a 40000-byte body (old code: ~80000)`);
  const r = ib.get(idOf(501));
  assert.deepEqual(replayMessage(r), m);
  // legacy record (full raw, no rawBodyKeys) still replays
  assert.deepEqual(replayMessage({ raw: m, body: big }), m);
});

await t('per-sender quota: unauthorized sender gets skeleton records after N, nothing is dropped silently; authorized sender exempt', async () => {
  const { p, ib } = mk(); process.env.A2A_UNAUTH_PER_SENDER = '5'; process.env.A2A_UNAUTH_SKELETON_MAX = '10';
  try {
    const bad = fromHex(900); const good = fromHex(901);
    writeFileSync(join(p, '.claude', 'agent', 'agent-registry.json'), JSON.stringify({ version: 1, agents: { [good]: { pubkey: good, status: 'authorized' } } }));
    const statuses = [];
    for (let i = 0; i < 20; i++) statuses.push(ib.put(msg(1000 + i, bad, 'spam-' + i)).status);
    for (let i = 0; i < 20; i++) ib.put(msg(2000 + i, good, 'ok-' + i));
    const recs = ib.list();
    const badRecs = recs.filter((r) => r.from === bad); const goodRecs = recs.filter((r) => r.from === good);
    assert.equal(goodRecs.length, 20); assert.ok(goodRecs.every((r) => !r.skeleton && r.body));
    assert.equal(badRecs.filter((r) => !r.skeleton).length, 5);
    const sk = badRecs.filter((r) => r.skeleton);
    assert.equal(sk.length, 10);
    assert.ok(sk.every((r) => r.state === 'review' && r.reason === 'sender_quota' && r.body === '' && r.raw === undefined && !r.rawBodyKeys));
    assert.ok(Buffer.byteLength(JSON.stringify(sk[0])) < 1000);
    const q = ib.quotaStats().find((x) => bad.startsWith(x.from));
    assert.deepEqual([q.full, q.skeleton, q.aggregate], [5, 10, 5]);   // 5 past the skeleton cap are COUNTED, not stored
    // a replay of a quota'd id is a dup (dedup intact)
    assert.equal(ib.put(msg(1010, bad)).status, 'dup');
    // retention recomputes the counters from the spool and keeps the aggregate
    await ib.redactOld(30);
    const q2 = ib.quotaStats().find((x) => bad.startsWith(x.from));
    assert.deepEqual([q2.full, q2.skeleton, q2.aggregate], [5, 10, 5]);
  } finally { delete process.env.A2A_UNAUTH_PER_SENDER; delete process.env.A2A_UNAUTH_SKELETON_MAX; }
});

await t('quota applies when the registry is unreadable (fail toward the quota)', async () => {
  const { p, ib } = mk(); process.env.A2A_UNAUTH_PER_SENDER = '2';
  try {
    writeFileSync(join(p, '.claude', 'agent', 'agent-registry.json'), '{not json');
    const f = fromHex(950); for (let i = 0; i < 4; i++) ib.put(msg(3000 + i, f));
    assert.equal(ib.list().filter((r) => r.skeleton).length, 2);
  } finally { delete process.env.A2A_UNAUTH_PER_SENDER; }
});

const doctor = (p, env = {}) => {
  const pre = join(TMP, 'rss-preload.cjs'); const out = join(TMP, `rss-${Math.random().toString(36).slice(2)}.txt`);
  writeFileSync(pre, `process.on('exit',()=>{try{require('fs').writeFileSync(${JSON.stringify(out)},String(process.resourceUsage().maxRSS))}catch{}});`);
  const r = spawnSync(process.execPath, ['--require', pre, DOCTOR, '--project', p, '--json'], { encoding: 'utf-8', maxBuffer: 64 << 20, env: { ...process.env, ...env, NODE_OPTIONS: '' } });
  let rss = 0; try { rss = Number(readFileSync(out, 'utf-8')) / 1024; } catch {}
  let json = null; try { json = JSON.parse(r.stdout); } catch {}
  return { json, rssMb: rss, stderr: r.stderr };
};

await t('doctor reports spool_unauth_quota (and spool_bytes when large)', async () => {
  const { p, ib } = mk(); process.env.A2A_UNAUTH_PER_SENDER = '3';
  try { const f = fromHex(960); for (let i = 0; i < 8; i++) ib.put(msg(4000 + i, f, 'b'.repeat(2000))); } finally { delete process.env.A2A_UNAUTH_PER_SENDER; }
  const d = doctor(p, { A2A_SPOOL_WARN_MB: '0.01' });
  assert.ok(d.json, d.stderr);
  const codes = d.json.degraded.map((x) => x.code);
  assert.ok(codes.includes('spool_unauth_quota'), codes.join(','));
  assert.ok(codes.includes('spool_bytes'), codes.join(','));
  assert.equal(d.json.spool.quotaSkeletons, 5);
  assert.ok(!JSON.stringify(d.json).includes('bbbbbbbbbb'), 'no body in the report');
});

// CI scale: 800 records (~64 MB on disk) already separates the old doctor (held every body: ~120 MB RSS) from the streaming one (~62 MB); SPOOL_TEST_N=5000 reproduces the 400 MB measurement
await t('doctor memory stays flat at N legacy-format records (~80 KB each)', async () => {
  const { p, ib } = mk(); const N = Number(process.env.SPOOL_TEST_N) || 800; const body = 'z'.repeat(40000); const now = new Date().toISOString();
  for (let i = 0; i < N; i++) {
    const id = idOf(100000 + i); const m = { id, type: 'dm', from: fromHex(i % 50), to: hex(1, 'c'), content: body };
    writeFileSync(ib.path(id), JSON.stringify({ v: 1, id, synthetic: false, type: 'dm', from: m.from, to: m.to, envelopeId: null, route: 'live', convId: id, wrapCreatedAt: null, receivedAt: now, body, raw: m, state: 'review', stages: { received: now, review: now }, attempts: { hook: 0, dispatch: 0, reply: 0 }, events: [{ t: now, stage: 'review', reason: 'unauthorized' }] }));
  }
  const bytes = N * (2 * 40000 + 600);
  const d = doctor(p);
  assert.ok(d.json, d.stderr);
  console.log(`        spool ~${Math.round(bytes / 1048576)} MB on disk, doctor maxRSS ${Math.round(d.rssMb)} MB, reported spool.bytes ${Math.round(d.json.spool.bytes / 1048576)} MB`);
  assert.equal(d.json.queue.total, N);
  assert.ok(d.rssMb > 0 && d.rssMb < 100, `doctor RSS ${d.rssMb} MB`);
});

console.log(failed ? `\n${failed} FAILED` : '\nall passed'); process.exit(failed ? 1 : 0);
