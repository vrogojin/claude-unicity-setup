// a2a-desktop-discover.test.mjs — Codex Desktop CLI discovery (lib/a2a-desktop-discover.mjs) and its explicit causes. Hermetic: an in-memory filesystem for the
// Windows / macOS layouts (injected platform + fs, so they run anywhere), a real temp tree + fake `codex` script for the posix PATH and adapter paths.
//   node test/a2a-desktop-discover.test.mjs
import { mkdirSync, writeFileSync, readFileSync, rmSync, mkdtempSync, chmodSync, realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import * as nodePath from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { resolveDesktopCli, describeResolution, CAUSE, MAX_TRIES } from '../lib/a2a-desktop-discover.mjs';
import { CodexDesktopAdapter } from '../lib/a2a-adapters/codex-desktop.mjs';
import { DesktopHarness, desktopDoctor } from '../lib/a2a-desktop-harness.mjs';

const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-ddisc-')));
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
let failed = 0; let passed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n   ${String(e && e.stack || e).slice(0, 700)}`); } }
const hex = (s) => createHash('sha256').update(String(s)).digest('hex');
const SELF = hex('self'); const THREAD = '019c0000-0000-7000-8000-0000000000d1';

// ---- in-memory fs over win32 / posix path rules (case-insensitive on win32). entries: path -> 'file' | 'dir' | { link: target } ----
function memFs(platform, entries) {
  const P = platform === 'win32' ? nodePath.win32 : nodePath.posix; const key = (p) => (platform === 'win32' ? P.normalize(p).toLowerCase() : P.normalize(p));
  const m = new Map(Object.entries(entries).map(([k, v]) => [key(k), { p: P.normalize(k), v }]));
  const err = (c) => Object.assign(new Error(c), { code: c });
  const raw = (p) => m.get(key(p));
  const mkSt = (v) => ({ isFile: () => v === 'file', isDirectory: () => v === 'dir', isSymbolicLink: () => typeof v === 'object', mode: 0o100755 });
  // resolve every symlink on the way (parents too)
  const resolve = (p, depth = 0) => {
    if (depth > 20) throw err('ELOOP');
    const n = P.normalize(p); const root = P.parse(n).root; const segs = n.slice(root.length).split(P.sep).filter(Boolean); let cur = root;
    for (const [i, s] of segs.entries()) { cur = P.join(cur, s); const e = raw(cur); if (!e) { if (i === segs.length - 1) throw err('ENOENT'); continue; } if (typeof e.v === 'object') cur = resolve(P.isAbsolute(e.v.link) ? e.v.link : P.join(P.dirname(cur), e.v.link), depth + 1); }
    return cur;
  };
  return {
    lstatSync: (p) => { const e = raw(p); if (!e) throw err('ENOENT'); return mkSt(e.v); },
    statSync: (p) => { const e = raw(resolve(p)); if (!e) throw err('ENOENT'); return mkSt(e.v); },
    realpathSync: (p) => resolve(p),
    readdirSync: (d) => { if (!raw(d)) throw err('ENOENT'); const dk = key(d); const out = []; for (const { p } of m.values()) if (key(P.dirname(p)) === dk && key(p) !== dk) out.push(P.basename(p)); return out; },
  };
}
const WROOT = 'C:\\Program Files\\WindowsApps'; const PUB = '0123456789abc';
const pkg = (v, arch = 'x64', name = 'Vendor.Codex') => `${WROOT}\\${name}_${v}_${arch}__${PUB}`;
const TAIL = 'app\\resources\\codex.exe';
const winTree = (versions, extra = {}) => { const e = { [WROOT]: 'dir', ...extra }; for (const v of versions) { e[pkg(v)] = 'dir'; e[`${pkg(v)}\\app`] = 'dir'; e[`${pkg(v)}\\app\\resources`] = 'dir'; e[`${pkg(v)}\\${TAIL}`] = 'file'; } return e; };
const W = (fs) => ({ platform: 'win32', env: {}, fs });

console.log('codex-desktop CLI discovery');

await t('win32: a valid hint wins and nothing is discovered', () => {
  const fs = memFs('win32', winTree(['26.1.0.0', '26.2.0.0'])); const hint = `${pkg('26.1.0.0')}\\${TAIL}`;
  const r = resolveDesktopCli(hint, W(fs)); assert.equal(r.path, hint); assert.equal(r.source, 'hint'); assert.equal(r.cause, null);
});
await t('win32: the hint is gone after an upgrade -> the NEWEST installed package is discovered (numeric version order), cause hint_stale', () => {
  const fs = memFs('win32', winTree(['26.2.0.0', '26.10.0.0', '26.9.0.0'])); const hint = `${pkg('26.1.0.0')}\\${TAIL}`;
  const r = resolveDesktopCli(hint, W(fs));
  assert.equal(r.path, `${pkg('26.10.0.0')}\\${TAIL}`, '26.10 > 26.9 numerically, not lexically'); assert.equal(r.source, 'discovered'); assert.equal(r.cause, CAUSE.HINT_STALE);
  assert.match(describeResolution(r), /desktop_cli_hint_stale/);
});
await t('win32: other package families, architectures and non-package names are ignored', () => {
  const e = winTree(['26.1.0.0']); e[`${WROOT}\\Other.App_99.0.0.0_x64__${PUB}`] = 'dir'; e[`${WROOT}\\Vendor.Codex_99.0.0.0_arm64__${PUB}`] = 'dir'; e[`${WROOT}\\junk`] = 'dir'; e[`${WROOT}\\Vendor.Codex_98.0.0.0_x64__${PUB}`] = 'dir';   // the newest has no CLI file
  const r = resolveDesktopCli(`${pkg('25.0.0.0')}\\${TAIL}`, W(memFs('win32', e))); assert.equal(r.path, `${pkg('26.1.0.0')}\\${TAIL}`);
});
await t('win32: a non-file or a symlink at the CLI path is refused; a symlinked package directory is refused', () => {
  const e = winTree(['26.1.0.0', '26.2.0.0', '26.3.0.0']);
  e[`${pkg('26.3.0.0')}\\${TAIL}`] = 'dir';                                     // not a file
  e[`${pkg('26.2.0.0')}\\${TAIL}`] = { link: 'C:\\elsewhere\\codex.exe' }; e['C:\\elsewhere'] = 'dir'; e['C:\\elsewhere\\codex.exe'] = 'file';   // symlink escape
  const r = resolveDesktopCli(`${pkg('25.0.0.0')}\\${TAIL}`, W(memFs('win32', e))); assert.equal(r.path, `${pkg('26.1.0.0')}\\${TAIL}`, 'falls through to the newest TRUSTED one');
  const e2 = winTree(['26.1.0.0']); e2[pkg('26.9.0.0')] = { link: 'C:\\evil' }; e2['C:\\evil'] = 'dir'; e2['C:\\evil\\app'] = 'dir'; e2['C:\\evil\\app\\resources'] = 'dir'; e2['C:\\evil\\app\\resources\\codex.exe'] = 'file';
  assert.equal(resolveDesktopCli(`${pkg('25.0.0.0')}\\${TAIL}`, W(memFs('win32', e2))).path, `${pkg('26.1.0.0')}\\${TAIL}`, 'symlinked package dir ignored');
});
await t('win32: nothing installed -> desktop_cli_missing; the probe count is bounded', () => {
  const r = resolveDesktopCli(`${pkg('25.0.0.0')}\\${TAIL}`, W(memFs('win32', { [WROOT]: 'dir' }))); assert.equal(r.path, null); assert.equal(r.cause, CAUSE.MISSING); assert.match(describeResolution(r), /desktop_cli_missing/);
  const e = { [WROOT]: 'dir' }; for (let i = 1; i <= 50; i++) e[pkg(`26.${i}.0.0`)] = 'dir';   // none has a CLI: only MAX_TRIES packages are probed
  let lstats = 0; const base = memFs('win32', e); const fs = { ...base, lstatSync: (p) => { lstats++; return base.lstatSync(p); } };
  assert.equal(resolveDesktopCli(`${pkg('25.0.0.0')}\\${TAIL}`, W(fs)).cause, CAUSE.MISSING); assert.ok(lstats <= MAX_TRIES * 4 + 5, `bounded (${lstats})`);
});
await t('win32: a hint outside any versioned package falls back to the default package root, still only trusted files', () => {
  const d = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0.0.0_x64__0123456789abc';
  const e = { 'C:\\Program Files\\WindowsApps': 'dir', [d]: 'dir', [`${d}\\app`]: 'dir', [`${d}\\app\\resources`]: 'dir', [`${d}\\app\\resources\\codex.exe`]: 'file' };
  const r = resolveDesktopCli('C:\\tools\\gone\\codex.exe', { platform: 'win32', env: { ProgramFiles: 'C:\\Program Files' }, fs: memFs('win32', e) }); assert.equal(r.path, `${d}\\app\\resources\\codex.exe`);
});
await t('darwin: the bundle location is used when the hint is gone; a symlinked file is refused', () => {
  const b = '/Applications/Codex.app/Contents/Resources/codex'; const dirs = { '/Applications': 'dir', '/Applications/Codex.app': 'dir', '/Applications/Codex.app/Contents': 'dir', '/Applications/Codex.app/Contents/Resources': 'dir' };
  assert.equal(resolveDesktopCli('/old/codex', { platform: 'darwin', env: { PATH: '' }, fs: memFs('darwin', { ...dirs, [b]: 'file' }), home: '' }).path, b);
  const link = memFs('darwin', { ...dirs, [b]: { link: '/tmp/x' }, '/tmp': 'dir', '/tmp/x': 'file' });
  assert.equal(resolveDesktopCli('/old/codex', { platform: 'darwin', env: { PATH: '' }, fs: link, home: '' }).cause, CAUSE.MISSING);
});
await t('posix PATH: only absolute entries and a regular executable; an empty or relative PATH entry (the cwd) is never searched', () => {
  const bin = join(TMP, 'pbin'); mkdirSync(bin); const f = join(bin, 'codex'); writeFileSync(f, '#!/bin/sh\n'); chmodSync(f, 0o755);
  const r = resolveDesktopCli(join(TMP, 'gone', 'codex'), { platform: 'linux', env: { PATH: bin }, home: '' }); assert.equal(r.path, f); assert.equal(r.cause, CAUSE.HINT_STALE);
  const cwdBin = join(TMP, 'cwdbin'); mkdirSync(cwdBin); const g = join(cwdBin, 'codex'); writeFileSync(g, '#!/bin/sh\n'); chmodSync(g, 0o755); const old = process.cwd(); process.chdir(cwdBin);
  try { assert.equal(resolveDesktopCli(join(TMP, 'gone', 'codex'), { platform: 'linux', env: { PATH: ':.:relative/dir:' }, home: '' }).cause, CAUSE.MISSING); } finally { process.chdir(old); }
  const ww = join(TMP, 'wbin'); mkdirSync(ww); const w = join(ww, 'codex'); writeFileSync(w, 'x'); chmodSync(w, 0o777);
  assert.equal(resolveDesktopCli(join(TMP, 'gone', 'codex'), { platform: 'linux', env: { PATH: ww }, home: '' }).cause, CAUSE.MISSING, 'world-writable refused');
});

// ---- adapter / harness / doctor ----
const mkCli = (dir, version) => { mkdirSync(dir, { recursive: true }); const f = join(dir, 'codex'); writeFileSync(f, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli ${version}"; exit 0; fi\nif [ "$1" = "queue" ] && [ "$2" = "--help" ]; then echo "--thread --message"; exit 0; fi\nif [ "$1" = "queue" ]; then echo '{"queuedSubmission":{"id":"q1"}}'; exit 0; fi\nexit 64\n`); chmodSync(f, 0o755); return f; };
let seq = 0;
const mkCfg = (hint, extra = {}) => { const stateDir = join(TMP, `st${++seq}`); mkdirSync(stateDir, { recursive: true }); return { transport: 'bundled-cli', observe: 'receipt', codexBin: hint, stateDir, bindings: { [SELF]: THREAD }, acceptedVersions: ['0.179.0'], ...extra }; };
const via = (dir) => ({ platform: 'linux', env: { PATH: dir }, home: '' });

