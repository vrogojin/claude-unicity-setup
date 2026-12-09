// a2a-safe-dir.mjs - THE one gate for every directory an UNSANDBOXED process (worker, bridge, thread runtime) creates files in, moves files into, lists or deletes
// from by listing (debris directories: `.staging`, `.quarantine`, `threads/tmp`). Review round 22 (H1): the sandboxed session can write under `.claude/agent/a2a/`, so
// it can replace such a directory by a symlink (`session-answers/.quarantine -> ~/anything`). Following it would let the worker delete or plant files anywhere the user
// can write. Rules (safeDebrisDir):
//   * the trusted `root` ITSELF is lstat()ed (a real directory, never a symlink) and its realpath must equal the expected one (`rootReal`, else
//     realpath(parent of root) + basename(root)): a session that replaced `.claude/agent/a2a` by a symlink is refused (round 23, item 7). An OPERATOR-chosen root
//     (the bridge directory: A2A_BRIDGE_DIR or its documented default) that is itself a symlink is legitimate (dotfile managers): resolveOperatorRoot() resolves it
//     ONCE with realpath (logged at info level) and the realpath is the trusted root from then on; symlinks BELOW it stay refused (round 25, item 3)
//   * a MISSING root or parent (deleted / moved project) is `absent`, not a refusal: nothing to do there, nothing reported (round 25, item 4)
//   * every path component strictly BELOW the caller's trusted `root` and ABOVE the directory is lstat()ed: a real directory, never a symlink
//   * the directory itself is lstat()ed (never stat): a real directory (not a symlink), owned by our uid (process.getuid; skipped where there is none, e.g. Windows) and
//     not group/world-writable (mode & 022 == 0; skipped on Windows). Absent + `create` -> mkdir mode 0700 (non-recursive: the parents were verified), then judged again
//   * it is then OPENED with O_DIRECTORY|O_NOFOLLOW (where the platform has them) and the opened handle's dev/ino must equal the lstat result
//   * on Linux the operations a caller makes THROUGH THE HANDLE (`h.join(name)` / `h.path`: the sweep's lstat/unlink, the quarantine and migration renames' target
//     side, stageFile's temporary) go through `/proc/self/fd/<fd>/<name>`, i.e. through the verified OPEN directory: renaming the path away and planting a symlink
//     afterwards cannot redirect THOSE. Operations a caller makes by plain path (the canonical file a rename moves FROM, exact-name canonical unlinks, fsync by
//     path) are not anchored. Elsewhere `same()` re-verifies (lstat + dev/ino + parents) and callers call it before each destructive step.
//   THREAT MODEL: this gate defends against accidents, stale/forged files and STATIC symlink planting. It is NOT a boundary against a hostile same-user session that
//   races it (parents can be swapped between the checks and the operation; see docs/a2a-identity-model.md "Threat model and known residuals" and docs/TECH-DEBT.md).
//   * a refused directory is reported ONCE per (path, reason) and nothing is done in it. Callers that list and delete never remove a directory entry recursively: they
//     unlink non-directories only (unlink never follows a symlink) and leave sub-directories alone (counted as refused).
import { lstatSync, fstatSync, statSync, openSync, closeSync, mkdirSync, realpathSync, existsSync, constants as FS } from 'node:fs';
import { join, dirname, resolve, sep, basename } from 'node:path';

