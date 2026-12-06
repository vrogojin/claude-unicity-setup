// a2a-safe-dir.mjs - THE one gate for every directory an UNSANDBOXED process (worker, bridge, thread runtime) creates files in, moves files into, lists or deletes
// from by listing (debris directories: `.staging`, `.quarantine`, `threads/tmp`). Review round 22 (H1): the sandboxed session can write under `.claude/agent/a2a/`, so
// it can replace such a directory by a symlink (`session-answers/.quarantine -> ~/anything`). Following it would let the worker delete or plant files anywhere the user
// can write. Rules (safeDebrisDir):
//   * the trusted `root` ITSELF is lstat()ed (a real directory, never a symlink) and its realpath must equal the expected one (`rootReal`, else
//     realpath(parent of root) + basename(root)): a session that replaced `.claude/agent/a2a` by a symlink is refused (round 23, item 7)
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
import { lstatSync, fstatSync, statSync, openSync, closeSync, mkdirSync, realpathSync, constants as FS } from 'node:fs';
import { join, dirname, resolve, sep, basename } from 'node:path';

const ON_WIN = process.platform === 'win32';
export const myUid = () => (typeof process.getuid === 'function' ? process.getuid() : null);
const reported = new Set();
// recent refusals (bounded, newest last) - surfaced in worker-status.json / a2a-doctor, because bridge-managed workers discard stderr
const recent = []; const RECENT_MAX = 20; let refusals = 0;
export const unsafeDirEvents = () => ({ count: refusals, recent: recent.slice() });
let reporter = (m) => { try { process.stderr.write(`[a2a] ${m}\n`); } catch { /* no stderr */ } };
export function setUnsafeDirReporter(fn) { const old = reporter; reporter = typeof fn === 'function' ? fn : old; return old; }
export function reportUnsafeDir(dir, reason) {
  refusals++; if (!recent.some((r) => r.dir === dir && r.reason === reason)) { recent.push({ dir, reason, at: new Date().toISOString() }); if (recent.length > RECENT_MAX) recent.shift(); }
  const k = `${dir}|${reason}`; if (reported.has(k)) return false;
  if (reported.size >= 1000) reported.clear();
  reported.add(k); try { reporter(`refusing directory ${dir}: ${reason} (nothing is created, moved or deleted there)`); } catch { /* best effort */ }
  return true;
}
export const _resetUnsafeReportsForTest = () => { reported.clear(); recent.length = 0; refusals = 0; };
// the trusted root itself: a real directory (lstat, never a symlink) whose realpath is the expected one -> null | reason
function verifyRoot(root, rootReal) {
  const r = resolve(root);
  let st; try { st = lstatSync(r); } catch (e) { return `root_${e.code || 'unreadable'}:${r}`; }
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
    let st; try { st = lstatSync(p); } catch (e) { return `parent_${e.code || 'unreadable'}:${p}`; }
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
export function _forceNoProcfsForTest(v) { const old = noProcfs; noProcfs = !!v; return old; }
const OPEN_FLAGS = FS.O_RDONLY | (FS.O_DIRECTORY || 0) | (FS.O_NOFOLLOW || 0);

// -> { ok: true, dir, path, join(name), same(), close() } | { ok: false, reason, absent? }
//   `root`   trusted anchor (default: the directory's parent - then only the directory itself is judged)
//   `create` mkdir 0700 when absent    `strict` (default true) owner + mode checks    `uid` injectable (null = no owner check)
//   `rootReal` the expected realpath of `root` (default: realpath of root's parent + its base name)
export function safeDebrisDir(dir, { root = dirname(dir), rootReal = null, create = false, strict = true, uid = myUid(), report = true } = {}) {
  const refuse = (reason) => { if (report) reportUnsafeDir(dir, reason); else { refusals++; } return { ok: false, reason }; };
  const rr = verifyRoot(root, rootReal); if (rr) return refuse(rr);
  const pr = verifyParents(dir, root); if (pr) return refuse(pr);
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
// throwing form for writers (stage/quarantine): -> handle, or throws code E_UNSAFE_DIR
export function openSafeDir(dir, opts) {
  const h = safeDebrisDir(dir, opts);
  if (!h.ok) throw Object.assign(new Error(`unsafe directory ${dir}: ${h.reason}`), { code: 'E_UNSAFE_DIR', reason: h.reason });
  return h;
}
// lstat-only gate for a CANONICAL directory (session-answers / session-prompts) before an exact-name unlink by path: the trusted root and the directory itself
// must be real directories (no owner/mode check: main-era installs may have other modes). -> null (ok, or absent) | reason. Reported once like any refusal.
export function canonicalDirRefusal(dir, { root = dirname(dir), report = true } = {}) {
  const h = safeDebrisDir(dir, { root, strict: false, report });
  if (h.ok) { h.close(); return null; }
  return h.absent ? null : h.reason;
}
// O_NOFOLLOW for a single-file write (0 where the platform has none, e.g. Windows): an ELOOP refusal is the caller's to report
export const O_NOFOLLOW = FS.O_NOFOLLOW ?? 0;
