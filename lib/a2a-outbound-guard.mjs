// a2a-outbound-guard.mjs — the ONE outbound content-guard (sif) check every A2A sender uses.
//
// SHARED CONTRACT (every sender implements the same rule): a send is allowed ONLY IF the guard script, when it exists, exits 0 AND its
// whole stdout is exactly ONE line of JSON whose `.decision` is the string "pass". Anything else (non-zero exit, empty / multi-line /
// unparseable output, decision != pass, crash, timeout) blocks. If the guard script is MISSING the send is allowed only when sif is not
// both enabled and required (sif.enabled / sif.required in .claude/agent/config.json, overridden by SIF_ENABLED / SIF_REQUIRED, read the
// same way sif-guard.sh reads them). The body travels on STDIN, never argv.
//
// Text-carrying outbox kinds are screened; control kinds (thread-ctl: a2a.thread.sync|batch, receipts) carry ids and stage names only.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Outbox hold reason for a message the content guard quarantined; never auto-re-armed, only an operator review releases it.
export const GUARD_HELD_REASON = 'content_guard_quarantine';
const GUARDED_OUTBOX_KINDS = new Set(['reply', 'reply_cc', 'thread-msg', 'plain-msg']);
const TRUE = /^(1|true|yes)$/i;

// The `sif` object of config.json ({} when absent / unreadable). Read fresh each call (no caching across checks).
const sifRaw = (project) => { try { return JSON.parse(readFileSync(join(project, '.claude', 'agent', 'config.json'), 'utf-8')).sif || {}; } catch { return {}; } };

// The effective content-guard policy {enabled, required}: SIF_ENABLED/SIF_REQUIRED env override the sif section of config.json.
export function sifConfig(project) {
  const c = sifRaw(project);
  const flag = (env, v) => (env !== undefined && env !== '' ? TRUE.test(env) : (v === true || TRUE.test(String(v ?? ''))));
  return { enabled: flag(process.env.SIF_ENABLED, c.enabled), required: flag(process.env.SIF_REQUIRED, c.required) };
}

// The peer-visible text of an outbox record (message text + thread topic). '' when it carries none.
export function outboundTextOf(o) {
  try { const e = JSON.parse(o.body); return [e?.thread?.topic, e?.text].filter((x) => typeof x === 'string' && x).join('\n'); } catch { return ''; }
}
// True for outbox kinds whose peer-visible text must pass the content guard before sending.
export const isGuardedOutbox = (o) => GUARDED_OUTBOX_KINDS.has(o && o.kind);

