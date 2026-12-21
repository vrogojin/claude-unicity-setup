// a2a-desktop-discover.mjs — find the installed Codex Desktop-bundled CLI at USE time (docs/codex-desktop-experimental.md, "CLI discovery").
//
// Why: `codexDesktop.codexBin` pins one versioned package path; a Desktop auto-update installs a NEW versioned package directory and removes the old one, so the
// pinned path stops existing. The configured value is therefore only a HINT: tried first; when it is not a usable file the installed CLI is discovered.
//
// Rules (each has a test in test/a2a-desktop-discover.test.mjs):
//   * the discovered path is NEVER written back: this module is read-only and returns a value; the binding / wake config never moves across an upgrade
//   * a discovered path is untrusted: absolute, inside the expected package root (real path), a regular file, not a symlink (a package directory that is a
//     symlink or a path whose real location leaves the root is refused); relative names and the current directory are never searched; PATH entries must be absolute
//   * bounded: at most MAX_ENTRIES directory entries are read and MAX_TRIES versions are probed per call
//   * path-agnostic: win32 and posix rules come from node:path's win32 / posix, selected by the injected platform (so Windows layouts are tested anywhere)
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';

export const CAUSE = Object.freeze({
  MISSING: 'desktop_cli_missing',                       // the hint is not usable AND discovery found nothing
  HINT_STALE: 'desktop_cli_hint_stale',                 // the hint is not usable but discovery found a CLI: working, advise
  VERSION_NOT_ACCEPTED: 'desktop_cli_version_not_accepted',
  INCOMPATIBLE: 'desktop_cli_capability_incompatible',  // the CLI runs but lacks `queue --thread --message`
});
export const MAX_ENTRIES = 512;
export const MAX_TRIES = 8;
// Appx full name: <Name>_<a.b.c.d>_<arch>_<resourceId>_<publisherId> (resourceId is usually empty: two underscores)
const PKG_RE = /^([A-Za-z0-9][A-Za-z0-9.-]*)_(\d+(?:\.\d+){1,3})_([A-Za-z0-9]+)_([A-Za-z0-9.-]*)_([a-z0-9]{10,16})$/;
// UNVERIFIED best effort for a host with NO usable hint at all (the hint's own package name is used whenever there is one)
const DEFAULT_WIN_FAMILY = /^OpenAI\.Codex$/i;
const DEFAULT_WIN_TAILS = Object.freeze([['app', 'resources', 'codex.exe'], ['resources', 'codex.exe'], ['codex.exe']]);
const MAC_BUNDLES = Object.freeze(['/Applications/Codex.app/Contents/Resources/codex']);

const defaultFs = () => ({ lstatSync: nodeFs.lstatSync, statSync: nodeFs.statSync, realpathSync: nodeFs.realpathSync, readdirSync: nodeFs.readdirSync });
const pathFor = (platform) => (platform === 'win32' ? nodePath.win32 : nodePath.posix);
const norm = (platform, p) => (platform === 'win32' ? String(p).toLowerCase() : String(p));
const verTuple = (v) => String(v).split('.').map((x) => Number(x) || 0);
const cmpTuple = (a, b) => { for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (a[i] || 0) - (b[i] || 0); if (d) return d; } return 0; };

// `p` really lives inside `root` (both resolved through realpath): no `..` escape, no symlinked directory in between pointing elsewhere
function insideRoot(P, platform, fs, root, p) {
  try {
    const rr = norm(platform, fs.realpathSync(root)); const rp = norm(platform, fs.realpathSync(p));
    const rel = P.relative(rr, rp);
    return !!rel && !rel.startsWith('..') && !P.isAbsolute(rel);
  } catch { return false; }
}
// the file is a regular file (lstat: a symlink at the file itself is refused) and its real path stays inside `root`
function trustedFileInRoot(P, platform, fs, root, p) {
  try {
    const st = fs.lstatSync(p);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    if (platform !== 'win32' && (st.mode & 0o022) !== 0) return false;   // writable by group/other: not trusted
    return insideRoot(P, platform, fs, root, p);
  } catch { return false; }
}
const isDir = (fs, p) => { try { const st = fs.lstatSync(p); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; } };

// The configured hint is operator-trusted (as before): usable = it exists and is a regular file (a symlink to a file is the operator's choice)
function hintUsable(fs, hint) { try { return typeof hint === 'string' && hint !== '' && fs.statSync(hint).isFile(); } catch { return false; } }

// Windows: split the hint at its versioned package directory -> { root, family:{name,arch,res,pub}, tail } | null
function splitHint(P, hint) {
  if (typeof hint !== 'string' || !P.isAbsolute(hint)) return null;
  const parsed = P.parse(hint); const segs = hint.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
  for (let i = 0; i < segs.length; i++) {
    const m = PKG_RE.exec(segs[i]); if (!m) continue;
    return { root: P.join(parsed.root, ...segs.slice(0, i)), family: { name: m[1].toLowerCase(), arch: m[3].toLowerCase(), res: m[4].toLowerCase(), pub: m[5].toLowerCase() }, tails: [segs.slice(i + 1)] };
  }
  return null;
}

