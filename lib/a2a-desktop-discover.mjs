// a2a-desktop-discover.mjs — find the installed Codex Desktop-bundled CLI at USE time (docs/codex-desktop-experimental.md, "CLI discovery").
//
// Why: `codexDesktop.codexBin` pins one versioned package path; a Desktop auto-update installs a NEW versioned package directory and removes the old one, so the
// pinned path stops existing. The configured value is therefore only a HINT: tried first; when it is not a usable file the installed CLI is discovered.
//
// Rules (each has a mutation-sensitive test in test/a2a-desktop-discover.test.mjs):
//   * the discovered path is NEVER written back: this module is read-only and returns a value; the binding / wake config never moves across an upgrade
//   * NO PATH search on any platform: discovery = the configured hint, then the platform's documented app location only (macOS app bundle; Windows: the
//     versioned package siblings of the hint's own package directory)
//   * everything that is run (hint or discovered) is verified; on posix the file AND every directory from the root to it must be owned by root or the current
//     uid and not group/other-writable (a sticky directory owned by root/uid is accepted); the REAL path (realpath) is what is returned and spawned, and its
//     identity (dev, ino, size, mtime) is re-checked immediately before each spawn (verifyIdentity)
//   * Windows: package directory not a symlink, file a regular non-symlink file, real path inside the package directory
//   * bounded: at most MAX_ENTRIES package-family matches are considered and MAX_TRIES versions probed per call
//   * a directory that cannot be LISTED (EPERM/EACCES: WindowsApps normally denies a standard user) is reported as `desktop_cli_discovery_unavailable`, never as missing
//   * path-agnostic: win32 and posix rules come from node:path's win32 / posix, selected by the injected platform (so Windows layouts are tested anywhere)
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';

export const CAUSE = Object.freeze({
  MISSING: 'desktop_cli_missing',                       // the hint is not usable AND discovery found nothing
  UNAVAILABLE: 'desktop_cli_discovery_unavailable',     // the hint is not usable and the packages directory cannot be listed (permission): unknown, not "missing"
  HINT_STALE: 'desktop_cli_hint_stale',                 // the hint is not usable but discovery found a CLI: working, advise
  VERSION_NOT_ACCEPTED: 'desktop_cli_version_not_accepted',
  INCOMPATIBLE: 'desktop_cli_capability_incompatible',  // the CLI runs but lacks `queue --thread --message`
});
export const MAX_ENTRIES = 512;
export const MAX_TRIES = 8;
export const RAW_CAP = 4096;   // directory entries read at most (the listing is streamed when the fs supports opendirSync)
// Appx full name: <Name>_<a.b.c.d>_<arch>_<resourceId>_<publisherId> (resourceId is usually empty: two underscores); the version is exactly four parts of at most
// 5 numerals (`26.3` is not a package version); the publisher id is folded to lower case before comparing, the arch is compared exactly (after folding)
const PKG_RE = /^([A-Za-z0-9][A-Za-z0-9.-]*)_(\d{1,5}(?:\.\d{1,5}){3})_([A-Za-z0-9]+)_([A-Za-z0-9.-]*)_([A-Za-z0-9]{10,16})$/;
const MAC_BUNDLES = Object.freeze(['/Applications/Codex.app/Contents/Resources/codex']);
const MAC_ADMIN_GID = 80;   // macOS: /Applications is root:admin 0775; a root-owned directory of group admin may be group-writable on darwin only

const defaultFs = () => ({ opendirSync: nodeFs.opendirSync, lstatSync: nodeFs.lstatSync, statSync: nodeFs.statSync, realpathSync: nodeFs.realpathSync, readdirSync: nodeFs.readdirSync });
const pathFor = (platform) => (platform === 'win32' ? nodePath.win32 : nodePath.posix);
const norm = (platform, p) => (platform === 'win32' ? String(p).toLowerCase() : String(p));
const verTuple = (v) => String(v).split('.').map((x) => Number(x) || 0);
const cmpTuple = (a, b) => { for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (a[i] || 0) - (b[i] || 0); if (d) return d; } return 0; };
const idOf = (st) => ({ dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, mode: st.mode, uid: st.uid });
export const idKey = (r) => (r && r.id ? `${r.path}|${r.id.dev}|${r.id.ino}|${r.id.size}|${r.id.mtimeMs}|${r.id.ctimeMs}|${r.id.mode}|${r.id.uid}` : null);

