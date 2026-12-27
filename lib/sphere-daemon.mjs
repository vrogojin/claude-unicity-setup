#!/usr/bin/env node
// sphere-daemon.mjs — Background daemon that polls for Nostr messages
// and triggers hook scripts for the Claude Code agent.
//
// Usage:
//   node lib/sphere-daemon.mjs start --project <dir> [--interval <secs>]
//   node lib/sphere-daemon.mjs stop
//   node lib/sphere-daemon.mjs status
//
// Reads config from <project>/.claude/agent/daemon.json and identity.json.
// Polls for messages using sphere-helper.mjs check-messages, then pipes
// new messages to on-dm.sh / on-group-message.sh hooks.
//
// Default poll interval: 5 seconds (tight fallback; --live adds sub-second push on top).
// Writes PID to /tmp/claude/<key>/sphere-daemon.pid (key = sha1(repo root)[:12])
// for stop/status commands; namespaced per repo to match hooks/state-dir.sh.

import { readFileSync, writeFileSync, unlinkSync, existsSync, mkdirSync, realpathSync, statSync, renameSync, openSync, writeSync, fsyncSync, closeSync, linkSync, readdirSync, constants as FSC } from 'node:fs';
import { resolve, dirname, join, basename } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { Inbox, inboxRootFor, replayMessage, scheduleRetention } from './a2a-inbox.mjs';
import { bindingGate } from './a2a-identity.mjs';
import { renameRetry, installJqShim, installJqReal, processStartToken, procStartToken, processCreationTicksAsync, PS_ENV } from './a2a-platform.mjs';
export { processStartToken };
import { HOOK_TIMEOUT_MS, safeGroup, drainHooks, resolveHookPath } from './a2a-hook-exec.mjs';
import { makeOps } from './a2a-hook-term.mjs';
import { HookRunner } from './a2a-hook-run.mjs';
import { hookHash, hookLockFileOf, safeLocksDir, lockEntryProblem, entryProblemAt, readMarker, removeMarker, markerMatches, hookRelease as hookReleaseCli } from './a2a-hook-release.mjs';
export { hookHash, hookLockFileOf };
import { IntakeScheduler, IntakeLog, receiptHint, verdictTime, SCHED_MAX_QUEUE } from './a2a-intake-sched.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// --- Utilities ---

function fail(msg) {
  console.error(`[sphere-daemon] ${msg}`);
  process.exit(1);
}

function log(msg) {
  const ts = new Date().toISOString();
  console.log(`[${ts}] ${msg}`);
}

function parseArgs(args) {
  const parsed = { _: [] };
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) {
      const key = args[i].slice(2);
      const next = args[i + 1];
      if (next && !next.startsWith('--')) {
        parsed[key] = next;
        i++;
      } else {
        parsed[key] = true;
      }
    } else {
      parsed._.push(args[i]);
    }
  }
  return parsed;
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(resolve(path), 'utf-8'));
  } catch (e) {
    fail(`Cannot read ${path}: ${e.message}`);
  }
}

// Per-repo state dir: namespace coordination files under /tmp/claude/<key> so two
// daemons (one per repo) don't collide on a shared PID file / message store. The
// key is sha1(repo root)[:12] — identical scheme to hooks/state-dir.sh, so the
// daemon and the on-dm.sh / on-group-message.sh hooks resolve the same directory.
// Windows `path.resolve` preserves drive-letter CASE, so `c:\repo` and `C:\repo` resolve
// to different strings and hash to two different state dirs — each with its OWN
// seen-events.json. That splits the seen-set, which both duplicates and drops messages.
// Collapse the drive letter to lower-case on win32 so both map to one dir. Strict NO-OP on
// POSIX (guarded on platform + a POSIX path never matches `^[A-Za-z]:`), so the Linux/macOS
// state key — and the daemon's live state — is byte-identical to before this change.
export function driveLetterNormalize(resolvedPath, platform = process.platform) {
  if (platform === 'win32') return resolvedPath.replace(/^[A-Za-z]:/, (m) => m.toLowerCase());
  return resolvedPath;
}

export function stateDirFor(projectDir) {
  const root = driveLetterNormalize(resolve(projectDir), process.platform);
  const key = createHash('sha1').update(root).digest('hex').slice(0, 12);
  return `/tmp/claude/${key}`;
}


// --- Hook postcondition (issue #140) ---
// A hook run that exits 0 is a SUCCESS only if the classifier wrote a real authorization decision for THIS record into the shared message state file
// (classify-inbound.sh stamps `.authz` on the message with the record's id). A run that exited 0 without one (a zero-byte / half-deployed classifier, a hook
// that returned early) must never leave the record `classified`: it takes the same failure path as a non-zero exit. The shape is exactly what the
// classifier writes today: {role, classified:true, status?}; `classify_failed` is the classifier's own FAILURE marker, not a decision.
const AUTHZ_ROLES = new Set(['agent', 'owner', 'self', 'unattributable']);
const AUTHZ_STATUSES = new Set(['authorized', 'denied', 'pending', 'pending_cap', 'self', 'overflow']);
// A ticket stamp is exactly what the classifier's ticket path writes (classify-inbound.sh, ENV_KIND in ticket.redeem|grant|deny): {role:"agent", ticketVerb, sifQuarantined,
// classified:true} with NO status. Any stamp that carries a ticketVerb must be exactly that (a recognised status does not excuse a malformed ticket field).
const TICKET_VERBS = new Set(['ticket.redeem', 'ticket.grant', 'ticket.deny']);
export function validAuthz(a) {
  if (a === null || typeof a !== 'object' || Array.isArray(a)) return false;
  if (a.classified !== true) return false;                                   // `{status:"indeterminate", classified:false}` and `{}` end here
  if (typeof a.role !== 'string' || !AUTHZ_ROLES.has(a.role)) return false;
  if (a.ticketVerb !== undefined) return a.role === 'agent' && a.status === undefined && typeof a.ticketVerb === 'string' && TICKET_VERBS.has(a.ticketVerb);
  return typeof a.status === 'string' && AUTHZ_STATUSES.has(a.status);
}
// -> null when the record's decision is present and well formed, else a short reason (async: the state file can be large, never block live intake).
// EVERY row for the id must be valid; two valid rows with different decisions (e.g. authorized and denied) are both accepted by design: this checks that the
// classifier wrote a well-formed decision for the record, it does not arbitrate between decisions.
export async function authzProblem(stateDir, id) {
  let doc;
  try { doc = JSON.parse(await readFile(`${stateDir}/agent-messages.json`, 'utf-8')); } catch (e) { return `state_unreadable:${e && e.code ? e.code : 'parse'}`; }
  const msgs = Array.isArray(doc && doc.messages) ? doc.messages.filter((m) => m && m.id === id) : [];
  if (msgs.length === 0) return 'no_message';
  return msgs.every((m) => validAuthz(m.authz)) ? null : 'no_valid_authz';
}
// The ONE state dir the hook really uses, or null when it is not KNOWN. state-dir.sh keys it on the hook script's own location (`<hooks>/../..` as `cd ...; pwd`
// prints it, i.e. spelled lexically, symlinks kept), so it is derived from the configured hook path resolved by the SAME function the executor uses
// (a2a-hook-exec.mjs resolveHookPath: relative paths are relative to the project, so a relocated hook such as ../shared/.claude/hooks/on-dm.sh keys on ../shared).
// Only a hook in the conventional <root>/.claude/hooks/ layout has a meaningful root: for a WRAPPER / delegating script elsewhere (its real hook's location is not
// knowable here) there is no known state dir, and no other directory is ever guessed.
export function hookStateDir(projectDir, hookPath) {
  if (!hookPath) return null;
  const hooksDir = dirname(resolveHookPath(projectDir, hookPath));
  if (basename(hooksDir) !== 'hooks' || basename(dirname(hooksDir)) !== '.claude') return null;
  return stateDirFor(dirname(dirname(hooksDir)));
}
// The postcondition entry point: null = the decision is present and well formed OR the check is SKIPPED (pre-change behaviour: the hook's own exit status stands).
// Skipped when the hook's state dir is not known (wrapper hooks) and on win32, where Node and Git Bash hash different spellings of the same directory
// (c:\work\app vs /c/work/app; docs/a2a-wake.md "Known gaps"): no hash guessing there.
export async function hookAuthzProblem(projectDir, hookPath, id, { platform = process.platform } = {}) {
  if (platform === 'win32') return null;
  const dir = hookStateDir(projectDir, hookPath);
  return dir ? authzProblem(dir, id) : null;
}

