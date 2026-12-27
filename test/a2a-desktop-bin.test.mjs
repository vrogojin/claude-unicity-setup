// a2a-desktop-bin.test.mjs — explicit codexBin rules, version advice, read-only candidate listing (lib/a2a-desktop-bin.mjs, docs/codex-desktop-experimental.md).
// Hermetic: temp dirs, fake CLI scripts, no live Codex.   node test/a2a-desktop-bin.test.mjs
import { mkdtempSync, rmSync, writeFileSync, chmodSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { VERSION_OUTPUT_MAX, binProblem, samePath, candidates, versionAdvice, probeVersion, probeCli, parseVersion, queueHelp } from '../lib/a2a-desktop-bin.mjs';
import { Worker } from '../lib/a2a-worker.mjs';
import { CodexDesktopAdapter, versionDecision } from '../lib/a2a-adapters/codex-desktop.mjs';

const TMP = mkdtempSync(join(tmpdir(), 'a2adb-'));
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
let failed = 0; let passed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n   ${String(e && e.stack || e).split('\n').slice(0, 5).join('\n   ')}`); } }

const fake = (dir, version) => { mkdirSync(dir, { recursive: true }); const f = join(dir, 'codex'); writeFileSync(f, `#!/bin/sh\necho "codex-cli ${version}"\ntouch "${dir}/ran"\n`); chmodSync(f, 0o755); return f; };
const WIN = process.platform === 'win32';
const CLI = fileURLToPath(new URL('../lib/a2a-desktop-cli.mjs', import.meta.url));
const ODIN_BIN = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1218.6710.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe';
// a fake spawn (no process, no shebang): runs natively on every platform and exercises the real parse + guard
const fakeSpawn = (text, { streamError = false, chunks = null, stderr = '' } = {}) => () => { const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.kill = () => {}; setImmediate(() => { c.emit('spawn'); for (const b of (chunks || [Buffer.from(text)])) c.stdout.emit('data', b); if (stderr) c.stderr.emit('data', Buffer.from(stderr)); if (streamError) c.stdout.emit('error', new Error('EIO')); c.emit('close', 0, null); }); return c; };
const enoent = () => { const e = new Error('x'); e.code = 'ENOENT'; throw e; };

// ---- path validation: no shebang, runs everywhere (injected stat/platform)
const okStat = { isFile: () => true }; const dirStat = { isFile: () => false };
for (const [name, bin, platform, stat, want] of [
  ['configured posix file ok', '/opt/codex/codex', 'linux', () => okStat, null],
  ['windows path with spaces ok', 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1\\app\\resources\\codex.exe', 'win32', () => okStat, null],
  ['relative path rejected', 'codex', 'linux', () => okStat, /absolute path/],
  ['relative windows path rejected', '.\\codex.exe', 'win32', () => okStat, /absolute path/],
  ['WindowsApps versioned path with spaces (win32 semantics)', ODIN_BIN, 'win32', () => okStat, null],
  ['extensionless windows path rejected', 'C:\\Tools\\codex', 'win32', () => okStat, /\.exe/],
  ['missing old-version path: not found + candidates hint + restart', ODIN_BIN.replace('26.1218.6710.0', '26.1212.2500.0'), 'win32', enoent, /not found.*26\.1212\.2500\.0.*candidates.*restart the worker/s],
  ['unset rejected', undefined, 'linux', () => okStat, /not set/],
  ['missing file', '/opt/gone/codex', 'linux', () => { const e = new Error('x'); e.code = 'ENOENT'; throw e; }, /codexBin not found.*candidates/],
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
await t('prerelease 0.180.0-alpha.5.1: exact parse, accepted only when listed, never by default', async () => {
  const a = new CodexDesktopAdapter({ codexBin: ODIN_BIN, stateDir: join(TMP, 'st0') }, { spawn: fakeSpawn('codex-cli 0.180.0-alpha.5.1\n') });
  const v = await a.cliVersion(); assert.equal(v, '0.180.0-alpha.5.1');
  assert.equal(versionDecision(v, { acceptedVersions: ['0.178.0-alpha.5'] }).ok, false);
  const r = versionDecision(v, { acceptedVersions: ['0.178.0-alpha.5'] }).reason;
  assert.match(r.slice(0, 120), /0\.180\.0-alpha\.5\.1/); assert.match(r.slice(0, 100), /codexDesktop\.acceptedVersions: found 0\.180\.0-alpha\.5\.1, accepted \[0\.178\.0-alpha\.5\]/);   // survives the worker's 120-char persisted error
  assert.equal(versionDecision(v, {}).ok, false);   // not in the default
  assert.equal(versionDecision(v, { acceptedVersions: ['0.180.0-alpha.5'] }).ok, false);   // a different pre-release is not it
  assert.equal(versionDecision(v, { acceptedVersions: ['0.180.0-alpha.5.1'] }).ok, true);
});
await t('parseVersion: anchored to the CLI version line; spoofs, banners, two versions, trailing text -> null', () => {
  const ok = (txt, want) => assert.equal(parseVersion(txt), want, JSON.stringify(txt.slice(0, 60)));
  ok('codex-cli 0.180.0-alpha.5.1\n', '0.180.0-alpha.5.1');       // Odin's build
  ok('codex-cli 0.174.0-alpha.17\r\n', '0.174.0-alpha.17');       // the default pin, CRLF
  ok('codex 0.177.4\n', '0.177.4'); ok('codex-cli version 0.177.4', '0.177.4'); ok('\n\n  codex-cli 0.177.4  \n', '0.177.4');
  ok('Update available: 0.174.0-alpha.17\ncodex-cli 0.173.0\n', null);   // the spoof: banner first
  ok('codex-cli 0.173.0\nUpdate available: 0.174.0-alpha.17\n', null);   // two different versions
  ok('codex-cli 0.174.0-alpha.17 (build 0.173.0)\n', null);              // trailing text
  ok('codex-cli 0.174.0-alpha.17 extra\n', null);
  ok('codex-cli 0.174.0-alpha.17\nsee 0.174.0-alpha.17 notes\n', '0.174.0-alpha.17');   // the same version repeated is not a second version
  ok('0.174.0-alpha.17\n', null); ok('', null); ok('codex-cli unknown\n', null);
  // no window: the whole (small) output is judged; output at/over the byte cap is refused
  const pad = (n) => `codex-cli 0.174.0-alpha.17\n${'x'.repeat(n)}`;
  ok(pad(VERSION_OUTPUT_MAX - 1 - 27), '0.174.0-alpha.17');            // just under the cap
  ok(pad(VERSION_OUTPUT_MAX - 27), null); ok(pad(VERSION_OUTPUT_MAX + 5000), null);   // at / over
  ok(`codex-cli 0.174.0-alpha.17\n${' '.repeat(4090)}0.173.0\n`, null);   // a second version anywhere in the allowed output
  ok(`${'codex-cli 0.174.0-alpha.17'.padEnd(4096)} extra\n`, null);        // trailing text after the old window
  const mb = `codex-cli 0.174.0-alpha.17\n${'\u00e9'.repeat(8200)}`;     // 8200 chars = 16400 bytes + 27: UTF-16 length is under the cap, bytes are over
  assert.ok(mb.length < VERSION_OUTPUT_MAX && Buffer.byteLength(mb) >= VERSION_OUTPUT_MAX); ok(mb, null);
  ok(`codex-cli 0.174.0-alpha.17\n${'\u00e9'.repeat(100)}`, '0.174.0-alpha.17');
  ok('9'.repeat(96 * 1024), null);
});
await t('two accepted pins: setting name and both pins survive the worker persisted reasons (Worker.settle, final 120 and retry 100)', async () => {
  const reason = versionDecision('0.180.0-alpha.5.1', { acceptedVersions: ['0.174.0-alpha.17', '0.178.0-alpha.5'] }).reason;
  for (const max of [1, 3]) {
    const seen = []; const fake = { stopped: false, fences: new Map(), cfg: { maxDispatchAttempts: max, backoffSec: [1] }, log() {}, setRetry() {},
      ib: { get: () => ({ attempts: { dispatch: 1 } }), stage: (id, st, ev) => seen.push(ev.reason), rewind: (id, st, why) => seen.push(why) } };
    await Worker.prototype.settle.call(fake, 'a'.repeat(64), { status: 'failed', error: reason, startedAt: null });
    assert.equal(seen.length, 1);
    assert.match(seen[0], /codexDesktop\.acceptedVersions: found 0\.180\.0-alpha\.5\.1, accepted \[0\.174\.0-alpha\.17, 0\.178\.0-alpha\.5\]/, seen[0]);
  }
});
await t('queue --help: --thread and --message required, --remote optional (real-help style)', () => {
  const help = 'Queue a message for a thread\n\nUsage: codex queue [OPTIONS] --thread <THREAD_ID> --message <MESSAGE>\n\nOptions:\n      --thread <THREAD_ID>  Thread to queue into\n      --message <MESSAGE>   Message text\n      --remote <ADDR>       Connect to a remote app server\n  -h, --help                Print help\n';
  assert.deepEqual(queueHelp(help), { ok: true, remote: true, resume: false });
  assert.deepEqual(queueHelp(help.replace(/.*--remote.*\n/, '')), { ok: true, remote: false, resume: false });   // --remote absent is fine
  assert.equal(queueHelp(help.replace(/.*--message.*\n/g, '')).ok, false);
});
await t('adapter: stdout read error after a valid prefix, or output over the shared 16 KiB cap -> rejected even with exit 0', async () => {
  const mk = (sp) => new CodexDesktopAdapter({ codexBin: ODIN_BIN, stateDir: join(TMP, 'st9') }, { spawn: sp });
  assert.equal(await mk(fakeSpawn('codex-cli 0.174.0-alpha.17\n')).cliVersion(), '0.174.0-alpha.17');
  assert.equal(await mk(fakeSpawn('codex-cli 0.174.0-alpha.17\n', { streamError: true })).cliVersion(), null);
  assert.equal(await mk(fakeSpawn(`codex-cli 0.174.0-alpha.17\n${'x'.repeat(VERSION_OUTPUT_MAX)}`)).cliVersion(), null);
});
await t('adapter: bytes are counted on concatenated Buffers: a multibyte char split across chunks, 16383 valid bytes, passes', async () => {
  const body = Buffer.from(`codex-cli 0.174.0-alpha.17\n${'\u00e9'.repeat(8178)}`); assert.equal(body.length, 16383);
  const cut = 27 + 1;   // splits the first two-byte char in half
  const a = new CodexDesktopAdapter({ codexBin: ODIN_BIN, stateDir: join(TMP, 'st10') }, { spawn: fakeSpawn('', { chunks: [body.subarray(0, cut), body.subarray(cut, 9000), body.subarray(9000)] }) });
  assert.equal(await a.cliVersion(), '0.174.0-alpha.17');
  const over = Buffer.concat([body, Buffer.from('xx')]);
  assert.equal(await new CodexDesktopAdapter({ codexBin: ODIN_BIN, stateDir: join(TMP, 'st11') }, { spawn: fakeSpawn('', { chunks: [over.subarray(0, 100), over.subarray(100)] }) }).cliVersion(), null);
});
await t('candidates: the GUI exclusion is case-insensitive and fails closed when realpath fails', () => {
  const fsx = (real) => ({ stat: () => okStat, readdir: () => [], realpath: real });
  const gui = candidates({ platform: 'darwin', env: { HOME: '/Users/u' }, fsx: fsx((p) => (p === '/usr/local/bin/codex' ? '/Applications/Codex.app/contents/macos/Codex' : p)) }).map((c) => c.path);
  assert.ok(!gui.includes('/usr/local/bin/codex') && gui.includes('/opt/homebrew/bin/codex'), String(gui));
  assert.deepEqual(candidates({ platform: 'darwin', env: { HOME: '/Users/u' }, fsx: fsx(() => { throw new Error('EACCES'); }) }), []);   // unresolvable: nothing is listed
});
await t('adapter: a smaller configured cliMaxOutputBytes still refuses (as on main); the 16 KiB version cap never raises it', async () => {
  const good = 'codex-cli 0.174.0-alpha.17\n'; const mk = (cfg, o) => new CodexDesktopAdapter({ codexBin: ODIN_BIN, stateDir: join(TMP, 'st12'), ...cfg }, { spawn: fakeSpawn(good, o) });
  assert.equal(await mk({ cliMaxOutputBytes: 256 }, { stderr: 'e'.repeat(310) }).cliVersion(), null);      // stdout + stderr over the configured 256
  assert.equal(await mk({ cliMaxOutputBytes: 256 }, { stderr: 'e'.repeat(100) }).cliVersion(), '0.174.0-alpha.17');
  assert.equal(await mk({}, { stderr: 'e'.repeat(310) }).cliVersion(), '0.174.0-alpha.17');               // default limit: fine
});
await t('queueHelp matches complete option names (--thread vs --thread-id, --message vs --message-file)', () => {
  assert.equal(queueHelp('  --thread-id <ID>\n  --message-file <F>\n').ok, false);
  assert.equal(queueHelp('  --thread-id <ID>\n  --message <M>\n').ok, false);
  assert.equal(queueHelp('Usage: codex queue --thread <T> --message <M>\n').ok, true);
  assert.deepEqual(queueHelp('  --thread <T>\n  --message <M>\n  --remote-auth <X>\n'), { ok: true, remote: false, resume: false });
});
await t('candidates: a candidate that resolves into Contents/MacOS (symlink) is never listed', () => {
  const fsx = { stat: () => okStat, readdir: () => [], realpath: (p) => (p === '/usr/local/bin/codex' ? '/Applications/Codex.app/Contents/MacOS/Codex' : p) };
  const r = candidates({ platform: 'darwin', env: { HOME: '/Users/u' }, fsx }).map((c) => c.path);
  assert.ok(!r.includes('/usr/local/bin/codex') && r.includes('/opt/homebrew/bin/codex'), String(r));
});
await t('versionAdvice names the setting and the file', () => assert.match(versionAdvice('1.2.3', ['0.1.0']), /a2a-wake\.json/));

// ---- candidates: injected fs, per platform, only existing files, no duplicates
const mkfs = (set, dirs = {}) => ({ stat: (p) => { if (!set.has(p)) throw new Error('ENOENT'); return okStat; }, readdir: (d) => dirs[d] || [] });
await t('candidates: windows package dir listing (win32 semantics on any host)', () => {
  const f = win32.join('C:\\Program Files', 'WindowsApps', 'OpenAI.Codex_26.1218.6710.0_x64__id', 'app', 'resources', 'codex.exe');
  const r = candidates({ platform: 'win32', env: { ProgramFiles: 'C:\\Program Files' }, fsx: mkfs(new Set([f]), { 'C:\\Program Files\\WindowsApps': ['Other.App_1', 'OpenAI.Codex_26.1218.6710.0_x64__id'] }) });
  assert.deepEqual(r.map((c) => c.path), [f]);
});
await t('candidates: macOS bundle, linux locations (posix semantics on any host); per-user fixtures only on their platform', () => {
  assert.deepEqual(candidates({ platform: 'darwin', env: { HOME: '/Users/u' }, fsx: mkfs(new Set(['/Applications/Codex.app/Contents/Resources/codex', '/Users/u/.local/bin/codex'])) }).map((c) => c.path), ['/Applications/Codex.app/Contents/Resources/codex']);
  assert.deepEqual(candidates({ platform: 'linux', env: { HOME: '/home/u' }, fsx: mkfs(new Set(['/home/u/.local/bin/codex'])) }).map((c) => c.path), ['/home/u/.local/bin/codex']);
  assert.deepEqual(candidates({ platform: 'linux', env: { HOME: '/home/u' }, fsx: mkfs(new Set()) }), []);
});
await t('candidates: windows bases are validated before joining (LOCALAPPDATA=D:, relative ProgramFiles)', () => {
  const seen = []; const fsx = { stat: (p) => { seen.push(p); return okStat; }, readdir: (d) => { seen.push(d); return []; } };
  assert.deepEqual(candidates({ platform: 'win32', env: { LOCALAPPDATA: 'D:', ProgramFiles: 'rel\\pf' }, fsx }), []);
  assert.ok(seen.every((p) => /^C:\\Program Files/.test(p)), `no relative/drive-relative path touched: ${seen}`);
});
await t('candidates (macOS): the GUI executable is never listed or run, even on a case-insensitive volume', () => {
  const real = new Set(['/Applications/Codex.app/Contents/MacOS/Codex', '/Applications/Codex.app/Contents/Resources/codex']);
  const ci = { stat: (p) => { if (![...real].some((r) => r.toLowerCase() === p.toLowerCase())) throw new Error('ENOENT'); return okStat; }, readdir: () => [] };   // simulated case-insensitive fs
  assert.deepEqual(candidates({ platform: 'darwin', env: { HOME: '/Users/u' }, fsx: ci }).map((c) => c.path), ['/Applications/Codex.app/Contents/Resources/codex']);
});
await t('candidates: no absolute base (HOME/USERPROFILE unset or relative) -> no per-user location, never cwd-relative', () => {
  const any = { stat: () => okStat, readdir: () => [] };
  for (const env of [{}, { HOME: 'rel/home' }]) assert.deepEqual(candidates({ platform: 'linux', env, fsx: any }).map((c) => c.path), ['/usr/local/bin/codex', '/usr/bin/codex']);
});

// ---- real spawn with a space in the path (posix shebang fakes: skipped on win32; the rest of the suite runs everywhere)
if (!WIN) {
  await t('adapter runs a configured codexBin whose path has spaces (argv array, no shell)', async () => {
    const bin = fake(join(TMP, 'dir with space', 'bin'), '0.180.0');
    assert.equal(binProblem(bin), null);
    const a = new CodexDesktopAdapter({ codexBin: bin, stateDir: join(TMP, 'st') });
    assert.equal(await a.cliVersion(), '0.180.0');
    assert.ok(existsSync(join(TMP, 'dir with space', 'bin', 'ran')));
  });

  await t('doctor candidates listing is read-only: executes nothing, never changes config', () => {
    const home = join(TMP, 'home'); const cdir = process.platform === 'darwin' ? join(home, 'Applications', 'Codex.app', 'Contents', 'Resources') : join(home, '.local', 'bin'); const cand = fake(cdir, '0.180.0');
    const proj = join(TMP, 'proj'); mkdirSync(join(proj, '.claude', 'agent'), { recursive: true });
    const wake = join(proj, '.claude', 'agent', 'a2a-wake.json'); const before = JSON.stringify({ codexDesktop: { codexBin: join(TMP, 'missing', 'codex') } }); writeFileSync(wake, before);
    const r = spawnSync(process.execPath, [CLI, 'candidates', '--project', proj], { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf-8' });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes(`candidate: ${cand}`)); assert.match(r.stdout, /not found/); assert.match(r.stdout, /codexBin: "<absolute path>"/);
    assert.ok(!existsSync(join(cdir, 'ran')), 'without --versions nothing is executed');
    assert.equal(readFileSync(wake, 'utf-8'), before, 'config untouched');
  });

  await t('probeVersion: bounded; a child that ignores SIGTERM is SIGKILLed', () => {
    const d = join(TMP, 'hang'); mkdirSync(d); const f = join(d, 'codex'); writeFileSync(f, '#!/bin/sh\ntrap "" TERM\nwhile :; do :; done\n'); chmodSync(f, 0o755);
    const t0 = Date.now(); const r = probeVersion(f, { timeoutMs: 300 });
    assert.equal(r.version, null); assert.ok(Date.now() - t0 < 5000, 'returned promptly');
    const bg = join(TMP, 'bg'); mkdirSync(bg); const bf = join(bg, 'codex'); writeFileSync(bf, '#!/bin/sh\nsleep 3 &\necho "codex-cli 0.174.0-alpha.17"\n'); chmodSync(bf, 0o755);
    const rb = probeVersion(bf, { timeoutMs: 400 });   // a background child keeps stdout open: the timeout fires, the printed version is NOT accepted
    assert.equal(rb.version, null); assert.equal(rb.why, 'ETIMEDOUT');
    const big = join(TMP, 'big'); mkdirSync(big); const bgf = join(big, 'codex'); writeFileSync(bgf, '#!/bin/sh\necho "codex-cli 0.174.0-alpha.17"\nhead -c 40000 /dev/zero | tr "\\0" x\n'); chmodSync(bgf, 0o755);
    assert.equal(probeVersion(bgf).version, null);   // output over the byte cap: refused, never parsed
    assert.equal(probeVersion(fake(join(TMP, 'pv'), '0.180.0-alpha.5.1')).version, '0.180.0-alpha.5.1');
  });

  await t('probe uses the shared runner: accepted version + exit 0 + a descendant holding stdout is NOT a pass; windows probe applies binProblem first', () => {
    const d = join(TMP, 'pb'); mkdirSync(d); const f = join(d, 'codex'); writeFileSync(f, '#!/bin/sh\nsleep 4 &\necho "codex-cli 0.174.0-alpha.17"\n'); chmodSync(f, 0o755);
    const r = spawnSync(process.execPath, [CLI, 'probe', '--codex-bin', f, '--timeout-ms', '500', '--project', join(TMP, 'noproj')], { encoding: 'utf-8', timeout: 120000 });
    assert.match(r.stdout, /FAIL codex --version/); assert.doesNotMatch(r.stdout, /PASS codex --version/); assert.match(r.stdout, /PROBE RESULT: FAIL/);
    const w = spawnSync(process.execPath, [CLI, 'probe', '--codex-bin', join(d, 'codex'), '--project', join(TMP, 'noproj')], { encoding: 'utf-8', timeout: 120000, env: { ...process.env, A2A_PROBE_PLATFORM: 'win32' } });
    assert.match(w.stdout, /FAIL codex-bin/); assert.doesNotMatch(w.stdout, /codex --version|queue --help/); assert.match(w.stdout, /PROBE RESULT: FAIL/);
    writeFileSync(join(d, 'mark'), ''); const ex = join(d, 'ran-codex'); writeFileSync(ex, `#!/bin/sh\ntouch "${d}/executed"\necho "codex-cli 0.174.0-alpha.17"\n`); chmodSync(ex, 0o755);
    spawnSync(process.execPath, [CLI, 'probe', '--codex-bin', ex, '--project', join(TMP, 'noproj')], { encoding: 'utf-8', timeout: 120000, env: { ...process.env, A2A_PROBE_PLATFORM: 'win32' } });
    assert.ok(!existsSync(join(d, 'executed')), 'a refused codexBin executes nothing (no --version, no queue --help)');
    // queue --help goes through the same bounded runner: a SIGTERM-ignoring child is SIGKILLed near the timeout, never waited for
    const hang = join(d, 'hang'); writeFileSync(hang, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.174.0-alpha.17"; exit 0; fi\ntrap "" TERM\nwhile :; do :; done\n'); chmodSync(hang, 0o755);
    const t0 = Date.now(); const hr = probeCli(hang, ['queue', '--help'], { timeoutMs: 400 });
    assert.equal(hr.ok, false); assert.ok(Date.now() - t0 < 4000, 'killed promptly');
    const pr = spawnSync(process.execPath, [CLI, 'probe', '--codex-bin', hang, '--timeout-ms', '400', '--project', join(TMP, 'noproj')], { encoding: 'utf-8', timeout: 120000 });
    assert.match(pr.stdout, /PASS codex --version/); assert.match(pr.stdout, /FAIL codex queue --help/);
  });

  await t('the adapter never falls back to a discovered candidate (HOME/PATH point at one in THIS process)', async () => {
    const home = join(TMP, 'home2'); const cand = fake(join(home, '.local', 'bin'), '0.180.0');
    const keep = { HOME: process.env.HOME, PATH: process.env.PATH }; process.env.HOME = home; process.env.PATH = `${join(home, '.local', 'bin')}:${keep.PATH}`;
    try {
      const a = new CodexDesktopAdapter({ codexBin: join(TMP, 'missing', 'codex'), stateDir: join(TMP, 'st2') });
      assert.equal(await a.cliVersion(), null);
      assert.ok(!existsSync(join(home, '.local', 'bin', 'ran')), `${cand} was never executed`);
    } finally { process.env.HOME = keep.HOME; process.env.PATH = keep.PATH; }
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