const ON_WIN = process.platform === 'win32';
// The current uid, or null where the platform has none.
export const myUid = () => (typeof process.getuid === 'function' ? process.getuid() : null);
const reported = new Set();
// recent refusals (bounded, newest last) - surfaced in worker-status.json / a2a-doctor, because bridge-managed workers discard stderr
const recent = []; const RECENT_MAX = 20; let refusals = 0;
// Snapshot of refused-directory events (total count plus recent entries), surfaced in worker status and the doctor.
export const unsafeDirEvents = () => ({ count: refusals, recent: recent.slice() });
let reporter = (m) => { try { process.stderr.write(`[a2a] ${m}\n`); } catch { /* no stderr */ } };
// Replace the sink that reports refused directories; returns the previous one.
export function setUnsafeDirReporter(fn) { const old = reporter; reporter = typeof fn === 'function' ? fn : old; return old; }
/** Returns an operator-actionable hint (what to check or fix) for a directory refusal reason code. */
export function unsafeDirHint(reason) {
  const r = String(reason || '');
  if (r.startsWith('root_is_symlink')) return 'the trusted state directory itself is a symlink: for the bridge directory point A2A_BRIDGE_DIR at the real path (a symlink at the configured bridge path is resolved once at startup); a project\'s .claude/agent/a2a must be a real directory. Remove the symlink if you did not create it';
  if (/symlink/.test(r)) return 'remove the symlink if you did not create it (nothing was followed), or point the setting at the real path';
  if (/owner_uid|writable/.test(r)) return 'the directory must be owned by this user and not group/world-writable (chmod 700); fix or remove it if you did not create it';
  if (/not_a_directory/.test(r)) return 'a non-directory sits where a directory is expected; remove it if you did not create it';
  return 'inspect the path; nothing was created, moved or deleted there';
}
// Record a refused directory and report it once per (path, reason) with an actionable hint; returns true when newly reported.
export function reportUnsafeDir(dir, reason) {
  refusals++;
  // the newest occurrence of each (dir, reason) is kept with its LATEST timestamp (a2a-doctor flags only recent refusals; round 25, item 8)
  const at = new Date().toISOString(); const i = recent.findIndex((r) => r.dir === dir && r.reason === reason);
  if (i >= 0) recent.splice(i, 1); recent.push({ dir, reason, at }); if (recent.length > RECENT_MAX) recent.shift();
  const k = `${dir}|${reason}`; if (reported.has(k)) return false;
  if (reported.size >= 1000) reported.clear();
  reported.add(k); try { reporter(`refusing directory ${dir}: ${reason} (nothing is created, moved or deleted there) - ${unsafeDirHint(reason)}`); } catch { /* best effort */ }
  return true;
}
// OPERATOR-CHOSEN ROOT (round 25, item 3): a symlink AT the configured path (A2A_BRIDGE_DIR / the default bridge directory) is the operator's choice. Resolve it ONCE
// (cached per configured path) with realpath and log the resolved path at info level; the caller uses the realpath as its trusted root, so nothing above it is walked
// and every symlink BELOW it is still refused. A dangling symlink is returned unchanged (and refused later). Never used for a project's .claude/agent/a2a.
const operatorRoots = new Map();
let infoLog = (m) => { try { process.stderr.write(`[a2a] ${m}\n`); } catch { /* no stderr */ } };
// Replace the info logger used when an operator-chosen root symlink is resolved; returns the previous one.
export function setOperatorRootLogger(fn) { const old = infoLog; infoLog = typeof fn === 'function' ? fn : old; return old; }
// Resolve a symlink at an operator-configured root once (cached) to its realpath, to serve as the trusted root; symlinks below it are still refused.
export function resolveOperatorRoot(p) {
  const r = resolve(p); if (operatorRoots.has(r)) return operatorRoots.get(r);
  let out = r;
  try {
    if (lstatSync(r).isSymbolicLink()) {
      out = realpathSync(r);
      try { infoLog(`info: the configured state directory ${r} is a symlink; using its resolved path ${out} as the trusted root (symlinks below it are still refused)`); } catch { /* best effort */ }
    }
  } catch { out = r; /* absent (created later) or dangling: unchanged */ }
  if (operatorRoots.size >= 100) operatorRoots.clear();
  if (out !== r || existsSync(r)) operatorRoots.set(r, out);   // an absent path is not cached: it may be created (or symlinked) before the next call
  return out;
}
// Test seam: clear the dedupe set and the refusal counters.
export const _resetUnsafeReportsForTest = () => { reported.clear(); recent.length = 0; refusals = 0; };
// the trusted root itself: a real directory (lstat, never a symlink) whose realpath is the expected one -> null | reason
// A missing root returns ABSENT (round 25, item 4): a deleted/moved project is "nothing there", never an unsafe directory.
const ABSENT = 'absent';
function verifyRoot(root, rootReal) {
  const r = resolve(root);
  let st; try { st = lstatSync(r); } catch (e) { return e.code === 'ENOENT' || e.code === 'ENOTDIR' ? ABSENT : `root_${e.code || 'unreadable'}:${r}`; }
  if (st.isSymbolicLink()) return `root_is_symlink:${r}`;
  if (!st.isDirectory()) return `root_not_a_directory:${r}`;
  let real; let want;
  try { real = realpathSync(r); want = rootReal ? resolve(rootReal) : join(realpathSync(dirname(r)), basename(r)); } catch (e) { return `root_realpath_${e.code || 'failed'}:${r}`; }
  if (real !== want) return `root_realpath_mismatch:${r}`;
  return null;
}