// `p` really lives inside `root` (both resolved through realpath): no `..` escape, no symlinked directory in between pointing elsewhere
function insideRoot(P, platform, fs, root, p) {
  try {
    const rr = norm(platform, fs.realpathSync(root)); const rp = norm(platform, fs.realpathSync(p));
    const rel = P.relative(rr, rp);
    return !!rel && !rel.startsWith('..') && !P.isAbsolute(rel);
  } catch { return false; }
}
// posix: owner root or the current uid, and not group/other-writable (a sticky dir owned by root/uid is fine; on darwin a root:admin dir may be group-writable)
const currentGids = () => { try { return [process.getgid?.(), ...(process.getgroups?.() || [])].filter((g) => g !== undefined); } catch { return []; } };
// executable BY THIS USER: root any x bit; the owner the owner bit; a member of the file's group the group bit; everybody else the other bit (fail closed when the user is unknown)
const execOk = (st, uid, gids = []) => (uid === 0 ? (st.mode & 0o111) !== 0 : uid !== undefined && st.uid === uid ? (st.mode & 0o100) !== 0 : gids.includes(st.gid) ? (st.mode & 0o010) !== 0 : (st.mode & 0o001) !== 0);
const ownerOk = (st, uid) => st.uid === 0 || (uid !== undefined && st.uid === uid);
function dirOk(st, uid, platform) {
  if (!st.isDirectory() || st.isSymbolicLink() || !ownerOk(st, uid)) return false;
  if ((st.mode & 0o002) === 0 && (st.mode & 0o020) === 0) return true;
  if (st.mode & 0o1000) return true;   // sticky
  return platform === 'darwin' && st.uid === 0 && st.gid === MAC_ADMIN_GID && (st.mode & 0o002) === 0;
}
// every directory from the root down to (not including) the file passes dirOk
function chainOk(P, platform, fs, real, uid) {
  try { for (let d = P.dirname(real); ; d = P.dirname(d)) { if (!dirOk(fs.lstatSync(d), uid, platform)) return false; if (P.dirname(d) === d) break; } return true; } catch { return false; }
}
// -> { real, id } | null. posix: the REAL path, a regular file owned by root/uid, not group/other-writable, every directory up to the root passes dirOk.
function verifyPosix(P, platform, fs, p, uid, gids) {
  try {
    const real = fs.realpathSync(p); const st = fs.lstatSync(real);
    if (!st.isFile() || st.isSymbolicLink() || !ownerOk(st, uid) || (st.mode & 0o022) !== 0 || !execOk(st, uid, gids)) return null;   // not group/other-writable, and executable BY THIS USER
    return chainOk(P, platform, fs, real, uid) ? { real, id: idOf(st) } : null;
  } catch { return null; }
}
// Windows (every use): no ancestor of the real path is a symlink and each one still resolves to itself (a directory replaced by a link after the check is a different file)
function winChainOk(P, platform, fs, real) {
  try { for (let d = P.dirname(real); ; d = P.dirname(d)) { if (fs.lstatSync(d).isSymbolicLink() || norm(platform, fs.realpathSync(d)) !== norm(platform, d)) return false; if (P.dirname(d) === d) break; } return true; } catch { return false; }
}
// Windows package file: regular, not a symlink, real path inside the package directory
function verifyWinInRoot(P, platform, fs, root, p) {
  try {
    const st = fs.lstatSync(p);
    if (!st.isFile() || st.isSymbolicLink() || !insideRoot(P, platform, fs, root, p)) return null;
    return { real: fs.realpathSync(p), id: idOf(st) };
  } catch { return null; }
}
const isDir = (fs, p) => { try { const st = fs.lstatSync(p); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; } };

// Windows: split the hint at its versioned package directory -> { root, family, tails } | null
function splitHint(P, hint) {
  if (typeof hint !== 'string' || !P.isAbsolute(hint)) return null;
  const parsed = P.parse(hint); const segs = hint.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
  for (let i = 0; i < segs.length; i++) {
    const m = PKG_RE.exec(segs[i]); if (!m) continue;
    return { root: P.join(parsed.root, ...segs.slice(0, i)), pkgDir: P.join(parsed.root, ...segs.slice(0, i + 1)), family: { name: m[1].toLowerCase(), arch: m[3].toLowerCase(), res: m[4].toLowerCase(), pub: m[5].toLowerCase() }, tails: [segs.slice(i + 1)] };
  }
  return null;
}

