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

import { readFileSync, writeFileSync, unlinkSync, existsSync, mkdirSync, realpathSync, statSync, renameSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { Inbox, inboxRootFor } from './a2a-inbox.mjs';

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
  try {
    const raw = JSON.parse(readFileSync(seenFileFor(projectDir), 'utf-8'));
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
    writeFileSync(seenFileFor(projectDir), JSON.stringify(entries.map((e) => [e.id, e.t])));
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

export function loadCursor(projectDir) {
  try {
    const o = JSON.parse(readFileSync(cursorFileFor(projectDir), 'utf-8'));
    const s = Number(o && o.since);
    if (Number.isFinite(s) && s >= 0) return s;
  } catch {}
  return null;
}

export function saveCursor(projectDir, sinceSec) {
  try {
    writeFileSync(cursorFileFor(projectDir), JSON.stringify({ since: sinceSec }));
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

// --- Hook execution ---

// Run a hook and RESOLVE WITH ITS OUTCOME. The previous fire-and-forget version could not
// distinguish "hook persisted the message" from "hook failed / timed out / was not found", so the
// daemon marked ids seen and advanced its cursor either way. Callers now treat anything other
// than {ok:true} as "not yet processed" and keep the durable spool record for bounded retry.
const HOOK_TIMEOUT_MS = (() => { const v = parseInt(process.env.A2A_HOOK_TIMEOUT_MS || '', 10); return Number.isFinite(v) && v > 0 ? v : 60000; })();
export function runHook(hookPath, messageJson, projectDir) {
  return new Promise((resolveP) => {
    const fullPath = resolve(projectDir, hookPath);
    if (!existsSync(fullPath)) {
      log(`Hook not found: ${fullPath}`);
      return resolveP({ ok: false, reason: 'hook_not_found' });
    }
    let child;
    try {
      child = spawn('bash', [fullPath], {
        env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir },
        stdio: ['pipe', 'ignore', 'pipe'],
        detached: true,    // own process group, so a timeout kills the hook AND the classifier it spawned
      });
    } catch (e) {
      log(`Failed to run hook ${hookPath}: ${e.message}`);
      return resolveP({ ok: false, reason: 'spawn_failed' });
    }
    let stderr = '';
    let done = false;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolveP(r); };
    const timer = setTimeout(() => {
      // SIGKILL only the bash hook would orphan classify-inbound.sh, which would then overlap the retry.
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
      finish({ ok: false, reason: 'hook_timeout' });
    }, HOOK_TIMEOUT_MS);
    child.stderr.on('data', (chunk) => { if (stderr.length < 8192) stderr += chunk; });
    child.stdin.on('error', () => {});
    child.on('error', (err) => { log(`Hook error (${hookPath}): ${err.message}`); finish({ ok: false, reason: 'hook_error' }); });
    child.on('close', (code) => {
      const trimmed = stderr.trim();
      // stderr carries operational conditions (lock timeout, reset state file) — never message
      // bodies — but is still truncated and logged on one line.
      if (trimmed) log(`Hook stderr (${hookPath}): ${trimmed.slice(0, 500).replace(/\n/g, ' | ')}`);
      finish(code === 0 ? { ok: true } : { ok: false, reason: `hook_exit_${code}` });
    });
    try { child.stdin.write(JSON.stringify(messageJson)); child.stdin.end(); } catch {}
  });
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
export function consumeBackfillRequest({ a2aRoot, now = Date.now(), state = backfillState } = {}) {
  const marker = join(a2aRoot, 'threads', 'backfill-request.json');
  try { statSync(marker); } catch { return null; }
  if (now - state.lastAt < BACKFILL_MIN_GAP_MS) return null;       // rate-limited: leave the marker, the next tick takes it
  const taken = `${marker}.taken`;
  try { renameSync(marker, taken); } catch { return null; }          // another consumer won, or it vanished
  let req = null; try { req = JSON.parse(readFileSync(taken, 'utf-8')); } catch { return null; }
  const nowS = Math.floor(now / 1000);
  const since = req && req.since;
  if (!Number.isInteger(since) || since > nowS || since < nowS - BACKFILL_MAX_AGE_S) return null;
  state.lastAt = now;
  return { since };
}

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

  // Check for existing daemon
  if (existsSync(PID_FILE)) {
    const existingPid = parseInt(readFileSync(PID_FILE, 'utf-8').trim(), 10);
    try {
      process.kill(existingPid, 0);
      fail(`Daemon already running (PID ${existingPid}). Run 'stop' first.`);
    } catch {
      // Stale PID file
      try { unlinkSync(PID_FILE); } catch {}
    }
  }

  // Write PID file
  writeFileSync(PID_FILE, String(process.pid));
  log(`Daemon running (PID ${process.pid})`);

  // Effective poll interval: in --live the interval poll runs as a 60s BELT under the
  // sub-second watcher (never below 60s so the belt is cheap); without --live it is the
  // configured interval. The belt is what bounds a SILENT watcher death to <=60s and keeps
  // the liveness heartbeat advancing when no messages arrive.
  const effectiveIntervalSecs = liveMode ? Math.max(intervalSecs, 60) : intervalSecs;
  const stats = { lastPollRelays: null, lastEventAt: null, lastPollAt: null, lastPollComplete: null, lastPollOk: null, putFailures: 0, hookFailures: 0, degraded: [] };
  let watcherAlive = false;
  const writeHeartbeat = () => {
    try {
      writeFileSync(heartbeatFileFor(projectDir), JSON.stringify({
        ts: Math.floor(Date.now() / 1000), pid: process.pid,
        live: liveMode, watcher: watcherAlive, effectiveIntervalSecs,
        lastEventAt: stats.lastEventAt, lastPollAt: stats.lastPollAt, lastPollOk: stats.lastPollOk,
        lastPollComplete: stats.lastPollComplete, lastPollRelays: stats.lastPollRelays, putFailures: stats.putFailures, hookFailures: stats.hookFailures,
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
  let cursorSec = loadCursor(projectDir);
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

  // Serial executor: hooks mutate shared state files; running them one at a time (in arrival
  // order) removes the concurrent-writer races the hooks otherwise have to lock around.
  let chain = Promise.resolve();
  const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };

  const hookFor = (rec) => (rec.type === 'dm' ? hooks.on_dm : rec.type === 'group' ? hooks.on_group_message : null);

  // Run the legacy hook (which appends to the state file AND runs the unchanged
  // authorization classifier) for one spool record. Resolves true iff the record is now past
  // `received`.
  const processRecord = (id) => serial(async () => {
    const rec = spool.get(id);
    if (!rec) return false;
    if (rec.state !== 'received') return true;
    // Intended-recipient check: a DM whose signed rumor names a different recipient is not ours.
    if (rec.type === 'dm' && rec.to && selfHex && rec.to !== selfHex) {
      spool.stage(id, 'skipped', { reason: 'wrong_recipient' });
      log(`skip ${id.slice(0, 10)}: wrong recipient`);
      return true;
    }
    const hook = hookFor(rec);
    if (!hook) { spool.stage(id, 'classified', { reason: 'no_hook_configured' }); return true; }
    spool.bump(id, 'hook');
    const r = await runHook(hook, { ...rec.raw, id: rec.id, to: rec.to, correlation: rec.convId }, projectDir);
    if (r.ok) { spool.stage(id, 'classified', { route: rec.route }); return true; }
    stats.hookFailures++;
    const attempts = (spool.get(id)?.attempts.hook) || 0;
    log(`hook failed for ${id.slice(0, 10)} (${r.reason}), attempt ${attempts}/${MAX_HOOK_ATTEMPTS}`);
    if (attempts >= MAX_HOOK_ATTEMPTS) {
      // Visible, operator-actionable terminal state — NOT silent loss. The raw message stays in
      // the spool; `a2a-doctor` lists it and `a2a-inbox.mjs rewind <id> received --project <dir>` re-arms it.
      spool.stage(id, 'failed', { reason: `hook_failed:${r.reason}` });
    }
    return false;
  });

  // Retry every spool record whose hook has not succeeded. Called at startup, on each poll tick
  // and after a failure (with backoff) — this is bounded recovery, not the wake mechanism.
  let retryTimer = null;
  // In-memory index of records still in `received`: the poll tick must not re-read the whole spool. It is filled by a full scan at
  // startup and every 10 min (catches an operator `rewind`), and incrementally by dispatch().
  const pendingIds = new Set(); let lastFullScan = 0;
  const refreshPending = () => { lastFullScan = Date.now(); for (const r of spool.list((x) => x.state === 'received')) pendingIds.add(r.id); };
  const replayPending = async () => {
    let marked = false; try { marked = statSync(join(inboxRootFor(projectDir), 'rescan')).mtimeMs > lastFullScan; } catch {}   // `rewind` leaves this marker
    if (!lastFullScan || marked || Date.now() - lastFullScan > 600000) refreshPending();
    const ids = [...pendingIds]; let still = 0; let done = 0;
    for (const id of ids) {
      const cur = spool.get(id); if (!cur || cur.state !== 'received') { pendingIds.delete(id); continue; }
      if (await processRecord(id)) { pendingIds.delete(id); done++; } else still++;
    }
    if (still > 0 && !retryTimer) {
      const worst = Math.max(...[...pendingIds].map((id) => spool.get(id)?.attempts.hook || 1), 1);
      const wait = Math.min(1000 * 2 ** Math.min(worst, 6), 60000);
      retryTimer = setTimeout(() => { retryTimer = null; replayPending().catch((e) => log(`replay error: ${e.message}`)); }, wait);
    }
    return done;
  };

  // dispatch(msg, route) -> { ok, isNew }.  ok=false means the message is NOT durable: the caller
  // must not advance its cursor.
  const dispatch = async (msg, route = 'live') => {
    let r;
    try { r = spool.put(msg, { route, to: msg.to }); } catch (e) {
      stats.putFailures++;
      stats.degraded.push(`spool_put_failed:${e.message}`.slice(0, 120));
      log(`SPOOL WRITE FAILED (${e.message}) — id left unseen, cursor will not advance`);
      return { ok: false, isNew: false };
    }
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
    if (r.status === 'dup') { if (spool.get(r.id)?.state === 'received') pendingIds.add(r.id); return { ok: true, isNew: false }; }
    pendingIds.add(r.id);
    if (await processRecord(r.id)) pendingIds.delete(r.id);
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
      for (const msg of allMessages) {
        const r = await dispatch(msg, 'poll');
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
  const backfillTick = async () => {
    if (backfilling) return;
    backfilling = true;
    try {
      const req = consumeBackfillRequest({ a2aRoot: inboxRootFor(projectDir) });
      if (!req) return;
      const result = await pollMessages(helperPath, identityFile, configFile, req.since);
      if (!result) { log(`thread backfill since ${req.since}: poll failed`); return; }
      let fresh = 0; const all = result.messages || [];
      for (const msg of all) { const r = await dispatch(msg, 'poll'); if (r.ok && r.isNew) fresh++; }
      await replayPending();
      log(`thread backfill since ${req.since}: ${all.length} message(s), ${fresh} new`);
    } finally { backfilling = false; }
  };
  setInterval(() => { backfillTick().catch((e) => log(`backfill error: ${e.message}`)); }, 5000).unref?.();

  // Live mode: a persistent `sphere-helper watch` subscription gives sub-second delivery;
  // its stdout is NDJSON, one message per line, fed through the same dispatch()+dedup. If
  // the watcher process exits (after a few respawns), we FALL BACK to interval poll so
  // delivery always continues. Default (no --live) is interval poll only.
  let currentWatcher = null;
  let liveChain = Promise.resolve();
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
          liveChain = liveChain.then(() => dispatch(msg, 'live')).then((r) => {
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
    const RET_DAYS = Number(process.env.A2A_RETENTION_DAYS ?? 30);
    const redactTick = () => spool.redactOld(RET_DAYS).then((n) => { if (n) log(`retention: redacted the content of ${n} finished record(s) older than ${RET_DAYS}d (ids/states kept for dedup)`); }).catch((e) => log(`retention error: ${e.message}`));
    setTimeout(redactTick, 60000).unref?.(); setInterval(redactTick, 3600000).unref?.();
    poll().catch((e) => log(`poll error: ${e.message}`));
    startWatcher();
    startInterval(`belt for live mode (${effectiveIntervalSecs}s)`);
  } else {
    replayPending().catch((e) => log(`replay error: ${e.message}`));
    poll().catch((e) => log(`poll error: ${e.message}`));
    startInterval();
  }

  // Handle shutdown
  const cleanup = () => {
    log('Shutting down...');
    try { if (currentWatcher) currentWatcher.kill('SIGTERM'); } catch {}
    try { unlinkSync(PID_FILE); } catch {}
    process.exit(0);
  };

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
}

function stopDaemon(projectDir) {
  const PID_FILE = pidFileFor(projectDir);
  if (!existsSync(PID_FILE)) {
    console.log('Daemon is not running (no PID file).');
    return;
  }

  const pid = parseInt(readFileSync(PID_FILE, 'utf-8').trim(), 10);
  try {
    process.kill(pid, 'SIGTERM');
    console.log(`Stopped daemon (PID ${pid})`);
  } catch (e) {
    if (e.code === 'ESRCH') {
      console.log(`Daemon process ${pid} not found (stale PID file). Cleaning up.`);
    } else {
      console.error(`Failed to stop daemon: ${e.message}`);
    }
  }

  try { unlinkSync(PID_FILE); } catch {}
}

// statusDaemon: PID-liveness by default; with `--probe` it ALSO reads the heartbeat and
// reports DEGRADED when the poll belt has stalled (watcher silently dead + belt wedged).
// Exit codes let scripts branch: 0 = running (probe: OK), 3 = not running, 4 = DEGRADED.
function statusDaemon(projectDir, probe = false) {
  const PID_FILE = pidFileFor(projectDir);
  if (!existsSync(PID_FILE)) {
    console.log('Daemon is not running.');
    if (probe) process.exit(3);
    return;
  }

  const pid = parseInt(readFileSync(PID_FILE, 'utf-8').trim(), 10);
  let alive = false;
  try { process.kill(pid, 0); alive = true; } catch {}
  if (!alive) {
    console.log(`Daemon is not running (stale PID file for ${pid}). Cleaning up.`);
    try { unlinkSync(PID_FILE); } catch {}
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
    await startDaemon(resolve(projectDir), intervalSecs, liveMode);
    break;
  case 'stop':
    stopDaemon(resolve(projectDir));
    break;
  case 'status':
    statusDaemon(resolve(projectDir), !!args.probe);
    break;
  default:
    fail(`Usage: sphere-daemon.mjs <start|stop|status> --project <dir> [--interval <secs>]

Commands:
  start    Start polling for messages (runs in foreground, use & for background)
  stop     Stop the running daemon
  status   Check if daemon is running (add --probe for heartbeat-based DEGRADED detection)

Options:
  --project <dir>     Target project directory (default: cwd)
  --interval <secs>   Poll interval in seconds (default: 5)
  --live              Persistent relay subscription (sub-second) + interval-poll BELT (60s)
  --probe             (status) also read the heartbeat: exit 0=OK, 3=not running, 4=DEGRADED`);
}
}
