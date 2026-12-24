// a2a-intake-accounting.test.mjs - the REAL daemon against a stub transport helper: every relay input is admitted durably or rejected into the
// private quarantine, every poll cycle leaves its counts in intake/status.json, and an incomplete or rejecting poll is never an empty success.
// Incident shape: valid signed replies whose thread ts is unix MILLISECONDS (1798032457660...) must all reach the spool.
import assert from 'node:assert/strict';
import { openSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, cpSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stateDirFor } from '../lib/sphere-daemon.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-acct-')));
const kids = []; const stateDirs = [];
process.on('exit', () => { for (const c of kids) { try { c.kill('SIGKILL'); } catch { /* gone */ } } try { rmSync(TMP, { recursive: true, force: true }); } catch { /* temp */ } for (const d of stateDirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* temp */ } } });
let failed = 0;
async function t(name, fn) { try { await fn(); console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 5).join('\n        ')}`); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 20000) { const end = Date.now() + ms; for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error('timeout waiting for condition'); await sleep(150); } }

const SELF = 'b'.repeat(64); const PEER = 'a'.repeat(64);
const hex = (n) => n.toString(16).padStart(64, '0');
const STUB = `import { readFileSync } from 'node:fs';
const i = process.argv.indexOf('--identity'); const dir = process.argv[i + 1].replace(/identity\\.json$/, '');
if (process.argv[2] === 'check-messages') {
  let raw = ''; try { raw = readFileSync(dir + 'stub-poll.json', 'utf-8'); } catch { raw = '{"messages":[],"complete":true}'; }
  if (raw === 'FAIL') { process.exit(1); }
  process.stdout.write(raw);
} else if (process.argv[2] === 'watch') setInterval(() => {}, 1 << 30);
`;
function mkProject(name) {
  const root = join(TMP, name); const P = join(root, 'project'); const L = join(root, 'lib');
  mkdirSync(join(P, '.claude', 'agent'), { recursive: true }); mkdirSync(join(P, '.claude', 'hooks'), { recursive: true });
  cpSync(join(HERE, '..', 'lib'), L, { recursive: true });
  writeFileSync(join(L, 'sphere-helper.mjs'), STUB);
  writeFileSync(join(P, '.claude', 'hooks', 'noop.sh'), '#!/bin/bash\ncat >/dev/null\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(P, '.claude', 'agent', 'identity.json'), JSON.stringify({ public_key: `02${SELF}`, npub: 'npub1x' }));
  writeFileSync(join(P, '.claude', 'agent', 'config.json'), JSON.stringify({ agent_nametag: 'me', owner_npub: '', owner_nametag: '', group: { relays: ['ws://127.0.0.1:1'] } }));
  writeFileSync(join(P, '.claude', 'agent', 'daemon.json'), JSON.stringify({ relays: ['ws://127.0.0.1:1'], hooks: { on_dm: '.claude/hooks/noop.sh', on_group_message: '.claude/hooks/noop.sh' } }));
  const sd = stateDirFor(P); rmSync(sd, { recursive: true, force: true }); mkdirSync(sd, { recursive: true }); stateDirs.push(sd);
  return { P, L, a2a: join(P, '.claude', 'agent', 'a2a') };
}
const poll = (pr, v) => writeFileSync(join(pr.P, '.claude', 'agent', 'stub-poll.json'), typeof v === 'string' ? v : JSON.stringify(v));
function start(pr) { const c = spawn(process.execPath, [join(pr.L, 'sphere-daemon.mjs'), 'start', '--project', pr.P, '--interval', '1'], { cwd: pr.P, stdio: ['ignore', openSync(join(pr.P, '..', 'daemon.log'), 'a'), 'inherit'] }); kids.push(c); return c; }
const status = (pr) => { try { return JSON.parse(readFileSync(join(pr.a2a, 'intake', 'status.json'), 'utf-8')); } catch { return null; } };
const spooled = (pr) => { try { return readdirSync(join(pr.a2a, 'inbox')).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort(); } catch { return []; } };
const msg = (n, extra = {}) => ({ id: hex(n), type: 'dm', from: PEER, to: SELF, body: JSON.stringify({ thread: { ts: 1798032457660 + (n % 2) }, text: `reply ${n}` }), timestamp: '2026-12-23T10:00:00.000Z', wrap_created_at: 1798032457 - n, ...extra });
const stop = async (c) => { c.kill('SIGKILL'); await sleep(100); };

await t('incident shape: five valid signed replies (unix-ms thread ts, equal ts, out of order, one replayed) are all spooled and counted', async () => {
  const pr = mkProject('incident');
  const five = [5, 3, 4, 1, 2].map((n) => msg(n));
  poll(pr, { messages: [...five, five[0]], complete: true });   // the first reply is offered twice (relay replay)
  const d = start(pr);
  const st = await until(() => { const s = status(pr); return s && s.last.received === 6 ? s : null; });
  assert.deepEqual(spooled(pr), [1, 2, 3, 4, 5].map(hex), 'none dropped, the replay deduped by id');
  assert.equal(st.last.valid, 5); assert.equal(st.last.duplicate, 1); assert.equal(st.last.rejected, 0); assert.equal(st.outcome, 'ok');
  await stop(d);
});

await t('rejected inputs (helper-side bad time, daemon-side bad outer time) are quarantined, counted, never spooled; the good message is admitted', async () => {
  const pr = mkProject('rejected');
  const hostile = `${'X'.repeat(400)}\n‮\x1b[31m`;
  poll(pr, {
    messages: [msg(1), msg(2, { wrap_created_at: '1798032457' }), msg(3, { wrap_created_at: 1.5 })], complete: true, rejected_total: 1,
    rejected: [{ id: hex(9), type: 'dm', reason: 'time_not_integer', from: PEER, body: hostile }],
  });
  const d = start(pr);
  const st = await until(() => { const s = status(pr); return s && s.last.received >= 4 ? s : null; });
  assert.equal(st.outcome, 'rejected', 'not an empty or ok success'); assert.equal(st.last.rejected, 3); assert.equal(st.last.valid, 1);
  assert.deepEqual(spooled(pr), [hex(1)], 'a rejected input never becomes an inbox record (no hook, no model)');
  const rdir = join(pr.a2a, 'intake', 'rejected'); const recs = readdirSync(rdir).map((f) => JSON.parse(readFileSync(join(rdir, f), 'utf-8')));
  assert.equal(recs.length, 3); for (const r of recs) { assert.ok(r.excerpt.length <= 80); assert.match(r.excerpt, /^[\x20-\x7e]*$/); }
  if (process.platform !== 'win32') for (const f of readdirSync(rdir)) assert.equal(statSync(join(rdir, f)).mode & 0o777, 0o600);
  await stop(d);
});

await t('partial relay answer: counted as incomplete, never an empty success; the message is still admitted', async () => {
  const pr = mkProject('partial');
  poll(pr, { messages: [msg(1)], complete: false, relays: [{ relay: 'wss://down', connected: false, eose: false }, { relay: 'wss://up', connected: true, eose: true }] });
  const d = start(pr);
  const st = await until(() => status(pr));
  assert.equal(st.outcome, 'incomplete'); assert.equal(st.complete, false); assert.equal(st.last.incomplete, 0); assert.equal(st.last.valid, 1); assert.equal(st.lastSuccess, null);
  assert.deepEqual(spooled(pr), [hex(1)]);
  await stop(d);
});

await t('a failed poll (helper exits non-zero) is recorded as incomplete; an empty complete poll is `empty`; recovery backfills the gap', async () => {
  const pr = mkProject('gap');
  poll(pr, 'FAIL');
  const d = start(pr);
  const st1 = await until(() => status(pr));
  assert.equal(st1.outcome, 'unavailable'); assert.equal(st1.last.received, 0); assert.equal(st1.lastSuccess, null);
  if (process.platform !== 'win32') assert.equal(existsSync(join(stateDirFor(pr.P), 'poll-cursor.json')), false, 'cursor not advanced past a failed poll');   // /tmp/claude/<key> is drive-relative on Windows
  poll(pr, { messages: [msg(7), msg(6)], complete: true });   // the relay still holds both: next poll delivers them
  await until(() => spooled(pr).length === 2);
  poll(pr, { messages: [], complete: true });
  const st2 = await until(() => { const s = status(pr); return s && s.outcome === 'empty' ? s : null; });
  assert.ok(st2.totals.valid >= 2 && st2.cycles >= 3); assert.ok(st2.lastSuccess, 'a clean cycle sets lastSuccess');
  await stop(d);
});

const cursorOf = (pr) => { try { return JSON.parse(readFileSync(join(stateDirFor(pr.P), 'poll-cursor.json'), 'utf-8')).since; } catch { return null; } };
const NOWS = () => Math.floor(Date.now() / 1000);

await t('rejection 201 (only 200 transmitted): counted incomplete, invariant holds, cursor HELD', async () => {
  const pr = mkProject('r201');
  const rej = Array.from({ length: 200 }, (_, i) => ({ id: hex(1000 + i), type: 'dm', reason: 'time_not_integer', from: PEER }));
  poll(pr, { messages: [], complete: false, rejected: rej, rejected_total: 201 });
  const d = start(pr); const st = await until(() => { const s = status(pr); return s && s.last.received === 201 ? s : null; });
  assert.deepEqual([st.last.rejected, st.last.incomplete, st.outcome], [200, 1, 'incomplete']);
  assert.equal(st.last.received, st.last.valid + st.last.duplicate + st.last.rejected + st.last.incomplete);
  await sleep(2500); if (process.platform !== 'win32') assert.equal(cursorOf(pr), null, 'cursor held');
  await stop(d);
});

await t('quarantine that cannot be made durable holds the cursor and counts the input incomplete (not rejected)', async () => {
  const pr = mkProject('qfail');
  mkdirSync(join(pr.a2a, 'intake'), { recursive: true, mode: 0o700 }); writeFileSync(join(pr.a2a, 'intake', 'rejected'), 'a file where the directory must be');
  poll(pr, { messages: [], complete: true, rejected_total: 1, rejected: [{ id: hex(5), type: 'dm', reason: 'time_not_integer', from: PEER }] });
  const d = start(pr); const st = await until(() => status(pr));
  assert.deepEqual([st.last.rejected, st.last.incomplete, st.durable, st.outcome], [0, 1, false, 'incomplete']);
  await sleep(2500); if (process.platform !== 'win32') assert.equal(cursorOf(pr), null);
  await stop(d);
});

await t('a status that cannot be published holds the cursor (a rejecting cycle never looks clean)', async () => {
  const pr = mkProject('sfail');
  mkdirSync(join(pr.a2a, 'intake', 'status.json'), { recursive: true });   // replaceJson cannot rename a file over a directory
  poll(pr, { messages: [msg(1)], complete: true });
  const d = start(pr); await until(() => spooled(pr).length === 1);
  await sleep(3000); if (process.platform !== 'win32') assert.equal(cursorOf(pr), null);
  await stop(d);
});

await t('delayed counts against the CURRENT cursor; verification failures are counted (invalid_events)', async () => {
  const pr = mkProject('delayed');
  poll(pr, { messages: [msg(1, { wrap_created_at: 1000 }), msg(2, { wrap_created_at: NOWS() + 3600 })], complete: true, invalid_events: 3 });   // a future wrap time can never be 'delayed' however slowly the daemon starts
  const d = start(pr); const st = await until(() => { const s = status(pr); return s && s.last.received === 5 ? s : null; });
  assert.deepEqual([st.last.valid, st.last.delayed, st.last.rejected], [2, 1, 3]);
  await stop(d);
});

await t('a partial backfill is accounted as a backfill cycle and its job is NOT acknowledged', async () => {
  const pr = mkProject('backfill');
  poll(pr, { messages: [msg(1)], complete: false, relays: [{ relay: 'wss://down', connected: false, eose: false }] });
  mkdirSync(join(pr.a2a, 'threads'), { recursive: true });
  writeFileSync(join(pr.a2a, 'threads', 'backfill-request.json'), JSON.stringify({ since: NOWS() - 100, requestedAt: Date.now() }));
  const d = start(pr);
  const logOf = () => readFileSync(join(pr.P, '..', 'daemon.log'), 'utf-8');
  await until(() => /thread backfill since \d+: relays incomplete, job kept for retry/.test(logOf()), 40000);   // the (overwritable) status kind is not the evidence: the log line and the surviving job are
  await sleep(300);
  const left = readdirSync(join(pr.a2a, 'threads')).filter((f) => /backfill/.test(f));
  assert.ok(left.length >= 1, `the job must survive an incomplete backfill: ${left}`);
  await stop(d);
});

await t('an unquarantined rejection is LOCAL incompleteness: after many polls the bounded-lookback advance never passes it (a relay-only gap still may)', async () => {
  const pr = mkProject('local5');
  const old = NOWS() - 5 * 86400; mkdirSync(stateDirFor(pr.P), { recursive: true }); writeFileSync(join(stateDirFor(pr.P), 'poll-cursor.json'), JSON.stringify({ since: old }));
  const rej = Array.from({ length: 200 }, (_, i) => ({ id: hex(3000 + i), type: 'dm', reason: 'time_not_integer', from: PEER }));
  poll(pr, { messages: [], complete: false, relays: [{ relay: 'wss://up', connected: true, eose: true }], rejected: rej, rejected_total: 201 });
  const d = start(pr);
  await until(() => (status(pr)?.cycles ?? 0) >= 7, 40000);   // more than the five incomplete polls after which boundedCursor() advances
  if (process.platform !== 'win32') assert.equal(cursorOf(pr), old, 'the cursor is exactly where it was');
  await stop(d);
});

await t('local debt: after a failed quarantine, LATER relay-only partial polls never use the bounded advance (and a clean complete poll clears the debt)', async () => {
  const pr = mkProject('debt');
  const old = NOWS() - 5 * 86400; mkdirSync(stateDirFor(pr.P), { recursive: true }); writeFileSync(join(stateDirFor(pr.P), 'poll-cursor.json'), JSON.stringify({ since: old }));
  const blocker = join(pr.a2a, 'intake', 'rejected'); mkdirSync(join(pr.a2a, 'intake'), { recursive: true, mode: 0o700 }); writeFileSync(blocker, 'a file where the directory must be');
  const rej = [{ id: hex(7000), type: 'dm', reason: 'time_not_integer', from: PEER }];
  poll(pr, { messages: [], complete: true, rejected_total: 1, rejected: rej });
  const d = start(pr); await until(() => status(pr)?.last.incomplete === 1);
  poll(pr, { messages: [], complete: false, relays: [{ relay: 'wss://up', connected: true, eose: true }, { relay: 'wss://down', connected: false, eose: false }] });
  const c0 = status(pr).cycles; await until(() => (status(pr)?.cycles ?? 0) >= c0 + 7, 40000);   // well past the five incomplete polls after which boundedCursor() advances
  if (process.platform !== 'win32') assert.equal(cursorOf(pr), old, 'debt keeps the cursor exactly where it was');
  rmSync(blocker); poll(pr, { messages: [], complete: true });
  if (process.platform !== 'win32') await until(() => cursorOf(pr) !== null && cursorOf(pr) > old, 20000);
  await stop(d);
});

await t('malformed helper results are failed polls, never an empty success: {}, a string `complete`, a non-object entry; the cursor stays, status records it', async () => {
  for (const [name, bad] of [['empty', {}], ['strcomplete', { messages: [], complete: 'false' }], ['nullentry', { messages: [null], complete: true }], ['nocomplete', { messages: [] }]]) {
    const pr = mkProject(`shape-${name}`); poll(pr, bad);
    const d = start(pr); const st = await until(() => status(pr));
    assert.notEqual(st.outcome, 'empty', name); assert.notEqual(st.outcome, 'ok', name); assert.equal(st.lastSuccess, null, name);
    await sleep(1500); if (process.platform !== 'win32') assert.equal(cursorOf(pr), null, `${name}: cursor held`);
    await stop(d);
  }
});

await t('a malformed backfill result keeps the job and records a failed cycle', async () => {
  const pr = mkProject('bfshape'); poll(pr, {});
  mkdirSync(join(pr.a2a, 'threads'), { recursive: true });
  writeFileSync(join(pr.a2a, 'threads', 'backfill-request.json'), JSON.stringify({ since: NOWS() - 100, requestedAt: Date.now() }));
  const d = start(pr);
  await until(() => readdirSync(join(pr.a2a, 'threads')).some((f) => /backfill-request\.json\.taken/.test(f)), 30000);
  await sleep(7000);
  assert.ok(readdirSync(join(pr.a2a, 'threads')).some((f) => /backfill-request\.json\.taken/.test(f)), 'the pending job is never acknowledged on a malformed answer');
  await stop(d);
});

if (failed) { console.log(`\n${failed} FAILED`); process.exit(1); } console.log('\nall passed');
process.exit(0);