// at most RAW_CAP names, streamed (opendirSync) so a huge directory is not read whole; falls back to readdirSync
function listNames(fs, root) {
  if (typeof fs.opendirSync !== 'function') return fs.readdirSync(root).slice(0, RAW_CAP);
  const d = fs.opendirSync(root); const out = [];
  try { for (let e = d.readSync(); e && out.length < RAW_CAP; e = d.readSync()) out.push(e.name); } finally { try { d.closeSync(); } catch { /* ignore */ } }
  return out;
}

// newest installed package of one family under `root` -> { list: [{ path, version, real, id }] (newest first, trusted files only), denied: bool }
function packageCandidates(P, platform, fs, { root, family, tails }) {
  let names; try { names = listNames(fs, root); } catch (e) { return { list: [], denied: !!(e && (e.code === 'EPERM' || e.code === 'EACCES')) }; }
  const found = [];
  for (const n of names) {   // the family filter comes FIRST; only then is the entry bound applied
    const m = PKG_RE.exec(String(n)); if (!m) continue;
    if (!(m[1].toLowerCase() === family.name && m[3].toLowerCase() === family.arch && m[4].toLowerCase() === family.res && m[5].toLowerCase() === family.pub)) continue;
    found.push({ name: String(n), version: m[2], tuple: verTuple(m[2]) });
  }
  found.splice(MAX_ENTRIES);
  found.sort((a, b) => cmpTuple(b.tuple, a.tuple) || (a.name < b.name ? 1 : -1));
  const list = [];
  for (const f of found.slice(0, MAX_TRIES)) {
    const dir = P.join(root, f.name); if (!isDir(fs, dir)) continue;   // a symlinked package directory is refused
    for (const t of tails) { const p = P.join(dir, ...t); const v = verifyWinInRoot(P, platform, fs, dir, p); if (v) { list.push({ path: p, version: f.version, real: v.real, id: v.id }); break; } }
  }
  return { list, denied: false };
}

// -> { path (the REAL path to spawn), id, source: 'hint'|'discovered'|null, cause, hint, tried, refused, detail }
// cause: null | HINT_STALE | MISSING | UNAVAILABLE. hint = the configured codexDesktop.codexBin. opts: { platform, env, fs, home, uid } (all injectable).
// Never throws, never writes, never executes.
export function resolveDesktopCli(hint, opts = {}) {
  const platform = opts.platform || process.platform; const env = opts.env || process.env; const fs = opts.fs || defaultFs(); const P = pathFor(platform);
  const uid = 'uid' in opts ? opts.uid : (typeof process.getuid === 'function' ? process.getuid() : undefined); const gids = 'gids' in opts ? opts.gids : currentGids();
  const tried = []; const refused = [];
  const bundleOk = (p) => { if (platform !== 'darwin') return true; const parts = String(p).split('/'); const k0 = parts.findIndex((x) => /\.app$/i.test(x)); if (k0 < 0) return true;   // NO component from the first .app down to the file's directory may be a symlink
    for (let k = k0; k < parts.length - 1; k++) if (!isDir(fs, parts.slice(0, k + 1).join('/'))) return false; return true; };
  const check = (p, root) => (!bundleOk(p) ? null : platform === 'win32' ? (root ? verifyWinInRoot(P, platform, fs, root, p) : verifyHintWin(P, platform, fs, p)) : verifyPosix(P, platform, fs, p, uid, gids));
  const out = (found, extra) => ({ path: found ? found.real : null, id: found ? found.id : null, source: found ? extra.source : null, cause: extra.cause, hint, tried, refused, detail: extra.detail });
  if (typeof hint === 'string' && hint !== '') {
    const v = check(hint, null);
    if (v) return out(v, { source: 'hint', cause: null, detail: 'the configured codexBin is usable' });
    refused.push(hint);
  }
  tried.push(String(hint || ''));
  let found = null; let denied = false;
  try {
    if (platform === 'win32') {
      const sp = splitHint(P, hint);
      // fail closed: without the hint's own package (name, architecture, publisher) there is no family to search, so nothing is guessed
      const c = sp ? packageCandidates(P, platform, fs, { root: sp.root, family: sp.family, tails: sp.tails }) : { list: [], denied: false };
      denied = c.denied; found = c.list[0] || null;
      if (found) found = { real: found.real, id: found.id, version: found.version };
    } else if (platform === 'darwin') {
      const home = opts.home ?? env.HOME ?? '';
      for (const b of [...MAC_BUNDLES, ...(home && P.isAbsolute(home) ? [P.join(home, 'Applications/Codex.app/Contents/Resources/codex')] : [])]) {
        tried.push(b); const bundle = P.dirname(P.dirname(P.dirname(b)));
        if (!isDir(fs, bundle)) { refused.push(b); continue; }   // the app bundle directory itself must be a real directory, not a symlink
        const v = check(b, null); if (v) { found = v; break; } refused.push(b);
      }
    }   // linux: no documented app location and NO PATH search: only the configured hint is used
  } catch { found = null; }
  if (found) return out(found, { source: 'discovered', cause: CAUSE.HINT_STALE, detail: `the configured codexBin is not usable; the installed CLI was discovered${found.version ? ` (package version ${found.version})` : ''}` });
  if (denied) return out(null, { cause: CAUSE.UNAVAILABLE, detail: 'the configured codexBin is not usable and the packages directory cannot be listed (permission denied)' });
  return out(null, { cause: CAUSE.MISSING, detail: 'the configured codexBin is not usable and no installed Desktop CLI was found' });
}
// the configured Windows hint is operator-trusted (no ownership model): a regular file, not a symlink
function verifyHintWin(P, platform, fs, p) {
  try {
    const sp = splitHint(P, p); const st = fs.lstatSync(p); if (!st.isFile() || st.isSymbolicLink()) return null;
    if (sp && (!isDir(fs, sp.pkgDir) || !insideRoot(P, platform, fs, sp.pkgDir, p))) return null;   // a configured package directory must be a real directory (not a symlink) and the file really inside it
    return { real: fs.realpathSync(p), id: idOf(st) };
  } catch { return null; }
}

