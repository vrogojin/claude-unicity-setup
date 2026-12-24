// a2a-desktop-bin.test.mjs — explicit codexBin rules, version advice, read-only candidate listing (lib/a2a-desktop-bin.mjs, docs/codex-desktop-experimental.md).
// Hermetic: temp dirs, fake CLI scripts, no live Codex.   node test/a2a-desktop-bin.test.mjs
import { mkdtempSync, rmSync, writeFileSync, chmodSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { binProblem, samePath, candidates, versionAdvice } from '../lib/a2a-desktop-bin.mjs';
import { CodexDesktopAdapter, versionDecision } from '../lib/a2a-adapters/codex-desktop.mjs';

const TMP = mkdtempSync(join(tmpdir(), 'a2adb-'));
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
let failed = 0; let passed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n   ${String(e && e.stack || e).split('\n').slice(0, 5).join('\n   ')}`); } }

const fake = (dir, version) => { mkdirSync(dir, { recursive: true }); const f = join(dir, 'codex'); writeFileSync(f, `#!/bin/sh\necho "codex-cli ${version}"\ntouch "${dir}/ran"\n`); chmodSync(f, 0o755); return f; };
const WIN = process.platform === 'win32';

// ---- path validation: no shebang, runs everywhere (injected stat/platform)
const okStat = { isFile: () => true }; const dirStat = { isFile: () => false };
for (const [name, bin, platform, stat, want] of [
  ['configured posix file ok', '/opt/codex/codex', 'linux', () => okStat, null],
  ['windows path with spaces ok', 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1\\app\\resources\\codex.exe', 'win32', () => okStat, null],
  ['relative path rejected', 'codex', 'linux', () => okStat, /absolute path/],
  ['relative windows path rejected', '.\\codex.exe', 'win32', () => okStat, /absolute path/],
  ['unset rejected', undefined, 'linux', () => okStat, /not set/],
  ['missing file', '/opt/gone/codex', 'linux', () => { const e = new Error('x'); e.code = 'ENOENT'; throw e; }, /ENOENT.*candidates/],
  ['directory is not a file', '/opt/codex', 'linux', () => dirStat, /not a file/],
]) await t(`binProblem: ${name}`, () => { const r = binProblem(bin, { platform, stat }); if (want === null) assert.equal(r, null); else assert.match(r, want); });

await t('samePath: win32 is case- and slash-insensitive, posix is exact', () => {
  assert.ok(samePath('C:\\Program Files\\X\\codex.exe', 'c:/program files/x/CODEX.EXE', 'win32'));
  assert.ok(!samePath('/a/Codex', '/a/codex', 'linux'));
});

// ---- version decision: listed ok, unlisted -> actionable error naming the setting
await t('versionDecision: listed ok, unlisted names found + accepted + setting', () => {
  assert.equal(versionDecision('0.180.0', { acceptedVersions: ['0.180.0', '0.181.0'] }).ok, true);
  const r = versionDecision('0.190.0', { acceptedVersions: ['0.180.0'] });
  assert.equal(r.ok, false);
  assert.match(r.reason, /0\.190\.0/); assert.match(r.reason, /\[0\.180\.0\]/); assert.match(r.reason, /codexDesktop\.acceptedVersions/); assert.match(r.reason, /codexBin/);
  assert.equal(versionDecision('0.100.0', { acceptedVersions: ['0.100.0'] }).ok, false);   // below the queue API floor: never accepted
});
await t('versionAdvice names the setting and the file', () => assert.match(versionAdvice('1.2.3', ['0.1.0']), /a2a-wake\.json/));

// ---- candidates: injected fs, per platform, only existing files, no duplicates
await t('candidates: windows package dir listing (case-insensitive dedupe)', () => {
  const files = new Set(['C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1_x64\\app\\resources\\codex.exe']);
  const fsx = { stat: (p) => { if (!files.has(p)) throw new Error('ENOENT'); return okStat; }, readdir: (d) => (d === 'C:\\Program Files\\WindowsApps' ? ['Other.App_1', 'OpenAI.Codex_26.1_x64'] : []) };
  const r = candidates({ platform: 'win32', env: { ProgramFiles: 'C:\\Program Files' }, fsx });
  assert.equal(r.length, 1); assert.match(r[0].path, /WindowsApps.*codex\.exe$/);
});
await t('candidates: macOS bundle and linux locations', () => {
  const mk = (set) => ({ stat: (p) => { if (!set.has(p)) throw new Error('ENOENT'); return okStat; }, readdir: () => [] });
  assert.deepEqual(candidates({ platform: 'darwin', env: { HOME: '/Users/u' }, fsx: mk(new Set(['/Applications/Codex.app/Contents/Resources/codex'])) }).map((c) => c.path), ['/Applications/Codex.app/Contents/Resources/codex']);
  assert.deepEqual(candidates({ platform: 'linux', env: { HOME: '/home/u' }, fsx: mk(new Set(['/home/u/.local/bin/codex'])) }).map((c) => c.path), ['/home/u/.local/bin/codex']);
  assert.deepEqual(candidates({ platform: 'linux', env: { HOME: '/home/u' }, fsx: mk(new Set()) }), []);
});

// ---- real spawn with a space in the path (posix shebang fake: the suite is @no-win)
if (!WIN) {
  await t('adapter runs a configured codexBin whose path has spaces (argv array, no shell)', async () => {
    const bin = fake(join(TMP, 'dir with space', 'bin'), '0.180.0');
    assert.equal(binProblem(bin), null);
    const a = new CodexDesktopAdapter({ codexBin: bin, stateDir: join(TMP, 'st') });
    assert.equal(await a.cliVersion(), '0.180.0');
    assert.ok(existsSync(join(TMP, 'dir with space', 'bin', 'ran')));
  });

  await t('doctor candidates is read-only, never changes config, and the worker never runs a discovered candidate', async () => {
    const home = join(TMP, 'home'); const cand = fake(join(home, '.local', 'bin'), '0.180.0');
    const proj = join(TMP, 'proj'); mkdirSync(join(proj, '.claude', 'agent'), { recursive: true });
    const wake = join(proj, '.claude', 'agent', 'a2a-wake.json'); const before = JSON.stringify({ codexDesktop: { codexBin: join(TMP, 'missing', 'codex') } }); writeFileSync(wake, before);
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    const r = spawnSync(process.execPath, [join(process.cwd(), 'lib', 'a2a-desktop-cli.mjs'), 'candidates', '--project', proj], { env, encoding: 'utf-8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`candidate: ${cand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)); assert.match(r.stdout, /PROBLEM/); assert.match(r.stdout, /codexBin: "<absolute path>"/);
    assert.ok(!existsSync(join(home, '.local', 'bin', 'ran')), 'no --versions flag: nothing executed');
    assert.equal(readFileSync(wake, 'utf-8'), before, 'config untouched');
    const rv = spawnSync(process.execPath, [join(process.cwd(), 'lib', 'a2a-desktop-cli.mjs'), 'candidates', '--versions', '--project', proj], { env, encoding: 'utf-8' });
    assert.match(rv.stdout, /version 0\.180\.0/); assert.equal(readFileSync(wake, 'utf-8'), before);
    rmSync(join(home, '.local', 'bin', 'ran'));
    const a = new CodexDesktopAdapter({ codexBin: join(TMP, 'missing', 'codex'), stateDir: join(TMP, 'st2') });   // configured path is missing; a candidate exists on this "host"
    assert.equal(await a.cliVersion(), null);
    assert.ok(!existsSync(join(home, '.local', 'bin', 'ran')), 'the discovered candidate was never executed');
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
