// a2a-hook-release.mjs - the operator's explicit exit from a frozen intake, and the safe access to the hook-lock directory it needs.
//
// A hook run whose termination cannot be proven keeps ALL hooks frozen (a classifier scans every unclassified message, so a possibly-alive run could classify
// concurrently with the next hook). `sphere-daemon.mjs hook-release --id <hash10|record id> [--yes]` is the ONE way out other than proof. The operator's
// authority is bound to ONE EXECUTION: the release marker (`hook-<hash>.release`, 0600, create-once) carries the lock's `token` and `execTag` and is honoured
// only for a lock with exactly that generation; a marker for any other run (an earlier one already proven gone, a later attempt) is stale and discarded.
//   hookHash / hookLockFileOf     THE id -> file mapping of the per-record hook lock: hook-<sha1(record id)[0..24]>.hooklock (daemon, doctor text and CLI agree)
//   safeLocksDir(root)            the locks directory through the safe-directory gate (a2a-safe-dir.mjs): a symlink, a foreign owner or a group/world-writable
//                                 directory is REFUSED (the caller keeps its intake frozen and reports it), never followed
//   lockEntryProblem(h, name) / entryProblemAt(path)   a lock/marker entry must be a regular, single-link file owned by us and not group/world-accessible
//   readMarker / removeMarker / writeMarker / markerMatches    the marker file (validated: ownership, mode, size, JSON schema)
//   hookRelease(project, id, yes, deps)  the CLI verb (deps injected by the daemon module: pidfile check, compare-and-set removal, create-once publish)
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, unlinkSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { safeDebrisDir, myUid } from './a2a-safe-dir.mjs';
import { Inbox, inboxRootFor } from './a2a-inbox.mjs';

export const hookHash = (id) => createHash('sha1').update(String(id)).digest('hex').slice(0, 24);
export const hookLockFileOf = (dir, id) => join(dir, `hook-${hookHash(id)}.hooklock`);
export const markerNameOf = (hash) => `hook-${hash}.release`;
export const safeLocksDir = (locksDir) => safeDebrisDir(locksDir, { strict: true, report: true });
const ON_WIN = process.platform === 'win32';
const MARKER_MAX = 1024;

// -> null | reason. ONE rule set for every lock/marker entry, at startup AND at acquire time: never followed, never removed when unsafe.
export const lockEntryProblem = (h, name, opts) => entryProblemAt(h.join(name), opts);
export function entryProblemAt(path, { uid = myUid() } = {}) {
  let st; try { st = lstatSync(path); } catch (e) { return e.code === 'ENOENT' ? 'absent' : `lstat_${e.code || 'failed'}`; }
  if (st.isSymbolicLink()) return 'symlink';
  if (!st.isFile()) return 'not_a_regular_file';
  if (st.nlink > 1) return 'hardlinked';
  if (!ON_WIN && uid !== null && st.uid !== uid) return `owner_uid_${st.uid}`;
  if (!ON_WIN && (st.mode & 0o077) !== 0) return 'mode_not_private';
  return null;
}

export const markerMatches = (m, gen) => m.token === (gen?.token ?? null) && m.execTag === (gen?.execTag ?? null);
// -> { absent: true } | { ok: false, reason } | { ok: true, marker }
export function readMarker(h, hash) {
  const name = markerNameOf(hash); const p = lockEntryProblem(h, name);
  if (p === 'absent') return { absent: true };
  if (p) return { ok: false, reason: p };
  let text; try { text = readFileSync(h.join(name), 'utf-8'); } catch (e) { return { ok: false, reason: `read_${e.code || 'failed'}` }; }
  if (text.length > MARKER_MAX) return { ok: false, reason: 'too_large' };
  let m; try { m = JSON.parse(text); } catch { return { ok: false, reason: 'not_json' }; }
  const okStr = (v) => v === null || typeof v === 'string';
  if (!m || typeof m !== 'object' || m.v !== 1 || m.hash !== hash || !okStr(m.token) || !okStr(m.execTag) || !Number.isFinite(m.at)) return { ok: false, reason: 'bad_schema' };
  return { ok: true, marker: m };
}
// -> true when the marker is gone afterwards (absent counts), false when it could not be removed
export function removeMarker(h, hash) { try { unlinkSync(h.join(markerNameOf(hash))); return true; } catch (e) { return e.code === 'ENOENT'; } }
export function writeMarker(h, hash, rec, createExclusive) {
  return createExclusive(h.join(markerNameOf(hash)), `${JSON.stringify({ v: 1, hash, token: rec.token ?? null, execTag: rec.execTag ?? null, at: Date.now() })}\n`);
}