// --- Durable file primitives ---
// Every state file the daemon owns is published complete-or-absent: tmp + fsync + rename (or link for create-once) + dir fsync.
function fsyncDirOf(dir) {
  let fd;
  try { fd = openSync(dir, FSC.O_RDONLY); fsyncSync(fd); } catch { /* best effort: some platforms refuse a directory fsync */ }
  finally { if (fd !== undefined) try { closeSync(fd); } catch {} }
}
function writeTmpDurable(path, data) {
  const tmp = `${path}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  const fd = openSync(tmp, FSC.O_WRONLY | FSC.O_CREAT | FSC.O_EXCL, 0o600);
  try { writeSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
  return tmp;
}
export function atomicWrite(path, data) {
  const tmp = writeTmpDurable(path, data);
  try { renameRetry(tmp, path); } catch (e) { try { unlinkSync(tmp); } catch {} throw e; }
  fsyncDirOf(dirname(path));
}
// Create-once publish of a COMPLETE file: link() fails with EEXIST if the target exists (never an empty/partial file at `path`).
// Filesystems without hard links (vboxsf, some FUSE) fail link() with EPERM/ENOTSUP/EXDEV: fall back to an O_EXCL create of the final
// name + write + fsync. That file is briefly visible while incomplete, so readers must treat an empty/unparsable FRESH file as
// "not yet published" (see freshPartial). A2A_FORCE_NO_LINK=1 forces the fallback (tests).
const NO_LINK_CODES = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS']);
function createExclusiveNoLink(path, data) {
  let fd;
  try { fd = openSync(path, FSC.O_WRONLY | FSC.O_CREAT | FSC.O_EXCL, 0o600); }
  catch (e) { if (e.code === 'EEXIST') return false; throw e; }
  try { writeSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
  fsyncDirOf(dirname(path));
  return true;
}
export function createExclusive(path, data) {
  if (process.env.A2A_FORCE_NO_LINK === '1') return createExclusiveNoLink(path, data);
  const tmp = writeTmpDurable(path, data);
  try { linkSync(tmp, path); fsyncDirOf(dirname(path)); return true; }
  catch (e) {
    if (e.code === 'EEXIST') return false;
    if (NO_LINK_CODES.has(e.code)) { try { unlinkSync(tmp); } catch {} return createExclusiveNoLink(path, data); }
    throw e;
  }
  finally { try { unlinkSync(tmp); } catch {} }
}
// true when `text` (just read from `path`) is an empty/unparsable file young enough to be a no-link create still in flight.
export function freshPartial(path, text, parses) {
  if (parses(text)) return false;
  try { return Date.now() - statSync(path).mtimeMs < 2000; } catch { return false; }
}
// Two-generation write: the previous VALID generation is kept as <path>.prev (a hard link to the old inode, so it is atomic and
// survives the rename that replaces <path>). A crash can therefore never leave only a malformed file.
export function writeGenerational(path, data, isValid) {
  try {
    if (existsSync(path) && isValid(readFileSync(path, 'utf-8'))) {
      const t = `${path}.prevtmp.${process.pid}.${randomBytes(4).toString('hex')}`;
      try { linkSync(path, t); renameSync(t, `${path}.prev`); }
      catch { try { unlinkSync(t); } catch {} try { atomicWrite(`${path}.prev`, readFileSync(path, 'utf-8')); } catch {} }
    }
  } catch {}
  atomicWrite(path, data);
}
// -> { value, source: 'current'|'prev'|'none', corrupt }.  `parse` returns a value or throws. A current file that is ABSENT is not
// corrupt; one that is present but unparsable is (and falls back to the previous generation when there is one).
export function readGenerational(path, parse) {
  let corrupt = false;
  for (const [file, source] of [[path, 'current'], [`${path}.prev`, 'prev']]) {
    let text;
    try { text = readFileSync(file, 'utf-8'); } catch { continue; }
    try { const value = parse(text); if (value !== undefined) return { value, source, corrupt }; } catch {}
    corrupt = true;
  }
  return { value: undefined, source: 'none', corrupt };
}

// --- PID file identity ---
// pidfile = "<pid>\n<json identity>\n". Line 1 stays a bare pid for legacy readers (a2a-doctor). The identity carries the
// process start token (so a REUSED pid is recognised) and a random generation (so cleanup only removes its own file).
// lstart text depends on the caller's locale/timezone: pin them so a stop/status/start from another shell sees the SAME token.
function processCmdline(pid) {
  try { return readFileSync(`/proc/${pid}/cmdline`, 'utf-8').replace(/\0/g, ' '); } catch {}
  try { return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, env: PS_ENV }).trim() || null; } catch {}
  return null;
}
export function makePidIdentity(pid = process.pid) {
  return { pid, start: processStartToken(pid), gen: randomBytes(8).toString('hex'), host: hostname() };
}
export function pidfileContent(id) { return `${id.pid}\n${JSON.stringify(id)}\n`; }
export function parsePidfile(text) {
  const t = String(text || '');
  const pid = parseInt(t.trim().split('\n')[0], 10);
  let id = null;
  const nl = t.indexOf('\n');
  if (nl >= 0) { try { const o = JSON.parse(t.slice(nl + 1)); if (o && Number(o.pid) === pid && typeof o.gen === 'string') id = o; } catch {} }
  return { pid: Number.isInteger(pid) && pid > 0 ? pid : null, id };
}
// -> { state: 'stale'|'alive', verified, pid }.  'stale' = no such process OR the pid now belongs to a different process.
// verified=true only when we positively matched the process identity (start token, or for a legacy bare-pid file the command line).
export function pidfileState(text) {
  const { pid, id } = parsePidfile(text);
  if (!pid) return { state: 'stale', verified: false, pid };
  try { process.kill(pid, 0); } catch (e) { if (e.code === 'ESRCH') return { state: 'stale', verified: false, pid }; }
  try { const st = readFileSync(`/proc/${pid}/stat`, 'utf-8'); if (st.slice(st.lastIndexOf(')') + 2, st.lastIndexOf(')') + 3) === 'Z') return { state: 'stale', verified: false, pid }; } catch {}   // a zombie is already dead
  if (id && id.start) {
    const cur = processStartToken(pid);
    if (cur && cur !== id.start) {
      // A `ps:` token is locale/TZ-text (older daemons recorded it unpinned): a mismatch alone is not proof of pid reuse. Only the
      // reliable /proc token proves reuse; otherwise fall back to the command line and never call a live sphere-daemon stale.
      if (String(id.start).startsWith('ps:') || cur.startsWith('ps:')) {
        const cmd = processCmdline(pid);
        if (cmd != null && /sphere-daemon/.test(cmd)) return { state: 'alive', verified: true, pid };
      }
      return { state: 'stale', verified: false, pid };      // pid reuse
    }
    return { state: 'alive', verified: !!cur, pid };
  }
  const cmd = processCmdline(pid);
  if (cmd == null) return { state: 'alive', verified: false, pid };
  if (!/sphere-daemon/.test(cmd)) return { state: 'stale', verified: false, pid };   // legacy file whose pid is some other program
  return { state: 'alive', verified: true, pid };
}
const sleepAsync = (ms) => new Promise((r) => setTimeout(r, ms));
// Exclusive acquisition: link() of a complete file; a stale file is replaced under a steal guard with a compare-and-set on its text,
// so two starters can never both win and a starter can never delete a file another daemon has just created.
export async function acquirePidfile(pidFile, id) {
  const mine = pidfileContent(id);
  const waitUntil = Date.now() + parseInt(process.env.A2A_START_WAIT_STOPPING_MS || '10000', 10);
  for (let i = 0; i < 400; i++) {
    if (createExclusive(pidFile, mine)) return { ok: true };
    let cur; try { cur = readFileSync(pidFile, 'utf-8'); } catch { continue; }   // vanished: retry the create
    if (freshPartial(pidFile, cur, (t) => !!parsePidfile(t).pid)) { await sleepAsync(50); continue; }   // no-link create still being written
    const st = pidfileState(cur);
    if (st.state === 'alive') {
      // A holder that is draining its hooks after SIGTERM (stop -> start sequence) announces it: wait (bounded) instead of failing.
      let stopping = false; try { stopping = !!parsePidfile(cur).id && readFileSync(`${pidFile}.stopping`, 'utf-8').trim() === parsePidfile(cur).id.gen; } catch {}
      if (stopping && Date.now() < waitUntil) { await sleepAsync(100); continue; }
      return { ok: false, pid: st.pid };
    }
    const guard = `${pidFile}.steal`;
    if (!createExclusive(guard, `${process.pid}\n`)) {
      try { // a stealer that died mid-steal must not wedge startup
        const g = parseInt(readFileSync(guard, 'utf-8'), 10);
        let dead = Date.now() - statSync(guard).mtimeMs > 10000;
        if (!dead) { try { process.kill(g, 0); } catch (e) { dead = e.code === 'ESRCH'; } }
        if (dead) unlinkSync(guard);
      } catch {}
      await sleepAsync(40); continue;
    }
    try { if (readFileSync(pidFile, 'utf-8') === cur) unlinkSync(pidFile); } catch {}
    finally { try { unlinkSync(guard); } catch {} }
  }
  return { ok: false, pid: null, contended: true };
}
// Remove the pidfile ONLY if it still carries our generation (a stop/start may already have replaced it).
export function releasePidfile(pidFile, id) {
  try { if (parsePidfile(readFileSync(pidFile, 'utf-8')).id?.gen === id.gen) unlinkSync(pidFile); } catch {}
  try { if (readFileSync(`${pidFile}.stopping`, 'utf-8').trim() === id.gen) unlinkSync(`${pidFile}.stopping`); } catch {}
}
export function markStopping(pidFile, id) { try { atomicWrite(`${pidFile}.stopping`, id.gen); } catch {} }

function pidFileFor(projectDir) {
  return `${stateDirFor(projectDir)}/sphere-daemon.pid`;
}

// Rolling gift-wrap re-query window (mirrors sphere-helper's GIFTWRAP_LOOKBACK_SECONDS) and
// NIP-59's ±2-day created_at randomization bounds. A DM is re-offered by the relay on every
// poll for as long as its OUTER created_at stays >= the query floor, so we dedup by outer
// event id, and we prune an id ONLY once it can no longer be returned by any future query.
const LOOKBACK_SECONDS = (() => {
  const v = parseInt(process.env.GIFTWRAP_LOOKBACK_SECONDS || process.env.GIFTWRAP_SKEW_SECONDS || '', 10);
  return Number.isFinite(v) && v > 0 ? v : 3 * 24 * 60 * 60;
})();
const MAX_WRAP_BACKDATE_SECONDS = 2 * 24 * 60 * 60;  // NIP-59 randomizes created_at BACKWARD up to 2d
const MAX_FUTURE_SKEW_SECONDS = 2 * 24 * 60 * 60;    // …and FORWARD up to 2d

// --- Liveness heartbeat (L2.3) ---
// The daemon touches this file on every poll tick and every live dispatch, so its freshness
// is a proof-of-life that PID-liveness alone can't give: a daemon whose watcher has silently
// died (half-open socket, ignored CLOSED) keeps its PID but stops touching the heartbeat.
// `status --probe` reads it to report DEGRADED. The in-live poll BELT (see startDaemon)
// guarantees the heartbeat keeps advancing even when no messages arrive.
function heartbeatFileFor(projectDir) {
  return `${stateDirFor(projectDir)}/daemon-heartbeat.json`;
}
export function readHeartbeat(projectDir) {
  try { return JSON.parse(readFileSync(heartbeatFileFor(projectDir), 'utf-8')); } catch { return null; }
}
// Pure: a heartbeat is stale if missing, unparseable, or older than 3× its own effective
// poll interval (default 60s when the field is absent). Testable without a running daemon.
export function heartbeatStale(hb, nowSec) {
  if (!hb || !Number.isFinite(Number(hb.ts))) return true;
  const eff = Number.isFinite(Number(hb.effectiveIntervalSecs)) && Number(hb.effectiveIntervalSecs) > 0
    ? Number(hb.effectiveIntervalSecs) : 60;
  return (nowSec - Number(hb.ts)) > eff * 3;
}

function seenFileFor(projectDir) {
  return `${stateDirFor(projectDir)}/seen-events.json`;
}

// In-memory entry: { id, t } where t is the OUTER wrap's created_at (unix sec), i.e. the
// value the relay filters `since` on — NOT receipt time. Keying the prune on created_at is
// what makes a FUTURE-skewed wrap (relay-eligible until ~created_at + window) safe. On disk:
// array of [id, t] pairs. A legacy file is a plain array of id strings (pre-created_at);
// those are read and stamped "now" so the upgrade drops nothing still in-window.
export function loadSeen(projectDir) {
  const g = readGenerational(seenFileFor(projectDir), (t) => { const r = JSON.parse(t); if (!Array.isArray(r)) throw new Error('not an array'); return r; });
  if (g.source === 'prev') log('seen-events.json was malformed — using the previous generation');
  try {
    const raw = g.value;
    if (!Array.isArray(raw)) return [];
    const nowSec = Math.floor(Date.now() / 1000);
    const out = [];
    for (const e of raw) {
      if (typeof e === 'string') out.push({ id: e, t: nowSec });                              // legacy string[]
      else if (Array.isArray(e) && typeof e[0] === 'string') out.push({ id: e[0], t: Number(e[1]) || nowSec });
      else if (e && typeof e.id === 'string') out.push({ id: e.id, t: Number(e.t) || nowSec });
    }
    return out;
  } catch {}
  return [];
}

// Prune-floor: the oldest OUTER created_at a steady-state query can still return, minus the
// max forward skew — so an id is forgotten only once the relay can no longer re-offer it.
// Tracks `now` (not the durable cursor): the live watcher and steady-state interval poll both
// query `>= now - LOOKBACK`; a downtime catch-up poll queries wider ONCE but advances the
// cursor immediately, so the wide window is never re-queried and its backlog ids are safe to
// prune right after dispatch. A legit NIP-59 wrap (created_at within ±2d) is thus never
// dropped while relay-eligible; only a garbage FAR-future created_at can re-appear (~weekly),
// which is bounded and idempotent downstream (classify-inbound sha1(from|body)) — the clamp
// on the stored value (see dispatch) is what keeps such an entry from pinning memory forever.
export function seenPruneFloor(nowSec) {
  return nowSec - LOOKBACK_SECONDS - MAX_FUTURE_SKEW_SECONDS;
}

// Keep every id whose created_at is at/above the prune floor — i.e. every id the relay could
// still re-offer. NO count cap: dropping an in-window id would re-deliver it. The set is
// naturally bounded by (window + skew) × message-rate; with a 3-day window that is tiny for
// per-agent DM volume.
export function pruneSeen(entries, pruneFloorSec) {
  return entries.filter((e) => e && typeof e.id === 'string' && Number.isFinite(e.t) && e.t >= pruneFloorSec);
}

export function persistSeen(projectDir, entries) {
  try {
    writeGenerational(seenFileFor(projectDir), JSON.stringify(entries.map((e) => [e.id, e.t])), (t) => Array.isArray(JSON.parse(t)));
  } catch (e) {
    log(`Failed to persist seen-events: ${e.message}`);
  }
}

// --- Durable poll cursor (low-water mark) ---
// Persisted next to the seen-set and advanced ONLY after a fully successful poll, so a relay
// outage / long downtime can't skip maximally-backdated messages: on restart we resume from
// the last success instead of `now - interval`, and giftwrapSince clamps it correctly.
function cursorFileFor(projectDir) {
  return `${stateDirFor(projectDir)}/poll-cursor.json`;
}

const parseCursor = (t) => { const o = JSON.parse(t); const s = Number(o && o.since); if (!(Number.isFinite(s) && s >= 0)) throw new Error('bad cursor'); return s; };
// -> { since: number|null, corrupt, source }.  corrupt=true means a cursor file EXISTED but no generation was usable: the caller must
// not treat that as "never polled" (which would start near now and skip the downtime window).
export function loadCursorDetailed(projectDir) {
  const g = readGenerational(cursorFileFor(projectDir), parseCursor);
  return { since: g.value === undefined ? null : g.value, corrupt: g.value === undefined && g.corrupt, source: g.source };
}
export function loadCursor(projectDir) { return loadCursorDetailed(projectDir).since; }

export function saveCursor(projectDir, sinceSec) {
  try {
    writeGenerational(cursorFileFor(projectDir), JSON.stringify({ since: sinceSec }), (t) => { parseCursor(t); return true; });
  } catch (e) {
    log(`Failed to persist poll cursor: ${e.message}`);
  }
}

// Advance the durable cursor to `nowSec` ONLY on a successful poll; leave it unchanged on
// failure (so the next attempt re-covers the same window).
export function nextCursor(prevCursorSec, nowSec, pollOk) {
  return pollOk ? nowSec : prevCursorSec;
}

// A relay that stays unreachable would keep the cursor pinned forever (every poll then re-fetches and re-unwraps an ever-larger window).
// After `max` consecutive incomplete polls whose messages are all durable, advance to now - lookback instead of staying put: the window
// is bounded, at the price that a dead relay's backlog older than `lookback` is not backfilled when it returns (flagged as relay_partial).
export function boundedCursor({ cursorSec, nowSec, incompletePolls, anyRelayAnswered = true, max = 5, lookbackSec = 7200 }) {
  if (!anyRelayAnswered) return cursorSec;   // a TOTAL outage (nothing answered, nothing received) must never move the cursor: hold it so everything is backfilled on recovery
  if (incompletePolls < max) return cursorSec;
  return Math.max(cursorSec, nowSec - lookbackSec);
}

function ensureStateDir(projectDir) {
  const dir = stateDirFor(projectDir);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

// --- Hook execution and the per-record hook lock ---
// runHook / drainHooks / safeGroup live in a2a-hook-exec.mjs, the termination protocol in a2a-hook-term.mjs, the locked run in a2a-hook-run.mjs
// (docs/a2a-wake.md "Hook pipeline"). The lock is a create-once complete file {pid, ownerStart, execTag, spawnAt, phase, pgid, pgidStart, t, token};
// phase = spawning (a crash here leaves only the execTag to find the run by) | running | terminating | held. A hook run must never overlap another run
// for the SAME record: busy while its owner daemon is alive and running it; an ORPHAN (outlived its daemon, or 3x the timeout) is terminated through the
// protocol and the lock is removed only when that proves the run gone; a lock in phase held is never removed on age.
export { runHook, drainHooks, inflightHookCount, safeGroup, HOOK_TIMEOUT_MS } from './a2a-hook-exec.mjs';
const hookLockMaxAgeMs = () => HOOK_TIMEOUT_MS * 3;
let ownStartToken; const ownStart = () => (ownStartToken ??= processStartToken(process.pid));   // one probe per process (a `ps` on macOS)
// win32 has no /proc and no `ps`: the owner's creation identity is its Process.StartTime ticks (`win:<ticks>`), read once at startup
export async function initOwnStart(ticksOf = processCreationTicksAsync, platform = process.platform) { if (platform === 'win32') { const t = await ticksOf(process.pid); if (typeof t === 'string' && /^\d+$/.test(t)) ownStartToken = `win:${t}`; } return ownStart(); }
// win32: has the lock's recorded owner (pid + `win:<ticks>`) gone, or was its pid reused? false when unknown (never a guess)
// the lock's recorded owner (pid + start token) looks alive: used by the release verb to decide that a daemon runs even when no pidfile/heartbeat is found under the typed path
export const lockOwnerAlive = (rec) => !!rec && Number.isInteger(rec.pid) && rec.pid !== process.pid && ownerAlive(rec, false);
export async function winOwnerGone(owner, ticksOf = processCreationTicksAsync) {
  if (!owner || typeof owner.ownerStart !== 'string' || !owner.ownerStart.startsWith('win:') || !Number.isInteger(owner.pid)) return false;
  const t = await ticksOf(owner.pid); return t === false || (typeof t === 'string' && /^\d+$/.test(t) && `win:${t}` !== owner.ownerStart);
}
const groupAlive = (pgid) => { if (!safeGroup(pgid)) return false; try { process.kill(-pgid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const ownerAlive = (owner, selfInflight) => {
  if (owner.pid === process.pid) return selfInflight;
  try { process.kill(owner.pid, 0); } catch (e) { if (e.code !== 'EPERM') return false; }
  if (owner.ownerStart && !owner.ownerStart.startsWith("win:")) { const cur = processStartToken(owner.pid); if (cur && cur !== owner.ownerStart) return false; }   // pid reused
  return true;
};
// -> 'busy' (a live daemon is running/starting this hook), 'orphan' (its run outlived the daemon that spawned it, or any possible timeout, or its
// termination was never proven: it must be terminated and PROVEN gone before the record is re-run), 'stale' (nothing running).
export function hookLockState(owner, { selfInflight = false, now = Date.now(), platform = process.platform, ownerGone = false } = {}) {
  if (!owner || typeof owner !== 'object') return 'stale';
  const live0 = ownerGone ? false : ownerAlive(owner, selfInflight);
  if (owner.phase === 'held' || owner.phase === 'terminating') return live0 ? 'busy' : 'orphan';
  const live = live0 && !(now - owner.t > hookLockMaxAgeMs());
  if (owner.phase === 'spawning' || (platform === 'win32' && Number.isFinite(owner.pgid))) return live ? 'busy' : 'orphan';   // no process groups on win32: only the protocol can tell
  if (Number.isFinite(owner.pgid)) return !groupAlive(owner.pgid) ? 'stale' : live ? 'busy' : 'orphan';
  return live ? 'busy' : 'stale';
}
// Compare-and-set removal: only if the file still holds the text we judged (never a fresh lock another process just made).
export function removeLockIfUnchanged(file, text) {
  const guard = `${file}.steal`;
  if (!createExclusive(guard, `${process.pid}\n`)) {
    try { if (Date.now() - statSync(guard).mtimeMs > 10000) unlinkSync(guard); } catch {}
    return false;
  }
  try { if (readFileSync(file, 'utf-8') === text) { unlinkSync(file); return true; } } catch {}
  finally { try { unlinkSync(guard); } catch {} }
  return false;
}
// Synchronous attempt. An ORPHAN is never killed or removed here: with opts.orphanOut it is reported ({found:{file,text,owner}}) for the asynchronous
// recovery (acquireHookLockAsync); without it the caller just gets null (retry later).
export function acquireHookLock(dir, id, { selfInflight = () => false, execTag = null, platform = process.platform, orphanOut = null, ownerGone = false, unsafeOut = null } = {}) {
  const file = hookLockFileOf(dir, id);
  const token = randomBytes(8).toString('hex');
  const rec = { pid: process.pid, ownerStart: ownStart(), execTag, spawnAt: Date.now(), phase: 'spawning', pgid: null, pgidStart: null, t: Date.now(), token };
  for (let i = 0; i < 6; i++) {
    if (createExclusive(file, JSON.stringify(rec))) {
      const lock = { file, token, rec,
        // rewrite the record only while the file is still OUR lock. -> true when it was PUBLISHED: a failure is never swallowed (lock.publishError), the
        // caller (HookRunner) kills the child and holds the record fail closed when the pid/group could not be published
        update(patch) {
          lock.rec = { ...lock.rec, ...patch };
          try { if (JSON.parse(readFileSync(file, 'utf-8')).token !== token) throw new Error('the lock was replaced'); atomicWrite(file, JSON.stringify(lock.rec)); return true; }
          catch (e) { lock.publishError = e.message; return false; }
        },
        setPhase(phase, extra = {}) { return lock.update({ phase, ...extra }); },
        setPgid(pgid) { return lock.update({ pgid, pgidStart: procStartToken(pgid), phase: 'running' }); } };   // /proc only: never a blocking probe; HookRunner adds the identity asynchronously elsewhere
      return lock;
    }
    // the SAME entry rules as the startup sweep: an unsafe entry (a symlink, not private, multi-link, wrong owner) is never followed, never removed
    const bad = entryProblemAt(file); if (bad === 'absent') continue; if (bad) { if (unsafeOut) unsafeOut.reason = bad; return null; }
    let text; try { text = readFileSync(file, 'utf-8'); } catch { continue; }
    let owner = null; try { owner = JSON.parse(text); } catch {}
    if (!owner) {   // unparsable: a no-link create still being written (fresh) is busy; a DAMAGED published lock is no proof of anything: evidence-free orphan, never discarded
      if (freshPartial(file, text, () => false)) return null;
      if (orphanOut) orphanOut.found = { file, text, owner: { damaged: true } };
      return null;
    }
    // a parseable lock with NO evidence of its run (no tag, no pgid: pre-upgrade, failed publication) is never `stale`: held as no_evidence
    if (!owner.execTag && !Number.isFinite(owner.pgid) && !selfInflight(id)) { if (orphanOut) orphanOut.found = { file, text, owner }; return null; }
    const st = hookLockState(owner, { selfInflight: selfInflight(id), platform, ownerGone });
    if (st === 'busy') return null;
    if (st === 'orphan') { if (orphanOut) orphanOut.found = { file, text, owner }; return null; }
    if (!removeLockIfUnchanged(file, text)) continue;
  }
  return null;
}
// -> { lock } | { busy: true } | { held: true, owner, reason, forget() }. opts.recover(owner) -> Promise<{state:'gone'|'held', reason?}> is the termination protocol.
export async function acquireHookLockAsync(dir, id, opts = {}) {
  let ownerGone = false;
  for (let i = 0; i < 3; i++) {
    const out = {}; const unsafeOut = {};
    const lock = acquireHookLock(dir, id, { ...opts, orphanOut: out, ownerGone, unsafeOut });
    if (lock) return { lock };
    if (unsafeOut.reason) return { unsafe: unsafeOut.reason };
    if (!out.found) {   // busy: on win32 (no /proc) a recorded owner identity is checked asynchronously, so a REUSED daemon pid does not read as alive forever
      if (!ownerGone && (opts.platform || process.platform) === 'win32') {
        let owner = null; try { owner = JSON.parse(readFileSync(hookLockFileOf(dir, id), 'utf-8')); } catch {}
        if (await winOwnerGone(owner, opts.ownerTicks)) { ownerGone = true; continue; }
      }
      return { busy: true };
    }
    const { file, text, owner } = out.found;
    const r = await opts.recover(owner);
    if (r.state !== 'gone') return { held: true, owner, reason: r.reason, tagged: r.tagged, groups: r.groups, forget: () => removeLockIfUnchanged(file, text) };
    removeLockIfUnchanged(file, text);
  }
  return { busy: true };
}
export function releaseHookLock(lock) {
  if (!lock) return;
  try { if (JSON.parse(readFileSync(lock.file, 'utf-8')).token === lock.token) unlinkSync(lock.file); } catch {}
}

// --- Polling ---

// Returns the parsed helper result on success, or null on failure — the caller MUST treat
// null as "do not advance the cursor" (an empty-but-successful poll returns { messages: [] }).
// ASYNC on purpose: this used to be execFileSync, which blocked the daemon's whole event loop for the
// 1–3 s a poll takes, so a live DM arriving mid-poll sat unread (measured: 2 of 40 live messages saw
// +1.8 s intake latency, exactly at the 60 s belt poll). The live watcher's stdout must keep draining.
function pollMessages(helperPath, identityFile, configFile, sinceSec) {
  return new Promise((resolveP) => {
    let child; let out = ''; let done = false;
    const finish = (v) => { if (done) return; done = true; clearTimeout(timer); resolveP(v); };
    try {
      child = spawn('node', [helperPath, 'check-messages', '--identity', identityFile, '--config', configFile, '--since', String(Math.max(0, Math.floor(sinceSec)))], {
        env: { ...process.env, NODE_PATH: resolve(__dirname, '..', 'node_modules') + ':' + (process.env.NODE_PATH || '') }, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) { log(`Poll failed: ${e.message}`); return resolveP(null); }
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} log('Poll failed: timeout'); finish(null); }, 15000);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', () => {});
    child.on('error', (e) => { log(`Poll failed: ${e.message}`); finish(null); });
    child.on('close', (code) => {
      if (code !== 0) { log(`Poll failed: helper exit ${code}`); return finish(null); }
      try { finish(JSON.parse(out)); } catch (e) { log(`Poll failed: bad JSON (${e.message})`); finish(null); }
    });
  });
}

// --- Thread backfill marker ---
// The thread service (lib/a2a-thread-service.mjs) writes <a2aRoot>/threads/backfill-request.json {since (epoch s), requestedAt}
// when a missing parent could not be recovered from participants. The daemon owns the relay connection, so it runs ONE extra
// bounded poll for [since, now]. consumeBackfillRequest() is the pure/fs part: take the marker (atomic rename), validate, rate-limit.
//   -> { since } to poll from, or null (nothing pending, rate-limited — marker left in place — or invalid — marker dropped).
export const BACKFILL_MIN_GAP_MS = 30000;
export const BACKFILL_MAX_AGE_S = 8 * 24 * 3600;
const backfillState = { lastAt: 0 };
// A taken marker is a RECOVERABLE JOB: it is acknowledged (deleted) only by ackBackfillRequests() after the poll succeeded and every
// message was durably persisted; a crash or failed poll leaves it for recoverBackfillRequests() to retry. A second consumption never
// overwrites an existing `.taken` (it takes a numbered sibling), so no pending job is ever lost.
const takenFilesOf = (marker) => {
  const dir = dirname(marker); const base = `${marker.slice(dir.length + 1)}.taken`;
  try { return readdirSync(dir).filter((f) => f === base || f.startsWith(`${base}.`)).filter((f) => !f.includes('.tmp.')).sort().map((f) => join(dir, f)); } catch { return []; }
};
const validSince = (req, nowS) => { const since = req && req.since; return Number.isInteger(since) && since <= nowS && since >= nowS - BACKFILL_MAX_AGE_S ? since : null; };
export function consumeBackfillRequest({ a2aRoot, now = Date.now(), state = backfillState } = {}) {
  const marker = join(a2aRoot, 'threads', 'backfill-request.json');
  try { statSync(marker); } catch { return null; }
  if (now - state.lastAt < BACKFILL_MIN_GAP_MS) return null;       // rate-limited: leave the marker, the next tick takes it
  let taken = `${marker}.taken`;
  if (existsSync(taken)) taken = `${marker}.taken.${Date.now()}.${randomBytes(3).toString('hex')}`;   // never overwrite a pending job
  try { renameSync(marker, taken); } catch { return null; }          // another consumer won, or it vanished
  let req = null; try { req = JSON.parse(readFileSync(taken, 'utf-8')); } catch { return null; }
  const since = validSince(req, Math.floor(now / 1000));
  if (since === null) return null;
  state.lastAt = now;
  return { since };
}
// Pending jobs left by consumeBackfillRequest (this process or a crashed one): -> { since (earliest valid), files } or null.
// Invalid/expired ones are dropped here (they can never succeed).
export function recoverBackfillRequests({ a2aRoot, now = Date.now() } = {}) {
  const marker = join(a2aRoot, 'threads', 'backfill-request.json');
  const nowS = Math.floor(now / 1000); let since = null; const files = [];
  for (const f of takenFilesOf(marker)) {
    let v = null; try { v = validSince(JSON.parse(readFileSync(f, 'utf-8')), nowS); } catch {}
    if (v === null) { try { unlinkSync(f); } catch {} continue; }
    files.push(f); since = since === null ? v : Math.min(since, v);
  }
  return files.length ? { since, files } : null;
}
// Retry delay for a failing backfill job: 30 s doubling up to 1 h (a success resets the failure count).
export const BACKFILL_MAX_BACKOFF_MS = 3600000;
export function backfillBackoffMs(failures) { return Math.min(BACKFILL_MAX_BACKOFF_MS, BACKFILL_MIN_GAP_MS * 2 ** Math.max(0, Math.min(failures, 30) - 1)); }
export function ackBackfillRequests(files) { for (const f of files || []) { try { unlinkSync(f); } catch {} } }

// --- Commands ---

async function startDaemon(projectDir, intervalSecs, liveMode = false) {
  const agentDir = resolve(projectDir, '.claude/agent');
  const daemonConfig = readJson(resolve(agentDir, 'daemon.json'));
  const identityFile = resolve(agentDir, 'identity.json');
  const configFile = resolve(agentDir, 'config.json');
  const helperPath = resolve(__dirname, 'sphere-helper.mjs');

  if (!existsSync(identityFile)) fail(`Identity file not found: ${identityFile}`);
  if (!existsSync(configFile)) fail(`Config file not found: ${configFile}`);
  if (!existsSync(helperPath)) fail(`sphere-helper.mjs not found: ${helperPath}`);

  const hooks = daemonConfig.hooks || {};

  log(`Starting sphere-daemon for ${projectDir}`);
  log(`Poll interval: ${intervalSecs}s`);
  log(`Relays: ${(daemonConfig.relays || []).join(', ')}`);

  ensureStateDir(projectDir);
  const PID_FILE = pidFileFor(projectDir);

  // Exclusive pidfile (create-once, complete content, identity = pid + start token + generation). Two racing starters cannot both
  // win; a stale/pid-reused file is replaced by compare-and-set; our own cleanup only removes a file that still carries our generation.
  const PID_ID = makePidIdentity();
  const acq = await acquirePidfile(PID_FILE, PID_ID);
  if (!acq.ok) fail(acq.contended ? `Could not acquire the pidfile (contended). Retry.` : `Daemon already running (PID ${acq.pid}). Run 'stop' first.`);
  log(`Daemon running (PID ${process.pid})`);

  // Effective poll interval: in --live the interval poll runs as a 60s BELT under the
  // sub-second watcher (never below 60s so the belt is cheap); without --live it is the
  // configured interval. The belt is what bounds a SILENT watcher death to <=60s and keeps
  // the liveness heartbeat advancing when no messages arrive.
  const effectiveIntervalSecs = liveMode ? Math.max(intervalSecs, 60) : intervalSecs;
  const stats = { lastPollRelays: null, lastEventAt: null, lastPollAt: null, lastPollComplete: null, lastPollOk: null, putFailures: 0, hookFailures: 0, degraded: [] };
  let watcherAlive = false;
  const ilog = new IntakeLog();   // per-record intake timing (a2a-intake-sched.mjs)
  let sched = null;               // the intake scheduler, created with the hook runner below
  const envInt = (k) => { const v = parseInt(process.env[k] || '', 10); return Number.isFinite(v) && v >= 0 ? v : undefined; };
  let barrier = true;             // startup barrier: no hook starts before every outstanding hook lock was recovered or held
  const writeHeartbeat = () => {
    try {
      writeFileSync(heartbeatFileFor(projectDir), JSON.stringify({
        ts: Math.floor(Date.now() / 1000), pid: process.pid,
        live: liveMode, watcher: watcherAlive, effectiveIntervalSecs,
        lastEventAt: stats.lastEventAt, lastPollAt: stats.lastPollAt, lastPollOk: stats.lastPollOk,
        lastPollComplete: stats.lastPollComplete, lastPollRelays: stats.lastPollRelays, putFailures: stats.putFailures, hookFailures: stats.hookFailures,
        degraded: stats.degraded.slice(-20), intake: ilog.summary(sched),
      }));
    } catch {}
  };
  writeHeartbeat(); // proof-of-life from the very first moment

  // Dedup state (persisted): insertion-ordered id list + fast lookup set. A SINGLE
  // dispatch path is shared by the interval poll and the live watcher, so a message can
  // never be double-delivered regardless of which source sees it first.
  const seenEntries = loadSeen(projectDir);
  const seenSet = new Set(seenEntries.map((e) => e.id));
  log(`Loaded ${seenEntries.length} previously-seen event id(s)`);

  // Durable poll cursor (low-water mark): resume from the last SUCCESSFUL poll across a
  // restart rather than `now - interval`, so downtime can't skip backdated messages.
  const cur0 = loadCursorDetailed(projectDir);
  let cursorSec = cur0.since;
  if (cur0.source === 'prev') log('poll-cursor.json was malformed — resumed from the previous generation');
  if (cursorSec == null && cur0.corrupt) {
    // A cursor existed but is unreadable and there is no previous generation: never guess "near now" (that would skip the whole
    // downtime). Re-query the full relay lookback instead; the spool dedups everything already received.
    cursorSec = Math.floor(Date.now() / 1000) - LOOKBACK_SECONDS;
    log('poll-cursor.json is malformed and has no previous generation — re-querying the full lookback window');
  }
  if (cursorSec == null) cursorSec = Math.floor((Date.now() - intervalSecs * 1000) / 1000);
  log(`Poll cursor: ${cursorSec} (${new Date(cursorSec * 1000).toISOString()})`);

  // ---- Durable intake -------------------------------------------------------------------
  // ORDER IS THE CONTRACT: (1) spool.put() makes the message durable (fsync'd) -> (2) only then
  // is the id marked seen -> (3) only then may a poll advance the replay cursor. A put() failure
  // leaves the id unseen and the cursor where it was, so the same message is offered again.
  // Hooks are DOWNSTREAM of durability: a hook failure no longer loses anything — the spool record
  // stays in state `received` and replayPending() retries it (bounded, visible in `a2a-doctor`).
  const spool = new Inbox(inboxRootFor(projectDir));
  const selfHex = (() => {
    try {
      const h = JSON.parse(readFileSync(identityFile, 'utf-8')).public_key || '';
      return h.length === 66 ? h.slice(2) : h;
    } catch { return ''; }
  })();
  const MAX_HOOK_ATTEMPTS = parseInt(process.env.A2A_MAX_HOOK_ATTEMPTS || '8', 10);
  // Identity-profile binding gate (docs/a2a-identity-model.md): while the profile's binding is released/revoked/corrupt (or moved to another native
  // session) this daemon neither persists, marks seen, advances its cursor nor runs hooks: the relay keeps the backlog and the next poll re-offers it
  // once the binding is active again. A legacy project (no binding.json) is unaffected.
  // A daemon that STARTS while the binding is not active never adopts a later owner (same rule as the worker's startHold): it stays held until restarted.
  const g0 = bindingGate(projectDir, null); const startHold = g0.ok ? null : g0.reason;
  let bindPin = g0.pin ?? null; let bindHeld = null;
  const bindingOk = () => {
    const g = startHold ? { ok: false, reason: `binding_restart_required:${startHold}` } : bindingGate(projectDir, bindPin);
    if (g.ok) { bindPin = g.pin ?? null; if (bindHeld) { log('binding is active again — resuming intake'); bindHeld = null; stats.degraded = stats.degraded.filter((x) => !x.startsWith('binding_')); } return true; }
    if (bindHeld !== g.reason) { bindHeld = g.reason; log(`HOLD: ${g.reason} — nothing is persisted, acknowledged or dispatched for this identity`); stats.degraded = stats.degraded.filter((x) => !x.startsWith('binding_')); stats.degraded.push(g.reason); }
    return false;
  };

  let shuttingDown = false;
  const hookFor = (rec) => (rec.type === 'dm' ? hooks.on_dm : rec.type === 'group' ? hooks.on_group_message : null);
  const labelOf = (key) => (key.startsWith('lock:') ? key.slice(5, 15) : hookHash(key).slice(0, 10));   // the lock FILE's hash prefix (what the doctor and `hook-release` name), for a record id or an orphan lock found at startup
  const hashOfKey = (key) => (key.startsWith('lock:') ? key.slice(5) : hookHash(key));
  // the hook-lock directory ONLY through the safe-directory gate (a symlink, a foreign owner or a group/world-writable directory is refused: unresolved, frozen)
  // ONE place that records an unresolved condition: remember it, publish the heartbeat flag AND schedule the re-sweep that clears it
  const markUnresolved = (key, reason) => { unresolved.set(key, reason); syncUnresolvedFlags(); scheduleLoop(); };
  const withLocks = (fn) => { const h = safeLocksDir(spool.dirs.locks); if (!h.ok) { if (!h.absent) markUnresolved('dir', `unsafe:${h.reason}`); return null; } try { return fn(h); } finally { h.close(); } };
  const dropMarker = (key) => withLocks((h) => removeMarker(h, hashOfKey(key)));
  // The operator's explicit release (`hook-release --yes`) is bound to ONE execution: the marker carries the lock's token + execTag and is honoured only for
  // exactly that generation. A stale marker (another run), an invalid one (ownership, mode, size, schema) and a marker that cannot be consumed never release anything.
  const operatorReleased = (key, gen) => withLocks((h) => {
    const hash = hashOfKey(key); const r = readMarker(h, hash);
    if (r.absent) return false;
    if (!r.ok) { log(`hook lock ${labelOf(key)}: release marker IGNORED and discarded (${r.reason})`); removeMarker(h, hash); return false; }
    if (!markerMatches(r.marker, gen)) { log(`hook lock ${labelOf(key)}: release marker is for another execution: discarded, nothing released`); removeMarker(h, hash); return false; }
    if (!removeMarker(h, hash)) { log(`hook lock ${labelOf(key)}: release marker could not be consumed: NOT released`); return false; }
    log(`hook lock ${labelOf(key)}: released by the operator`); return true;
  }) ?? false;
  const unresolved = new Map();   // startup barrier: lock key (or 'dir') -> why it could not be resolved (live/unreadable owner, unreadable file or directory)
  const flagKinds = ['hook_termination_unproven', 'hook_lock_no_evidence', 'hook_freeze_prolonged'];
  const flagsOf = (key) => flagKinds.map((k) => `${k}:${labelOf(key)}`);
  const runner = new HookRunner({
    acquire: async (id, o) => {
      const h = safeLocksDir(spool.dirs.locks); if (!h.ok && !h.absent) { markUnresolved('dir', `unsafe:${h.reason}`); throw new Error(`hook-lock directory unsafe (${h.reason})`); } h.close?.();
      const got = await acquireHookLockAsync(spool.dirs.locks, id, o);
      if (got.unsafe) { markUnresolved(`lock:${hookHash(id)}`, `unsafe_entry:${got.unsafe}`); return { busy: true }; }   // never followed, never removed: unresolved and frozen
      return got;
    }, release: releaseHookLock, ops: makeOps(), projectDir, log, prolongedAfterMs: hookLockMaxAgeMs(), heldIntervalMs: envInt('A2A_HELD_REPROBE_MS'), operatorReleased,
    notify: (e) => {
      if (e.type === 'held') {
        ilog.counts.held++; const hf = `${e.reason === 'no_evidence' ? 'hook_lock_no_evidence' : 'hook_termination_unproven'}:${labelOf(e.id)}`; if (!stats.degraded.includes(hf)) stats.degraded.push(hf);
        if (ilog.get(e.id)) log(ilog.line(e.id, { term: 'held', rc: 'hook_timeout', count: false }));   // a run that is NEVER released still leaves its line
      } else if (e.type === 'freeze_prolonged') {   // a loud finding only: the freeze itself never lifts by itself
        const f = `hook_freeze_prolonged:${labelOf(e.id)}`; if (!stats.degraded.includes(f)) stats.degraded.push(f);
      } else if (e.type === 'released') { const gone = flagsOf(e.id); stats.degraded = stats.degraded.filter((x) => !gone.includes(x)); dropMarker(e.id); sched?.poke(); }   // hooks resume once nothing is unsettled
      writeHeartbeat();
    },
  });

  // ---- Intake: durable admission (dispatch) is decoupled from classification (the scheduler runs ONE hook at a time) ----
  // dispatch() returns after spool + seen + schedule; the cursor rules do not depend on any hook. A record that is queued, running or blocked behind a
  // termination has exactly ONE scheduler entry (keyed by its canonical id); a record the bounded queue refused stays `received` and the next replay offers it again.
  const retryDelay = (id) => Math.min(1000 * 2 ** Math.min(spool.get(id)?.attempts.hook || 1, 6), 60000);
  // -> true when the record reached its terminal `failed` state
  const failHook = (id, reason) => {
    stats.hookFailures++;
    const attempts = (spool.get(id)?.attempts.hook) || 0;
    log(`hook failed for ${id.slice(0, 10)} (${reason}), attempt ${attempts}/${MAX_HOOK_ATTEMPTS}`);
    if (attempts >= MAX_HOOK_ATTEMPTS) {
      // Visible, operator-actionable terminal state, NOT silent loss. The raw message stays in the spool; `a2a-doctor` lists it and
      // `a2a-inbox.mjs rewind <id> received --project <dir>` re-arms it.
      if (reason.startsWith('no_authz_decision')) {
        // The postcondition's failure must never overwrite an ADVANCED record: the classifier may already have queued it and the worker may have moved it on (main leaves
        // those states when the hook exits 0). The terminal `failed` is applied only while the record is still `received`, atomically under the same per-record lock
        // `Inbox.stage` takes (`update`); otherwise retrying just stops and the record is left as it is.
        let applied = false;
        spool.update(id, (r) => {
          if (r.state !== 'received') return r;
          const t = new Date().toISOString(); r.stages.failed = t; r.state = 'failed'; r.reason = `hook_failed:${reason}`;
          r.events.push({ t, stage: 'failed', reason: r.reason }); if (r.events.length > 200) r.events = r.events.slice(-200);
          applied = true; return r;
        });
        if (!applied) log(`hook for ${id.slice(0, 10)} ended without an authorization decision but the record already advanced (${spool.get(id)?.state}): left as is, no further retries`);
        return true;
      }
      spool.stage(id, 'failed', { reason: `hook_failed:${reason}` });
      return true;
    }
    return false;
  };
  // One line per hook run; the record's context survives retries (final: false) and is dropped when the record is finished with. A timed-out run logs
  // `terminating` at the timeout, then `held` or `released` (count: false: counted once).
  const emitIntake = (id, r, term, { final = true, count = true } = {}) => {
    const e = ilog.get(id); if (!e) return;
    const rec = spool.get(id); const open = term === 'terminating';
    ilog.set(id, { spawn: r?.spawnAt ?? e.spawn, close: open ? undefined : (Number.isFinite(r?.closeAt) && term === 'released' && r?.reason !== 'hook_timeout' ? r.closeAt : Date.now()), verdict: Number.isFinite(r?.spawnAt ?? e.spawn) ? verdictTime(rec, r?.spawnAt ?? e.spawn) : null });
    log(ilog.line(id, { term, rc: r?.ok ? 'ok' : r?.reason || 'n/a', attempts: rec?.attempts.hook || 0, timeoutMs: HOOK_TIMEOUT_MS, timing: r?.timing || [], count }));
    if (final) ilog.drop(id);
  };
  const requeued = (id, delayMs) => { ilog.set(id, { queued: Date.now() + delayMs }); return { status: 'retry', delayMs }; };
  // One scheduler run for one record: -> { status: 'done' | 'drop' | 'retry' | 'blocked' } (see a2a-intake-sched.mjs).
  const runEntry = async (entry) => {
    const id = entry.id;
    if (shuttingDown) return { status: 'drop' };   // no new hooks while draining: the record stays `received` for the next daemon
    if (!bindingOk()) return { status: 'retry', delayMs: 5000 };   // non-active identity binding: nothing is classified or queued
    if (stats.degraded.includes('sched_overflow') && sched.queued < SCHED_MAX_QUEUE / 2) stats.degraded = stats.degraded.filter((x) => x !== 'sched_overflow');
    const rec = spool.get(id);
    if (!rec || rec.state !== 'received') { pendingIds.delete(id); return { status: 'drop' }; }
    // Intended-recipient check: a DM whose signed rumor names a different recipient is not ours.
    if (rec.type === 'dm' && rec.to && selfHex && rec.to !== selfHex) {
      spool.stage(id, 'skipped', { reason: 'wrong_recipient' });
      log(`skip ${id.slice(0, 10)}: wrong recipient`);
      pendingIds.delete(id); return { status: 'done' };
    }
    const hook = hookFor(rec);
    if (!hook) { spool.stage(id, 'classified', { reason: 'no_hook_configured' }); pendingIds.delete(id); return { status: 'done' }; }
    const onReleased = ({ result, orphan }) => {
      if (orphan) { sched.unblock(id); return; }
      const terminal = failHook(id, result?.reason || 'hook_timeout');
      emitIntake(id, result, 'released', { final: terminal, count: false });
      if (terminal) { pendingIds.delete(id); sched.forget(id); } else { const d = retryDelay(id); ilog.set(id, { queued: Date.now() + d }); sched.unblock(id, { delayMs: d }); }
    };
    // Serialize against an orphan from a previous daemon (or any overlapping run) for THIS record: busy => retry later, no attempt burned.
    // prepare() runs with the lock held IMMEDIATELY before the spawn, i.e. after any (slow) orphan recovery: the gates are asked again and the record re-read.
    const out = await runner.run(id, { hookPath: hook, onReleased, prepare: () => {
      if (shuttingDown) return { abort: 'shutdown' };
      if (!bindingOk()) return { abort: 'binding' };
      const cur = spool.get(id);
      if (!cur || cur.state !== 'received') return { abort: 'state' };
      spool.bump(id, 'hook');
      return { message: { ...replayMessage(cur), id: cur.id, to: cur.to, correlation: cur.convId } };
    } });
    if (out.kind === 'busy') { log(`hook for ${id.slice(0, 10)} still running elsewhere (orphan/overlap) - deferred`); return requeued(id, retryDelay(id)); }
    if (out.kind === 'aborted') { if (out.why === 'binding') return { status: 'retry', delayMs: 5000 }; if (out.why === 'state') pendingIds.delete(id); return { status: 'drop' }; }
    if (out.kind === 'blocked') { if (out.why === 'timeout') { emitIntake(id, out.result, 'terminating', { final: false }); } return { status: 'blocked' }; }
    let r = out.result;
    // exit 0 is not enough: the classifier must have written a valid authorization decision for this record (see authzProblem); otherwise it is a failed run
    if (r.ok) { const bad = await hookAuthzProblem(projectDir, hook, id); if (bad) r = { ...r, ok: false, reason: `no_authz_decision:${bad}` }; }
    const dur = Number.isFinite(r.closeAt) && Number.isFinite(r.spawnAt) ? r.closeAt - r.spawnAt : undefined;
    const ranMs = r.ok || dur >= 1000 ? dur : undefined;   // closed on its own (a fast failure is not a typical duration): feeds the aging limit
    if (r.ok) { emitIntake(id, r, 'released'); spool.stage(id, 'classified', { route: rec.route }); pendingIds.delete(id); return { status: 'done', ranMs }; }
    const terminal = failHook(id, r.reason);
    emitIntake(id, r, 'released', { final: terminal });
    if (terminal) { pendingIds.delete(id); return { status: 'done', ranMs }; }
    return { ...requeued(id, retryDelay(id)), ranMs };
  };
  sched = new IntakeScheduler({ run: runEntry, log, frozen: () => barrier || unresolved.size > 0 || runner.frozen, onSettled: () => writeHeartbeat(), maxQueue: envInt('A2A_SCHED_MAX'), ageMs: envInt('A2A_SCHED_AGE_MS') ?? null, onOverflow: () => { if (!stats.degraded.includes('sched_overflow')) stats.degraded.push('sched_overflow'); } });
  // STARTUP BARRIER: before any new hook starts, EVERY outstanding hook lock (whatever its record's stage: a classifier of an earlier daemon may still be
  // alive after staging its record `queued`, before applying its authorization stamp) is recovered through the termination protocol or held. A lock whose
  // owner looks alive (a reused daemon pid), cannot be read, or a locks directory that cannot be listed is UNRESOLVED: a reason not to kill anything, never
  // permission to start another classifier. Unresolved locks keep the freeze and are re-examined every probe interval while admission continues. All sweeps
  // run under the freeze, so no lock of this process exists yet.
  const probeMs = envInt('A2A_HELD_REPROBE_MS') ?? 60000;
  const sweep = async () => {
    const h = safeLocksDir(spool.dirs.locks);
    if (!h.ok && !h.absent) { unresolved.set('dir', `unsafe:${h.reason}`); return; }
    unresolved.delete('dir');
    if (!h.ok) { for (const k of [...unresolved.keys()]) unresolved.delete(k); return; }   // no locks directory at all: nothing outstanding
    try {
      let all; try { all = readdirSync(h.path); } catch (e) { unresolved.set('dir', `locks_dir_unreadable:${e.code || 'error'}`); return; }
      const names = all.filter((f) => f.endsWith('.hooklock'));
      const heldHashes = new Set([...runner.unsettled].map(hashOfKey));
      const present = new Set(names.map((f) => `lock:${f.slice(5, 29)}`));
      for (const k of [...unresolved.keys()]) if (k !== 'dir' && !present.has(k)) unresolved.delete(k);   // the lock went away
      for (const f of all.filter((x) => x.endsWith('.release'))) if (!present.has(`lock:${f.slice(5, 29)}`)) removeMarker(h, f.slice(5, 29));   // a marker whose lock is gone is stale
      for (const f of names) {
        const key = `lock:${f.slice(5, 29)}`; const file = join(spool.dirs.locks, f);
        if (heldHashes.has(key.slice(5))) { unresolved.delete(key); continue; }   // held and watched by the runner (under a record id or this key): no second watcher, its marker is the watcher's
        const bad = lockEntryProblem(h, f); if (bad === 'absent') { unresolved.delete(key); continue; } if (bad) { unresolved.set(key, `unsafe_entry:${bad}`); continue; }
        let text; try { text = readFileSync(h.join(f), 'utf-8'); } catch (e) { if (e.code === 'ENOENT') unresolved.delete(key); else unresolved.set(key, 'unreadable'); continue; }
        let owner = null; try { owner = JSON.parse(text); } catch {}
        if (!owner) { if (freshPartial(file, text, () => false)) { unresolved.set(key, 'being_written'); continue; } owner = { damaged: true }; }   // a DAMAGED published lock proves nothing: evidence-free, held
        if (operatorReleased(key, { token: owner.token ?? null, execTag: owner.execTag ?? null })) { if (removeLockIfUnchanged(file, text)) unresolved.delete(key); else unresolved.set(key, 'release_failed'); continue; }
        const ownerGone = await winOwnerGone(owner);
        if (!owner.damaged && hookLockState(owner, { selfInflight: false, ownerGone }) === 'busy') { unresolved.set(key, 'owner_alive'); continue; }   // a live or unverifiable owner: not ours to kill
        unresolved.delete(key);
        await runner.recoverOrphan(key, owner, { forget: () => removeLockIfUnchanged(file, text) });
      }
    } finally { h.close(); }
  };
  const syncUnresolvedFlags = () => {
    stats.degraded = stats.degraded.filter((x) => !x.startsWith('hook_lock_unresolved:'));
    for (const k of unresolved.keys()) stats.degraded.push(`hook_lock_unresolved:${k === 'dir' ? 'dir' : k.slice(5, 15)}`);
    writeHeartbeat();
  };
  let loopTimer = null;
  const scheduleLoop = () => { if (loopTimer) return; loopTimer = setTimeout(() => { loopTimer = null; barrierLoop(); }, probeMs); loopTimer.unref?.(); };
  const barrierLoop = async () => {
    try { await sweep(); } catch (e) { log(`startup hook-lock recovery error: ${e.message}`); unresolved.set('dir', 'sweep_failed'); }
    barrier = false; syncUnresolvedFlags(); sched.poke();
    if (unresolved.size) { log(`startup hook-lock barrier: ${[...unresolved].map(([k, v]) => `${k}=${v}`).join(', ')} - no hook starts until resolved (a2a-wake.md "Hook pipeline: operator steps")`); scheduleLoop(); }
  };
  barrierLoop();
  const offerRecord = (rec) => {
    if (!rec || rec.state !== 'received') return 'skip';
    if (sched.has(rec.id)) return 'dup';   // before any parsing: replay offers every pending id on every poll tick
    if (sched.size >= sched.maxQueue) return sched.offer(rec.id);   // full: refused (and counted) without parsing the body
    const cls = receiptHint(rec) ? 'L' : 'H';
    const now = Date.now();
    const at = Date.parse(rec.receivedAt); const t0 = Number.isFinite(at) ? at : now;
    ilog.start(rec.id, { cls, route: rec.route, rx: t0, spool: t0 });
    const r = sched.offer(rec.id, { cls });
    if (r === 'queued') ilog.set(rec.id, { queued: now, cls });
    return r;
  };

  // Retry every spool record whose hook has not succeeded: ENQUEUE only (the scheduler paces the hooks and owns the retry backoff). Called at startup,
  // on each poll tick and by the marker watcher; bounded recovery, not the wake mechanism.
  // In-memory index of records still in `received`: the poll tick must not re-read the whole spool. It is filled by a full scan at
  // startup and every 10 min (catches an operator `rewind`), and incrementally by dispatch().
  const pendingIds = new Set(); let lastFullScan = 0;
  const refreshPending = () => { lastFullScan = Date.now(); for (const r of spool.list((x) => x.state === 'received')) pendingIds.add(r.id); };
  let seenMarker = null;
  const markerStamp = () => { try { const st = statSync(join(inboxRootFor(projectDir), 'rescan')); return `${st.mtimeMs}:${st.size}`; } catch { return '0'; } };
  const replayPending = async ({ freshOnly = false } = {}) => {
    const mk = markerStamp(); const marked = mk !== seenMarker; seenMarker = mk;   // `rewind` and thread recovery leave this marker; compare to the last stamp SEEN, not to the wall clock (coarse file mtimes lag Date.now())
    if (!lastFullScan || marked || Date.now() - lastFullScan > 600000) refreshPending();
    for (const id of [...pendingIds]) {
      const cur = spool.get(id); if (!cur || cur.state !== 'received') { pendingIds.delete(id); continue; }
      if (freshOnly && cur.attempts.hook > 0) continue;   // marker wake: a failed hook waits for its own backoff, it must not burn attempts
      offerRecord(cur);
    }
  };
  // The thread service drops this marker after injecting a recovered message as `received`; without a watcher it would wait for the next
  // poll (up to the 60 s live belt). One stat per second is O(1) and independent of spool size; replayPending() does the real work.
  let markerBusy = false;
  setInterval(() => {
    if (markerBusy) return;
    if (markerStamp() === seenMarker) return;
    markerBusy = true;
    replayPending({ freshOnly: true }).catch((e) => log(`replay error: ${e.message}`)).finally(() => { markerBusy = false; });
  }, 1000).unref?.();

  // dispatch(msg, route, rxMs) -> { ok, isNew }.  ok=false means the message is NOT durable: the caller must not advance its cursor.
  // Returns after spool + seen + schedule; it never waits for a hook.
  const dispatch = async (msg, route = 'live', rxMs = Date.now()) => {
    if (!bindingOk()) return { ok: false, isNew: false };   // not persisted, not marked seen: the cursor cannot advance past it
    let r;
    try { r = spool.put(msg, { route, to: msg.to }); } catch (e) {
      stats.putFailures++;
      stats.degraded.push(`spool_put_failed:${e.message}`.slice(0, 120));
      log(`SPOOL WRITE FAILED (${e.message}) - id left unseen, cursor will not advance`);
      return { ok: false, isNew: false };
    }
    const spoolMs = Date.now();
    // Durable now -> safe to mark seen (this seen-set is only a fast path; the spool is truth).
    if (msg.id && !seenSet.has(msg.id)) {
      const nowSec = Math.floor(Date.now() / 1000);
      const createdAt = Number.isFinite(Number(msg.wrap_created_at)) ? Number(msg.wrap_created_at) : nowSec;
      const t = Math.min(createdAt, nowSec + MAX_FUTURE_SKEW_SECONDS);
      seenSet.add(msg.id);
      seenEntries.push({ id: msg.id, t });
      const pruned = pruneSeen(seenEntries, seenPruneFloor(nowSec));
      if (pruned.length !== seenEntries.length) {
        const keep = new Set(pruned.map((e) => e.id));
        for (const e of seenEntries) if (!keep.has(e.id)) seenSet.delete(e.id);
        seenEntries.length = 0;
        for (const e of pruned) seenEntries.push(e);
      }
      persistSeen(projectDir, seenEntries);
    }
    stats.lastEventAt = new Date().toISOString();
    const cur = spool.get(r.id);
    if (r.status === 'dup') { if (cur?.state === 'received') { pendingIds.add(r.id); offerRecord(cur); } return { ok: true, isNew: false }; }
    pendingIds.add(r.id);
    if (cur) { ilog.start(r.id, { rx: rxMs, spool: spoolMs, route }, { sample: true }); offerRecord(cur); }
    return { ok: true, isNew: true };
  };

  let polling = false; let incompletePolls = 0;
  const poll = async () => {
    if (polling) return;       // never overlap polls: the cursor/seen-set assume one at a time
    polling = true;
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      log('Polling for messages...');
      const querySince = Math.max(0, cursorSec - MAX_WRAP_BACKDATE_SECONDS);
      const result = await pollMessages(helperPath, identityFile, configFile, querySince);
      stats.lastPollAt = new Date().toISOString();
      if (!result) { stats.lastPollOk = false; log('Poll failed — cursor NOT advanced'); return; }
      stats.lastPollOk = true;
      if (Array.isArray(result.relays)) stats.lastPollRelays = result.relays.map((x) => ({ relay: x.relay, connected: !!x.connected, eose: !!x.eose }));
      const allMessages = result.messages || [];
      let dispatched = 0; let allDurable = true;
      const rxMs = Date.now();
      for (const msg of allMessages) {
        const r = await dispatch(msg, 'poll', rxMs);
        if (!r.ok) allDurable = false; else if (r.isNew) dispatched++;
      }
      await replayPending();
      // Advance the durable cursor ONLY if (a) every message of this poll is durable and (b) every
      // configured relay answered authoritatively (EOSE). A partially-answered poll leaves the
      // cursor where it was, so the silent relay's backlog is re-queried next time.
      const complete = result.complete !== false;   // older helper builds omit the field
      stats.lastPollComplete = complete;
      if (allDurable && complete) {
        incompletePolls = 0;
        cursorSec = nextCursor(cursorSec, nowSec, true);
        saveCursor(projectDir, cursorSec);
      } else {
        if (allDurable && !complete) {
          incompletePolls++;
          const b = boundedCursor({ cursorSec, nowSec, incompletePolls, anyRelayAnswered: Array.isArray(result.relays) ? result.relays.some((x) => x.connected && x.eose) : false });
          if (b > cursorSec) { cursorSec = b; saveCursor(projectDir, cursorSec); log(`relay(s) incomplete for ${incompletePolls} polls — cursor advanced to a bounded lookback (backlog of the silent relay older than that will not be backfilled)`); }
        }
        log(`cursor NOT advanced (durable=${allDurable} relaysComplete=${complete}${result.relays ? ' ' + JSON.stringify(result.relays.filter((x) => !x.eose).map((x) => x.relay)) : ''})`);
      }
      if (dispatched === 0) log(allMessages.length ? `No new messages (${allMessages.length} already seen)` : 'No new messages');
      else log(`${dispatched} new message(s)`);
      writeHeartbeat();
    } finally { polling = false; }
  };

  // Interval poll — in --live it is the 60s BELT that ALWAYS runs alongside the watcher
  // (dispatch() dedup makes double-delivery impossible), bounding any silent watcher death
  // to <=60s. Without --live it is the sole source at the configured interval.
  let intervalStarted = false;
  const startInterval = (reason) => {
    if (intervalStarted) return;
    intervalStarted = true;
    if (reason) log(`Interval poll active (${reason})`);
    setInterval(() => { poll().catch((e) => log(`poll error: ${e.message}`)); }, effectiveIntervalSecs * 1000);
  };

  // Thread backfill: ONE extra async poll over [since, now] when the thread service asked for it (marker file). It feeds the same
  // dispatch() (dedup makes a replay harmless) and deliberately touches NOTHING else: no cursor advance/rewind, no poll stats.
  let backfilling = false;
  let nextBackfillTryAt = 0;
  let backfillFailures = 0;
  let lastBackfillFailLog = 0;
  const backfillFailed = (msg) => {
    backfillFailures++;
    const delay = backfillBackoffMs(backfillFailures);
    nextBackfillTryAt = Date.now() + delay;
    if (backfillFailures === 1 || Date.now() - lastBackfillFailLog >= 600000) { lastBackfillFailLog = Date.now(); log(`${msg} — will retry in ${Math.round(delay / 1000)}s (failure ${backfillFailures})`); }
  };
  const backfillTick = async () => {
    if (backfilling || shuttingDown) return;
    backfilling = true;
    try {
      // Move a fresh marker to a `.taken` job (rate-limited; never overwrites a pending one), then run every pending job (this one OR
      // one left by a crash/failed attempt) as ONE poll from the earliest `since`. The job files are deleted only after the poll
      // succeeded and every message is durable; otherwise they stay and the next attempt (>= 30 s later) retries.
      consumeBackfillRequest({ a2aRoot: inboxRootFor(projectDir) });
      if (Date.now() < nextBackfillTryAt) return;
      const job = recoverBackfillRequests({ a2aRoot: inboxRootFor(projectDir) });
      if (!job) return;
      nextBackfillTryAt = Date.now() + BACKFILL_MIN_GAP_MS;
      const result = await pollMessages(helperPath, identityFile, configFile, job.since);
      if (!result) { backfillFailed(`thread backfill since ${job.since}: poll failed`); return; }
      let fresh = 0; let durable = true; const all = result.messages || [];
      const rxMs = Date.now();
      for (const msg of all) { const r = await dispatch(msg, 'poll', rxMs); if (!r.ok) durable = false; else if (r.isNew) fresh++; }
      await replayPending();
      if (!durable) { backfillFailed(`thread backfill since ${job.since}: persistence failed`); return; }
      backfillFailures = 0;
      ackBackfillRequests(job.files);
      log(`thread backfill since ${job.since}: ${all.length} message(s), ${fresh} new`);
    } finally { backfilling = false; }
  };
  setInterval(() => { backfillTick().catch((e) => log(`backfill error: ${e.message}`)); }, 5000).unref?.();

  // Live mode: a persistent `sphere-helper watch` subscription gives sub-second delivery;
  // its stdout is NDJSON, one message per line, fed through the same dispatch()+dedup. If
  // the watcher process exits (after a few respawns), we FALL BACK to interval poll so
  // delivery always continues. Default (no --live) is interval poll only.
  let currentWatcher = null;
  let liveChain = Promise.resolve();
  // Retention + quota resync run in BOTH modes (the polling branch used to never call them: counters only ever grew).
  scheduleRetention(spool, { retDays: Number(process.env.A2A_RETENTION_DAYS ?? 30), log });
  if (liveMode) {
    let retries = 0;
    const MAX_RETRIES = 3;
    const startWatcher = () => {
      log('Starting live relay watcher (sphere-helper watch)...');
      let child;
      try {
        child = spawn('node', [helperPath, 'watch', '--identity', identityFile, '--config', configFile], {
          env: { ...process.env, NODE_PATH: resolve(__dirname, '..', 'node_modules') + ':' + (process.env.NODE_PATH || '') },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (e) {
        log(`Watcher spawn failed: ${e.message}`);
        watcherAlive = false; writeHeartbeat();
        return; // the belt (started below) covers delivery
      }
      currentWatcher = child;
      watcherAlive = true; writeHeartbeat();
      let buf = '';
      child.stdout.on('data', (d) => {
        buf += d.toString();
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          retries = 0; // a healthy stream resets the respawn budget
          // Await durability per message, in stream order. A failed put() is logged and the id stays
          // unseen; the next belt poll (cursor not advanced) re-offers it.
          const rxMs = Date.now();
          liveChain = liveChain.then(() => dispatch(msg, 'live', rxMs)).then((r) => {
            if (r && r.isNew) log(`live: ${msg.type} ${(msg.id || '').slice(0, 10)} from ${(msg.from || '').slice(0, 10)}`);
            writeHeartbeat(); // live activity is proof-of-life too
          }).catch((e) => log(`live dispatch error: ${e.message}`));
        }
      });
      child.stderr.on('data', (d) => { const s = d.toString().trim(); if (s) log(`watch: ${s}`); });
      child.on('error', (e) => log(`Watcher error: ${e.message}`));
      child.on('exit', (code) => {
        currentWatcher = null;
        watcherAlive = false; writeHeartbeat();
        // The 60s poll belt (started unconditionally below) already guarantees delivery, so a
        // watcher death is never deafness — only a latency bump to <=60s. Still try to restore
        // sub-second delivery: fast respawns first, then a slow 60s revive loop indefinitely.
        if (retries < MAX_RETRIES) {
          retries++;
          const wait = 2000 * retries;
          log(`Watcher exited (code ${code}); respawn ${retries}/${MAX_RETRIES} in ${wait}ms`);
          setTimeout(startWatcher, wait);
        } else {
          log(`Watcher exited ${MAX_RETRIES}x — 60s poll belt covers delivery; reviving watcher in 60s`);
          setTimeout(() => { retries = 0; startWatcher(); }, 60000);
        }
      });
    };
    // Catch-up poll once so nothing sent during startup is missed, start the live watcher,
    // AND start the interval belt unconditionally (the belt is the silent-death safety net).
    replayPending().catch((e) => log(`replay error: ${e.message}`));  // records left by a crash/restart
    poll().catch((e) => log(`poll error: ${e.message}`));
    startWatcher();
    startInterval(`belt for live mode (${effectiveIntervalSecs}s)`);
  } else {
    replayPending().catch((e) => log(`replay error: ${e.message}`));
    poll().catch((e) => log(`poll error: ${e.message}`));
    startInterval();
  }

  // Handle shutdown: stop starting hooks, give in-flight hook children (own process groups) a bounded grace period to finish, SIGKILL
  // what is left, then remove OUR pidfile only. A hook interrupted here stays `received` in the spool and is re-run by the next daemon.
  let cleaning = false;
  const cleanup = async () => {
    if (cleaning) return; cleaning = true; shuttingDown = true; sched.close();
    log('Shutting down...');
    try { if (currentWatcher) currentWatcher.kill('SIGTERM'); } catch {}
    markStopping(PID_FILE, PID_ID);
    try { if (!await drainHooks(parseInt(process.env.A2A_HOOK_DRAIN_MS || '5000', 10), process.platform === 'win32' ? 30000 : 3000)) log('shutdown: a hook run could not be proven gone - its lock stays; the next daemon recovers it'); } catch {}
    releasePidfile(PID_FILE, PID_ID);
    process.exit(0);
  };

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
}

async function stopDaemon(projectDir) {
  const PID_FILE = pidFileFor(projectDir);
  let text;
  try { text = readFileSync(PID_FILE, 'utf-8'); } catch {
    console.log('Daemon is not running (no PID file).');
    return;
  }
  const dropIfUnchanged = () => { try { if (readFileSync(PID_FILE, 'utf-8') === text) unlinkSync(PID_FILE); } catch {} };
  const st = pidfileState(text);
  if (st.state === 'stale') {
    console.log(`Daemon process ${st.pid ?? '?'} not found or pid reused (stale PID file). Cleaning up.`);
    dropIfUnchanged();
    return;
  }
  if (!st.verified) {
    console.error(`Refusing to stop PID ${st.pid}: cannot verify that it is the sphere-daemon (no process identity available). Not signalling; remove ${PID_FILE} manually if it is stale.`);
    process.exitCode = 1;
    return;
  }
  try { process.kill(st.pid, 'SIGTERM'); } catch (e) {
    if (e.code !== 'ESRCH') { console.error(`Failed to stop daemon: ${e.message}`); process.exitCode = 1; return; }
  }
  // The daemon drains its hooks and removes its own pidfile; wait (bounded) for it to be gone.
  const deadline = Date.now() + parseInt(process.env.A2A_STOP_WAIT_MS || '15000', 10);
  for (;;) {
    let now = null; try { now = readFileSync(PID_FILE, 'utf-8'); } catch {}
    if (now !== text) break;                                  // pidfile removed (or replaced by a NEW daemon: not ours to touch)
    if (pidfileState(text).state === 'stale') { dropIfUnchanged(); break; }
    if (Date.now() > deadline) { console.error(`Daemon (PID ${st.pid}) did not exit after SIGTERM within the wait; it is still running.`); process.exitCode = 1; return; }
    await sleepAsync(100);
  }
  console.log(`Stopped daemon (PID ${st.pid})`);
}

// statusDaemon: PID-liveness by default; with `--probe` it ALSO reads the heartbeat and
// reports DEGRADED when the poll belt has stalled (watcher silently dead + belt wedged).
// Exit codes let scripts branch: 0 = running (probe: OK), 3 = not running, 4 = DEGRADED.
function statusDaemon(projectDir, probe = false) {
  const PID_FILE = pidFileFor(projectDir);
  let text;
  try { text = readFileSync(PID_FILE, 'utf-8'); } catch {
    console.log('Daemon is not running.');
    if (probe) process.exit(3);
    return;
  }
  const st = pidfileState(text); const pid = st.pid;
  if (st.state === 'stale') {
    console.log(`Daemon is not running (stale PID file for ${pid}). Cleaning up.`);
    try { if (readFileSync(PID_FILE, 'utf-8') === text) unlinkSync(PID_FILE); } catch {}
    if (probe) process.exit(3);
    return;
  }
  console.log(`Daemon is running (PID ${pid})`);
  if (!probe) return;

  const hb = readHeartbeat(projectDir);
  const nowSec = Math.floor(Date.now() / 1000);
  if (heartbeatStale(hb, nowSec)) {
    const age = hb && Number.isFinite(Number(hb.ts)) ? `${nowSec - Number(hb.ts)}s` : 'n/a (no heartbeat)';
    console.log(`probe: DEGRADED — heartbeat age ${age} exceeds 3x poll interval; watcher=${hb ? hb.watcher : '?'}`);
    process.exit(4);
  }
  // a frozen intake is an outage even though the heartbeat is fresh (admission continues): report it
  const hookFlags = (Array.isArray(hb.degraded) ? hb.degraded : []).filter((x) => typeof x === 'string' && /^hook_/.test(x));
  if (hookFlags.length) { console.log(`probe: DEGRADED — hook intake frozen or unresolved: ${hookFlags.join(', ')} (docs/a2a-wake.md "Hook pipeline: operator steps")`); process.exit(4); }
  console.log(`probe: OK — heartbeat age ${nowSec - Number(hb.ts)}s, watcher=${hb.watcher}, live=${hb.live}`);
}

// --- Main ---

// Only run the CLI when executed directly, not when a test imports this module for its pure
// helpers (stateDirFor / loadSeen / pruneSeen / heartbeatStale / readHeartbeat / …). realpath
// both sides so a symlinked invocation still matches.
function isMainModule() {
  try {
    return realpathSync(process.argv[1] || '') === realpathSync(fileURLToPath(import.meta.url));
  } catch { return false; }
}

if (isMainModule()) {
const args = parseArgs(process.argv.slice(2));
const command = args._.shift();
const projectDir = args.project || process.env.CLAUDE_PROJECT_DIR || process.cwd();
const intervalSecs = parseInt(args.interval || '5', 10);
const liveMode = !!args.live; // persistent relay subscription (sub-second) + poll fallback

switch (command) {
  case 'start':
    await initOwnStart();
    installJqShim(join(resolve(projectDir), '.claude', 'hooks'));   // win32: every hook child inherits the jq -b shim (once, here)
    await installJqReal(join(resolve(projectDir), '.claude', 'hooks'));   // win32: the probed native jq.exe, called directly by the hooks (the shim stays the fallback)
    await startDaemon(resolve(projectDir), intervalSecs, liveMode);
    break;
  case 'stop':
    await stopDaemon(resolve(projectDir));
    break;
  case 'status':
    statusDaemon(resolve(projectDir), !!args.probe);
    break;
  case 'hook-release': {
    const r = hookReleaseCli(resolve(projectDir), args.id, args.yes === true, { pidAlive: (p) => { try { return pidfileState(readFileSync(pidFileFor(p), 'utf-8')).state === 'alive'; } catch { return false; } }, heartbeatFresh: (p) => !heartbeatStale(readHeartbeat(p), Math.floor(Date.now() / 1000)), ownerAlive: lockOwnerAlive, degradedFlags: (p) => { const d = readHeartbeat(p)?.degraded; return Array.isArray(d) ? d.filter((x) => typeof x === 'string') : []; }, removeIfUnchanged: removeLockIfUnchanged, createExclusive });
    (r.rc === 0 ? console.log : console.error)(r.msg);
    process.exitCode = r.rc;
    break;
  }
  default:
    fail(`Usage: sphere-daemon.mjs <start|stop|status|hook-release> --project <dir> [--interval <secs>]

Commands:
  start    Start polling for messages (runs in foreground, use & for background)
  stop     Stop the running daemon
  status   Check if daemon is running (add --probe for heartbeat-based DEGRADED detection)
  hook-release --id <hash|record id> [--yes]   operator: release a hook lock whose run could not be proven gone (read a2a-wake.md first)

Options:
  --project <dir>     Target project directory (default: cwd)
  --interval <secs>   Poll interval in seconds (default: 5)
  --live              Persistent relay subscription (sub-second) + interval-poll BELT (60s)
  --probe             (status) also read the heartbeat: exit 0=OK, 3=not running, 4=DEGRADED`);
}
}
