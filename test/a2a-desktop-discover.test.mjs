// a2a-desktop-discover.test.mjs — Codex Desktop CLI discovery (lib/a2a-desktop-discover.mjs) and its explicit causes. Hermetic: an in-memory filesystem for the
// Windows / macOS layouts (injected platform + fs + uid, so they run anywhere), a real temp tree + fake `codex` script for the posix and adapter paths.
// Every guard has a test that FAILS when that guard is removed (mutation-sensitive; each test names its guard).
//   node test/a2a-desktop-discover.test.mjs
import { mkdirSync, writeFileSync, readFileSync, rmSync, mkdtempSync, chmodSync, realpathSync, symlinkSync, utimesSync, statSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import * as nodePath from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { spawn as nodeSpawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import * as realFs from 'node:fs';
import assert from 'node:assert/strict';
import { resolveDesktopCli, verifyIdentity, idKey, describeResolution, CAUSE, MAX_TRIES, MAX_ENTRIES, RAW_CAP } from '../lib/a2a-desktop-discover.mjs';
import { CodexDesktopAdapter, versionDecision, parseCodexVersion, queueHelpOk, judgeCli } from '../lib/a2a-adapters/codex-desktop.mjs';
import { DesktopHarness, desktopDoctor } from '../lib/a2a-desktop-harness.mjs';

const LIN = { platform: 'linux', env: {} };
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-ddisc-')));
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
let failed = 0; let passed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n   ${String(e && e.stack || e).slice(0, 700)}`); } }
const hex = (s) => createHash('sha256').update(String(s)).digest('hex');
const SELF = hex('self'); const THREAD = '019c0000-0000-7000-8000-0000000000d1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- in-memory fs over win32 / posix path rules (case-insensitive on win32). value: 'file' | 'dir' | { link } | { t, mode?, uid?, gid? } ----
const F = (mode = 0o755, uid = 0, gid = 0) => ({ t: 'file', mode, uid, gid }); const D = (mode = 0o755, uid = 0, gid = 0) => ({ t: 'dir', mode, uid, gid });
function memFs(platform, entries, { deny = [], ci = false } = {}) {
  const P = platform === 'win32' ? nodePath.win32 : nodePath.posix; const key = (p) => (platform === 'win32' || ci ? P.normalize(p).toLowerCase() : P.normalize(p));
  const m = new Map(Object.entries(entries).map(([k, v]) => [key(k), { p: P.normalize(k), v }]));
  const err = (c) => Object.assign(new Error(c), { code: c });
  const raw = (p) => m.get(key(p));
  const lk = (v) => (typeof v === 'object' ? v.link : undefined);   // (a string has String.prototype.link)
  const kind = (v) => (typeof v === 'string' ? v : v.link ? 'link' : v.t);
  let ino = 0; const inos = new Map();
  const mkSt = (v, p) => { const k = kind(v); if (!inos.has(p)) inos.set(p, ++ino); return { isFile: () => k === 'file', isDirectory: () => k === 'dir', isSymbolicLink: () => k === 'link', mode: (typeof v === 'object' && v.mode) || 0o755, uid: (typeof v === 'object' && v.uid) || 0, gid: (typeof v === 'object' && v.gid) || 0, dev: 1, ino: inos.get(p), size: 1, mtimeMs: 1 }; };
  const resolve = (p, depth = 0) => {   // every symlink on the way (parents too)
    if (depth > 20) throw err('ELOOP');
    const n = P.normalize(p); const root = P.parse(n).root; const segs = n.slice(root.length).split(P.sep).filter(Boolean); let cur = root;
    for (const [i, s] of segs.entries()) { cur = P.join(cur, s); const e = raw(cur); if (!e) { const kk = key(cur); const impl = [...m.keys()].some((x) => x.startsWith(kk.endsWith(P.sep) ? kk : kk + P.sep)); if (i === segs.length - 1 && !impl) throw err('ENOENT'); continue; } if (lk(e.v)) cur = resolve(P.isAbsolute(lk(e.v)) ? lk(e.v) : P.join(P.dirname(cur), lk(e.v)), depth + 1); }
    return cur;
  };
  return {
    lstatSync: (p) => { const e = raw(p); if (!e) { // an implicit ancestor directory
      const k = key(p); const pre = k.endsWith(P.sep) ? k : k + P.sep; for (const x of m.keys()) if (x.startsWith(pre)) return mkSt(D(), k); throw err('ENOENT'); } return mkSt(e.v, key(p)); },
    statSync: (p) => { const r = resolve(p); const e = raw(r); if (!e) throw err('ENOENT'); return mkSt(e.v, key(r)); },
    realpathSync: (p) => resolve(p),
    set: (p, v) => { m.set(key(p), { p: P.normalize(p), v }); },
    readdirSync: (d) => { if (deny.some((x) => key(x) === key(d))) throw err('EPERM'); if (!raw(d) && ![...m.keys()].some((x) => x.startsWith(key(d)))) throw err('ENOENT'); const dk = key(d); const out = []; for (const { p } of m.values()) if (key(P.dirname(p)) === dk && key(p) !== dk) out.push(P.basename(p)); return out; },
  };
}
const WROOT = 'C:\\Program Files\\WindowsApps'; const PUB = '0123456789abc';
const pkg = (v, arch = 'x64', name = 'Vendor.Codex', pub = PUB) => `${WROOT}\\${name}_${v}_${arch}__${pub}`;
const TAIL = 'app\\resources\\codex.exe';
const addPkg = (e, dir) => { e[dir] = 'dir'; e[`${dir}\\app`] = 'dir'; e[`${dir}\\app\\resources`] = 'dir'; e[`${dir}\\${TAIL}`] = 'file'; return e; };
const winTree = (versions) => { const e = { [WROOT]: 'dir' }; for (const v of versions) addPkg(e, pkg(v)); return e; };
const W = (fs, extra = {}) => ({ platform: 'win32', env: {}, fs, ...extra });
const HINT = `${pkg('25.0.0.0')}\\${TAIL}`; const GOOD = `${pkg('26.1.0.0')}\\${TAIL}`;

class LinAdapter extends CodexDesktopAdapter { constructor(cfg, ctx = {}) { super(cfg, { discover: LIN, ...ctx }); } }
class LinHarness extends DesktopHarness { constructor(cfg, ctx = {}) { super(cfg, ctx); this.adapter.discoverCtx = LIN; } }

console.log('codex-desktop CLI discovery');

await t('win32: a valid hint wins and nothing is discovered', () => {
  const r = resolveDesktopCli(`${pkg('26.1.0.0')}\\${TAIL}`, W(memFs('win32', winTree(['26.1.0.0', '26.2.0.0'])))); assert.equal(r.path, `${pkg('26.1.0.0')}\\${TAIL}`); assert.equal(r.source, 'hint'); assert.equal(r.cause, null);
});
await t('win32: hint gone after an upgrade -> the NEWEST installed package (numeric version order), cause hint_stale', () => {
  const r = resolveDesktopCli(HINT, W(memFs('win32', winTree(['26.2.0.0', '26.10.0.0', '26.9.0.0']))));
  assert.equal(r.path, `${pkg('26.10.0.0')}\\${TAIL}`, '26.10 > 26.9 numerically'); assert.equal(r.source, 'discovered'); assert.equal(r.cause, CAUSE.HINT_STALE); assert.match(describeResolution(r), /desktop_cli_hint_stale/);
});
await t('GUARD package-family filter: a newer package with another name / arch / publisher (each complete with a CLI) is ignored', () => {
  const e = winTree(['26.1.0.0']); addPkg(e, pkg('99.0.0.0', 'x64', 'Other.App')); addPkg(e, pkg('98.0.0.0', 'arm64')); addPkg(e, pkg('97.0.0.0', 'x64', 'Vendor.Codex', 'zzzzzzzzzzzzz'));
  assert.equal(resolveDesktopCli(HINT, W(memFs('win32', e))).path, GOOD);
});
await t('GUARD version-part cap: a package whose version part has more than 5 digits is not a package name', () => {
  const e = winTree(['26.1.0.0']); addPkg(e, pkg('123456.0.0.0')); assert.equal(resolveDesktopCli(HINT, W(memFs('win32', e))).path, GOOD);
});
await t('GUARD isDir (symlinked package directory refused): the HIGHEST version is a symlink whose target looks perfect', () => {
  const e = winTree(['26.1.0.0']); const evil = 'C:\\evil';
  e[pkg('99.0.0.0')] = { link: evil }; addPkg(e, evil);   // evil\app\resources\codex.exe exists really
  for (const x of ['app', 'app\\resources', TAIL]) e[`${pkg('99.0.0.0')}\\${x}`] = x === TAIL ? 'file' : 'dir';   // and the literal path under the link name resolves too
  assert.equal(resolveDesktopCli(HINT, W(memFs('win32', e))).path, GOOD);
});
await t('GUARD insideRoot: a file whose real path leaves the package directory (symlinked app dir) is refused', () => {
  const e = winTree(['26.1.0.0']); const d = pkg('99.0.0.0'); e[d] = 'dir'; e[`${d}\\app`] = { link: 'C:\\elsewhere' }; e[`${d}\\${TAIL}`] = 'file';
  e['C:\\elsewhere'] = 'dir'; e['C:\\elsewhere\\resources'] = 'dir'; e['C:\\elsewhere\\resources\\codex.exe'] = 'file';
  assert.equal(resolveDesktopCli(HINT, W(memFs('win32', e))).path, GOOD);
});
await t('win32: a directory at the CLI path is not a file', () => {
  const e = winTree(['26.1.0.0', '26.3.0.0']); e[`${pkg('26.3.0.0')}\\${TAIL}`] = 'dir'; assert.equal(resolveDesktopCli(HINT, W(memFs('win32', e))).path, GOOD);
});
await t('GUARD 512-entry bound is applied AFTER the family filter: 600 unrelated entries listed first do not hide the package', () => {
  assert.ok(MAX_ENTRIES < 600); const e = { [WROOT]: 'dir' }; for (let i = 0; i < 600; i++) e[`${WROOT}\\unrelated-${i}`] = 'dir';
  addPkg(e, pkg('26.1.0.0')); assert.equal(resolveDesktopCli(HINT, W(memFs('win32', e))).path, GOOD);
});
await t('bounded: only MAX_TRIES versions are probed; nothing installed -> desktop_cli_missing', () => {
  assert.equal(resolveDesktopCli(HINT, W(memFs('win32', { [WROOT]: 'dir' }))).cause, CAUSE.MISSING);
  const e = { [WROOT]: 'dir' }; for (let i = 1; i <= 50; i++) e[pkg(`26.${i}.0.0`)] = 'dir';
  let lstats = 0; const base = memFs('win32', e); const fs = { ...base, lstatSync: (p) => { lstats++; return base.lstatSync(p); } };
  assert.equal(resolveDesktopCli(HINT, W(fs)).cause, CAUSE.MISSING); assert.ok(lstats <= MAX_TRIES * 4 + 5, `bounded (${lstats})`);
});
await t('win32: the packages directory cannot be listed (EPERM) -> desktop_cli_discovery_unavailable, NOT missing', () => {
  const r = resolveDesktopCli(HINT, W(memFs('win32', winTree(['26.1.0.0']), { deny: [WROOT] }))); assert.equal(r.cause, CAUSE.UNAVAILABLE); assert.equal(r.path, null);
  assert.match(describeResolution(r), /desktop_cli_discovery_unavailable.*codexDesktop\.codexBin/);
});
await t('GUARD no guessed family: an unparseable stale hint discovers nothing (a newer ARM64 / other-publisher package is never picked); hint and discovered Windows paths return the REAL path', () => {
  const e = winTree(['26.1.0.0']); addPkg(e, pkg('99.0.0.0', 'arm64')); addPkg(e, pkg('98.0.0.0', 'x64', 'Vendor.Codex', 'zzzzzzzzzzzzz'));
  assert.equal(resolveDesktopCli('C:\\tools\\gone\\codex.exe', W(memFs('win32', e))).cause, CAUSE.MISSING);
  const e2 = winTree(['26.1.0.0']); e2[`${pkg('26.1.0.0')}\\app`] = { link: 'C:\\real\\app' }; e2['C:\\real\\app'] = 'dir'; e2['C:\\real\\app\\resources'] = 'dir'; e2['C:\\real\\app\\resources\\codex.exe'] = 'file';
  assert.equal(resolveDesktopCli(`${pkg('26.1.0.0')}\\${TAIL}`, W(memFs('win32', e2))).cause, CAUSE.MISSING, 'a configured package path resolving OUTSIDE its package is refused');
  const e3 = winTree(['26.1.0.0']); const r3 = resolveDesktopCli(HINT, W(memFs('win32', e3))); assert.equal(r3.path, GOOD, 'the verified real path is returned');
});

const MAC = '/Applications/Codex.app/Contents/Resources/codex';
const macTree = (over = {}) => ({ '/': D(), '/Applications': D(0o775, 0, 80), '/Applications/Codex.app': D(), '/Applications/Codex.app/Contents': D(), '/Applications/Codex.app/Contents/Resources': D(), [MAC]: F(), ...over });
const MO = (fs) => ({ platform: 'darwin', env: { PATH: '' }, fs, home: '', uid: 501 });
await t('darwin: the app bundle is used when the hint is gone (root:admin /Applications 0775 is the one tolerated group-writable dir)', () => {
  const r = resolveDesktopCli('/old/codex', MO(memFs('darwin', macTree()))); assert.equal(r.path, MAC); assert.equal(r.cause, CAUSE.HINT_STALE);
});
await t('GUARD file group/other-writable refused (posix)', () => {
  for (const mode of [0o775, 0o757, 0o777]) assert.equal(resolveDesktopCli('/old/codex', MO(memFs('darwin', macTree({ [MAC]: F(mode) })))).cause, CAUSE.MISSING, mode.toString(8));
});
await t('GUARD owner check: a file or a directory owned by another user is refused; the current uid and root are accepted', () => {
  assert.equal(resolveDesktopCli('/old/codex', MO(memFs('darwin', macTree({ [MAC]: F(0o755, 1234) })))).cause, CAUSE.MISSING, 'file owner');
  assert.equal(resolveDesktopCli('/old/codex', MO(memFs('darwin', macTree({ '/Applications/Codex.app/Contents': D(0o755, 1234) })))).cause, CAUSE.MISSING, 'dir owner');
  assert.equal(resolveDesktopCli('/old/codex', MO(memFs('darwin', macTree({ [MAC]: F(0o755, 501) })))).path, MAC, 'current uid');
});
await t('GUARD directory chain: a group/other-writable directory ANYWHERE from the root to the file refuses it (parent, grandparent, root)', () => {
  for (const d of ['/Applications/Codex.app/Contents/Resources', '/Applications/Codex.app', '/Applications', '/']) {
    const over = { [d]: D(0o777) }; assert.equal(resolveDesktopCli('/old/codex', MO(memFs('darwin', macTree(over)))).cause, CAUSE.MISSING, d);
    const over2 = { [d]: D(0o775) }; assert.equal(resolveDesktopCli('/old/codex', MO(memFs('darwin', macTree(over2)))).cause, CAUSE.MISSING, `${d} g+w (not the admin exception)`);
  }
  assert.equal(resolveDesktopCli('/old/codex', MO(memFs('darwin', macTree({ '/': D(0o1777) })))).path, MAC, 'a sticky root-owned directory is fine');
});
await t('darwin: a symlinked bundle file is resolved to its REAL path and that is verified (a link into a writable place is refused)', () => {
  const link = macTree({ [MAC]: { link: '/tmp/x' }, '/tmp': D(0o1777), '/tmp/x': F(0o777) }); assert.equal(resolveDesktopCli('/old/codex', MO(memFs('darwin', link))).cause, CAUSE.MISSING);
  const okLink = macTree({ [MAC]: { link: '/opt/real' }, '/opt': D(), '/opt/real': F() }); assert.equal(resolveDesktopCli('/old/codex', MO(memFs('darwin', okLink))).path, '/opt/real', 'the REAL path is returned');
});
await t('GUARD no PATH search on any platform: a valid executable on PATH is not found (linux and darwin)', () => {
  const bin = join(TMP, 'pbin'); mkdirSync(bin); const f = join(bin, 'codex'); writeFileSync(f, '#!/bin/sh\n'); chmodSync(f, 0o755);
  for (const platform of ['linux', 'darwin']) { const r = resolveDesktopCli(join(TMP, 'gone', 'codex'), { platform, env: { PATH: bin }, home: '', fs: memFs(platform, {}) }); assert.equal(r.cause, CAUSE.MISSING, platform); assert.equal(r.path, null); }
});
await t('posix hint: a real symlink hint resolves to its real path; a writable file or a group-writable directory in the chain is refused', () => {
  const real = join(TMP, 'h-real'); mkdirSync(real); chmodSync(real, 0o755); const bin = join(real, 'codex'); writeFileSync(bin, '#!/bin/sh\n'); chmodSync(bin, 0o755);
  const ln = join(TMP, 'h-link'); symlinkSync(bin, ln); const r = resolveDesktopCli(ln, { platform: 'linux', env: {} }); assert.equal(r.path, bin); assert.equal(r.source, 'hint');
  chmodSync(bin, 0o777); assert.equal(resolveDesktopCli(bin, { platform: 'linux', env: {} }).cause, CAUSE.MISSING, 'file 0777'); chmodSync(bin, 0o755);
  chmodSync(real, 0o775); assert.equal(resolveDesktopCli(bin, { platform: 'linux', env: {} }).cause, CAUSE.MISSING, 'dir 0775'); chmodSync(real, 0o755);
  assert.equal(resolveDesktopCli(bin, { platform: 'linux', env: {} }).path, bin, 'restored: accepted');
});

// ---- adapter / harness / doctor (real files) ----
let seq = 0;
const mkCli = (dir, version) => { mkdirSync(dir, { recursive: true }); chmodSync(dir, 0o755);   // (a 0002 umask would make it group-writable: refused)
  const f = join(dir, 'codex'); writeCli(f, version); return f; };
const writeCli = (f, version) => { writeFileSync(f, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli ${version}"; exit 0; fi\nif [ "$1" = "queue" ] && [ "$2" = "--help" ]; then echo "  --thread <T>"; echo "  --message <M>"; exit 0; fi\nif [ "$1" = "queue" ]; then echo '{"queuedSubmission":{"id":"q1"}}'; exit 0; fi\nexit 64\n`); chmodSync(f, 0o755); };
const mkCfg = (hint, extra = {}) => { const stateDir = join(TMP, `st${++seq}`); mkdirSync(stateDir, { recursive: true }); return { transport: 'bundled-cli', observe: 'receipt', codexBin: hint, stateDir, bindings: { [SELF]: THREAD }, acceptedVersions: ['0.179.0'], ...extra }; };
const sub = (ad, n) => ad.submit({ identity: SELF, delivery_ref: hex(`m${n}`), prompt_ref: 'p' });

