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

export const GUARD_HELD_REASON = 'content_guard_quarantine';
export const GUARDED_OUTBOX_KINDS = new Set(['reply', 'reply_cc', 'thread-msg', 'plain-msg']);
const TRUE = /^(1|true|yes)$/i;

export function sifConfig(project) {
  let c = {}; try { c = JSON.parse(readFileSync(join(project, '.claude', 'agent', 'config.json'), 'utf-8')).sif || {}; } catch { /* no config: sif off */ }
  const flag = (env, v) => (env !== undefined && env !== '' ? TRUE.test(env) : (v === true || TRUE.test(String(v ?? ''))));
  return { enabled: flag(process.env.SIF_ENABLED, c.enabled), required: flag(process.env.SIF_REQUIRED, c.required) };
}

// The peer-visible text of an outbox record (message text + thread topic). '' when it carries none.
export function outboundTextOf(o) {
  try { const e = JSON.parse(o.body); return [e?.thread?.topic, e?.text].filter((x) => typeof x === 'string' && x).join('\n'); } catch { return ''; }
}
export const isGuardedOutbox = (o) => GUARDED_OUTBOX_KINDS.has(o && o.kind);

// ---- deadline + failure mode ----
// The guard's own curl max-time is sif.timeout_ms (SIF_GUARD_TIMEOUT_MS overrides, default 4000). The node-side deadline is NEVER shorter
// than that: max(configured, 4000) + 2000 ms margin. A deadline expiry / spawn error is governed by sif.required exactly like
// sif-guard.sh's _failmode (enabled+required => block; otherwise ALLOW with a logged warning), never an unconditional block.
const KILL_GRACE_MS = 1000;
export function guardTimeoutMs(project) {
  let c = {}; try { c = JSON.parse(readFileSync(join(project, '.claude', 'agent', 'config.json'), 'utf-8')).sif || {}; } catch { /* default */ }
  const pick = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
  return pick(process.env.SIF_GUARD_TIMEOUT_MS) ?? pick(c.timeout_ms) ?? 4000;
}
export const guardDeadlineMs = (project) => Math.max(guardTimeoutMs(project), 4000) + 2000;
const guardArgs = (g, to) => [g, 'check', '--direction', 'outbound', '--principal', String(to), '--source', 'agent-comms'];
const guardEnv = (project) => ({ ...process.env, CLAUDE_PROJECT_DIR: project });
function missing(project) {
  const c = sifConfig(project);
  return c.enabled && c.required ? { allow: false, reason: 'guard_missing_required' } : { allow: true, reason: 'guard_absent' };
}
// Deadline expiry or a failure to run the guard at all: failmode by sif.required.
function failMode(project, reason, warn) {
  const c = sifConfig(project);
  if (c.enabled && c.required) return { allow: false, reason };
  try { warn(`a2a-outbound-guard: WARNING: ${reason}; sif is not required, so the send is allowed (fail-open)`); } catch { /* ignore */ }
  return { allow: true, reason: `${reason}_failopen`, warned: true };
}
function interpret(status, stdout) {
  if (status !== 0) return { allow: false, reason: status === 10 ? 'quarantine' : 'guard_failed' };
  const out = String(stdout ?? '').replace(/\r?\n$/, '');
  if (!out || /[\r\n]/.test(out)) return { allow: false, reason: 'guard_output_not_one_line' };
  let j; try { j = JSON.parse(out); } catch { return { allow: false, reason: 'guard_output_unparseable' }; }
  return j && j.decision === 'pass' ? { allow: true, reason: 'pass' } : { allow: false, reason: 'quarantine' };
}

// -> { allow: boolean, reason: string }. SYNCHRONOUS: blocks the caller's event loop up to the deadline; for CLI callers only
// (a long-running process such as the worker uses outboundGuardCheckAsync). SIGKILL on the deadline.
export function outboundGuardCheck({ project, hooksDir, to, text, timeoutMs, warn = (m) => console.error(m) }) {
  hooksDir = hooksDir || join(project, '.claude', 'hooks');
  const g = join(hooksDir, 'sif-guard.sh');
  if (!existsSync(g)) return missing(project);
  const deadline = timeoutMs ?? guardDeadlineMs(project);
  const r = spawnSync('bash', guardArgs(g, to), { input: String(text ?? ''), encoding: 'utf-8', timeout: deadline, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, env: guardEnv(project) });
  if (r.error) return failMode(project, r.error.code === 'ETIMEDOUT' ? 'guard_timeout' : 'guard_error', warn);
  return interpret(r.status, r.stdout);
}

// Same contract and result shape, NEVER blocks the event loop: spawn, SIGTERM at the deadline then SIGKILL 1 s later (whole process group,
// so a curl the guard started cannot outlive it). Resolves at the deadline without waiting for a guard that ignores SIGTERM.
export function outboundGuardCheckAsync({ project, hooksDir, to, text, timeoutMs, warn = (m) => console.error(m) }) {
  hooksDir = hooksDir || join(project, '.claude', 'hooks');
  const g = join(hooksDir, 'sif-guard.sh');
  if (!existsSync(g)) return Promise.resolve(missing(project));
  const deadline = timeoutMs ?? guardDeadlineMs(project);
  return new Promise((resolve) => {
    let done = false; let out = ''; let over = false;
    const fin = (v) => { if (done) return; done = true; clearTimeout(dt); resolve(v); };
    let child;
    try { child = spawn('bash', guardArgs(g, to), { env: guardEnv(project), stdio: ['pipe', 'pipe', 'ignore'], detached: true }); }
    catch { return resolve(failMode(project, 'guard_error', warn)); }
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
export async function guardOutboxRecordAsync({ project, hooksDir, o }) {
  if (!isGuardedOutbox(o)) return { allow: true, reason: 'not_text_kind' };
  const text = outboundTextOf(o);
  if (!text) return { allow: true, reason: 'no_text' };
  return outboundGuardCheckAsync({ project, hooksDir, to: o.to, text });
}