// deps: { pidAlive(projectPath) -> bool, heartbeatFresh(projectPath) -> bool, degradedFlags(projectPath) -> string[], ownerAlive(lockRecord) -> bool,
//         removeIfUnchanged(file, text) -> bool, createExclusive(path, data) -> bool }
export function hookRelease(projectDir, idArg, yes, deps) {
  const want = String(idArg || '').toLowerCase();
  if (!/^[0-9a-f]{8,64}$/.test(want)) return { rc: 64, msg: 'hook-release: --id must be 8-64 hex characters: the hash shown by the doctor (hook_termination_unproven:<hash>) or a full record id' };
  let real; try { real = realpathSync(projectDir); } catch (e) { return { rc: 1, msg: `hook-release: cannot resolve the project path (${e.message})` }; }
  // The daemon's pidfile and heartbeat are keyed by the path it was STARTED with, whichever spelling the operator types now: a daemon is considered running when
  // either spelling shows a live pidfile or a fresh heartbeat. Uncertain = running: the marker route is always safe (consumed by the daemon, or by the next start).
  const spellings = real === projectDir ? [projectDir] : [projectDir, real];
  const running = spellings.some((p) => deps.pidAlive(p) || deps.heartbeatFresh(p));
  const flags = spellings.flatMap((p) => deps.degradedFlags(p) || []);
  let dir; try { dir = new Inbox(inboxRootFor(real), { create: false }).dirs.locks; } catch (e) { return { rc: 1, msg: `hook-release: no spool for this project (${e.message})` }; }
  const h = safeLocksDir(dir);
  if (!h.ok) return { rc: 1, msg: `hook-release: the locks directory is not safe to use (${h.reason}); nothing was touched` };
  try {
    let names; try { names = readdirSync(h.path).filter((f) => f.endsWith('.hooklock')); } catch (e) { return { rc: 1, msg: `hook-release: cannot list ${dir} (${e.message})` }; }
    const full = want.length === 64 ? hookHash(want) : null;
    const hit = names.filter((f) => { const x = f.slice(5, 29); return x === full || x.startsWith(want); });
    if (hit.length !== 1) return { rc: 1, msg: `hook-release: ${hit.length ? 'ambiguous' : 'no hook lock matches'} ${want} (locks: ${names.map((f) => f.slice(5, 15)).join(', ') || 'none'})` };
    const file = join(dir, hit[0]); const hash = hit[0].slice(5, 29);
    const bad = lockEntryProblem(h, hit[0]); if (bad) return { rc: 1, msg: `hook-release: the lock entry is not safe to use (${bad}); nothing was touched` };
    let text; try { text = readFileSync(h.join(hit[0]), 'utf-8'); } catch (e) { return { rc: 1, msg: `hook-release: cannot read the lock (${e.message})` }; }
    let rec = {}; try { const j = JSON.parse(text); if (j && typeof j === 'object' && !Array.isArray(j)) rec = j; } catch { /* a damaged lock (or JSON null/array/scalar): the empty, evidence-free generation */ }
    const info = `lock ${file}\n  phase=${rec.phase} execTag=${rec.execTag || 'none'} pgid=${rec.pgid ?? 'none'} owner pid=${rec.pid} token=${String(rec.token || 'none').slice(0, 8)}`;
    // While a daemon runs, only a lock IT reports as unresolved can be released (held/terminating, or listed in its degraded flags, or evidence-free): the lock of
    // an ACTIVE run must never be released by the verb.
    const noEvidence = !rec.execTag && !Number.isFinite(rec.pgid);
    // The lock's OWN recorded owner (daemon pid + start token) is the last word on "is a daemon running": a daemon started through another spelling of the path leaves no
    // pidfile or heartbeat under THIS spelling, yet the lock it holds names it. A live owner means the marker route, never the direct removal.
    const ownerLive = !running && !!deps.ownerAlive?.(rec); const viaMarker = running || ownerLive;
    if (viaMarker && !noEvidence && !['held', 'terminating'].includes(rec.phase) && !flags.some((f) => f.endsWith(`:${hash.slice(0, 10)}`) && /^hook_/.test(f))) return { rc: 1, msg: `${info}\nhook-release: the running daemon does not report this lock as unresolved (phase ${rec.phase}): it is an active or self-recovering run, nothing to release (if the daemon was started through another spelling of the project path, use that spelling to see its flags)` };
    if (!yes) return { rc: 2, msg: `${info}\nWARNING: releasing a run that is still alive lets two classifiers evaluate the same unclassified messages. Verify first that NO process of that run is alive (bash on-dm.sh, classify-inbound.sh, node a2a-inbox.mjs, agent-registry.sh; processes carrying --a2a-exec=${rec.execTag || '<tag>'}), then repeat with --yes. The release applies to THIS execution only.` };
    if (viaMarker) {
      if (!writeMarker(h, hash, rec, deps.createExclusive)) {
        const ex = readMarker(h, hash);   // an existing marker counts only if it is for THIS execution: a stale one is replaced, never reported as success
        if (ex.ok && markerMatches(ex.marker, rec)) return { rc: 0, msg: `${info}\nrelease already requested for this execution` };
        if (!removeMarker(h, hash) || !writeMarker(h, hash, rec, deps.createExclusive)) return { rc: 1, msg: `${info}\nhook-release: an older release marker could not be replaced; NOT requested` };
      }
      return { rc: 0, msg: `${info}\nrelease requested for this execution: the running daemon applies it on its next probe (within ${Math.round((parseInt(process.env.A2A_HELD_REPROBE_MS || '', 10) || 60000) / 1000)} s) and re-runs the record` };
    }
    // no daemon: compare-and-set on the lock that was INSPECTED (a different generation appearing meanwhile is not released)
    if (!deps.removeIfUnchanged(file, text)) return { rc: 1, msg: `${info}\nhook-release: the lock changed or could not be removed; NOT released (look again)` };
    removeMarker(h, hash);
    return { rc: 0, msg: `${info}\nno daemon is running: the lock was removed; the record is re-run when the daemon starts` };
  } finally { h.close(); }
}