await t('the config file is byte-identical after discovery-driven use; the hint is never rewritten', async () => {
  const bin = mkCli(join(TMP, 'a-path'), '0.179.0'); const cfgFile = join(TMP, 'wake.json'); const cfg = mkCfg(join(TMP, 'a-gone', 'codex'));
  writeFileSync(cfgFile, JSON.stringify({ codexDesktop: cfg })); const before = readFileSync(cfgFile);
  const ad = new LinAdapter({ ...cfg, codexBin: join(TMP, 'a-path', 'codex-old') }, { discover: { platform: 'linux', env: {} } }); assert.equal(ad.resolveCli().cause, CAUSE.MISSING, 'linux: no discovery location, hint gone');
  const ad2 = new LinAdapter({ ...cfg, codexBin: bin }, {}); const r = await sub(ad2, 1); assert.equal(r.accepted, true, JSON.stringify(r));
  assert.ok(readFileSync(cfgFile).equals(before));
});
await t('GUARD spawn-uses-real-path: a symlink hint is spawned as its verified REAL path', async () => {
  const bin = mkCli(join(TMP, 'r-real'), '0.179.0'); const ln = join(TMP, 'r-link'); symlinkSync(bin, ln); const seen = [];
  const ad = new LinAdapter(mkCfg(ln), { spawn: (cmd) => { seen.push(cmd); throw Object.assign(new Error('x'), { code: 'EFAKE' }); } });
  await ad.runCli(['--version']); assert.deepEqual(seen, [bin]);
});
await t('GUARD re-verify before spawn: the file is replaced (and made writable) after resolution -> nothing is spawned', async () => {
  const bin = mkCli(join(TMP, 'v-dir'), '0.179.0'); const seen = []; const ad = new LinAdapter(mkCfg(bin), { spawn: (cmd) => { seen.push(cmd); throw new Error('x'); } });
  assert.equal(ad.resolveCli().path, bin); await sleep(15); writeFileSync(bin, '#!/bin/sh\nexit 0\n# swapped\n'); chmodSync(bin, 0o777);
  const r = await ad.runCli(['--version']); assert.equal(r.spawnError, 'desktop_cli_unavailable'); assert.deepEqual(seen, []);
});
await t('GUARD version cache keyed by file identity: an in-place update to a non-accepted build is re-probed and refused', async () => {
  const bin = mkCli(join(TMP, 'k-dir'), '0.179.0'); const ad = new LinAdapter(mkCfg(bin), {});
  assert.equal(await ad.cliVersion(), '0.179.0'); await sleep(15); writeCli(bin, '0.180.0');
  assert.equal(await ad.cliVersion(), '0.180.0', 're-probed after the file changed'); const r = await sub(ad, 1); assert.equal(r.accepted, false); assert.match(r.error, /desktop_cli_version_not_accepted/);
});
await t('GUARD refusal clearing: ready() names the refusal, and clears as soon as the file identity changes to an accepted build (no restart, no wait)', async () => {
  const bin = mkCli(join(TMP, 'c-dir'), '0.180.0'); const h = new LinHarness(mkCfg(bin), { project: TMP, selfHex: SELF });
  const r = await h.runTurn({ msgId: hex('c1'), prompt: 'p' }); assert.equal(r.status, 'busy'); assert.match(r.error, /desktop_cli_version_not_accepted.*0\.180\.0.*0\.179\.0/);
  const rd = (await h.ready()); assert.equal(rd.ok, false); assert.equal(rd.cause, CAUSE.VERSION_NOT_ACCEPTED);
  await sleep(15); writeCli(bin, '0.179.0'); assert.equal((await h.ready()).ok, true, 'cleared on identity change'); assert.deepEqual(h.cfg.acceptedVersions, ['0.179.0']);
  const r2 = await h.runTurn({ msgId: hex('c2'), prompt: 'p' }); assert.equal(r2.status, 'pending', JSON.stringify(r2));
});
await t('harness: hint gone and nothing discoverable -> desktop_cli_missing (ready + runTurn busy, queued); win32 listing denied -> desktop_cli_discovery_unavailable', async () => {
  const h = new LinHarness(mkCfg(join(TMP, 'm-gone', 'codex')), { project: TMP, selfHex: SELF }); h.adapter.discoverCtx = { platform: 'linux', env: {} }; const r = (await h.ready()); assert.equal(r.ok, false); assert.equal(r.cause, CAUSE.MISSING); assert.match(r.reason, /desktop_cli_missing/);
  assert.equal((await h.runTurn({ msgId: hex('m1'), prompt: 'p' })).status, 'busy');
  const h2 = new LinHarness(mkCfg(join(TMP, 'm-gone', 'codex')), { project: TMP, selfHex: SELF });   // (a win32 path cannot pass the posix config validation here: inject the win32 resolution)
  h2.adapter._res = resolveDesktopCli(HINT, W(memFs('win32', winTree(['26.1.0.0']), { deny: [WROOT] }))); h2.adapter._resAt = Date.now() + 60000;
  const r2 = (await h2.ready()); assert.equal(r2.ok, false); assert.equal(r2.cause, CAUSE.UNAVAILABLE); assert.match(r2.reason, /desktop_cli_discovery_unavailable/);
  const t2 = await h2.runTurn({ msgId: hex('m2'), prompt: 'p' }); assert.equal(t2.status, 'busy'); assert.match(t2.error, /desktop_cli_discovery_unavailable/);
});
await t('desktopDoctor: missing / unavailable / hint_stale (note) / version_not_accepted / capability_incompatible are distinct; every run uses the verified real path', () => {
  const okRun = (v, seen = []) => (bin, a) => { seen.push(bin); return a[0] === '--version' ? { code: 0, out: `codex-cli ${v}` } : { code: 0, out: '  --thread <T>\n  --message <M>' }; };
  const ctx = (run, fs, platform = 'linux') => ({ run, discover: { platform, fs, env: {}, home: '', uid: process.getuid?.() } });
  let d = desktopDoctor(mkCfg(join(TMP, 'd-gone', 'codex')), {}, 'linux', ctx(okRun('0.179.0'))); assert.deepEqual(d.degraded.map((x) => x.code), [CAUSE.MISSING]);
  d = desktopDoctor(mkCfg(HINT), {}, 'win32', ctx(okRun('0.179.0'), memFs('win32', winTree(['26.1.0.0']), { deny: [WROOT] }), 'win32')); assert.deepEqual(d.degraded.map((x) => x.code), [CAUSE.UNAVAILABLE]);
  d = desktopDoctor(mkCfg(HINT), {}, 'win32', ctx(okRun('0.179.0'), memFs('win32', winTree(['26.1.0.0'])), 'win32')); assert.deepEqual(d.degraded, []); assert.ok(d.notes.some((x) => x.code === CAUSE.HINT_STALE));
  const real = mkCli(join(TMP, 'd-real'), '0.179.0'); const ln = join(TMP, 'd-link'); symlinkSync(real, ln); const seen = [];
  d = desktopDoctor(mkCfg(ln, { acceptedVersions: ['0.178.0-alpha.5'] }), {}, 'linux', ctx(okRun('0.179.0', seen))); const vn = d.degraded.find((x) => x.code === CAUSE.VERSION_NOT_ACCEPTED); assert.ok(vn); assert.equal(vn.detail.detected, '0.179.0');
  assert.ok(seen.length >= 2 && seen.every((x) => x === real), 'runs the real path, not the symlink');
  d = desktopDoctor(mkCfg(real), {}, 'linux', ctx((b, a) => (a[0] === '--version' ? { code: 0, out: 'codex-cli 0.179.0' } : { code: 2, out: 'unknown command' }))); assert.ok(d.degraded.some((x) => x.code === CAUSE.INCOMPATIBLE));
  d = desktopDoctor(mkCfg(real), {}, 'linux', ctx(okRun('0.179.0'))); assert.deepEqual(d.degraded, [], 'healthy');
});