// components strictly between `root` and `dir` -> null if all are real directories, else the reason
function verifyParents(dir, root) {
  const r = resolve(root); const d = resolve(dir);
  if (d === r || !d.startsWith(r.endsWith(sep) ? r : r + sep)) return 'outside_trusted_root';
  for (let p = dirname(d); p !== r; p = dirname(p)) {
    let st; try { st = lstatSync(p); } catch (e) { return e.code === 'ENOENT' ? ABSENT : `parent_${e.code || 'unreadable'}:${p}`; }
    if (st.isSymbolicLink()) return `parent_is_symlink:${p}`;
    if (!st.isDirectory()) return `parent_not_a_directory:${p}`;
  }
  return null;
}
function judge(st, { uid, strict }) {
  if (st.isSymbolicLink()) return 'is_a_symlink';
  if (!st.isDirectory()) return 'not_a_directory';
  if (!strict) return null;
  if (uid != null && st.uid !== uid) return `owner_uid_${st.uid}_not_${uid}`;
  if (!ON_WIN && (st.mode & 0o022)) return `group_or_world_writable_mode_${(st.mode & 0o777).toString(8)}`;
  return null;
}
let noProcfs = false;   // test seam: force the non-procfs (macOS/Windows) fallback path
// Test seam: force the non-procfs (macOS/Windows) code path; returns the previous setting.
export function _forceNoProcfsForTest(v) { const old = noProcfs; noProcfs = !!v; return old; }
const OPEN_FLAGS = FS.O_RDONLY | (FS.O_DIRECTORY || 0) | (FS.O_NOFOLLOW || 0);