// ---- deadline + failure mode ----
// The node-side deadline is never shorter than the guard's own curl max-time (sif.timeout_ms, SIF_GUARD_TIMEOUT_MS overrides, default
// 4000): max(configured, 4000) + 2000 ms. Expiry / spawn error follow sif.required like sif-guard.sh's _failmode (required => block, else warn + allow).
const KILL_GRACE_MS = 1000;
// The guard's own timeout (env or sif.timeout_ms, default 4000 ms).
export function guardTimeoutMs(project) {
  const pick = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
  return pick(process.env.SIF_GUARD_TIMEOUT_MS) ?? pick(sifRaw(project).timeout_ms) ?? 4000;
}
// The node-side deadline for a guard run: never below the guard's own timeout, plus grace.
export const guardDeadlineMs = (project) => Math.max(guardTimeoutMs(project), 4000) + 2000;
const guardArgs = (g, to) => [g, 'check', '--direction', 'outbound', '--principal', String(to), '--source', 'agent-comms'];
const guardEnv = (project) => ({ ...process.env, CLAUDE_PROJECT_DIR: project });
function missing(project) {
  const c = sifConfig(project);
  return c.enabled && c.required ? { allow: false, reason: 'guard_missing_required', unavailable: true } : { allow: true, reason: 'guard_absent' };
}
// ---- circuit breaker (shared by the sync and async checks) ----
// A deadline expiry or spawn failure opens the breaker for A2A_GUARD_BREAKER_SEC (default 30, sif.breaker_sec, 0 disables). While open,
// checks return without spawning: required => `guard_unavailable` (re-armable, not a quarantine); else allow with ONE warning per window.
// After the window ONE probe passes (half-open): any answer from the guard closes the breaker, another expiry / spawn failure re-opens it.
/** Reason code returned while the guard circuit breaker is open and screening is required, a re-armable hold rather than a quarantine. */
export const GUARD_UNAVAILABLE_REASON = 'guard_unavailable';
const breakers = new Map();   // project -> { openUntil, probing, warnedFor }
// How long the circuit breaker stays open after a guard timeout/spawn failure (env, config or 30 s; 0 disables).
export function guardBreakerSec(project) {
  const pick = (v) => { if (v === undefined || v === null || v === '') return null; const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : null; };
  return pick(process.env.A2A_GUARD_BREAKER_SEC) ?? pick(sifRaw(project).breaker_sec) ?? 30;
}
// Clear all circuit-breaker state (tests and operator recovery).
export function resetGuardBreaker() { breakers.clear(); }
// -> null (go ahead and spawn; `probe` tells the caller it is the half-open probe) | an immediate verdict
function breakerGate(project, now, warn) {
  if (guardBreakerSec(project) <= 0) { breakers.delete(project); return { go: true }; }
  const b = breakers.get(project); if (!b) return { go: true };
  if (now >= b.openUntil && !b.probing) { b.probing = true; return { go: true, probe: true }; }
  const c = sifConfig(project);
  if (c.enabled && c.required) return { verdict: { allow: false, reason: GUARD_UNAVAILABLE_REASON, unavailable: true } };
  if (b.warnedFor !== b.openUntil) { b.warnedFor = b.openUntil; try { warn(`a2a-outbound-guard: WARNING: guard circuit breaker open (the guard timed out or could not run); sif is not required, so sends are allowed unscreened until it recovers (fail-open)`); } catch { /* ignore */ } }
  return { verdict: { allow: true, reason: 'guard_breaker_open_failopen', warned: true } };
}
function breakerRecord(project, now, expired) {
  const sec = guardBreakerSec(project); if (sec <= 0) { breakers.delete(project); return; }
  if (expired) breakers.set(project, { openUntil: now + sec * 1000, probing: false, warnedFor: null });
  else breakers.delete(project);   // the guard answered: closed
}
// Deadline expiry or a failure to run the guard at all: failmode by sif.required. `expired` marks a verdict that cost a full deadline.
function failMode(project, reason, warn) {
  const c = sifConfig(project);
  if (c.enabled && c.required) return { allow: false, reason, unavailable: true, expired: true };
  try { warn(`a2a-outbound-guard: WARNING: ${reason}; sif is not required, so the send is allowed (fail-open)`); } catch { /* ignore */ }
  return { allow: true, reason: `${reason}_failopen`, warned: true, expired: true };
}
// Count how many times `key` occurs as a TOP-LEVEL member name of a JSON object text (JSON.parse is last-wins, so it cannot see a duplicate).
export function topLevelKeyCount(text, key) {
  let depth = 0; let n = 0; const s = String(text);
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') depth--;
    else if (ch === '"') {
      let j = i + 1; while (j < s.length && s[j] !== '"') j += s[j] === '\\' ? 2 : 1;
      if (depth === 1) { let k = j + 1; while (k < s.length && /\s/.test(s[k])) k++; if (s[k] === ':') { let name = null; try { name = JSON.parse(s.slice(i, j + 1)); } catch { /* malformed: never matches */ } if (name === key) n++; } }
      i = j;
    }
  }
  return n;
}
// sif-guard.sh exits 10 for BOTH a content flag (status "flagged") and, with sif.required, an outage (status "error-failclosed": server down,
// HTTP 5xx, curl timeout, malformed answer). Only the first is a quarantine; an outage is `guard_unavailable` (deferrable / re-armable).
function interpret(status, stdout) {
  const out = String(stdout ?? '').replace(/\r?\n$/, '');
  if (status !== 0) {
    if (status === 10 && out && !/[\r\n]/.test(out)) { try { const j = JSON.parse(out); if (j && j.status === 'error-failclosed') return { allow: false, reason: GUARD_UNAVAILABLE_REASON, unavailable: true }; } catch { /* a content flag */ } }
    return { allow: false, reason: status === 10 ? 'quarantine' : 'guard_failed' };
  }
  if (!out || /[\r\n]/.test(out)) return { allow: false, reason: 'guard_output_not_one_line' };
  let j; try { j = JSON.parse(out); } catch { return { allow: false, reason: 'guard_output_unparseable' }; }
  if (j && typeof j === 'object' && topLevelKeyCount(out, 'decision') !== 1) return { allow: false, reason: 'guard_output_duplicate_decision' };
  if (j && j.decision === 'pass') return j.status === 'error-failopen' ? { allow: true, reason: 'pass', failopen: true } : { allow: true, reason: 'pass' };   // optional-SIF outage: allowed, but NOT a clean screen (callers must not cache it)
  return { allow: false, reason: 'quarantine' };
}
const finish = (project, now, v) => { breakerRecord(project, now, v.expired === true); return v; };

// Wrapper for the SYNC check: runs the guard in its own process group, SIGKILLs the whole group at the deadline, prints one JSON line
// {status, timedOut, error, out, over}. argv: guard-path principal deadline-ms.
const SYNC_RUNNER = `
const { spawn } = require('node:child_process'); const fs = require('node:fs');
const [g, to, dl] = process.argv.slice(1); let text = ''; try { text = fs.readFileSync(0, 'utf-8'); } catch {}
let out = ''; let over = false; let done = false; let child;
const emit = (o) => { if (done) return; done = true; try { fs.writeSync(1, JSON.stringify(o) + '\\n'); } catch {} process.exit(0); };
const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} } };
try { child = spawn('bash', [g, 'check', '--direction', 'outbound', '--principal', to, '--source', 'agent-comms'], { stdio: ['pipe', 'pipe', 'ignore'], detached: true }); }
catch (e) { emit({ error: 'spawn' }); }
const dt = setTimeout(() => { kill(); emit({ timedOut: true }); }, Number(dl));
child.stdout.on('data', (d) => { if (out.length < 1048576) out += d; else over = true; });
child.stdin.on('error', () => {}); child.stdin.end(text);
child.on('error', () => emit({ error: 'spawn' }));
child.on('exit', () => kill());
child.on('close', (code) => { clearTimeout(dt); emit({ status: code, out, over }); });
`;