await t('GUARD configured macOS bundle: a symlinked Codex.app named by the HINT is refused too', () => {
  const t2 = macTree({ '/Applications/Codex.app': { link: '/opt/Codex.app' }, '/opt': D(), '/opt/Codex.app': D(), '/opt/Codex.app/Contents': D(), '/opt/Codex.app/Contents/Resources': D(), '/opt/Codex.app/Contents/Resources/codex': F() });
  assert.equal(resolveDesktopCli(MAC, MO(memFs('darwin', t2))).cause, CAUSE.MISSING);
});
// ---- round 2 (Astra) ----
await t('GUARD publisher case: an UPPERCASE stale x64 hint keeps its family (never falls through to a newer arm64 package)', () => {
  const e = winTree(['26.1.0.0']); addPkg(e, pkg('99.0.0.0', 'arm64'));
  const hint = `${WROOT}\\Vendor.Codex_25.0.0.0_X64__${PUB.toUpperCase()}\\${TAIL}`; assert.equal(resolveDesktopCli(hint, W(memFs('win32', e))).path, GOOD);
});
await t('GUARD strict version form: a 3-part `26.3` directory is not a package and cannot outrank 26.2.0.0', () => {
  const e = winTree(['26.2.0.0']); addPkg(e, `${WROOT}\\Vendor.Codex_26.3_x64__${PUB}`); assert.equal(resolveDesktopCli(HINT, W(memFs('win32', e))).path, `${pkg('26.2.0.0')}\\${TAIL}`);
});
await t('GUARD streamed listing: at most RAW_CAP entries are read from a huge directory', () => {
  const e = { [WROOT]: 'dir' }; for (let i = 0; i < 6000; i++) e[`${WROOT}\\junk-${i}`] = 'dir'; addPkg(e, pkg('26.1.0.0'));
  const base = memFs('win32', e); let reads = 0; const names = base.readdirSync(WROOT);
  const fs = { ...base, opendirSync: () => { let i = 0; return { readSync: () => { if (i >= names.length) return null; reads++; return { name: names[i++] }; }, closeSync() {} }; } };
  resolveDesktopCli(HINT, W(fs)); assert.ok(reads <= RAW_CAP + 1, `read ${reads}`); assert.ok(RAW_CAP < 6000);
});
await t('GUARD macOS bundle directory symlink: /Applications/Codex.app as a symlink to an otherwise perfect bundle is refused', () => {
  const t2 = macTree({ '/Applications/Codex.app': { link: '/opt/Codex.app' }, '/opt': D(), '/opt/Codex.app': D(), '/opt/Codex.app/Contents': D(), '/opt/Codex.app/Contents/Resources': D(), '/opt/Codex.app/Contents/Resources/codex': F() });
  assert.equal(resolveDesktopCli('/old/codex', MO(memFs('darwin', t2))).cause, CAUSE.MISSING);
});
await t('GUARD exact-build matching: a bare core pins that core only; 0.179.0.1 is not 0.179.0; a pre-release is its own pin', () => {
  assert.equal(versionDecision('0.179.0', { acceptedVersions: ['0.179.0'] }).ok, true);
  assert.equal(versionDecision('0.179.0-alpha.1', { acceptedVersions: ['0.179.0'] }).ok, false, 'no pre-release under a bare-core pin');
  assert.equal(versionDecision('0.179.0-alpha.1', { acceptedVersions: ['0.179.0-alpha.1'] }).ok, true);
  assert.equal(parseCodexVersion('Latest 0.179.0\ncodex-cli 0.178.0'), null, 'a stray first line is no version'); assert.equal(parseCodexVersion('Notice codex 0.179.0'), null); assert.equal(parseCodexVersion('codex-cli 0.179.0.1'), null); assert.equal(parseCodexVersion('codex-cli 0.179.0\nUpdate available: 0.180.0'), '0.179.0'); assert.equal(parseCodexVersion('Update available: 0.180.0\ncodex-cli 0.179.0'), null, 'only the first line counts'); assert.equal(parseCodexVersion('codex-cli 0.179.0\n'), '0.179.0'); assert.equal(parseCodexVersion('codex-cli 0.174.0-alpha.17'), '0.174.0-alpha.17');
});
await t('GUARD exact flags: `--thread-id --message-file` is not `--thread --message` (helper, adapter refusal and doctor agree)', async () => {
  assert.equal(queueHelpOk('--thread-id <ID> --message-file <F>'), false); assert.equal(queueHelpOk('--thread-id <ID> --message <M>'), false); assert.equal(queueHelpOk('--thread <T> --message-file <F>'), false); assert.equal(queueHelpOk('  --thread <T>\n  --message <M>\n  --message-file <F>'), true); assert.equal(queueHelpOk('Usage: codex queue --thread <T> --message <M>'), true); assert.equal(queueHelpOk('--thread was removed and --message too; see docs'), false, 'prose is not an option line'); assert.equal(queueHelpOk('  --thread was removed\n  --message was removed'), false, 'a removed flag is no support');
  const f = join(TMP, 'cap-dir'); mkdirSync(f); chmodSync(f, 0o755); const bin = join(f, 'codex');
  writeFileSync(bin, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.179.0"; exit 0; fi\nif [ "$2" = "--help" ]; then echo "--thread-id --message-file"; exit 0; fi\nexit 0\n'); chmodSync(bin, 0o755);
  const ad = new LinAdapter(mkCfg(bin), {}); const r = await sub(ad, 1); assert.equal(r.accepted, false); assert.match(r.error, /desktop_cli_capability_incompatible/);
  const d = desktopDoctor(mkCfg(bin), {}, 'linux', { run: (b, a) => (a[0] === '--version' ? { code: 0, out: 'codex-cli 0.179.0' } : { code: 0, out: '--thread-id --message-file' }), discover: { platform: 'linux', env: {}, home: '' } });
  assert.ok(d.degraded.some((x) => x.code === CAUSE.INCOMPATIBLE));
});
await t('GUARD same-file binding: the file is swapped between the capability check and the queue call -> nothing is queued', async () => {
  const bin = mkCli(join(TMP, 'sw-dir'), '0.179.0'); const seen = [];
  const ad = new LinAdapter(mkCfg(bin), { spawn: (cmd, args, o) => { seen.push(args); return nodeSpawn(cmd, args, o); } }); const real = ad.cliProbe.bind(ad);
  ad.cliProbe = async (cli) => { const ok = await real(cli); await sleep(15); writeCli(bin, '0.179.0'); writeFileSync(bin, `${readFileSync(bin, 'utf-8')}# swapped\n`); chmodSync(bin, 0o755); return ok; };
  const r = await sub(ad, 1); assert.equal(r.accepted, false); assert.equal(r.cliCause, 'desktop_cli_changed'); assert.ok(!seen.some((a) => a[0] === 'queue' && a[1] === '--thread'), 'no queue call');
});
await t('upgrade transitions: an in-place update to an unlisted build is refused on the next submit; rolling back to the accepted build clears it (ready + submit)', async () => {
  const bin = mkCli(join(TMP, 'up-dir'), '0.179.0'); const h = new LinHarness(mkCfg(bin), { project: TMP, selfHex: SELF });
  assert.equal(await h.adapter.cliVersion(), '0.179.0');
  await sleep(15); writeCli(bin, '0.180.0'); const r = await h.runTurn({ msgId: hex('u2'), prompt: 'p' }); assert.equal(r.status, 'busy'); assert.match(r.error, /0\.180\.0/); assert.equal((await h.ready()).ok, false);
  await sleep(15); writeCli(bin, '0.179.0'); assert.equal((await h.ready()).ok, true, 'cleared by the identity change'); assert.equal((await h.runTurn({ msgId: hex('u3'), prompt: 'p' })).status, 'pending', 'submit works again on the accepted build');
});

await t('GUARD version approval cannot cross identities: the file changes to an UNLISTED build right after the version check -> nothing is queued', async () => {
  const bin = mkCli(join(TMP, 'xv-dir'), '0.179.0'); const seen = []; const ad = new LinAdapter(mkCfg(bin), { spawn: (cmd, args, o) => { seen.push(args); return nodeSpawn(cmd, args, o); } });
  const real = ad.cliProbe.bind(ad); ad.cliProbe = async (cli) => { const v = await real(cli); await sleep(15); writeCli(bin, '0.180.0'); return v; };   // approved 0.179.0, then upgraded in place
  const r = await sub(ad, 1); assert.equal(r.accepted, false); assert.ok(!seen.some((a) => a[0] === 'queue' && a[1] === '--thread'), 'no queue call for the new file');
});
await t('GUARD identity includes mode: the file becomes group-writable (0775) between the capability check and the queue call -> nothing is queued', async () => {
  const bin = mkCli(join(TMP, 'xm-dir'), '0.179.0'); const seen = []; const ad = new LinAdapter(mkCfg(bin), { spawn: (cmd, args, o) => { seen.push(args); return nodeSpawn(cmd, args, o); } });
  const real = ad.cliProbe.bind(ad); ad.cliProbe = async (cli) => { const ok = await real(cli); chmodSync(bin, 0o775); return ok; };
  const r = await sub(ad, 1); assert.equal(r.accepted, false); assert.ok(r.cliCause); assert.ok(!seen.some((a) => a[0] === 'queue' && a[1] === '--thread'));
});
await t('readiness == diagnostics: a permanent version refusal never reports ready again (no 20 s expiry); stderr-only version output is no version', async () => {
  const bin = mkCli(join(TMP, 'rd-dir'), '0.180.0'); const h = new LinHarness(mkCfg(bin), { project: TMP, selfHex: SELF });
  assert.equal((await h.runTurn({ msgId: hex('rd1'), prompt: 'p' })).status, 'busy'); assert.equal((await h.ready()).ok, false);
  const real = Date.now; Date.now = () => real() + 120000; try { assert.equal((await h.ready()).cause, CAUSE.VERSION_NOT_ACCEPTED, 'still refused after the window'); } finally { Date.now = real; }
  const errBin = join(TMP, 'rd-err'); mkdirSync(errBin); chmodSync(errBin, 0o755); const f = join(errBin, 'codex'); writeFileSync(f, '#!/bin/sh\necho "codex-cli 0.179.0" 1>&2\nexit 0\n'); chmodSync(f, 0o755);
  assert.equal(await new LinAdapter(mkCfg(f), {}).cliVersion(), null);
  const d = desktopDoctor(mkCfg(f), {}, 'linux', { discover: { platform: 'linux', env: {}, home: '' } }); assert.ok(d.degraded.some((x) => x.code === CAUSE.INCOMPATIBLE), 'doctor agrees: stderr-only is not a version');
});
await t('caches are bounded (16 identities)', async () => {
  const bin = mkCli(join(TMP, 'cb-dir'), '0.179.0'); const ad = new LinAdapter(mkCfg(bin), {});
  for (let i = 0; i < 25; i++) { await sleep(3); writeCli(bin, '0.179.0'); writeFileSync(bin, `${readFileSync(bin, 'utf-8')}# ${i}\n`); chmodSync(bin, 0o755); ad._res = null; await ad.cliVersion(); }
  assert.ok(ad._probes.size <= 16, `size ${ad._probes.size}`);
});

await t('GUARD cliVersion is bound to the file it was GIVEN: the file changed after resolution -> null, never the new file\'s (or an old) version', async () => {
  const bin = mkCli(join(TMP, 'cv-dir'), '0.179.0'); const ad = new LinAdapter(mkCfg(bin), {}); const cli0 = ad.verifiedCli(); assert.ok(cli0);
  await sleep(15); writeCli(bin, '0.180.0'); assert.equal(await ad.cliVersion(cli0), null);
});
await t('GUARD real path: a symlinked directory INSIDE the package is followed and the REAL path is returned (win32)', () => {
  const e = winTree(['26.1.0.0']); const d = pkg('26.1.0.0'); e[`${d}\\app`] = { link: `${d}\\app2` }; e[`${d}\\app2`] = 'dir'; e[`${d}\\app2\\resources`] = 'dir'; e[`${d}\\app2\\resources\\codex.exe`] = 'file';
  assert.equal(resolveDesktopCli(HINT, W(memFs('win32', e))).path, `${d}\\app2\\resources\\codex.exe`);
});

// ---- round 3 (Astra) ----
await t('GUARD configured Windows package directory that is itself a symlink is refused like a discovered one', () => {
  const e = { [WROOT]: 'dir', [pkg('26.1.0.0')]: { link: 'C:\\real\\pkg' } }; addPkg(e, 'C:\\real\\pkg');
  for (const x of ['app', 'app\\resources', TAIL]) e[`${pkg('26.1.0.0')}\\${x}`] = x === TAIL ? 'file' : 'dir';   // the literal path under the link name exists too: only the symlink refusal can stop it
  assert.equal(resolveDesktopCli(`${pkg('26.1.0.0')}\\${TAIL}`, W(memFs('win32', e))).cause, CAUSE.MISSING);
});
await t('GUARD directory chain is re-verified on EVERY use: the parent directory becomes group-writable after resolution -> verifyIdentity fails', async () => {
  const { verifyIdentity } = await import('../lib/a2a-desktop-discover.mjs');
  const d = join(TMP, 'ch-dir'); mkdirSync(d); chmodSync(d, 0o755); const f = join(d, 'codex'); writeFileSync(f, '#!/bin/sh\n'); chmodSync(f, 0o755);
  const r = resolveDesktopCli(f, { platform: 'linux', env: {} }); assert.equal(r.path, f); assert.equal(verifyIdentity(r, { platform: 'linux' }), true);
  chmodSync(d, 0o775); assert.equal(verifyIdentity(r, { platform: 'linux' }), false); chmodSync(d, 0o755);
});
await t('GUARD strict version line: a multi-line output whose first line is not the version is refused by submit (nothing queued)', async () => {
  const dir = join(TMP, 'sv-dir'); mkdirSync(dir); chmodSync(dir, 0o755); const f = join(dir, 'codex');
  writeFileSync(f, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "Latest 0.179.0"; echo "codex-cli 0.178.0"; exit 0; fi\nexit 0\n'); chmodSync(f, 0o755);
  const r = await sub(new LinAdapter(mkCfg(f), {}), 1); assert.equal(r.accepted, false); assert.equal(r.cliCause, CAUSE.INCOMPATIBLE);
});
await t('GUARD submit-time binding: the version probe runs ONLY on the file that was verified (resolution flips to a new file right after cli0) -> no spawn of the new file', async () => {
  const bin = mkCli(join(TMP, 'sb-dir'), '0.179.0'); const seen = []; const ad = new LinAdapter(mkCfg(bin), { spawn: (cmd, args, o) => { seen.push(args); return nodeSpawn(cmd, args, o); } });
  const real = ad.verifiedCli.bind(ad); let n = 0;
  ad.verifiedCli = () => { const cli = real(); if (++n === 1) { setTimeout(() => {}, 0); writeCli(bin, '0.180.0'); ad._res = null; } return cli; };   // cli0 is the OLD identity; every later resolution sees the NEW file
  const r = await sub(ad, 1); assert.equal(r.accepted, false); assert.equal(seen.length, 0, 'nothing was spawned for the swapped file');
});
await t('GUARD no hint write-back on a SUCCESSFUL fallback: a frozen config with a stale hint is used through the discovered CLI and stays untouched', async () => {
  const MACB = '/Applications/Codex.app/Contents/Resources/codex'; const fs = memFs('darwin', macTree()); const seen = [];
  const cfg = Object.freeze({ ...mkCfg('/old/gone/codex') }); const before = JSON.stringify(cfg);
  const ad = new LinAdapter(cfg, { discover: { platform: 'darwin', env: {}, fs, home: '', uid: 501 }, spawn: (cmd) => { seen.push(cmd); throw new Error('stop'); } });
  await ad.runCli(['--version']); assert.deepEqual(seen, [MACB], 'the discovered CLI ran'); assert.equal(JSON.stringify(cfg), before); assert.equal(ad.cfg.codexBin, '/old/gone/codex');
});
await t('a permanently incompatible CLI is judged once and stays refused (no ready/degraded flapping); doctor, probe cap and worker share the cause and the cap', async () => {
  const dir = join(TMP, 'pi-dir'); mkdirSync(dir); chmodSync(dir, 0o755); const f = join(dir, 'codex');
  writeFileSync(f, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.179.0"; exit 0; fi\necho "  --thread was removed"; echo "  --message was removed"; exit 0\n'); chmodSync(f, 0o755);
  const h = new LinHarness(mkCfg(f), { project: TMP, selfHex: SELF }); assert.equal((await h.runTurn({ msgId: hex('pi1'), prompt: 'p' })).status, 'busy');
  const real = Date.now; Date.now = () => real() + 600000; try { assert.equal((await h.ready()).ok, false); assert.equal((await h.ready()).cause, CAUSE.INCOMPATIBLE); } finally { Date.now = real; }
  const big = `  --thread <T>\n  --message <M>\n${'x'.repeat(2048)}\n`; const cfg2 = mkCfg(f, { cliMaxOutputBytes: 1024 });
  const d = desktopDoctor(cfg2, {}, 'linux', { run: (b, a) => (a[0] === '--version' ? { code: 0, stdout: 'codex-cli 0.179.0\n', out: 'codex-cli 0.179.0\n' } : { code: 0, stdout: big, out: big }), discover: { platform: 'linux', env: {}, home: '' } });
  assert.deepEqual(d.degraded.map((x) => x.code), [CAUSE.INCOMPATIBLE], 'oversized help: refused by the doctor exactly as by the worker');
});

// ---- round 4 (Astra) ----
await t('GUARD Windows chain re-verified on EVERY use: the package directory is replaced by a link after resolution -> verifyIdentity fails', async () => {
  const { verifyIdentity } = await import('../lib/a2a-desktop-discover.mjs'); const fs = memFs('win32', winTree(['26.1.0.0']));
  const r = resolveDesktopCli(GOOD, W(fs)); assert.equal(r.path, GOOD); assert.equal(verifyIdentity(r, { platform: 'win32', fs }), true);
  fs.set(pkg('26.1.0.0'), { link: 'C:\\other' }); assert.equal(verifyIdentity(r, { platform: 'win32', fs }), false);
});
await t('GUARD macOS bundle check is case-insensitive: `Codex.APP` through a symlinked `Codex.app` is refused on a case-insensitive fs', () => {
  const t2 = macTree({ '/Applications/Codex.app': { link: '/opt/Codex.app' }, '/opt': D(), '/opt/Codex.app': D(), '/opt/Codex.app/Contents': D(), '/opt/Codex.app/Contents/Resources': D(), '/opt/Codex.app/Contents/Resources/codex': F() });
  assert.equal(resolveDesktopCli('/Applications/Codex.APP/Contents/Resources/codex', MO(memFs('darwin', t2, { ci: true }))).cause, CAUSE.MISSING);
});
await t('GUARD executable bit: a non-executable 0644 hint falls through to a working bundle (hint_stale), it does not win', () => {
  const t2 = macTree({ '/opt': D(), '/opt/hint': F(0o644) }); const r = resolveDesktopCli('/opt/hint', MO(memFs('darwin', t2))); assert.equal(r.path, MAC); assert.equal(r.cause, CAUSE.HINT_STALE);
});
await t('GUARD help evidence: `--old--thread` on a Usage line and an unterminated placeholder are not the flags', () => {
  assert.equal(queueHelpOk('Usage: codex queue --old--thread <T> --old--message <M>'), false); assert.equal(queueHelpOk('Usage: codex queue --thread <> --message <M>'), false);
  assert.equal(queueHelpOk('Usage: codex queue --thread <THREAD> --message <MESSAGE>'), true);
});
await t('GUARD oversized help is a deterministic refusal, judged once: ready() stays not-ready with ONE stable cause (no timeout flapping)', async () => {
  const dir = join(TMP, 'ov-dir'); mkdirSync(dir); chmodSync(dir, 0o755); const f = join(dir, 'codex');
  writeFileSync(f, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.179.0"; exit 0; fi\necho "  --thread <T>"; echo "  --message <M>"; i=0; while [ $i -lt 400 ]; do echo "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"; i=$((i+1)); done\nexit 0\n`); chmodSync(f, 0o755);
  const h = new LinHarness(mkCfg(f, { cliMaxOutputBytes: 1024 }), { project: TMP, selfHex: SELF }); const causes = new Set();
  await h.runTurn({ msgId: hex('ov1'), prompt: 'p' }); for (let i = 0; i < 4; i++) { const r = await h.ready(); causes.add(`${r.ok}:${r.cause}`); }
  assert.deepEqual([...causes], [`false:${CAUSE.INCOMPATIBLE}`]); assert.equal(h.adapter._probes.size, 1, 'probed once');
});
await t('GUARD stderr-only help is judged identically by the adapter, the doctor (real spawn) and the shared helper', async () => {
  const dir = join(TMP, 'se-dir'); mkdirSync(dir); chmodSync(dir, 0o755); const f = join(dir, 'codex');
  writeFileSync(f, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.179.0"; exit 0; fi\necho "  --thread <T>" 1>&2; echo "  --message <M>" 1>&2; exit 0\n'); chmodSync(f, 0o755);
  assert.equal((await sub(new LinAdapter(mkCfg(f), {}), 1)).accepted, true);
  assert.deepEqual(desktopDoctor(mkCfg(f), {}, 'linux', { discover: { platform: 'linux', env: {}, home: '' } }).degraded, []);
});
await t('GUARD readiness is judged at DISPATCH: an unprobed unlisted build is refused by the first dispatch (busy, cause named) and ready() reflects it from then on', async () => {
  const bin = mkCli(join(TMP, 'up2-dir'), '0.180.0'); const h = new LinHarness(mkCfg(bin), { project: TMP, selfHex: SELF });
  assert.equal((await h.ready()).ok, true, 'no probe in ready(): it is path-level and synchronous');
  const t1 = await h.runTurn({ msgId: hex('up1'), prompt: 'p' }); assert.equal(t1.status, 'busy'); assert.match(t1.error, /desktop_cli_version_not_accepted/);
  const r = await h.ready(); assert.equal(r.ok, false); assert.equal(r.cause, CAUSE.VERSION_NOT_ACCEPTED);
});
await t('GUARD help-probe binding: the file is swapped right after the version probe -> the help probe is NOT spawned (same verified file)', async () => {
  const bin = mkCli(join(TMP, 'hp-dir'), '0.179.0'); const seen = []; const ad = new LinAdapter(mkCfg(bin), { spawn: (cmd, args, o) => { seen.push(args[0]); return nodeSpawn(cmd, args, o); } });
  const real = ad.runCli.bind(ad); ad.runCli = async (a, o) => { const r = await real(a, o); if (a[0] === '--version') { await sleep(15); writeCli(bin, '0.179.0'); writeFileSync(bin, `${readFileSync(bin, 'utf-8')}# swapped\n`); chmodSync(bin, 0o755); } return r; };
  const r = await sub(ad, 1); assert.equal(r.accepted, false); assert.deepEqual(seen, ['--version'], 'no help/queue spawn for the swapped file');
});
await t('GUARD doctor re-verifies the chain before EVERY run: the directory becomes group-writable after the version run -> the help run is refused', () => {
  const dir = join(TMP, 'dv-dir'); mkdirSync(dir); chmodSync(dir, 0o755); const f = join(dir, 'codex'); writeFileSync(f, '#!/bin/sh\n'); chmodSync(f, 0o755); let n = 0;
  const run = (b, a) => { n++; if (a[0] === '--version') { setTimeout(() => {}, 0); chmodSync(dir, 0o775); return { code: 0, stdout: 'codex-cli 0.179.0\n', out: 'codex-cli 0.179.0\n' }; } return { code: 0, stdout: '  --thread <T>\n  --message <M>', out: '' }; };
  const d = desktopDoctor(mkCfg(f), {}, 'linux', { run, discover: { platform: 'linux', env: {}, home: '' } }); chmodSync(dir, 0o755);
  assert.ok(d.degraded.some((x) => x.code === CAUSE.INCOMPATIBLE || x.code === 'desktop_cli_changed'), JSON.stringify(d.degraded)); assert.equal(n, 1, 'the help run never started');
});
await t('GUARD no hint write-back after a SUCCESSFUL submit through a discovered CLI (frozen config, wake file bytes unchanged)', async () => {
  const root = join(TMP, 'vroot'); const res = join(root, 'Applications', 'Codex.app', 'Contents', 'Resources'); mkdirSync(res, { recursive: true });
  for (const d of [root, join(root, 'Applications'), join(root, 'Applications', 'Codex.app'), join(root, 'Applications', 'Codex.app', 'Contents'), res]) chmodSync(d, 0o755);
  writeCli(join(res, 'codex'), '0.179.0'); const mp = (p) => (typeof p === 'string' && p.startsWith('/Applications') ? root + p : p);
  const vfs = { lstatSync: (p) => realFs.lstatSync(mp(p)), statSync: (p) => realFs.statSync(mp(p)), realpathSync: (p) => realFs.realpathSync(mp(p)), readdirSync: (p) => realFs.readdirSync(mp(p)) };
  const wake = join(TMP, 'wake2.json'); const cfg = Object.freeze({ ...mkCfg('/old/gone/codex') }); writeFileSync(wake, JSON.stringify({ codexDesktop: cfg })); const before = readFileSync(wake);
  const ad = new LinAdapter(cfg, { discover: { platform: 'darwin', env: {}, fs: vfs, home: '', uid: process.getuid() } });
  const r = await sub(ad, 1); assert.equal(r.accepted, true, JSON.stringify(r)); assert.equal(ad.cfg.codexBin, '/old/gone/codex'); assert.ok(readFileSync(wake).equals(before));
  assert.equal(ad.resolveCli().cause, CAUSE.HINT_STALE);
});

// ---- round 5 (Astra) ----
await t('GUARD byte caps (stdout + stderr together): version stderr and multi-byte help are refused identically by the shared judge, the adapter and the doctor', async () => {
  const cfg = mkCfg(join(TMP, 'x'), { cliMaxOutputBytes: 1024 }); const okHelp = '  --thread <T>\n  --message <M>';
  assert.equal(judgeCli(cfg, { vcode: 0, vstdout: 'codex-cli 0.179.0\n', vstderr: 'x'.repeat(1500), hcode: 0, hstdout: okHelp }).ok, false, 'version stderr counts');
  const wide = `${okHelp}\n${'€'.repeat(500)}`;   // 500 three-byte characters = 1500 bytes, 500 chars
  assert.equal(judgeCli(cfg, { vcode: 0, vstdout: 'codex-cli 0.179.0\n', vstderr: '', hcode: 0, hstdout: wide }).ok, false, 'bytes, not characters');
  const dir = join(TMP, 'bc-dir'); mkdirSync(dir); chmodSync(dir, 0o755); const f = join(dir, 'codex');
  writeFileSync(f, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.179.0"; exit 0; fi\nprintf '  --thread <T>\\n  --message <M>\\n'; i=0; while [ $i -lt 500 ]; do printf '\\342\\202\\254'; i=$((i+1)); done; echo\nexit 0\n`); chmodSync(f, 0o755);
  const r = await sub(new LinAdapter(mkCfg(f, { cliMaxOutputBytes: 1024 }), {}), 1); assert.equal(r.accepted, false); assert.equal(r.cliCause, CAUSE.INCOMPATIBLE);
  const d = desktopDoctor(mkCfg(f, { cliMaxOutputBytes: 1024 }), {}, 'linux', { discover: { platform: 'linux', env: {}, home: '' } }); assert.deepEqual(d.degraded.map((x) => x.code), [CAUSE.INCOMPATIBLE]);
});
await t('GUARD usable BY THIS USER: a root-owned 0744 hint (owner-execute only) falls through to the working bundle', () => {
  const t2 = macTree({ '/opt': D(), '/opt/hint': F(0o744) }); const r = resolveDesktopCli('/opt/hint', MO(memFs('darwin', t2))); assert.equal(r.path, MAC); assert.equal(r.cause, CAUSE.HINT_STALE);
  const own = macTree({ '/opt': D(), '/opt/hint': F(0o744, 501) }); assert.equal(resolveDesktopCli('/opt/hint', MO(memFs('darwin', own))).path, '/opt/hint', 'the owner may execute her own 0744 file');
});
await t('GUARD queue command usage: `Usage: codex send --thread <T> --message <M>` and separate usage alternatives do not satisfy the capability', () => {
  assert.equal(queueHelpOk('Usage: codex send --thread <T> --message <M>'), false);
  assert.equal(queueHelpOk('Usage: codex queue --thread <T>\n       codex queue --message <M>'), false);
  assert.equal(queueHelpOk('Usage: codex queue [OPTIONS] --thread <THREAD> --message <MESSAGE>'), true);
});
await t('GUARD probe cooldown: a failing probe is not re-run for 30 s (three probes, one spawn)', async () => {
  const bin = mkCli(join(TMP, 'cd-dir'), '0.179.0'); const seen = []; const ad = new LinAdapter(mkCfg(bin), { spawn: (cmd, args) => { seen.push(args[0]); throw Object.assign(new Error('x'), { code: 'EFAKE' }); } });
  const cli = ad.verifiedCli(); for (let i = 0; i < 3; i++) assert.ok((await ad.cliProbe(cli)).transient); assert.equal(seen.length, 1);
});
await t('GUARD one probe per file identity: submit, ready and repeated probes spawn `--version` exactly once', async () => {
  const bin = mkCli(join(TMP, 'op-dir'), '0.179.0'); const seen = []; const h = new LinHarness(mkCfg(bin), { project: TMP, selfHex: SELF, spawn: (cmd, args, o) => { seen.push(args[0]); return nodeSpawn(cmd, args, o); } });
  await h.ready(); await h.ready(); await h.adapter.cliProbe(h.adapter.verifiedCli()); assert.equal(seen.filter((a) => a === '--version').length, 1);
});
await t('GUARD readiness is checked for a DISCOVERED CLI too: a stale hint falling back to an unlisted bundle is not ready', async () => {
  const root = join(TMP, 'vroot2'); const res = join(root, 'Applications', 'Codex.app', 'Contents', 'Resources'); mkdirSync(res, { recursive: true });
  for (const d of [root, join(root, 'Applications'), join(root, 'Applications', 'Codex.app'), join(root, 'Applications', 'Codex.app', 'Contents'), res]) chmodSync(d, 0o755);
  writeCli(join(res, 'codex'), '0.180.0'); const mp = (q) => (typeof q === 'string' && q.startsWith('/Applications') ? root + q : q);
  const vfs = { lstatSync: (q) => realFs.lstatSync(mp(q)), statSync: (q) => realFs.statSync(mp(q)), realpathSync: (q) => realFs.realpathSync(mp(q)), readdirSync: (q) => realFs.readdirSync(mp(q)) };
  const h = new LinHarness(mkCfg('/old/gone/codex'), { project: TMP, selfHex: SELF }); h.adapter.discoverCtx = { platform: 'darwin', env: {}, fs: vfs, home: '', uid: process.getuid() };
  assert.equal((await h.runTurn({ msgId: hex('dc1'), prompt: 'p' })).status, 'busy'); const r = await h.ready(); assert.equal(r.ok, false); assert.equal(r.cause, CAUSE.VERSION_NOT_ACCEPTED);
});
await t('GUARD identity covers ctime, mode and owner: each alone makes the file a different file', async () => {
  const dir = join(TMP, 'id-dir'); mkdirSync(dir); chmodSync(dir, 0o755); const f = join(dir, 'codex'); writeFileSync(f, '#!/bin/sh\n'); chmodSync(f, 0o755);
  const r = resolveDesktopCli(f, { platform: 'linux', env: {} }); assert.equal(verifyIdentity(r, { platform: 'linux' }), true);
  await sleep(20); chmodSync(f, 0o755); assert.equal(verifyIdentity(r, { platform: 'linux' }), false, 'ctime alone (same mode, size, mtime)');
  const fs1 = memFs('darwin', macTree()); const r1 = resolveDesktopCli(MAC, MO(fs1)); assert.equal(verifyIdentity(r1, MO(fs1)), true);
  fs1.set(MAC, F(0o700)); assert.equal(verifyIdentity(r1, MO(fs1)), false, 'mode alone');
  const fs2 = memFs('darwin', macTree()); const r2 = resolveDesktopCli(MAC, MO(fs2)); fs2.set(MAC, F(0o755, 1234)); assert.equal(verifyIdentity(r2, MO(fs2)), false, 'owner alone');
});

// ---- round 6 (Astra) ----
await t('GUARD group membership: a group member may run a root-owned 0750 hint; a 0745 hint is NOT executable for a non-member of its group; a non-member loses 0750', () => {
  const o = (fs, gids) => ({ ...MO(fs), gids });
  const g750 = macTree({ '/opt': D(), '/opt/hint': F(0o750, 0, 20) }); assert.equal(resolveDesktopCli('/opt/hint', o(memFs('darwin', g750), [20])).path, '/opt/hint');
  assert.equal(resolveDesktopCli('/opt/hint', o(memFs('darwin', g750), [])).path, MAC, 'not a member: falls through');
  const g745 = macTree({ '/opt': D(), '/opt/hint': F(0o745, 0, 20) }); assert.equal(resolveDesktopCli('/opt/hint', o(memFs('darwin', g745), [20])).path, MAC, 'a member gets the group bits (r-x? no: 4 = read only): not executable');
});
await t('GUARD queue invocation: `queue add ...` usage does not satisfy the capability of the invocation `queue --thread --message`', () => {
  assert.equal(queueHelpOk('Usage: codex queue add --thread <T> --message <M>'), false);
  assert.equal(queueHelpOk('Usage: codex queue [OPTIONS] --thread <THREAD> --message <MESSAGE>'), true);
  assert.equal(queueHelpOk('Usage: codex queue [--remote <URL>] --thread <THREAD> --message <MESSAGE>'), true);
});
await t('GUARD output is decoded ONCE: a multi-byte character split across chunks is intact and the bytes are what is capped', async () => {
  const bin = mkCli(join(TMP, 'ch2-dir'), '0.179.0'); const text = '€'.repeat(100); const buf = Buffer.from(text); const cut = 100;   // splits inside a euro sign
  const child = () => { const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.kill = () => {}; setTimeout(() => { c.emit('spawn'); c.stdout.emit('data', buf.subarray(0, cut)); c.stdout.emit('data', buf.subarray(cut)); c.emit('close', 0, null); }, 5); return c; };
  const ad = new LinAdapter(mkCfg(bin, { cliMaxOutputBytes: 300 }), { spawn: child }); const r = await ad.runCli(['--version']); assert.equal(r.stdout, text); assert.ok(!r.capped);
  const ad2 = new LinAdapter(mkCfg(bin, { cliMaxOutputBytes: 299 }), { spawn: child }); assert.ok((await ad2.runCli(['--version'])).capped, '300 bytes > cap 299 (bytes, not chars)');
});
await t('GUARD probe verdict is the shared judgement: option lines on stderr pass, a `send` usage fails, and a binary replaced during the final help run is reported changed', () => {
  const cliJs = join(fileURLToPath(import.meta.url), '..', '..', 'lib', 'a2a-desktop-cli.mjs');
  const mk = (name, body) => { const dir = join(TMP, name); mkdirSync(dir); chmodSync(dir, 0o755); const f = join(dir, 'codex'); writeFileSync(f, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.174.0-alpha.17"; exit 0; fi\n${body}\n`); chmodSync(f, 0o755); return f; };
  const probe = (f) => spawnSync(process.execPath, [cliJs, 'probe', '--codex-bin', f], { encoding: 'utf-8' }).stdout;
  assert.match(probe(mk('pr1', 'echo "  --thread <T>" 1>&2; echo "  --message <M>" 1>&2; exit 0')), /^PASS codex queue --help/m);
  assert.match(probe(mk('pr2', 'echo "Usage: codex send --thread <T> --message <M>"; exit 0')), /^FAIL codex queue --help/m);
  assert.match(probe(mk('pr3', 'echo "# x" >> "$0"; echo "  --thread <T>"; echo "  --message <M>"; exit 0')), /^FAIL codex queue --help: desktop_cli_changed/m);
});
await t('GUARD doctor reports `desktop_cli_changed` when the binary is replaced during the final help run', () => {
  const dir = join(TMP, 'dc-dir'); mkdirSync(dir); chmodSync(dir, 0o755); const f = join(dir, 'codex'); writeFileSync(f, '#!/bin/sh\n'); chmodSync(f, 0o755);
  const run = (b, a) => { if (a[0] === 'queue') { writeFileSync(f, '#!/bin/sh\n# swapped\n'); chmodSync(f, 0o755); return { code: 0, stdout: '  --thread <T>\n  --message <M>', out: '' }; } return { code: 0, stdout: 'codex-cli 0.179.0\n', out: '' }; };
  const d = desktopDoctor(mkCfg(f), {}, 'linux', { run, discover: { platform: 'linux', env: {}, home: '' } }); assert.deepEqual(d.degraded.map((x) => x.code), ['desktop_cli_changed']);
});
await t('GUARD concurrent probes share ONE in-flight probe (one --version spawn)', async () => {
  const bin = mkCli(join(TMP, 'cc-dir'), '0.179.0'); const seen = []; const ad = new LinAdapter(mkCfg(bin), { spawn: (cmd, args, o) => { seen.push(args[0]); return nodeSpawn(cmd, args, o); } });
  const cli = ad.verifiedCli(); await Promise.all([ad.cliProbe(cli), ad.cliProbe(cli), ad.cliProbe(cli)]); assert.equal(seen.filter((a) => a === '--version').length, 1);
});
const FIXED = 1700000000;   // whole seconds: the mtime survives a restore bit-exactly
const pinMtime = (f) => utimesSync(f, FIXED, FIXED);
const swapSameMtime = async (f, content) => { await sleep(20); writeFileSync(f, content); chmodSync(f, 0o755); pinMtime(f); };
await t('GUARD probe cache key is the full identity: a same-size replacement with the SAME mtime (ctime/ino differ) is re-probed and refused', async () => {
  const bin = mkCli(join(TMP, 'ck1-dir'), '0.179.0'); pinMtime(bin); const ad = new LinAdapter(mkCfg(bin), {}); assert.equal(await ad.cliVersion(), '0.179.0');
  const size0 = statSync(bin).size; await swapSameMtime(bin, readFileSync(bin, 'utf-8').replace('0.179.0', '0.180.0')); assert.equal(statSync(bin).size, size0, 'a same-size replacement');
  assert.equal(await ad.cliVersion(), '0.180.0', 'not the cached 0.179.0'); assert.equal((await sub(ad, 1)).accepted, false);
});
await t('GUARD probe cache key: a different-SIZE replacement with the SAME mtime is re-probed', async () => {
  const bin = mkCli(join(TMP, 'ck2-dir'), '0.179.0'); pinMtime(bin); const ad = new LinAdapter(mkCfg(bin), {}); assert.equal(await ad.cliVersion(), '0.179.0');
  await swapSameMtime(bin, `${readFileSync(bin, 'utf-8').replace('0.179.0', '0.180.0')}# padding padding\n`); assert.equal(await ad.cliVersion(), '0.180.0');
});

// ---- round 7 (Astra) ----
await t('GUARD usage line is anchored to `<program> queue`: `codex debug queue --thread --message` does not satisfy the capability', () => {
  assert.equal(queueHelpOk('Usage: codex debug queue --thread <T> --message <M>'), false);
  assert.equal(queueHelpOk('Usage: /opt/codex/bin/codex queue [OPTIONS] --thread <T> --message <M>'), true);
});
await t('GUARD idKey: every identity field alone changes the key (path, dev, ino, size, mtime, ctime, mode, uid)', () => {
  const base = { path: '/p', id: { dev: 1, ino: 2, size: 3, mtimeMs: 4, ctimeMs: 5, mode: 6, uid: 7 } }; const k0 = idKey(base);
  assert.notEqual(idKey({ ...base, path: '/q' }), k0);
  for (const f of ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs', 'mode', 'uid']) assert.notEqual(idKey({ ...base, id: { ...base.id, [f]: 99 } }), k0, f);
});
await t('GUARD chunks are collected and decoded ONCE: 8192 small chunks cause no per-chunk concatenation', async () => {
  const bin = mkCli(join(TMP, 'ch3-dir'), '0.179.0'); const buf = Buffer.from('a'.repeat(64 * 1024));
  const child = () => { const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.kill = () => {}; setTimeout(() => { c.emit('spawn'); for (let i = 0; i < buf.length; i += 8) c.stdout.emit('data', buf.subarray(i, i + 8)); c.emit('close', 0, null); }, 5); return c; };
  const ad = new LinAdapter(mkCfg(bin), { spawn: child }); const real = Buffer.concat; let n = 0; Buffer.concat = (...a) => { n++; return real(...a); };
  try { const r = await ad.runCli(['--version']); assert.equal(r.stdout.length, 64 * 1024); } finally { Buffer.concat = real; }
  assert.ok(n <= 6, `Buffer.concat called ${n} times`);
});
await t('GUARD hint_stale advice is announced only AFTER the discovered CLI is judged usable (never next to version_not_accepted)', () => {
  const run = (b, a) => (a[0] === '--version' ? { code: 0, stdout: 'codex-cli 0.180.0\n', out: '' } : { code: 0, stdout: '  --thread <T>\n  --message <M>', out: '' });
  const d = desktopDoctor(mkCfg('/old/gone/codex'), {}, 'darwin', { run, discover: { platform: 'darwin', env: {}, fs: memFs('darwin', macTree()), home: '', uid: 501 } });
  assert.deepEqual(d.degraded.map((x) => x.code), [CAUSE.VERSION_NOT_ACCEPTED]); assert.deepEqual(d.notes.map((x) => x.code), [], 'no hint_stale advice for a refused fallback');
});
const probeProject = (name, cd) => { const proj = join(TMP, name); mkdirSync(join(proj, '.claude', 'agent'), { recursive: true }); writeFileSync(join(proj, '.claude', 'agent', 'a2a-wake.json'), JSON.stringify({ codexDesktop: cd })); return proj; };
const cliJs2 = join(fileURLToPath(import.meta.url), '..', '..', 'lib', 'a2a-desktop-cli.mjs');
const probeRun = (f, proj) => spawnSync(process.execPath, [cliJs2, 'probe', '--codex-bin', f, '--project', proj], { encoding: 'utf-8' }).stdout;
const mkProbeCli = (name, body, ver = '0.174.0') => { const dir = join(TMP, name); mkdirSync(dir); chmodSync(dir, 0o755); const f = join(dir, 'codex'); writeFileSync(f, `#!/bin/sh\nif [ "$1" = "--version" ]; then ${body.version || ''} echo "codex-cli ${ver}"; exit 0; fi\n${body.help}\n`); chmodSync(f, 0o755); return f; };
await t('GUARD probe judges help against the REAL version line and the CONFIGURED byte cap (exactly-at-cap help passes; a >1 MiB help under a larger cap passes)', () => {
  const f = mkProbeCli('pc1', { help: "printf '%s\\n%s' '--thread <T>' '--message <M>'; exit 0" });   // 26 bytes
  const p1 = probeProject('pc1p', { codexBin: f, cliMaxOutputBytes: 26, acceptedVersions: ['0.174.0'] }); { const o1 = probeRun(f, p1); assert.match(o1, /^PASS codex queue --help/m, o1.split('\n').filter((l) => /--help|--version/.test(l)).join(' | ')); }
  const g = mkProbeCli('pc2', { help: "printf '  --thread <T>\\n  --message <M>\\n'; head -c 1500000 /dev/zero | tr '\\0' x; echo; exit 0" });
  const p2 = probeProject('pc2p', { codexBin: g, cliMaxOutputBytes: 4194304, acceptedVersions: ['0.174.0'] }); { const o2 = probeRun(g, p2); assert.match(o2, /^PASS codex queue --help/m, o2.split('\n').filter((l) => /--help|--version/.test(l)).join(' | ').slice(0, 300)); }
});
await t('GUARD probe pre-spawn identity check: a binary that rewrites itself during `--version` is never asked for `--help`', () => {
  const dir = join(TMP, 'pc3'); mkdirSync(dir); chmodSync(dir, 0o755); const f = join(dir, 'codex'); const mark = join(dir, 'help-ran');
  writeFileSync(f, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "# x" >> "$0"; echo "codex-cli 0.174.0"; exit 0; fi\ntouch "${mark}"\necho "  --thread <T>"; echo "  --message <M>"; exit 0\n`); chmodSync(f, 0o755);
  const out = probeRun(f, probeProject('pc3p', { codexBin: f, acceptedVersions: ['0.174.0'] })); assert.ok(!realFs.existsSync(mark), 'help never ran'); assert.match(out, /^FAIL codex queue --help/m);
});

// ---- round 8 (Astra) ----
await t('GUARD queue usage shape: a sub-command usage with option lines, mutually exclusive flags and a bare [OPTIONS] usage do not satisfy the invocation', () => {
  assert.equal(queueHelpOk('Usage: codex queue add [OPTIONS]\n  --thread <T>\n  --message <M>'), false);
  assert.equal(queueHelpOk('Usage: codex queue --thread <A> | --message <B>'), false);
  assert.equal(queueHelpOk('Usage: codex queue [OPTIONS]\n  --thread <T>\n  --message <M>'), false);
  assert.equal(queueHelpOk('Usage: codex queue (--thread <A> | --message <B>)'), false);
  assert.equal(queueHelpOk('Usage: codex queue [OPTIONS] --thread <T> --message <M>'), true);
});
await t('GUARD diagnostics are hard-bounded: a child that ignores SIGTERM is SIGKILLed at the deadline (doctor)', () => {
  const dir = join(TMP, 'hb-dir'); mkdirSync(dir); chmodSync(dir, 0o755); const f = join(dir, 'codex'); writeFileSync(f, '#!/bin/sh\ntrap "" TERM\nexec sleep 20\n'); chmodSync(f, 0o755);
  const t0 = Date.now(); const d = desktopDoctor(mkCfg(f, { cliTimeoutMs: 300 }), {}, 'linux', { discover: { platform: 'linux', env: {}, home: '' } });
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`); assert.ok(d.degraded.some((x) => x.code === CAUSE.INCOMPATIBLE));
});
await t('GUARD submit on a failed re-verification reports desktop_cli_changed, not hint_stale', async () => {
  const bin = mkCli(join(TMP, 'rv-dir'), '0.179.0'); const ad = new LinAdapter(mkCfg(bin), {}); ad.resolveCli(); ad.verifiedCli = () => null;   // verification of the (resolved) file fails
  const r = await sub(ad, 1); assert.equal(r.accepted, false); assert.equal(r.cliCause, 'desktop_cli_changed'); assert.doesNotMatch(r.error, /hint_stale/);
});
await t('GUARD a MISSING resolution is not cached forever: once the CLI appears (after the 20 s window) it is found', () => {
  const dir = join(TMP, 'mc-dir'); const f = join(dir, 'codex'); const ad = new LinAdapter(mkCfg(f), {}); assert.equal(ad.resolveCli().cause, CAUSE.MISSING);
  mkCli(dir, '0.179.0'); const real = Date.now; Date.now = () => real() + 25000; try { assert.equal(ad.resolveCli().path, f); } finally { Date.now = real; }
});
await t('GUARD probe cooldown EXPIRES: after 30 s the failing probe is run again', async () => {
  const bin = mkCli(join(TMP, 'ce-dir'), '0.179.0'); const seen = []; const ad = new LinAdapter(mkCfg(bin), { spawn: (cmd, args) => { seen.push(args[0]); throw Object.assign(new Error('x'), { code: 'EFAKE' }); } });
  const cli = ad.verifiedCli(); await ad.cliProbe(cli); await ad.cliProbe(cli); assert.equal(seen.length, 1);
  const real = Date.now; Date.now = () => real() + 31000; try { await ad.cliProbe(cli); } finally { Date.now = real; } assert.equal(seen.length, 2);
});
await t('GUARD a deterministic refusal (unlisted version) is probed ONCE: ready, runTurn and repeated probes spawn `--version` once', async () => {
  const bin = mkCli(join(TMP, 'dr-dir'), '0.180.0'); const seen = []; const h = new LinHarness(mkCfg(bin), { project: TMP, selfHex: SELF, spawn: (cmd, args, o) => { seen.push(args[0]); return nodeSpawn(cmd, args, o); } });
  await h.ready(); await h.ready(); await h.runTurn({ msgId: hex('dr1'), prompt: 'p' }); await h.ready(); assert.equal(seen.filter((a) => a === '--version').length, 1);
});
await t('GUARD a configured Windows hint through an in-package link returns the REAL path', () => {
  const d = pkg('26.1.0.0'); const e = winTree(['26.1.0.0']); e[`${d}\\app`] = { link: `${d}\\app2` }; e[`${d}\\app2`] = 'dir'; e[`${d}\\app2\\resources`] = 'dir'; e[`${d}\\app2\\resources\\codex.exe`] = 'file'; e[`${d}\\app\\resources\\codex.exe`] = 'file';
  const r = resolveDesktopCli(`${d}\\app\\resources\\codex.exe`, W(memFs('win32', e))); assert.equal(r.source, 'hint'); assert.equal(r.path, `${d}\\app2\\resources\\codex.exe`);
});

// ---- round 9 (Astra) ----
await t('GUARD extra REQUIRED options on the usage line are a different invocation (`--profile <P>`), optional ones are fine', () => {
  assert.equal(queueHelpOk('Usage: codex queue --profile <P> --thread <T> --message <M>'), false);
  assert.equal(queueHelpOk('Usage: codex queue [--profile <P>] --thread <T> --message <M>'), true);
  assert.equal(queueHelpOk('Usage: codex queue --message <M> --thread <T>'), true);
  assert.equal(queueHelpOk('Usage: codex queue --thread=<T> --message=<M>'), true);
});
await t('GUARD the worker probe honours cliTimeoutMs like the diagnostics (a slow --version is a timeout, refused with the same cause)', async () => {
  const dir = join(TMP, 'to-dir'); mkdirSync(dir); chmodSync(dir, 0o755); const f = join(dir, 'codex');
  writeFileSync(f, '#!/bin/sh\nif [ "$1" = "--version" ]; then sleep 1; echo "codex-cli 0.179.0"; exit 0; fi\necho "  --thread <T>"; echo "  --message <M>"\n'); chmodSync(f, 0o755);
  const t0 = Date.now(); const raw = await new LinAdapter(mkCfg(f, { cliTimeoutMs: 150 }), {}).cliProbe(new LinAdapter(mkCfg(f), {}).verifiedCli()); assert.ok(raw.transient, JSON.stringify(raw)); assert.ok(Date.now() - t0 < 900, 'cut at the configured deadline');
});
await t('GUARD macOS: a symlink at ANY component inside the bundle is refused (Suite.app/Contents/Applications/Codex.app)', () => {
  const B = '/Applications/Suite.app/Contents/Applications/Codex.app/Contents/Resources/codex';
  const ok = { '/': D(), '/Applications': D(0o775, 0, 80), '/Applications/Suite.app': D(), '/Applications/Suite.app/Contents': D(), '/Applications/Suite.app/Contents/Applications': D(), '/Applications/Suite.app/Contents/Applications/Codex.app': D(), '/Applications/Suite.app/Contents/Applications/Codex.app/Contents': D(), '/Applications/Suite.app/Contents/Applications/Codex.app/Contents/Resources': D(), [B]: F() };
  assert.equal(resolveDesktopCli(B, MO(memFs('darwin', ok))).path, B, 'a real nested bundle is fine');
  const bad = { ...ok, '/Applications/Suite.app/Contents/Applications/Codex.app': { link: '/opt/Codex.app' }, '/opt': D(), '/opt/Codex.app': D(), '/opt/Codex.app/Contents': D(), '/opt/Codex.app/Contents/Resources': D(), '/opt/Codex.app/Contents/Resources/codex': F() };
  assert.equal(resolveDesktopCli(B, MO(memFs('darwin', bad))).cause, CAUSE.MISSING);
});
await t('GUARD --reach is gated on the VERSION too: an unlisted build never gets a queue call even when its help is valid', () => {
  const dir = join(TMP, 'rg-dir'); mkdirSync(dir); chmodSync(dir, 0o755); const f = join(dir, 'codex'); const mark = join(dir, 'queued');
  writeFileSync(f, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.180.0"; exit 0; fi\nif [ "$2" = "--help" ]; then echo "  --thread <T>"; echo "  --message <M>"; exit 0; fi\ntouch "${mark}"\nexit 1\n`); chmodSync(f, 0o755);
  const proj = join(TMP, 'rgp'); mkdirSync(join(proj, '.claude', 'agent'), { recursive: true }); writeFileSync(join(proj, '.claude', 'agent', 'a2a-wake.json'), JSON.stringify({ codexDesktop: { codexBin: f, acceptedVersions: ['0.174.0'] } }));
  const out = spawnSync(process.execPath, [join(fileURLToPath(import.meta.url), '..', '..', 'lib', 'a2a-desktop-cli.mjs'), 'probe', '--codex-bin', f, '--project', proj, '--reach'], { encoding: 'utf-8' }).stdout;
  assert.ok(!realFs.existsSync(mark), 'no queue call'); assert.match(out, /^FAIL reach: not attempted/m);
});

console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
