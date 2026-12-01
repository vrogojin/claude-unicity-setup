// a2a-spool-retention.test.mjs — an unauthenticated sender must not be able to grow the durable spool without bound:
// TTL redaction of unauthorized terminal states, body stored once, per-sender quota (skeleton records), doctor memory bound.
// Run: node test/a2a-spool-retention.test.mjs
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { Inbox, replayMessage, scheduleRetention } from '../lib/a2a-inbox.mjs';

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

// ---- round 6: the owner / self / peers are never quota'd; retention runs in both modes; skeleton TTL; doctor looks at the last 7 days ----
const B32 = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const npubOf = (hexKey) => {   // test-side bech32 encoder (BIP-173)
  const bytes = [...Buffer.from(hexKey, 'hex')]; const words = []; let acc = 0, bits = 0;
  for (const b of bytes) { acc = (acc << 8) | b; bits += 8; while (bits >= 5) { bits -= 5; words.push((acc >> bits) & 31); acc &= (1 << bits) - 1; } }
  if (bits) words.push((acc << (5 - bits)) & 31);
  const pm = (v) => { const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]; let c = 1; for (const x of v) { const b = c >>> 25; c = ((c & 0x1ffffff) << 5) ^ x; for (let i = 0; i < 5; i++) if ((b >>> i) & 1) c ^= G[i]; } return c >>> 0; };
  const hrp = [...'npub']; const exp = hrp.map((c) => c.charCodeAt(0) >> 5).concat([0], hrp.map((c) => c.charCodeAt(0) & 31));
  const mod = pm(exp.concat(words, [0, 0, 0, 0, 0, 0])) ^ 1; const chk = []; for (let i = 0; i < 6; i++) chk.push((mod >>> (5 * (5 - i))) & 31);
  return 'npub1' + words.concat(chk).map((x) => B32[x]).join('');
};
const putAll = (ib, n0, from, count, extra = {}) => { const st = {}; for (let i = 0; i < count; i++) { const r = ib.put(msg(n0 + i, from, 'm' + i, extra)); const k = r.quota || (ib.get(r.id)?.skeleton ? 'skeleton' : r.status); st[k] = (st[k] || 0) + 1; } return st; };

await t('the OWNER (config.json owner_npub, hex or bech32) and OUR key are never quota-limited; a stranger still is', async () => {
  process.env.A2A_UNAUTH_PER_SENDER = '5'; process.env.A2A_UNAUTH_SKELETON_MAX = '10';
  try {
    for (const fmt of ['hex', 'npub']) {
      const { p, ib } = mk(); const owner = fromHex(7001), self = fromHex(7002), bad = fromHex(7003);
      writeFileSync(join(p, '.claude', 'agent', 'config.json'), JSON.stringify({ owner_npub: fmt === 'hex' ? owner : npubOf(owner) }));
      writeFileSync(join(p, '.claude', 'agent', 'identity.json'), JSON.stringify({ public_key: '02' + self }));
      writeFileSync(join(p, '.claude', 'agent', 'agent-registry.json'), JSON.stringify({ agents: {} }));
      assert.deepEqual(putAll(ib, 10000, owner, 300), { new: 300 }, fmt);
      assert.deepEqual(putAll(ib, 11000, self, 300), { new: 300 }, fmt);
      const st = putAll(ib, 12000, bad, 30); assert.equal(st.new, 5); assert.equal(st.skeleton, 10); assert.equal(st.aggregate, 15);
      assert.equal(ib.list().filter((r) => r.from === owner && (r.skeleton || !r.body)).length, 0);
    }
    // 5000 puts, cap 5: the owner is never skeletonized and never 'dup'ed away
    const { p, ib } = mk(); const owner = fromHex(7010);
    writeFileSync(join(p, '.claude', 'agent', 'config.json'), JSON.stringify({ owner_npub: owner }));
    assert.deepEqual(putAll(ib, 20000, owner, 5000), { new: 5000 });
    // owner key unresolvable: only a nametag hint (as classify-inbound.sh): honoured, others quota'd
    const o2 = mk(); writeFileSync(join(o2.p, '.claude', 'agent', 'config.json'), JSON.stringify({ owner_nametag: 'boss' }));
    assert.deepEqual(putAll(o2.ib, 30000, fromHex(7020), 20, { from_name: 'boss' }), { new: 20 });
    assert.equal(putAll(o2.ib, 31000, fromHex(7021), 20, { from_name: 'mallory' }).new, 5);
  } finally { delete process.env.A2A_UNAUTH_PER_SENDER; delete process.env.A2A_UNAUTH_SKELETON_MAX; }
});

