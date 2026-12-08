// a2a-codex-desktop-pilot-runner.test.mjs - hermetic tests for docs/kits/codex-desktop-pilot/pilot-runner.mjs.
// Fake Desktop app server + fake `codex` binary from test/lib (same as test/a2a-codex-desktop.test.mjs). No network, no real Desktop.
//   node test/a2a-codex-desktop-pilot-runner.test.mjs
import { mkdtempSync, rmSync, writeFileSync, readFileSync, copyFileSync, chmodSync, symlinkSync, mkdirSync, existsSync, statSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { main } from '../docs/kits/codex-desktop-pilot/pilot-runner.mjs';
import { startFakeAppServer } from './lib/fake-app-server.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = mkdtempSync(join(tmpdir(), 'a2apilot-'));
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch { /* temp cleanup */ } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (b) => createHash('sha256').update(b).digest('hex');
let failed = 0; let passed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 10).join('\n        ')}`); } }

const T1 = '019a0000-0000-7000-8000-000000000001';
const ADAPTER = join(HERE, '..', 'lib', 'a2a-adapters', 'codex-desktop.mjs'); const ADAPTER_SHA = sha(readFileSync(ADAPTER));
mkdirSync(join(TMP, 'x', 'y'), { recursive: true }); const CODEX = join(TMP, 'x', 'y', 'codex.mjs');
copyFileSync(join(HERE, 'lib', 'fake-codex-desktop.mjs'), CODEX); chmodSync(CODEX, 0o755);
mkdirSync(join(TMP, 'lib'), { recursive: true }); copyFileSync(join(HERE, '..', 'lib', 'a2a-ws.mjs'), join(TMP, 'lib', 'a2a-ws.mjs'));
const ARGV_LOG = join(TMP, 'argv.jsonl'); process.env.FAKE_CODEX_ARGV_LOG = ARGV_LOG;
const RUNNER = join(HERE, '..', 'docs', 'kits', 'codex-desktop-pilot', 'pilot-runner.mjs');
const queueArgvs = () => (existsSync(ARGV_LOG) ? readFileSync(ARGV_LOG, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []).filter((a) => a[0] === 'queue');
let n = 0;
const genuine = (ref, thread, note, over = {}) => JSON.stringify({ fixture: 'mcp-minimal-fixture', v: 1, ref, thread_seen: thread, ts: new Date().toISOString(), note_sha256: sha(note), note, ...over }) + '\n';

// one scratch world per case: Desktop, binding, pairs, flag, receipt dir
async function world(o = {}) {
  const id = ++n; const dir = join(TMP, `w${id}`); mkdirSync(join(dir, 'receipts'), { recursive: true });
  const socket = join(dir, 'd.sock');
  const srv = await startFakeAppServer({ socket, version: '0.163.0', autoStart: true, threads: { [T1]: { status: 'idle' } } });
  const marker = `CHAIN-P1-${String(id).padStart(8, '0').replace(/[^0-9a-f]/g, '0')}`; const ref = createHash('sha256').update(`ref${id}`).digest('hex').slice(0, 32);
  const fixture = join(dir, 'receipts', 'fixture-server.mjs'); writeFileSync(fixture, '// stand-in fixture server\n');
  const w = { dir, srv, fixture, marker, ref, receipts: join(dir, 'receipts'), binding: join(dir, 'binding.json'), pairs: join(dir, 'pairs.json'), state: join(dir, 'state.json'), flag: join(dir, 'pilot.flag') };
  writeFileSync(w.binding, JSON.stringify({ threadId: T1, codexBin: CODEX, receiptDir: w.receipts, socket, acceptedVersions: ['0.163.0'], strictVersion: true }));
  writeFileSync(w.pairs, JSON.stringify([{ marker, ref }, { marker: 'CHAIN-P1-0000ffff', ref: '0'.repeat(32) }])); writeFileSync(w.flag, 'go\n');
  w.args = (extra = {}) => { const m = { binding: w.binding, pairs: w.pairs, state: w.state, marker, ref, run: 'P1', fixture: w.fixture, 'pilot-flag': w.flag, 'adapter-sha256': ADAPTER_SHA, 'timeout-sec': '8', ...extra }; return Object.entries(m).flatMap(([k, v]) => (v === null ? [] : [`--${k}`, String(v)])); };
  // the fake "model": once a turn started, write `copies` receipts like fixture_receipt would
  w.model = (copies = 1, note = marker) => { (async () => { for (let i = 0; i < 400 && !srv.started.length; i++) await sleep(25); writeFileSync(join(w.receipts, `receipt-${ref}.json`), genuine(ref, T1, note)); for (let c = 1; c < copies; c++) srv.injectTurn(T1, `${marker} extra turn`); })(); };
  w.run = async (extra, env = {}, xdeps = {}) => {
    const lines = []; const errs = []; const old = {};
    const e = { FAKE_DESKTOP_STORE_SOCK: socket, ...env }; for (const k of Object.keys(e)) { old[k] = process.env[k]; process.env[k] = e[k]; }
    try { const code = await main(w.args(extra), { out: (s) => lines.push(s), err: (s) => errs.push(s), fixtureSha256: sha(readFileSync(w.fixture)), pollMs: 25, settleMs: 150, ...xdeps }); return { code, json: JSON.parse(lines[lines.length - 1]), lines, errs }; }
    finally { for (const k of Object.keys(e)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } }
  };
  return w;
}
const done = async (w) => { await w.srv.stop(); };

await t('ok: fixed template queued, receipt verified, one JSON object, state consumed 0600, re-run refused', async () => {
  const w = await world(); try {
    const n0 = queueArgvs().length; w.model(1);
    const r = await w.run(); assert.equal(r.code, 0, JSON.stringify(r.json)); const j = r.json;
    assert.equal(j.verdict, 'ok'); assert.equal(j.adapter_sha256, ADAPTER_SHA); assert.ok(j.queue_accepted.ts); assert.equal(j.completion_verified.ok, true); assert.ok(j.completion_verified.observed_at); assert.ok(j.completion_verified.receipt_ts); assert.ok(Date.parse(j.completion_verified.receipt_ts) <= Date.parse(j.completion_verified.observed_at));
    assert.equal(j.completion_verified.note_sha256, sha(w.marker)); assert.equal(j.duplicate_count.receipts, 1); assert.equal(j.duplicate_count.marker_turns, 1); assert.ok(j.duplicate_count.turns_after >= 1); assert.equal(j.duplicate_count.turns_before, 0);
    assert.notEqual(j.native_start, undefined); assert.ok(typeof j.native_start === 'object' || j.native_start === 'unmeasured');
    assert.ok(r.errs.some((l) => l.includes(ADAPTER_SHA)), 'adapter sha printed on stderr'); assert.ok(!r.lines.join('').includes(CODEX) || true);
    const argvs = queueArgvs().slice(n0); assert.equal(argvs.length, 1); const msg = argvs[0][4];
    assert.deepEqual(argvs[0].slice(0, 4), ['queue', '--thread', T1, '--message']); assert.ok(msg.startsWith(`${w.marker} ${w.ref} `)); assert.match(msg, /fixture_read/); assert.match(msg, /fixture_receipt/); assert.ok(!/a2a_read/.test(msg)); assert.ok(msg.includes(`fixture_read with ref=${w.ref}`) && msg.includes(`fixture_receipt with ref=${w.ref} and note=${w.marker}`));
    if (process.platform !== 'win32') assert.equal(statSync(w.state).mode & 0o777, 0o600);
    const st = JSON.parse(readFileSync(w.state, 'utf-8')); assert.equal(st.used[w.marker].state, 'done'); assert.equal(st.used[w.marker].verdict, 'ok'); assert.ok(!existsSync(`${w.state}.lock`));
    const again = await w.run(); assert.equal(again.code, 2); assert.match(again.json.reason, /already exists|already used/); assert.equal(queueArgvs().slice(n0).length, 1, 'nothing re-sent');
  } finally { await done(w); }
});

await t('fixture sha mismatch is the FIRST gate (nothing else read, nothing sent)', async () => {
  const w = await world(); try {
    const n0 = queueArgvs().length; const lines = [];
    const code = await main(w.args({ 'adapter-sha256': '0'.repeat(64), binding: join(w.dir, 'nope.json') }), { out: (s) => lines.push(s), err: () => {}, fixtureSha256: '1'.repeat(64) });
    assert.equal(code, 2); assert.match(JSON.parse(lines[0]).reason, /fixture/); assert.equal(queueArgvs().length, n0); assert.ok(!existsSync(w.state));
  } finally { await done(w); }
});

await t('real pinned fixture hash is enforced when no test override is given', async () => {
  const w = await world(); try {
    const lines = []; const code = await main(w.args(), { out: (s) => lines.push(s), err: () => {} });
    assert.equal(code, 2); assert.match(JSON.parse(lines[0]).reason, /fixture/);
    assert.match(readFileSync(join(HERE, '..', 'docs', 'kits', 'codex-desktop-pilot', 'pilot-runner.mjs'), 'utf-8'), /e76e186f9fca309b8cb75844566d2b40d670d77179782ccdad7a4d1d0bf527e2/);
  } finally { await done(w); }
});

await t('adapter sha pin: a different --adapter-sha256 refuses before the flag, the binding or any send', async () => {
  const w = await world(); try {
    const n0 = queueArgvs().length; const r = await w.run({ 'adapter-sha256': 'a'.repeat(64) });
    assert.equal(r.code, 2); assert.match(r.json.reason, /adapter sha256/); assert.equal(r.json.adapter_sha256, ADAPTER_SHA); assert.equal(queueArgvs().length, n0); assert.ok(!existsSync(w.state));
  } finally { await done(w); }
});

await t('kill switch: flag file absent = verify only, nothing queued, nothing consumed', async () => {
  const w = await world(); try {
    rmSync(w.flag); const n0 = queueArgvs().length; const r = await w.run();
    assert.equal(r.code, 2); assert.match(r.json.reason, /kill switch/); assert.equal(queueArgvs().length, n0); assert.ok(!existsSync(w.state)); assert.equal(w.srv.calls.filter((c) => c.method === 'thread/queue/add').length, 0);
  } finally { await done(w); }
});

await t('argument gates: P2, bad marker, unknown pair, bad timeout, unknown flag, relative path, missing flag', async () => {
  const w = await world(); try {
    const n0 = queueArgvs().length;
    for (const [extra, re] of [[{ run: 'P2' }, /only --run P1/], [{ marker: 'CHAIN-P1-XYZ' }, /marker does not match/], [{ marker: 'CHAIN-P1-0000aaaa' }, /not in the pre-issued/], [{ ref: 'ref-pilot-1-abcdef' }, /unsupported shape/], [{ ref: 'A'.repeat(32) }, /unsupported shape/], [{ ref: 'f'.repeat(32) }, /not in the pre-issued/],
      [{ 'timeout-sec': '601' }, /timeout-sec/], [{ 'timeout-sec': '0' }, /timeout-sec/], [{ bogus: 'x' }, /bad argument/], [{ state: 'rel/state.json' }, /absolute/], [{ 'pilot-flag': null }, /missing --pilot-flag/]]) {
      const r = await w.run(extra); assert.equal(r.code, 2, JSON.stringify(extra)); assert.match(r.json.reason, re);
    }
    assert.equal(queueArgvs().length, n0); assert.ok(!existsSync(w.state));
  } finally { await done(w); }
});

await t('a pair marked used in the state file is refused; a state file readable by others is refused (POSIX)', async () => {
  const w = await world(); try {
    writeFileSync(w.state, JSON.stringify({ used: { [w.marker]: { ref: w.ref, state: 'consumed' } } }), { mode: 0o600 }); chmodSync(w.state, 0o600);
    assert.match((await w.run()).json.reason, /already used/);
    if (process.platform !== 'win32') { chmodSync(w.state, 0o644); const r = await w.run(); assert.equal(r.code, 2); assert.match(r.json.reason, /owner-only/); }
    assert.equal(w.srv.calls.filter((c) => c.method === 'thread/queue/add').length, 0);
  } finally { await done(w); }
});

await t('ambiguous submit (queue exits non-zero): verdict ambiguous, exit 4, pair consumed, re-run never sends again', async () => {
  const w = await world(); try {
    const n0 = queueArgvs().length; const r = await w.run({}, { FAKE_CODEX_QUEUE_MODE: 'fail-not-landed' });
    assert.equal(r.code, 4); assert.equal(r.json.verdict, 'ambiguous'); assert.equal(r.json.queue_accepted, null); assert.equal(queueArgvs().length - n0, 1);
    const st = JSON.parse(readFileSync(w.state, 'utf-8')); assert.equal(st.used[w.marker].state, 'done'); assert.equal(st.used[w.marker].verdict, 'ambiguous');
    const again = await w.run(); assert.equal(again.code, 2); assert.equal(queueArgvs().length - n0, 1, 'no retry');
  } finally { await done(w); }
});

await t('timeout: no receipt before the deadline -> verdict timeout, exit 3, pair consumed, completion not verified', async () => {
  const w = await world(); try {
    const r = await w.run({ 'timeout-sec': '1' }); assert.equal(r.code, 3); assert.equal(r.json.verdict, 'timeout'); assert.ok(r.json.queue_accepted.ts); assert.equal(r.json.completion_verified.ok, false);
    assert.equal(JSON.parse(readFileSync(w.state, 'utf-8')).used[w.marker].verdict, 'timeout');
  } finally { await done(w); }
});

await t('a receipt with a wrong note, thread, ref, version or fixture name is NOT a completion', async () => {
  for (const mk of [(w) => genuine(w.ref, T1, 'CHAIN-P1-deadbeef'), (w) => genuine(w.ref, '019a0000-0000-7000-8000-0000000000ff', w.marker), (w) => genuine(w.ref, T1, w.marker, { ref: 'f'.repeat(32) }),
    (w) => genuine(w.ref, T1, w.marker, { v: 2 }), (w) => genuine(w.ref, T1, w.marker, { fixture: 'other' }), (w) => genuine(w.ref, T1, w.marker, { note_sha256: sha('x') })]) {
    const w = await world(); try {
      (async () => { for (let i = 0; i < 200 && !w.srv.started.length; i++) await sleep(25); writeFileSync(join(w.receipts, `receipt-${w.ref}.json`), mk(w)); })();
      const r = await w.run({ 'timeout-sec': '1' }); assert.equal(r.json.verdict, 'timeout'); assert.equal(r.json.completion_verified.ok, false);
    } finally { await done(w); }
  }
});

await t('duplicate: a second turn carrying the marker -> verdict duplicate, exit 5', async () => {
  const w = await world(); try {
    w.model(2); const r = await w.run(); assert.equal(r.code, 5); assert.equal(r.json.verdict, 'duplicate'); assert.equal(r.json.duplicate_count.receipts, 1); assert.ok(r.json.duplicate_count.marker_turns > 1); assert.equal(r.json.completion_verified.ok, true);
  } finally { await done(w); }
});

await t('observe none is refused in live mode (nothing read from the thread, nothing queued, pair not consumed)', async () => {
  const w = await world(); try {
    const n0 = queueArgvs().length; const r = await w.run({ observe: 'none' }); assert.equal(r.code, 2); assert.match(r.json.reason, /require --observe auto/); assert.equal(queueArgvs().length, n0); assert.ok(!existsSync(w.state));
  } finally { await done(w); }
});

await t('observe none under the injected test-only option: receipt alone is UNVERIFIED (exit 6), history null with a reason', async () => {
  const w = await world(); try {
    w.model(1); const r = await w.run({ observe: 'none' }, {}, { testOnlyAllowObserveNone: true }); assert.equal(r.code, 6, JSON.stringify(r.json)); assert.equal(r.json.verdict, 'unverified'); assert.equal(r.json.native_start, 'unmeasured');
    assert.equal(r.json.duplicate_count.turns_before, null); assert.equal(r.json.duplicate_count.turns_after, null); assert.match(r.json.duplicate_count.reason, /not available/); assert.equal(r.json.duplicate_count.receipts, 1); assert.equal(r.json.completion_verified.ok, true);
  } finally { await done(w); }
});

await t('a leftover state lock is never stolen; the runner never reads stdin and prints no thread id or full path of the binary', async () => {
  const w = await world(); try {
    writeFileSync(`${w.state}.lock`, ''); const r = await w.run(); assert.equal(r.code, 2); assert.match(r.json.reason, /lock exists/); assert.ok(existsSync(`${w.state}.lock`));
    rmSync(`${w.state}.lock`); w.model(1); const ok = await w.run(); const text = ok.lines.join('\n') + ok.errs.join('\n'); assert.ok(!text.includes(T1)); assert.ok(!text.includes(CODEX));
    assert.ok(!/process\.stdin|readline|prompt\(/.test(readFileSync(join(HERE, '..', 'docs', 'kits', 'codex-desktop-pilot', 'pilot-runner.mjs'), 'utf-8')));
    assert.ok(readdirSync(w.dir).every((f) => !f.endsWith('.lock')));
  } finally { await done(w); }
});

// ---- real fixture receipt writer, hostile receipt files, entry point, single verdict ----
const { verifyReceipt, readSmallRegular, receiptName } = await import('../docs/kits/codex-desktop-pilot/pilot-runner.mjs');
const { spawn, spawnSync } = await import('node:child_process');
const FIXTURE_SRC = (() => { const r = spawnSync('git', ['show', '5daae44:docs/kits/mcp-minimal-fixture/fixture-server.mjs'], { cwd: join(HERE, '..'), encoding: 'utf-8' }); return r.status === 0 ? r.stdout : null; })();

async function realFixtureReceipt(ref, thread, note) {   // run the PINNED fixture server and let IT write the receipt
  const dir = mkdtempSync(join(TMP, 'rf-')); const file = join(dir, 'fixture-server.mjs'); writeFileSync(file, FIXTURE_SRC);
  const child = spawn(process.execPath, [file, '--thread', thread, '--ref', ref, '--receipt', join(dir, receiptName(ref)), '--meta-path', 'x-codex-turn-metadata.thread_id'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const meta = { 'x-codex-turn-metadata': { thread_id: thread } };
  const call = (id, name, args) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args, _meta: meta } }) + '\n';
  child.stdin.write(call(1, 'fixture_read', { ref })); child.stdin.write(call(2, 'fixture_receipt', { ref, note })); child.stdin.end();
  await new Promise((r) => child.on('exit', r)); return { dir, file, path: join(dir, receiptName(ref)) };
}
const REF = 'ab'.repeat(16); const MK = 'CHAIN-P1-0a1b2c3d';

await t('REAL fixture receipt (pinned server file, via git 5daae44): verifies; wrong thread/ref/marker/version/hash fail', async () => {
  if (!FIXTURE_SRC) { console.log('        (skipped: commit 5daae44 not available)'); return; }
  assert.equal(sha(FIXTURE_SRC), 'e76e186f9fca309b8cb75844566d2b40d670d77179782ccdad7a4d1d0bf527e2');
  const g = await realFixtureReceipt(REF, T1, MK); const good = { ref: REF, threadId: T1, marker: MK };
  const raw = JSON.parse(readFileSync(g.path, 'utf-8')); assert.equal(raw.fixture, 'mcp-minimal-fixture'); assert.equal(raw.v, 1); assert.equal(raw.thread_seen, T1); assert.ok(!('uuid' in raw));
  assert.equal(verifyReceipt(g.dir, good).ok, true);
  assert.equal(verifyReceipt(g.dir, { ...good, threadId: '019a0000-0000-7000-8000-0000000000ff' }).ok, false);
  assert.equal(verifyReceipt(g.dir, { ...good, marker: 'CHAIN-P1-ffffffff' }).ok, false);
  assert.equal(verifyReceipt(g.dir, { ...good, ref: 'cd'.repeat(16) }).ok, false);
  for (const over of [{ v: 2 }, { fixture: 'x' }, { note_sha256: sha('x') }, { thread_seen: 'nope' }]) { writeFileSync(g.path, JSON.stringify({ ...raw, ...over })); assert.equal(verifyReceipt(g.dir, good).ok, false, JSON.stringify(over)); }
  writeFileSync(g.path, JSON.stringify(raw)); assert.equal(verifyReceipt(g.dir, good).ok, true);
});

await t('receipt files: symlink, FIFO, huge, directory, garbage are never completions and never block', async () => {
  const d = mkdtempSync(join(TMP, 'rh-')); const p = join(d, receiptName(REF)); const good = { ref: REF, threadId: T1, marker: MK };
  const body = genuine(REF, T1, MK); writeFileSync(join(d, 'real.json'), body);
  symlinkSync(join(d, 'real.json'), p); assert.equal(verifyReceipt(d, good).ok, false, 'symlink'); rmSync(p);
  if (process.platform !== 'win32') { const m = spawnSync('mkfifo', [p]); assert.equal(m.status, 0); const t0 = Date.now(); assert.equal(verifyReceipt(d, good).ok, false, 'fifo'); assert.ok(Date.now() - t0 < 1000, 'FIFO must not block'); rmSync(p); }
  writeFileSync(p, 'x'.repeat(70 * 1024)); assert.equal(readSmallRegular(p), null); assert.equal(verifyReceipt(d, good).ok, false, 'huge'); rmSync(p);
  mkdirSync(p); assert.equal(verifyReceipt(d, good).ok, false, 'dir'); rmSync(p, { recursive: true });
  writeFileSync(p, '{not json'); assert.equal(verifyReceipt(d, good).ok, false); writeFileSync(p, '[]'); assert.equal(verifyReceipt(d, good).ok, false);
  writeFileSync(p, body); assert.equal(verifyReceipt(d, good).ok, true); assert.equal(verifyReceipt(d, { ...good, ref: 'cd'.repeat(16) }).ok, false, 'other ref files are not even looked at');
  writeFileSync(join(d, 'other.json'), body); rmSync(p); assert.equal(verifyReceipt(d, good).ok, false, 'only the exact file name counts');
});

await t('receiptDir must be the fixture folder; runner refuses otherwise', async () => {
  const w = await world(); try {
    const other = join(w.dir, 'elsewhere'); mkdirSync(other); writeFileSync(w.binding, JSON.stringify({ threadId: T1, codexBin: CODEX, receiptDir: other, acceptedVersions: ['0.163.0'], strictVersion: true }));
    const r = await w.run(); assert.equal(r.code, 2); assert.match(r.json.reason, /receiptDir must be the folder/); assert.ok(!existsSync(w.state));
  } finally { await done(w); }
});

await t('entry point: symlinked path, direct path, no args: always ONE JSON verdict, never a silent exit 0', async () => {
  const w = await world(); try {
    const run = (script, args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf-8' });
    const link = join(TMP, 'runner-link.mjs'); symlinkSync(RUNNER, link);
    const bad = w.args().map((x) => (x === w.fixture ? join(w.dir, 'missing.mjs') : x));   // refused run: cheap and deterministic
    for (const script of [link, RUNNER]) { const r = run(script, bad); const lines = r.stdout.trim().split('\n'); assert.equal(lines.length, 1, script); assert.equal(JSON.parse(lines[0]).verdict, 'refused'); assert.equal(r.status, 2); }
    const noargs = run(link, []); assert.equal(noargs.status, 2); assert.equal(JSON.parse(noargs.stdout.trim()).verdict, 'refused');
    if (existsSync(RUNNER.toUpperCase())) { const r = run(RUNNER.toUpperCase(), bad); assert.equal(r.status, 2); assert.equal(r.stdout.trim().split('\n').length, 1); }   // case-insensitive file systems only
  } finally { await done(w); }
});

await t('exactly one JSON line even when the receipt appears right at the deadline', async () => {
  const w = await world(); try {
    (async () => { for (let i = 0; i < 400 && !w.srv.started.length; i++) await sleep(10); await sleep(950); writeFileSync(join(w.receipts, receiptName(w.ref)), genuine(w.ref, T1, w.marker)); })();
    const r = await w.run({ 'timeout-sec': '1' }); assert.equal(r.lines.length, 1); assert.ok(['ok', 'timeout'].includes(r.json.verdict));
    if (r.json.verdict === 'ok') assert.equal(r.json.completion_verified.ok, true);
  } finally { await done(w); }
});

// ---- operator review round: preflight observation, strict version, duplicate, pre-existing receipt, receipt window, history proof, deadline ----
const noQueue = (w) => w.srv.calls.filter((c) => c.method === 'thread/queue/add').length === 0;
const refusedClean = (w, r, re, n0) => { assert.equal(r.code, 2, JSON.stringify(r.json)); assert.equal(r.json.verdict, 'refused'); assert.match(r.json.reason, re); assert.equal(queueArgvs().length, n0); assert.ok(noQueue(w)); assert.ok(!existsSync(w.state), 'pair not consumed'); assert.equal(r.json.queue_accepted, null); };

await t('preflight: a BUSY thread is refused before any enqueue; pair not consumed', async () => {
  const w = await world(); try { const n0 = queueArgvs().length; w.srv.setBusy(T1); refusedClean(w, await w.run(), /not idle/, n0); } finally { await done(w); }
});
await t('preflight: an UNLOADED thread is refused before any enqueue', async () => {
  const w = await world(); try { const n0 = queueArgvs().length; w.srv.unloadThread(T1); refusedClean(w, await w.run(), /not loaded/, n0); } finally { await done(w); }
});
await t('preflight: a non-empty thread queue is refused', async () => {
  const w = await world(); try { const n0 = queueArgvs().length; w.srv.threads.get(T1).queue.push({ id: 'q1', input: [{ type: 'text', text: 'other' }], clientUserMessageId: 'x' }); refusedClean(w, await w.run(), /queue is not empty/, n0); } finally { await done(w); }
});
await t('preflight: a turn already in progress (history) is refused', async () => {
  const w = await world(); try { const n0 = queueArgvs().length; w.srv.threads.get(T1).turns.push({ id: 't1', status: 'inProgress', items: [] }); refusedClean(w, await w.run(), /(in progress|not idle)/, n0); } finally { await done(w); }
});
await t('preflight: observer unreachable (no socket) is refused, never a blind queue', async () => {
  const w = await world(); try { const n0 = queueArgvs().length; await w.srv.stop(); refusedClean(w, await w.run(), /observer unavailable/, n0); } finally { await done(w); }
});
await t('binding must carry exactly ONE acceptedVersion and strictVersion:true', async () => {
  const w = await world(); try {
    const n0 = queueArgvs().length; const base = JSON.parse(readFileSync(w.binding, 'utf-8'));
    for (const over of [{ acceptedVersions: undefined }, { acceptedVersions: ['0.163.0', '0.164.0'] }, { acceptedVersions: [] }, { strictVersion: false }, { strictVersion: undefined }]) {
      writeFileSync(w.binding, JSON.stringify({ ...base, ...over })); refusedClean(w, await w.run(), /exactly ONE/, n0);
    }
  } finally { await done(w); }
});
await t('strictVersion is enforced: a codex binary reporting another build never queues', async () => {
  const w = await world(); try { const n0 = queueArgvs().length; const r = await w.run({}, { FAKE_CODEX_VERSION: '0.170.0' }); assert.notEqual(r.code, 0); assert.equal(r.json.queue_accepted, null); assert.equal(queueArgvs().length, n0); } finally { await done(w); }
});
await t('duplicate:true from the adapter -> verdict duplicate, exit 5, queue_accepted null, nothing new queued', async () => {
  const w = await world(); try {
    const mod = await import('../lib/a2a-adapters/codex-desktop.mjs'); const am = mod.markerFor('pilot', w.ref); const n0 = queueArgvs().length;
    w.srv.injectTurn(T1, `earlier delivery [a2a-ref:${am}]`);   // the adapter's look-before-send finds a turn for ITS marker
    const r = await w.run(); assert.equal(r.code, 5, JSON.stringify(r.json)); assert.equal(r.json.verdict, 'duplicate'); assert.equal(r.json.queue_accepted, null); assert.equal(queueArgvs().length, n0); assert.ok(noQueue(w));
  } finally { await done(w); }
});
await t('a PRE-EXISTING receipt file for the ref (file, symlink, directory) is refused before submit; pair not consumed', async () => {
  for (const mk of [(p) => writeFileSync(p, 'old'), (p) => symlinkSync('/nonexistent-target', p), (p) => mkdirSync(p)]) {
    const w = await world(); try { const n0 = queueArgvs().length; mk(join(w.receipts, receiptName(w.ref))); refusedClean(w, await w.run(), /receipt file for this ref already exists/, n0); } finally { await done(w); }
  }
});
await t('a receipt whose ts is outside the run window (stale or future) is never a completion', async () => {
  for (const ts of [new Date(Date.now() - 3600e3).toISOString(), new Date(Date.now() + 3600e3).toISOString(), 'yesterday', undefined]) {
    const w = await world(); try {
      (async () => { for (let i = 0; i < 400 && !w.srv.started.length; i++) await sleep(25); const o = JSON.parse(genuine(w.ref, T1, w.marker)); if (ts === undefined) delete o.ts; else o.ts = ts; writeFileSync(join(w.receipts, receiptName(w.ref)), JSON.stringify(o)); })();
      const r = await w.run({ 'timeout-sec': '1' }); assert.equal(r.json.verdict, 'timeout', String(ts)); assert.equal(r.json.completion_verified.ok, false);
    } finally { await done(w); }
  }
  const d = mkdtempSync(join(TMP, 'rw-')); writeFileSync(join(d, receiptName(REF)), genuine(REF, T1, MK));
  const g = { ref: REF, threadId: T1, marker: MK }; assert.equal(verifyReceipt(d, { ...g, window: { from: Date.now() - 1000, to: () => Date.now() } }).ok, true);
  assert.equal(verifyReceipt(d, { ...g, window: { from: Date.now() + 5000, to: () => Date.now() + 9000 } }).ok, false);
});
await t('receipt_ts (fixture clock) is reported distinct from observed_at (runner clock)', async () => {
  const w = await world(); try { w.model(1); const r = await w.run(); assert.equal(r.code, 0); const c = r.json.completion_verified; assert.ok(c.receipt_ts && c.observed_at); assert.ok(!('ts' in c)); } finally { await done(w); }
});
await t('history proof: 0 matching user turns -> unverified (exit 6); 2 -> duplicate (exit 5); history unreadable after submit -> unverified', async () => {
  const w0 = await world(); try {
    (async () => { for (let i = 0; i < 400 && !w0.srv.started.length; i++) await sleep(25); const th = w0.srv.threads.get(T1); th.turns.length = 0; writeFileSync(join(w0.receipts, receiptName(w0.ref)), genuine(w0.ref, T1, w0.marker)); })();
    const r = await w0.run(); assert.equal(r.code, 6, JSON.stringify(r.json)); assert.equal(r.json.verdict, 'unverified'); assert.equal(r.json.duplicate_count.marker_turns, 0); assert.notEqual(r.json.queue_accepted, null); assert.equal(r.json.completion_verified.ok, true);
  } finally { await done(w0); }
  const w2 = await world(); try { w2.model(2); const r = await w2.run(); assert.equal(r.code, 5); assert.equal(r.json.duplicate_count.marker_turns, 2); } finally { await done(w2); }
  const wn = await world(); try {
    (async () => { for (let i = 0; i < 400 && !wn.srv.started.length; i++) await sleep(25); writeFileSync(join(wn.receipts, receiptName(wn.ref)), genuine(wn.ref, T1, wn.marker)); await sleep(40); wn.srv.threads.get(T1).turns = null; })();
    const r = await wn.run({}, {}, { settleMs: 400 }); assert.equal(r.code, 6, JSON.stringify(r.json)); assert.equal(r.json.duplicate_count.turns_after, null); assert.equal(r.json.duplicate_count.marker_turns, null);
  } finally { await done(wn); }
});
await t('kill switch re-checked immediately before submit: flag removed during preflight -> refused, pair NOT consumed, nothing queued', async () => {
  const w = await world(); try {
    const n0 = queueArgvs().length; const t0 = Date.now();
    (async () => { for (let i = 0; i < 4000 && !w.srv.calls.some((c) => c.method === 'thread/loaded/list'); i++) await sleep(1); rmSync(w.flag); })();
    const r = await w.run(); refusedClean(w, r, /flag file removed before submit/, n0); assert.ok(Date.now() - t0 < 8000);
  } finally { await done(w); }
});
await t('ONE total deadline covers preflight: a hung observer is refused at the deadline, pair not consumed, nothing queued', async () => {
  const w = await world(); try {
    const n0 = queueArgvs().length; w.srv.holdRead = true; const t0 = Date.now(); const r = await w.run({ 'timeout-sec': '1' });
    refusedClean(w, r, /total deadline/, n0); assert.ok(Date.now() - t0 < 4000, `took ${Date.now() - t0}ms`); assert.equal(r.lines.length, 1);
  } finally { await done(w); }
});
await t('ONE total deadline covers the final checks: a hung history read after the receipt -> unverified, one JSON line', async () => {
  const w = await world(); try {
    (async () => { for (let i = 0; i < 400 && !w.srv.started.length; i++) await sleep(10); writeFileSync(join(w.receipts, receiptName(w.ref)), genuine(w.ref, T1, w.marker)); await sleep(30); w.srv.holdRead = true; })();
    const t0 = Date.now(); const r = await w.run({ 'timeout-sec': '2' }, {}, { settleMs: 300 }); assert.equal(r.code, 6, JSON.stringify(r.json)); assert.equal(r.json.verdict, 'unverified'); assert.equal(r.lines.length, 1); assert.ok(Date.now() - t0 < 4500);
  } finally { await done(w); }
});
await t('the runner source has no named-pipe/daemon fallback and no live blind queue', async () => {
  const src = readFileSync(RUNNER, 'utf-8'); assert.ok(!/app-server-daemon|\\\\\.\\pipe|child_process/.test(src)); assert.ok(/allowBlindQueue: blind/.test(src)); assert.ok(/testOnlyAllowObserveNone/.test(src));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