// newest installed package of one family under `root` -> [{ path, version, dir }] (newest first, only trusted regular files, at most MAX_TRIES probed)
function packageCandidates(P, platform, fs, { root, family, familyRe, tails }) {
  let names; try { names = fs.readdirSync(root); } catch { return []; }
  const found = [];
  for (const n of names.slice(0, MAX_ENTRIES)) {
    const m = PKG_RE.exec(String(n)); if (!m) continue;
    if (family ? !(m[1].toLowerCase() === family.name && m[3].toLowerCase() === family.arch && m[4].toLowerCase() === family.res && m[5].toLowerCase() === family.pub) : !familyRe.test(m[1])) continue;
    found.push({ name: String(n), version: m[2], tuple: verTuple(m[2]) });
  }
  found.sort((a, b) => cmpTuple(b.tuple, a.tuple) || (a.name < b.name ? 1 : -1));
  const out = [];
  for (const f of found.slice(0, MAX_TRIES)) {
    const dir = P.join(root, f.name); if (!isDir(fs, dir)) continue;   // a symlinked package directory is refused
    for (const t of tails) { const p = P.join(dir, ...t); if (trustedFileInRoot(P, platform, fs, dir, p)) { out.push({ path: p, version: f.version, dir: f.name }); break; } }
  }
  return out;
}

// -> { path, source: 'hint'|'discovered'|null, cause: null|CAUSE.HINT_STALE|CAUSE.MISSING, hint, tried: [..], detail }
// hint = the configured codexDesktop.codexBin. opts: { platform, env, fs, home } (all injectable). Never throws, never writes, never executes.
export function resolveDesktopCli(hint, opts = {}) {
  const platform = opts.platform || process.platform; const env = opts.env || process.env; const fs = opts.fs || defaultFs(); const P = pathFor(platform);
  const tried = [];
  if (hintUsable(fs, hint)) return { path: hint, source: 'hint', cause: null, hint, tried, detail: 'the configured codexBin is usable' };
  tried.push(String(hint || ''));
  let found = null;
  try {
    if (platform === 'win32') {
      const sp = splitHint(P, hint);
      const cands = sp ? packageCandidates(P, platform, fs, { root: sp.root, family: sp.family, tails: sp.tails })
        : packageCandidates(P, platform, fs, { root: P.join(env.ProgramFiles || 'C:\\Program Files', 'WindowsApps'), familyRe: DEFAULT_WIN_FAMILY, tails: DEFAULT_WIN_TAILS });
      found = cands[0] || null;
    } else {
      const home = opts.home ?? env.HOME ?? '';
      const bundles = platform === 'darwin' ? [...MAC_BUNDLES, ...(home && P.isAbsolute(home) ? [P.join(home, 'Applications/Codex.app/Contents/Resources/codex')] : [])] : [];
      for (const b of bundles) { tried.push(b); const root = P.dirname(P.dirname(P.dirname(b))); if (trustedFileInRoot(P, platform, fs, root, b)) { found = { path: b }; break; } }
      if (!found) {   // PATH: absolute directories only (an empty or relative entry means the current directory: never searched)
        for (const d of String(env.PATH || '').split(P.delimiter).slice(0, 64)) {
          if (!d || !P.isAbsolute(d)) continue;
          const p = P.join(d, 'codex'); tried.push(p);
          try { const st = fs.lstatSync(p); const real = fs.realpathSync(p); const rs = fs.statSync(real); if ((st.isFile() || st.isSymbolicLink()) && rs.isFile() && (rs.mode & 0o022) === 0 && (rs.mode & 0o111) !== 0) { found = { path: p }; break; } } catch { /* next */ }
        }
      }
    }
  } catch { found = null; }
  if (found) return { path: found.path, source: 'discovered', cause: CAUSE.HINT_STALE, hint, tried, detail: `the configured codexBin is not a file; the installed CLI was discovered${found.version ? ` (package version ${found.version})` : ''}` };
  return { path: null, source: null, cause: CAUSE.MISSING, hint, tried, detail: 'the configured codexBin is not a file and no installed Desktop CLI was found' };
}

// Operator-facing text for a resolution (never contains more than paths already in the config / found on disk)
export function describeResolution(r) {
  if (!r) return '';
  if (r.cause === CAUSE.MISSING) return `${CAUSE.MISSING}: codexBin ${r.hint || '(unset)'} does not exist and no installed Desktop CLI was found (reinstall/repair Codex Desktop, or set codexDesktop.codexBin to the current path)`;
  if (r.cause === CAUSE.HINT_STALE) return `${CAUSE.HINT_STALE}: codexBin ${r.hint} does not exist; using the discovered ${r.path} (working; update codexDesktop.codexBin at your convenience, it is never rewritten automatically)`;
  return `using ${r.path} (${r.source})`;
}

// The version decision with an explicit cause: `vd` = versionDecision() result of the adapter -> null | { code, detail }
export function versionCause(version, vd, accepted) {
  if (!vd || vd.ok) return null;
  if (/^codex_version_.*_not_accepted/.test(String(vd.reason))) return { code: CAUSE.VERSION_NOT_ACCEPTED, detail: `detected ${version}, accepted ${[].concat(accepted || []).join(',') || '(none)'}: not auto-widened; after verifying this build, add it to codexDesktop.acceptedVersions` };
  return null;
}
