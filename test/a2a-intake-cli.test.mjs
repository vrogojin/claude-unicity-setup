// a2a-intake-cli.test.mjs - the intake accounting CLI EXECUTED as a process (status / ingest / commit / fail / rejected), the shared cursor reader, and recipient-aware dedup.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync, readdirSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stateDirFor, loadCursorDetailed } from '../lib/a2a-cursor.mjs';
import { recordCycle, readStatus, quarantineInput, MAX_FILES } from '../lib/a2a-intake-account.mjs';
import { Inbox, inboxRootFor, aliasKeyOf, legacyAliasKeyOf } from '../lib/a2a-inbox.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, '..', 'lib', 'a2a-intake-account.mjs');
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-icli-')));
const stateDirs = [];
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch { /* temp */ } for (const d of stateDirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* temp */ } } });
let failed = 0;
async function t(name, fn) { try { await fn(); console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 5).join('\n        ')}`); } }
let n = 0; const proj = () => { const p = join(TMP, `p${n++}`); mkdirSync(p, { recursive: true }); const sd = stateDirFor(p); rmSync(sd, { recursive: true, force: true }); mkdirSync(sd, { recursive: true }); stateDirs.push(sd); return p; };
const cli = (args, input) => { const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf-8', input: input ?? '', timeout: 60000 }); return { code: r.status, out: r.stdout, err: r.stderr }; };
const sj = (p) => { const r = cli(['status', '--json', '--project', p]); return { code: r.code, json: JSON.parse(r.out) }; };

await t('status CLI (a real process): exactly four states with exit codes 0 / 0 / 4 / 3', () => {
  const p = proj();
  let r = sj(p); assert.deepEqual([r.json.state, r.code], ['unavailable', 3]);
  recordCycle(p, {}); r = sj(p); assert.deepEqual([r.json.state, r.code], ['empty', 0]);
  recordCycle(p, { received: 1, valid: 1 }); r = sj(p); assert.deepEqual([r.json.state, r.code], ['ok', 0]);
  recordCycle(p, { received: 1, rejected: 1 }); r = sj(p); assert.deepEqual([r.json.state, r.code], ['partial', 4]);
  recordCycle(p, {}, { complete: false }); r = sj(p); assert.deepEqual([r.json.state, r.code], ['partial', 4]);
  assert.equal(cli(['fail', '--project', p]).code, 0); r = sj(p); assert.deepEqual([r.json.state, r.code], ['unavailable', 3]);
  assert.ok(r.json.lastSuccess, 'the failure kept lastSuccess');
  assert.match(cli(['status', '--project', p]).out, /^unavailable:/);
});

await t('status reads the cursor through the SAME generational reader as the daemon (current, else .prev)', () => {
  const p = proj(); const f = join(stateDirFor(p), 'poll-cursor.json'); const good = Math.floor(Date.now() / 1000) - 5000;
  recordCycle(p, {});
  writeFileSync(f, JSON.stringify({ since: good })); assert.equal(sj(p).json.cursor.since, good);
  writeFileSync(`${f}.prev`, JSON.stringify({ since: good })); writeFileSync(f, '{"since": 1798032457660}');   // ms-valued current generation: out of range
  assert.equal(sj(p).json.cursor.since, good, 'recovered from .prev'); assert.equal(sj(p).json.cursor.source, 'prev'); assert.equal(loadCursorDetailed(p).since, good);
  writeFileSync(f, '{garbage'); rmSync(`${f}.prev`); assert.equal(sj(p).json.cursor, null);
});

await t('ingest CLI: malformed or incomplete helper output is never an empty success; invalid JSON records a failed cycle', () => {
  const p = proj(); recordCycle(p, { received: 1, valid: 1 });
  for (const bad of [{}, { messages: [] }, { complete: true }, { messages: 'x', complete: true }, { messages: [], complete: 'yes' }]) {
    const r = cli(['ingest', '--project', p], JSON.stringify(bad)); assert.equal(r.code, 4, JSON.stringify(bad)); assert.equal(JSON.parse(r.out).state, 'partial');
  }
  assert.equal(sj(p).json.state, 'partial');
  const j = cli(['ingest', '--project', p], 'not json'); assert.equal(j.code, 5); assert.equal(sj(p).json.state, 'unavailable');
  assert.ok(sj(p).json.lastSuccess, 'lastSuccess survives');
});

await t('ingest does not record a clean cycle: only `commit` (after the merge) does', () => {
  const p = proj();
  const r = cli(['ingest', '--project', p], JSON.stringify({ messages: [{ id: 'm1' }], complete: true })); assert.equal(r.code, 0); assert.equal(JSON.parse(r.out).state, 'ok');
  assert.equal(readStatus(p), null, 'nothing recorded before the caller has merged the messages');
  assert.equal(cli(['commit', '--received', '1', '--valid', '1', '--project', p]).code, 0);
  const s = sj(p); assert.deepEqual([s.json.state, s.json.last.valid], ['ok', 1]); assert.ok(s.json.lastSuccess);
});

await t('ingest counts: a failed quarantine is `incomplete`, an untransmitted rejection is `incomplete`, the invariant holds', () => {
  const p = proj();
  const rej = (i) => ({ id: `id${i}`, type: 'dm', reason: 'time_not_integer', from: 'a'.repeat(64) });
  let r = cli(['ingest', '--project', p], JSON.stringify({ messages: [], complete: true, rejected_total: 2, rejected: [rej(1), rej(2)] })); assert.equal(r.code, 4);
  let l = readStatus(p).last; assert.deepEqual([l.received, l.rejected, l.incomplete], [2, 2, 0]);
  r = cli(['ingest', '--project', p], JSON.stringify({ messages: [], complete: false, rejected_total: 3, rejected: [rej(3), rej(4)] }));
  l = readStatus(p).last; assert.deepEqual([l.received, l.rejected, l.incomplete], [3, 2, 1]); assert.equal(l.received, l.valid + l.duplicate + l.rejected + l.incomplete);
  const q = proj(); mkdirSync(join(q, '.claude', 'agent', 'a2a', 'intake'), { recursive: true, mode: 0o700 }); writeFileSync(join(q, '.claude', 'agent', 'a2a', 'intake', 'rejected'), 'file, not a directory');
  r = cli(['ingest', '--project', q], JSON.stringify({ messages: [], complete: true, rejected_total: 1, rejected: [rej(9)] })); assert.equal(r.code, 5);
  l = readStatus(q).last; assert.deepEqual([l.rejected, l.incomplete], [0, 1]);
});

await t('concurrent status writers lose no cycle and never roll lastSuccess back', async () => {
  const p = proj(); recordCycle(p, { received: 1, valid: 1 });
  const run = (args) => new Promise((res) => { const c = spawn(process.execPath, [CLI, ...args, '--project', p], { stdio: 'ignore' }); c.on('close', res); });   // truly concurrent processes
  await Promise.all([run(['commit', '--received', '1', '--valid', '1']), run(['fail']), run(['commit', '--received', '2', '--valid', '2']), run(['fail']), run(['commit', '--received', '3', '--valid', '3'])]);
  const s = readStatus(p); assert.equal(s.cycles, 6); assert.equal(s.totals.valid, 7); assert.ok(s.lastSuccess);
});

await t('recipient-aware dedup: A -> B -> A -> A returns new, new, dup-of-first (a legacy alias without a recipient never matches)', () => {
  const root = join(TMP, 'alias'); const ib = new Inbox(root); const A = 'a'.repeat(64); const B = 'b'.repeat(64); const PEER = 'c'.repeat(64);
  const body = JSON.stringify({ a2a: 1, kind: 'a2a.message', id: 'env-1', text: 'hi' }); const hex = (i) => i.toString(16).padStart(64, '0');
  const r1 = ib.put({ id: hex(1), type: 'dm', from: PEER, to: A, body }); const r2 = ib.put({ id: hex(2), type: 'dm', from: PEER, to: B, body }); const r3 = ib.put({ id: hex(3), type: 'dm', from: PEER, to: A, body });
  assert.deepEqual([r1.status, r2.status, r3.status], ['new', 'new', 'dup']); assert.equal(r3.aliasOf, hex(1));
  assert.equal(ib.put({ id: hex(4), type: 'dm', from: PEER, to: B, body }).aliasOf, hex(2), 'and B keeps its own alias');
});

await t('quarantine is bounded: the 201st live rejection evicts the OLDEST record, never grows past MAX_FILES', () => {
  const p = proj();
  for (let i = 0; i <= MAX_FILES; i++) quarantineInput(p, { id: `b${i}`, type: 'dm', reason: 'r' }, { now: () => Date.now() + i });
  assert.equal(readdirSync(join(p, '.claude', 'agent', 'a2a', 'intake', 'rejected')).filter((f) => f.endsWith('.json')).length, MAX_FILES);
});

await t('upgrade: a pre-upgrade (legacy-key) alias still dedups a rewrap to the SAME recipient, never another, and is repaired to the new key', () => {
  const root = join(TMP, 'alias-legacy'); const ib = new Inbox(root); const A = 'a'.repeat(64); const B = 'b'.repeat(64); const PEER = 'c'.repeat(64); const hex = (i) => i.toString(16).padStart(64, '0');
  const body = JSON.stringify({ a2a: 1, kind: 'a2a.message', id: 'env-up', text: 'hi' });
  assert.equal(ib.put({ id: hex(1), type: 'dm', from: PEER, to: A, body }).status, 'new');
  const newKey = aliasKeyOf(PEER, A, 'env-up'); const legacy = join(ib.dirs.aliases, `${legacyAliasKeyOf(PEER, 'env-up')}.json`);
  renameSync(join(ib.dirs.aliases, `${newKey}.json`), legacy); writeFileSync(legacy, JSON.stringify({ id: hex(1) }));   // exactly what the previous release wrote
  assert.equal(ib.aliasTarget(PEER, A, 'env-up').legacy, true); assert.equal(ib.aliasTarget(PEER, B, 'env-up'), null, 'a legacy alias never matches ANOTHER recipient');
  const r = ib.put({ id: hex(2), type: 'dm', from: PEER, to: A, body }); assert.deepEqual([r.status, r.aliasOf], ['dup', hex(1)]);
  assert.equal(ib.aliasTarget(PEER, A, 'env-up').legacy, false, 'repaired to the per-recipient key');
  assert.equal(ib.put({ id: hex(3), type: 'dm', from: PEER, to: B, body }).status, 'new');
});

await t('the effective recipient is meta.to || msg.to everywhere: two recipients supplied through metadata are two messages', () => {
  const ib = new Inbox(join(TMP, 'alias-meta')); const PEER = 'c'.repeat(64); const hex = (i) => i.toString(16).padStart(64, '0');
  const body = JSON.stringify({ a2a: 1, kind: 'a2a.message', id: 'env-m', text: 'hi' });
  const put = (i, to) => ib.put({ id: hex(i), type: 'dm', from: PEER, body }, { to });
  assert.deepEqual([put(1, 'a'.repeat(64)).status, put(2, 'b'.repeat(64)).status, put(3, 'a'.repeat(64)).status], ['new', 'new', 'dup']);
});

await t('a malformed signed time never claims the dedup identity of the GENUINE message with the same envelope id', () => {
  const ib = new Inbox(join(TMP, 'alias-bad')); const PEER = 'c'.repeat(64); const A = 'a'.repeat(64); const hex = (i) => i.toString(16).padStart(64, '0');
  const mk = (ts) => JSON.stringify({ a2a: 1, kind: 'a2a.reply', id: 'rep-1', text: 'answer', thread: { v: 1, ts, extra: 1 } });
  assert.equal(ib.put({ id: hex(1), type: 'dm', from: PEER, to: A, body: mk('1798032457660') }).status, 'new');   // malformed: string ts (plus an unknown field)
  const g = ib.put({ id: hex(2), type: 'dm', from: PEER, to: A, body: mk(1798032457660) });
  assert.equal(g.status, 'new', 'the genuine numeric-ts copy is NOT deduplicated against the malformed one');
  assert.equal(ib.put({ id: hex(3), type: 'dm', from: PEER, to: A, body: mk(1798032457660) }).status, 'dup', 'a genuine replay still dedups');
});

if (failed) { console.log(`\n${failed} FAILED`); process.exit(1); } console.log('\nall passed');