// Immediately before a spawn: is the resolved file still the very same file (lstat dev/ino/size/mtime)? Never throws.
export function verifyIdentity(res, opts = {}) {
  if (!res || !res.path || !res.id) return false;
  try {
    const fs = opts.fs || defaultFs(); const platform = opts.platform || process.platform;
    const PP = pathFor(platform);
    if (platform === 'win32' ? !winChainOk(PP, platform, fs, res.path) : !chainOk(PP, platform, fs, res.path, 'uid' in opts ? opts.uid : (typeof process.getuid === 'function' ? process.getuid() : undefined))) return false;   // the directories are re-verified on EVERY use, not only at first resolution
    const st = fs.lstatSync(res.path);
    return st.isFile() && !st.isSymbolicLink() && st.dev === res.id.dev && st.ino === res.id.ino && st.size === res.id.size && st.mtimeMs === res.id.mtimeMs && st.ctimeMs === res.id.ctimeMs && st.mode === res.id.mode && st.uid === res.id.uid;
  } catch { return false; }
}

// Operator-facing text for a resolution (never contains more than paths already in the config / found on disk)
export function describeResolution(r) {
  if (!r) return '';
  if (r.cause === CAUSE.UNAVAILABLE) return `${CAUSE.UNAVAILABLE}: codexBin ${r.hint || '(unset)'} is not usable and the Desktop packages directory cannot be listed (permission denied): set codexDesktop.codexBin to the CLI's current path, or run the doctor from a context that can list packages`;
  if (r.cause === CAUSE.MISSING) return `${CAUSE.MISSING}: codexBin ${r.hint || '(unset)'} is not a usable file${r.refused && r.refused.length ? ' (a path that exists but is not trusted is refused: owner root/current user, not group/other-writable, no symlink)' : ''} and no installed Desktop CLI was found (reinstall/repair Codex Desktop, or set codexDesktop.codexBin to the current path)`;
  if (r.cause === CAUSE.HINT_STALE) return `${CAUSE.HINT_STALE}: codexBin ${r.hint} is not usable; using the discovered ${r.path} (update codexDesktop.codexBin at your convenience; it is never rewritten automatically)`;
  return `using ${r.path} (${r.source})`;
}

// The version decision with an explicit cause: `vd` = versionDecision() result of the adapter -> null | { code, detail }
export function versionCause(version, vd, accepted) {
  if (!vd || vd.ok) return null;
  if (/^codex_version_.*_not_accepted/.test(String(vd.reason))) return { code: CAUSE.VERSION_NOT_ACCEPTED, detail: `detected ${version}, accepted ${[].concat(accepted || []).join(',') || '(none)'}: not auto-widened; after verifying this build, add it to codexDesktop.acceptedVersions` };
  return null;
}