// -> { ok: true, dir, path, join(name), same(), close() } | { ok: false, reason, absent? }
//   `root`   trusted anchor (default: the directory's parent - then only the directory itself is judged)
//   `create` mkdir 0700 when absent    `strict` (default true) owner + mode checks    `uid` injectable (null = no owner check)
//   `rootReal` the expected realpath of `root` (default: realpath of root's parent + its base name)
/** Verifies the trusted root, every parent and the directory (real directory, our uid, not group/world-writable; optionally created 0700) and returns an open handle or a refusal reason; on Linux handle operations go through /proc/self/fd, elsewhere through the path re-checked by same(), and the model is static symlink planting, not a same-user session racing the checks. */
export function safeDebrisDir(dir, { root = dirname(dir), rootReal = null, create = false, strict = true, uid = myUid(), report = true } = {}) {
  const refuse = (reason) => { if (report) reportUnsafeDir(dir, reason); else { refusals++; } return { ok: false, reason }; };
  const gone = { ok: false, reason: ABSENT, absent: true };
  const rr = verifyRoot(root, rootReal); if (rr === ABSENT) return gone; if (rr) return refuse(rr);
  const pr = verifyParents(dir, root); if (pr === ABSENT) return gone; if (pr) return refuse(pr);
  let st; try { st = lstatSync(dir); } catch (e) {
    if (e.code !== 'ENOENT') return refuse(`lstat_${e.code || 'failed'}`);
    if (!create) return { ok: false, reason: 'absent', absent: true };
    try { mkdirSync(dir, { mode: 0o700 }); } catch (e2) { if (e2.code !== 'EEXIST') return refuse(`mkdir_${e2.code || 'failed'}`); }
    try { st = lstatSync(dir); } catch (e3) { return refuse(`lstat_${e3.code || 'failed'}`); }
  }
  const bad = judge(st, { uid, strict }); if (bad) return refuse(bad);
  let fd = null;
  if (!ON_WIN) {
    try { fd = openSync(dir, OPEN_FLAGS); } catch (e) { return refuse(`open_${e.code || 'failed'}`); }
    let fst; try { fst = fstatSync(fd); } catch (e) { try { closeSync(fd); } catch {} return refuse(`fstat_${e.code || 'failed'}`); }
    if (!fst.isDirectory() || fst.dev !== st.dev || fst.ino !== st.ino) { try { closeSync(fd); } catch {} return refuse('replaced_while_opening'); }
  }
  // Linux: operate THROUGH the open descriptor (immune to a later swap of the path); elsewhere through the path, re-verified by same()
  let path = dir; let viaFd = false;
  if (fd !== null && !noProcfs) { const p = `/proc/self/fd/${fd}`; try { const ps = statSync(p); if (ps.dev === st.dev && ps.ino === st.ino) { path = p; viaFd = true; } } catch { /* no procfs */ } }
  const h = {
    ok: true, dir, path, viaFd, dev: st.dev, ino: st.ino,
    join: (name) => join(path, name),
    same() {
      if (viaFd) return true;
      if (verifyRoot(root, rootReal) || verifyParents(dir, root)) return false;
      try { const s = lstatSync(dir); return !s.isSymbolicLink() && s.isDirectory() && s.dev === st.dev && s.ino === st.ino; } catch { return false; }
    },
    close() { if (fd !== null) { try { closeSync(fd); } catch {} fd = null; } },
  };
  return h;
}
/** Throwing form of safeDebrisDir for writers (staging, quarantine): returns the verified handle or throws an error with code E_UNSAFE_DIR, so a refused directory is never written to. */
export function openSafeDir(dir, opts) {
  const h = safeDebrisDir(dir, opts);
  if (!h.ok && h.absent) throw Object.assign(new Error(`directory ${dir} (or its trusted root) does not exist`), { code: 'ENOENT', reason: h.reason });
  if (!h.ok) throw Object.assign(new Error(`unsafe directory ${dir}: ${h.reason} - ${unsafeDirHint(h.reason)}`), { code: 'E_UNSAFE_DIR', reason: h.reason });
  return h;
}
// lstat-only gate for a CANONICAL directory (session-answers / session-prompts) before an exact-name unlink by path: the trusted root and the directory itself
// must be real directories (no owner/mode check: main-era installs may have other modes). -> null (ok, or absent) | reason. Reported once like any refusal.
/** lstat-only gate that the trusted root and a canonical directory are real directories before an exact-name unlink, returning null when ok or absent and otherwise the refusal reason. */
export function canonicalDirRefusal(dir, { root = dirname(dir), report = true } = {}) {
  const h = safeDebrisDir(dir, { root, strict: false, report });
  if (h.ok) { h.close(); return null; }
  return h.absent ? null : h.reason;
}
// O_NOFOLLOW for a single-file write (0 where the platform has none, e.g. Windows): an ELOOP refusal is the caller's to report
export const O_NOFOLLOW = FS.O_NOFOLLOW ?? 0;