// -> { allow, reason }. SYNCHRONOUS: blocks the event loop up to the deadline; CLI callers only (long-running processes use the async check).
export function outboundGuardCheck({ project, hooksDir, to, text, timeoutMs, warn = (m) => console.error(m), now = Date.now }) {
  hooksDir = hooksDir || join(project, '.claude', 'hooks');
  const g = join(hooksDir, 'sif-guard.sh');
  if (!existsSync(g)) return missing(project);
  const gate = breakerGate(project, now(), warn); if (gate.verdict) return gate.verdict;
  const deadline = timeoutMs ?? guardDeadlineMs(project);
  const r = spawnSync(process.execPath, ['-e', SYNC_RUNNER, g, String(to), String(deadline)], { input: String(text ?? ''), encoding: 'utf-8', timeout: deadline + 3000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024, env: guardEnv(project) });
  if (r.error) return finish(project, now(), failMode(project, r.error.code === 'ETIMEDOUT' ? 'guard_timeout' : 'guard_error', warn));
  let w; try { w = JSON.parse(String(r.stdout || '').trim()); } catch { w = null; }
  if (!w || w.error) return finish(project, now(), failMode(project, 'guard_error', warn));
  if (w.timedOut) return finish(project, now(), failMode(project, 'guard_timeout', warn));
  if (w.over) return finish(project, now(), { allow: false, reason: 'guard_output_not_one_line' });
  return finish(project, now(), interpret(w.status, w.out));
}

// Same contract and result, never blocks the event loop: SIGTERM at the deadline, SIGKILL 1 s later (whole process group); resolves at the
// deadline without waiting for a guard that ignores SIGTERM.
/** Non-blocking variant of the outbound guard check with the same result contract: SIGTERM at the deadline, SIGKILL a second later, resolving at the deadline even if the guard ignores SIGTERM. */
export function outboundGuardCheckAsync({ project, hooksDir, to, text, timeoutMs, warn = (m) => console.error(m), now = Date.now }) {
  hooksDir = hooksDir || join(project, '.claude', 'hooks');
  const g = join(hooksDir, 'sif-guard.sh');
  if (!existsSync(g)) return Promise.resolve(missing(project));
  const gate = breakerGate(project, now(), warn); if (gate.verdict) return Promise.resolve(gate.verdict);
  const deadline = timeoutMs ?? guardDeadlineMs(project);
  return new Promise((resolve) => {
    let done = false; let out = ''; let over = false;
    const fin = (v) => { if (done) return; done = true; clearTimeout(dt); resolve(finish(project, now(), v)); };
    let child;
    try { child = spawn('bash', guardArgs(g, to), { env: guardEnv(project), stdio: ['pipe', 'pipe', 'ignore'], detached: true }); }
    catch { return resolve(finish(project, now(), failMode(project, 'guard_error', warn))); }
    const killGroup = (sig) => { try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* gone */ } } };
    const dt = setTimeout(() => {
      killGroup('SIGTERM'); const kt = setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS);
      child.once('close', () => clearTimeout(kt));
      fin(failMode(project, 'guard_timeout', warn));
    }, deadline);
    child.stdout.on('data', (d) => { if (out.length < 1024 * 1024) out += d; else over = true; });
    child.stdin.on('error', () => {}); child.stdin.end(String(text ?? ''));
    child.on('error', () => fin(failMode(project, 'guard_error', warn)));
    child.on('close', (code) => { if (over) return fin({ allow: false, reason: 'guard_output_not_one_line' }); fin(interpret(code, out)); });
  });
}

// Convenience for an outbox record: allowed unless it carries text that the guard blocks.
export function guardOutboxRecord({ project, hooksDir, o }) {
  if (!isGuardedOutbox(o)) return { allow: true, reason: 'not_text_kind' };
  const text = outboundTextOf(o);
  if (!text) return { allow: true, reason: 'no_text' };
  return outboundGuardCheck({ project, hooksDir, to: o.to, text });
}

// Would the guard actually run? sif enabled (SIF_ENABLED env > config .sif.enabled) AND the script exists. Cheap: no spawn. false => a caller
// may skip screening entirely (the check would only ever return `guard_absent` / allow).
/** Cheaply reports whether the outbound content guard applies: sif is enabled and (the guard is required or sif-guard.sh is present); when it is false callers may skip screening, and a required guard with a missing script still returns true so the send is blocked rather than skipped. */
export function guardEnabled(project, hooksDir) {
  hooksDir = hooksDir || join(project, '.claude', 'hooks');
  const c = sifConfig(project);
  if (!c.enabled) return false;
  // enabled + REQUIRED but the script is missing is a BLOCK per the shared contract: callers must not skip screening then
  return c.required ? true : existsSync(join(hooksDir, 'sif-guard.sh'));
}