await t('the config file is byte-identical after discovery and a submit through the discovered CLI; the stale hint is never rewritten', async () => {
  const bin = mkCli(join(TMP, 'a-path'), '0.179.0'); const cfgFile = join(TMP, 'wake.json'); const cfg = mkCfg(join(TMP, 'a-gone', 'codex'));
  writeFileSync(cfgFile, JSON.stringify({ codexDesktop: cfg })); const before = readFileSync(cfgFile);
  const ad = new CodexDesktopAdapter(cfg, { discover: via(join(TMP, 'a-path')) });
  assert.equal(ad.cliPath(), bin); const r = await ad.submit({ identity: SELF, delivery_ref: hex('m1'), prompt_ref: 'p' }); assert.equal(r.accepted, true, JSON.stringify(r));
  assert.equal(ad.cfg.codexBin, cfg.codexBin, 'the in-memory config keeps the hint'); assert.ok(readFileSync(cfgFile).equals(before), 'config bytes unchanged');
});
await t('harness.ready(): stale hint + discovery works (ok, cli discovered); no CLI anywhere -> desktop_cli_missing', () => {
  mkCli(join(TMP, 'b-path'), '0.179.0'); const cfg = mkCfg(join(TMP, 'b-gone', 'codex'));
  const h = new DesktopHarness(cfg, { project: TMP, selfHex: SELF }); h.adapter.discoverCtx = via(join(TMP, 'b-path'));
  const r = h.ready(); assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.cli.source, 'discovered'); assert.equal(r.cli.cause, CAUSE.HINT_STALE);
  const h2 = new DesktopHarness(mkCfg(join(TMP, 'b-gone', 'codex')), { project: TMP, selfHex: SELF }); h2.adapter.discoverCtx = via('');
  const r2 = h2.ready(); assert.equal(r2.ok, false); assert.equal(r2.cause, CAUSE.MISSING); assert.match(r2.reason, /desktop_cli_missing/);
});
await t('version not in acceptedVersions: explicit desktop_cli_version_not_accepted (runTurn stays queued, ready names it), nothing sent, config not widened', async () => {
  mkCli(join(TMP, 'c-path'), '0.179.0'); const cfg = mkCfg(join(TMP, 'c-gone', 'codex'), { acceptedVersions: ['0.178.0-alpha.5'] });
  const h = new DesktopHarness(cfg, { project: TMP, selfHex: SELF }); h.adapter.discoverCtx = via(join(TMP, 'c-path'));
  const r = await h.runTurn({ msgId: hex('c1'), prompt: 'p' });
  assert.equal(r.status, 'busy', 'stays queued, no attempt consumed'); assert.match(r.error, /desktop_cli_version_not_accepted/); assert.match(r.error, /0\.179\.0/); assert.match(r.error, /0\.178\.0-alpha\.5/);
  const rd = h.ready(); assert.equal(rd.ok, false); assert.equal(rd.cause, CAUSE.VERSION_NOT_ACCEPTED); assert.deepEqual(cfg.acceptedVersions, ['0.178.0-alpha.5'], 'never auto-widened');
});
await t('desktopDoctor: missing / hint_stale (note) / version_not_accepted / capability_incompatible are distinct causes; healthy is clean', () => {
  const inject = (run, dir) => ({ run, discover: via(dir) });
  const okRun = (v) => (bin, a) => (a[0] === '--version' ? { code: 0, out: `codex-cli ${v}` } : { code: 0, out: '--thread --message' });
  let d = desktopDoctor(mkCfg(join(TMP, 'd-gone', 'codex')), {}, 'linux', inject(okRun('0.179.0'), '')); assert.deepEqual(d.degraded.map((x) => x.code), [CAUSE.MISSING]);
  const bin = mkCli(join(TMP, 'd-path'), '0.179.0');
  d = desktopDoctor(mkCfg(join(TMP, 'd-gone', 'codex')), {}, 'linux', inject(okRun('0.179.0'), join(TMP, 'd-path'))); assert.deepEqual(d.degraded, []); assert.ok(d.notes.some((x) => x.code === CAUSE.HINT_STALE), 'advice only: not degraded');
  d = desktopDoctor(mkCfg(bin, { acceptedVersions: ['0.178.0-alpha.5'] }), {}, 'linux', inject(okRun('0.179.0'), '')); const vn = d.degraded.find((x) => x.code === CAUSE.VERSION_NOT_ACCEPTED); assert.ok(vn); assert.equal(vn.detail.detected, '0.179.0'); assert.deepEqual(vn.detail.accepted, ['0.178.0-alpha.5']);
  d = desktopDoctor(mkCfg(bin), {}, 'linux', inject((b, a) => (a[0] === '--version' ? { code: 0, out: 'codex-cli 0.179.0' } : { code: 2, out: 'unknown command' }), '')); assert.ok(d.degraded.some((x) => x.code === CAUSE.INCOMPATIBLE));
  d = desktopDoctor(mkCfg(bin), {}, 'linux', inject(okRun('0.179.0'), '')); assert.deepEqual(d.degraded, [], 'healthy');
});
await t('a valid configured hint is used as is (no discovery); a symlink to a regular file is the operator\'s choice', () => {
  const bin = mkCli(join(TMP, 'e-real'), '0.179.0'); const ln = join(TMP, 'e-link'); symlinkSync(bin, ln);
  assert.equal(resolveDesktopCli(ln, { platform: 'linux', env: { PATH: '' } }).source, 'hint');
});

console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