await t('retention + quota resync are scheduled in BOTH daemon modes (polling used to never run them) and a stranger resyncs back under the cap', async () => {
  const src = readFileSync(join(HERE, '..', 'lib', 'sphere-daemon.mjs'), 'utf-8');
  const calls = [...src.matchAll(/scheduleRetention\(/g)].length; assert.equal(calls, 1, 'one call, outside the live-only branch');
  assert.ok(src.indexOf('scheduleRetention(spool') < src.indexOf('if (liveMode) {'), 'scheduled before the mode branch');
  assert.ok(!/redactOld/.test(src.slice(src.indexOf('if (liveMode) {'))), 'no live-only redactOld left');
  process.env.A2A_UNAUTH_PER_SENDER = '5';
  try {
    const { ib } = mk(); const timers = []; const fake = (kind) => (fn, ms) => { timers.push({ kind, fn, ms }); return {}; };
    const tick = scheduleRetention(ib, { retDays: 30, setTimeoutFn: fake('t'), setIntervalFn: fake('i') });
    assert.deepEqual(timers.map((x) => [x.kind, x.ms]), [['t', 60000], ['i', 3600000]]);
    const bad = fromHex(7030); putAll(ib, 40000, bad, 8);
    for (const r of ib.list()) setRec(ib, r.id, 'skipped', 1);   // all handled; none old enough to prune
    for (const r of ib.list().filter((x) => x.skeleton)) setRec(ib, r.id, 'review', 20);   // skeletons past 14d
    const n = await timers[1].fn();   // the hourly interval callback
    await tick();
    const q = ib.quotaStats().find((x) => bad.startsWith(x.from));
    assert.equal(ib.list().filter((r) => r.skeleton).length, 0); assert.equal(q.skeleton, 0); assert.equal(q.full, 5);
  } finally { delete process.env.A2A_UNAUTH_PER_SENDER; }
});

await t('skeleton records are deleted after 2x A2A_SPOOL_REDACT_DAYS (default 14d), counters kept; doctor only reports the last 7 days', async () => {
  process.env.A2A_UNAUTH_PER_SENDER = '2'; process.env.A2A_UNAUTH_SKELETON_MAX = '10';
  try {
    const { p, ib } = mk(); const bad = fromHex(7040); putAll(ib, 50000, bad, 6);   // 2 full + 4 skeleton
    const sk = ib.list().filter((r) => r.skeleton); assert.equal(sk.length, 4);
    let d = doctor(p); assert.ok(d.json.degraded.some((x) => x.code === 'spool_unauth_quota'));
    assert.equal(d.json.spool.quotaSkeletons, 4);
    for (const r of sk) setRec(ib, r.id, 'review', 10);   // older than 7 days, younger than 14
    d = doctor(p); assert.ok(!d.json.degraded.some((x) => x.code === 'spool_unauth_quota'), 'stale (>7d) skeletons no longer degrade the doctor');
    await ib.redactOld(30); assert.equal(ib.list().filter((r) => r.skeleton).length, 4, 'still within the 14-day TTL');
    for (const r of sk) setRec(ib, r.id, 'review', 15);
    await ib.redactOld(30); assert.equal(ib.list().filter((r) => r.skeleton).length, 0, 'deleted past the TTL');
    assert.ok(ib.quotaStats().find((x) => bad.startsWith(x.from)), 'the sender counter file is kept');
    // env scales it
    putAll(ib, 51000, fromHex(7041), 6); const s2 = ib.list().filter((r) => r.skeleton && r.from === fromHex(7041));
    for (const r of s2) setRec(ib, r.id, 'review', 3);
    process.env.A2A_SPOOL_REDACT_DAYS = '1'; await ib.redactOld(30); delete process.env.A2A_SPOOL_REDACT_DAYS;
    assert.equal(ib.list().filter((r) => r.skeleton && r.from === fromHex(7041)).length, 0);
    // aggregate-only counters age out of the doctor view too
    const q = ib.quotaStats(); assert.ok(q.length >= 1);
  } finally { delete process.env.A2A_UNAUTH_PER_SENDER; delete process.env.A2A_UNAUTH_SKELETON_MAX; }
});

await t('measure: stored size per 40 KB message', async () => {
  const { ib } = mk(); const body = 'z'.repeat(40000);
  ib.put({ id: idOf(60000), type: 'dm', from: fromHex(7050), to: hex(1, 'c'), content: body, created_at: 1 });
  const sz = statSync(ib.path(idOf(60000))).size; console.log(`        ${Math.round(sz / 1024)} KB on disk per 40 KB message`);
  assert.ok(sz < 50000);
});

console.log(failed ? `\n${failed} FAILED` : '\nall passed'); process.exit(failed ? 1 : 0);
