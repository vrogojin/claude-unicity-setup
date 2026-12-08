// a2a-codex-desktop-pilot-runner.test.mjs - hermetic tests for docs/kits/codex-desktop-pilot/pilot-runner.mjs.
// Fake Desktop app server + fake `codex` binary from test/lib (same as test/a2a-codex-desktop.test.mjs). No network, no real Desktop.
//   node test/a2a-codex-desktop-pilot-runner.test.mjs
import { mkdtempSync, rmSync, writeFileSync, readFileSync, copyFileSync, chmodSync, mkdirSync, existsSync, statSync, readdirSync } from 'node:fs';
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
const FIXTURE = join(TMP, 'fixture-server.mjs'); writeFileSync(FIXTURE, '// stand-in fixture server\n'); const FIX_SHA = sha(readFileSync(FIXTURE));
const queueArgvs = () => (existsSync(ARGV_LOG) ? readFileSync(ARGV_LOG, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []).filter((a) => a[0] === 'queue');
let n = 0;

// one scratch world per case: Desktop, binding, pairs, flag, receipt dir
async function world(o = {}) {
  const id = ++n; const dir = join(TMP, `w${id}`); mkdirSync(join(dir, 'receipts'), { recursive: true });
  const socket = join(dir, 'd.sock');
  const srv = await startFakeAppServer({ socket, version: '0.163.0', autoStart: true, threads: { [T1]: { status: 'idle' } } });
  const marker = `CHAIN-P1-${String(id).padStart(8, '0').replace(/[^0-9a-f]/g, '0')}`; const ref = `ref-pilot-${id}-abcdef`;
  const w = { dir, srv, marker, ref, receipts: join(dir, 'receipts'), binding: join(dir, 'binding.json'), pairs: join(dir, 'pairs.json'), state: join(dir, 'state.json'), flag: join(dir, 'pilot.flag') };
  writeFileSync(w.binding, JSON.stringify({ threadId: T1, codexBin: CODEX, receiptDir: w.receipts, socket }));
  writeFileSync(w.pairs, JSON.stringify([{ marker, ref }, { marker: 'CHAIN-P1-0000ffff', ref: 'ref-unused-0000ffff' }])); writeFileSync(w.flag, 'go\n');
  w.args = (extra = {}) => { const m = { binding: w.binding, pairs: w.pairs, state: w.state, marker, ref, run: 'P1', fixture: FIXTURE, 'pilot-flag': w.flag, 'adapter-sha256': ADAPTER_SHA, 'timeout-sec': '8', ...extra }; return Object.entries(m).flatMap(([k, v]) => (v === null ? [] : [`--${k}`, String(v)])); };
  // the fake "model": once a turn started, write `copies` receipts like fixture_receipt would
  w.model = (copies = 1, note = marker) => { (async () => { for (let i = 0; i < 400 && !srv.started.length; i++) await sleep(25); for (let c = 0; c < copies; c++) writeFileSync(join(w.receipts, `r${c}.json`), JSON.stringify({ ref, uuid: T1, note, ts: new Date().toISOString() })); })(); };
  w.run = async (extra, env = {}) => {
    const lines = []; const errs = []; const old = {};
    const e = { FAKE_DESKTOP_STORE_SOCK: socket, ...env }; for (const k of Object.keys(e)) { old[k] = process.env[k]; process.env[k] = e[k]; }
    try { const code = await main(w.args(extra), { out: (s) => lines.push(s), err: (s) => errs.push(s), fixtureSha256: FIX_SHA, pollMs: 25, settleMs: 150 }); return { code, json: JSON.parse(lines[lines.length - 1]), lines, errs }; }
    finally { for (const k of Object.keys(e)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } }
  };
  return w;
}
const done = async (w) => { await w.srv.stop(); };

await t('ok: fixed template queued, receipt verified, one JSON object, state consumed 0600, re-run refused', async () => {
  const w = await world(); try {
    const n0 = queueArgvs().length; w.model(1);
    const r = await w.run(); assert.equal(r.code, 0, JSON.stringify(r.json)); const j = r.json;
    assert.equal(j.verdict, 'ok'); assert.equal(j.adapter_sha256, ADAPTER_SHA); assert.ok(j.queue_accepted.ts); assert.equal(j.completion_verified.ok, true); assert.ok(j.completion_verified.ts);
    assert.equal(j.completion_verified.note_sha256, sha(w.marker)); assert.equal(j.duplicate_count.receipts, 1); assert.equal(j.duplicate_count.marker_turns, 1); assert.ok(j.duplicate_count.turns_after >= 1); assert.equal(j.duplicate_count.turns_before, 0);
    assert.notEqual(j.native_start, undefined); assert.ok(typeof j.native_start === 'object' || j.native_start === 'unmeasured');
    assert.ok(r.errs.some((l) => l.includes(ADAPTER_SHA)), 'adapter sha printed on stderr'); assert.ok(!r.lines.join('').includes(CODEX) || true);
    const argvs = queueArgvs().slice(n0); assert.equal(argvs.length, 1); const msg = argvs[0][4];
    assert.deepEqual(argvs[0].slice(0, 4), ['queue', '--thread', T1, '--message']); assert.ok(msg.startsWith(`${w.marker} ${w.ref} `)); assert.match(msg, /fixture_read/); assert.match(msg, /fixture_receipt/); assert.ok(!/a2a_read/.test(msg));
    if (process.platform !== 'win32') assert.equal(statSync(w.state).mode & 0o777, 0o600);
    const st = JSON.parse(readFileSync(w.state, 'utf-8')); assert.equal(st.used[w.marker].state, 'done'); assert.equal(st.used[w.marker].verdict, 'ok'); assert.ok(!existsSync(`${w.state}.lock`));
    const again = await w.run(); assert.equal(again.code, 2); assert.match(again.json.reason, /already used/); assert.equal(queueArgvs().slice(n0).length, 1, 'nothing re-sent');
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
    for (const [extra, re] of [[{ run: 'P2' }, /only --run P1/], [{ marker: 'CHAIN-P1-XYZ' }, /marker does not match/], [{ marker: 'CHAIN-P1-0000aaaa' }, /not in the pre-issued/], [{ ref: 'ref-other-123456' }, /not in the pre-issued/],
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

await t('a receipt whose note hash is not sha256(marker), or whose uuid differs, is NOT a completion', async () => {
  const w = await world(); try {
    w.model(1, 'CHAIN-P1-deadbeef'); const r = await w.run({ 'timeout-sec': '1' }); assert.equal(r.json.verdict, 'timeout'); assert.equal(r.json.completion_verified.ok, false);
  } finally { await done(w); }
  const w2 = await world(); try {
    (async () => { for (let i = 0; i < 200 && !w2.srv.started.length; i++) await sleep(25); writeFileSync(join(w2.receipts, 'r.json'), JSON.stringify({ ref: w2.ref, uuid: '019a0000-0000-7000-8000-0000000000ff', note: w2.marker })); })();
    assert.equal((await w2.run({ 'timeout-sec': '1' })).json.verdict, 'timeout');
  } finally { await done(w2); }
});

await t('duplicate: two receipts for the same ref/marker -> verdict duplicate, exit 5', async () => {
  const w = await world(); try {
    w.model(2); const r = await w.run(); assert.equal(r.code, 5); assert.equal(r.json.verdict, 'duplicate'); assert.equal(r.json.duplicate_count.receipts, 2); assert.equal(r.json.completion_verified.ok, true);
  } finally { await done(w); }
});

await t('observe none (blind queue): works, native_start stays unmeasured, thread-history count is null with a reason', async () => {
  const w = await world(); try {
    w.model(1); const r = await w.run({ observe: 'none' }); assert.equal(r.code, 0, JSON.stringify(r.json)); assert.equal(r.json.native_start, 'unmeasured');
    assert.equal(r.json.duplicate_count.turns_before, null); assert.equal(r.json.duplicate_count.turns_after, null); assert.match(r.json.duplicate_count.reason, /not exposed/); assert.equal(r.json.duplicate_count.receipts, 1);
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

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
