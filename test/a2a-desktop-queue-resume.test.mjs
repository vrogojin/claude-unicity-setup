// a2a-desktop-queue-resume.test.mjs — the opt-in codexDesktop.queueResume flag (`codex queue ... --resume`): default argv unchanged, capability check fails closed,
// strict boolean, a failed resume that still exits 0 stays "queued, unproven" and is never resent. Hermetic: fake `codex`, temp dirs.
//   node test/a2a-desktop-queue-resume.test.mjs
import { readdirSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, chmodSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { CodexDesktopAdapter, markerFor, validateConfig, resumeWarned, RESUME_WARNING_TEXT } from '../lib/a2a-adapters/codex-desktop.mjs';
import { validateDesktopHarnessConfig } from '../lib/a2a-desktop-harness.mjs';

const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-qr-')));
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
let failed = 0; let passed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n   ${String(e && e.stack || e).split('\n').slice(0, 6).join('\n   ')}`); } }
const hex = (s) => createHash('sha256').update(String(s)).digest('hex');
const SELF = hex('self'); const THREAD = '019c0000-0000-7000-8000-0000000000d1';

// a fake `codex`: logs every argv; `queue --help` lists --resume unless FAKE mode is "noresume"; mode "warn" = queue prints a resume warning and still exits 0
const ARGV = join(TMP, 'argv.jsonl'); const CODEX = join(TMP, 'codex'); const MODE = join(TMP, 'mode');
writeFileSync(CODEX, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
const a = process.argv.slice(2); appendFileSync(${JSON.stringify(ARGV)}, JSON.stringify(a) + '\\n');
let m = 'ok'; try { m = readFileSync(${JSON.stringify(MODE)}, 'utf-8').trim(); } catch {}
if (a[0] === '--version') { console.log('codex-cli ' + (m.startsWith('version:') ? m.slice(8) : '0.174.0-alpha.17')); process.exit(0); }
if (a[0] === 'queue') {
  if (m === 'rejects') { console.error('error: unexpected argument --resume'); process.exit(2); }   // an old CLI that does not know --resume
  if (m === 'warn') { console.error('warning: failed to resume thread, message was ' + a[4]); console.log(JSON.stringify({ queuedSubmission: { id: 'q1' }, echo: a[4], argv: a })); process.exit(0); }
  console.log(JSON.stringify({ queuedSubmission: { id: 'q1' } })); process.exit(0);
}
process.exit(64);
`); chmodSync(CODEX, 0o755);
const lines = () => (existsSync(ARGV) ? readFileSync(ARGV, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const queueCalls = () => lines().filter((a) => a[0] === 'queue' && !a.includes('--help'));
const helpCalls = () => lines().filter((a) => a.includes('--help')).length;   // must stay 0: there is no per-message probe
let seq = 0;
const mk = (extra = {}, mode = 'ok') => { const stateDir = join(TMP, `st${++seq}`); mkdirSync(stateDir, { recursive: true }); writeFileSync(ARGV, ''); writeFileSync(MODE, mode);
  return { stateDir, ad: new CodexDesktopAdapter({ transport: 'bundled-cli', observe: 'receipt', codexBin: CODEX, stateDir, bindings: { [SELF]: THREAD }, acceptedVersions: ['0.174.0-alpha.17'], ...extra }, {}) }; };
const sub = (ad, n) => ad.submit({ identity: SELF, delivery_ref: hex(`m${n}`), prompt_ref: 'p' });
const recOf = (stateDir, n) => JSON.parse(readFileSync(join(stateDir, `cdx-${markerFor(SELF, hex(`m${n}`))}.json`), 'utf-8'));

console.log('codex-desktop queueResume');

await t('(a) default and explicit false: argv is exactly today\'s (no --resume, no help probe)', async () => {
  for (const extra of [{}, { queueResume: false }]) {
    const { ad } = mk(extra); const r = await sub(ad, 1); assert.equal(r.accepted, true);
    const q = queueCalls(); assert.equal(q.length, 1); assert.equal(q[0].length, 5); assert.deepEqual(q[0].slice(0, 4), ['queue', '--thread', THREAD, '--message']);
    assert.ok(!q[0].includes('--resume')); assert.equal(helpCalls(), 0);
  }
});

await t('(b) queueResume true: --resume exactly once, no --remote, no per-message probe (only --version and queue run)', async () => {
  const { ad, stateDir } = mk({ queueResume: true }); const r = await sub(ad, 2); assert.equal(r.accepted, true); assert.equal(r.queue, 'unobserved');
  const q = queueCalls(); assert.equal(q.length, 1); assert.deepEqual(q[0].slice(0, 4), ['queue', '--thread', THREAD, '--message']);
  assert.equal(q[0].filter((x) => x === '--resume').length, 1); assert.equal(q[0].length, 6); assert.equal(q[0][5], '--resume'); assert.ok(!q[0].includes('--remote'));
  assert.equal(recOf(stateDir, 2).resume, 'requested'); assert.equal(r.resume, 'requested'); assert.equal(helpCalls(), 0); assert.deepEqual(lines().map((a) => a[0]), ['--version', 'queue'], 'only --version and queue run: no help probe');
});

await t('(d) queueResume must be a real boolean (string/number/null refused)', async () => {
  for (const bad of ['true', 'false', 1, 0, null, {}]) {
    assert.ok(validateConfig({ queueResume: bad }).some((m) => /queueResume must be true or false/.test(m)), String(bad));
    const { ad } = mk({ queueResume: bad }); const r = await sub(ad, 4); assert.equal(r.accepted, false); assert.match(r.error, /queueResume/); assert.equal(lines().length, 0, 'the binary is never run');
  }
  const ok = { transport: 'bundled-cli', observe: 'receipt', stateDir: '/x', codexBin: '/y', bindings: { [SELF]: THREAD } };
  assert.ok(!validateDesktopHarnessConfig({ ...ok, queueResume: true }).some((m) => /queueResume/.test(m)));
  assert.ok(validateDesktopHarnessConfig({ ...ok, queueResume: 'true' }).some((m) => /queueResume/.test(m)));
});

await t('(e) exit 0 with a resume-failure warning that echoes --message/pointer: only a fixed diagnostic is kept, still queued/unproven, never resent', async () => {
  const { ad, stateDir } = mk({ queueResume: true }, 'warn'); const r = await sub(ad, 5);
  assert.equal(r.accepted, true); assert.equal(r.queue, 'unobserved'); assert.equal(r.resume_warning, RESUME_WARNING_TEXT); assert.match(r.note, /^queued, not started/);
  const q = queueCalls()[0]; const body = q[4]; assert.match(body, /\[a2a-ref:/);
  const rec = recOf(stateDir, 5); assert.equal(rec.state, 'accepted'); assert.equal(rec.resume, 'requested'); assert.equal(rec.resumeWarning, RESUME_WARNING_TEXT);
  const blob = JSON.stringify(rec) + JSON.stringify(r); for (const frag of [body, body.slice(0, 30), '[a2a-ref:', 'A2A message', 'message was', '--message']) assert.ok(!blob.includes(frag), `no echoed text: ${frag}`);
  assert.equal(ad.status({ queue_receipt: r.queue_receipt }).status, 'queued', 'no claim: not started');
  const again = await sub(ad, 5); assert.equal(again.accepted, false); assert.equal(again.ambiguous, true); assert.equal(queueCalls().length, 1, 'no second queue call');
  assert.equal(resumeWarned('x resume failed'), true); assert.equal(resumeWarned('queued fine'), false);
});

await t('(g) the CLI rejects --resume (exit != 0): the existing ambiguous path, never resent; unauthorized identity refused before any call', async () => {
  const { ad, stateDir } = mk({ queueResume: true }, 'rejects'); const r = await sub(ad, 10);
  assert.equal(r.accepted, false); assert.equal(r.ambiguous, true); assert.match(r.error, /cli_queue_outcome_unknown:exit_2/); assert.equal(recOf(stateDir, 10).state, 'ambiguous');
  const again = await sub(ad, 10); assert.equal(again.ambiguous, true); assert.equal(queueCalls().length, 1, 'no second queue call');
  const u = await ad.submit({ identity: hex('stranger'), delivery_ref: hex('m11'), prompt_ref: 'p' }); assert.equal(u.accepted, false); assert.match(u.error, /identity_not_bound/); assert.equal(queueCalls().length, 1);
});

await t('(f) the version guard still applies with the flag on (nothing probed or queued)', async () => {
  const { ad } = mk({ queueResume: true }, 'version:0.175.0'); const r = await sub(ad, 6);
  assert.equal(r.accepted, false); assert.match(r.error, /acceptedVersions/); assert.equal(queueCalls().length, 0); assert.equal(helpCalls(), 0);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
