// claude.mjs — Claude Code adapter: one headless `claude -p` turn per message, in a dedicated,
// persisted A2A session (`--session-id` the first time, `--resume` afterwards).
//
// Verified against Claude Code 2.1.322 (see docs/a2a-wake.md "Tested versions"):
//   * `-p --output-format stream-json --verbose` emits  system/init → assistant → result/success;
//     init carries session_id, result carries uuid, is_error, result text, permission_denials
//   * `--resume <uuid>` retains context; re-using `--session-id <uuid>` errors "already in use"
//   * transcript: ~/.claude/projects/<cwd with non-alphanumerics → '-'>/<session>.jsonl
//
// Safety posture (never broadened here): the prompt goes on STDIN (never argv/shell), the process
// is bound to the configured workspace as cwd, `--setting-sources project` (the dedicated workspace's own settings only) keeps both
// the interactive workflow hooks (Stop gates) AND the operator's personal allow-rules out of a peer-triggered turn, MCP is limited to what the operator lists,
// and the permission mode is validated to `default`/`plan` — a headless turn that needs a tool the
// operator did not allow is DENIED by the harness and reported as `needs_approval`, never bypassed.

import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { processState, killTree } from '../a2a-platform.mjs';

export const TESTED_VERSION = '2.1.322';
const ALLOWED_MODES = new Set(['default', 'plan']);

export function validateConfig(cfg = {}) {
  const errs = [];
  if (cfg.permissionMode && !ALLOWED_MODES.has(cfg.permissionMode)) errs.push(`claude.permissionMode "${cfg.permissionMode}" refused (allowed: default, plan) — this worker never auto-approves tools`);
  if (cfg.dangerouslySkipPermissions) errs.push('claude.dangerouslySkipPermissions is refused');
  return errs;
}

// Process-group helpers. The child is spawned `detached` (its own process group, pgid == pid) so that stopping the worker can end the
// WHOLE tree (`claude -p` plus anything it spawned), not just the direct child. `kill(-pid, 0)` answers "is any member of the group alive".
// win32 has no process groups: the answer comes from an OS query by pid, and anything but a proven "gone" counts as alive (fail closed: a surviving
// detached child must never be reported dead, or recovery would redispatch while the first execution still holds the prompt). opts (tests): {platform, run}.
export function groupAlive(pid, opts = {}) {
  if ((opts.platform || process.platform) === 'win32') return processState(pid, opts) !== 'gone';
  try { process.kill(-pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
function killGroup(pid, sig, opts = {}) {
  if ((opts.platform || process.platform) === 'win32') return killTree(pid, opts);   // /T /F: the whole tree, a hard kill
  try { process.kill(-pid, sig); return true; } catch { try { process.kill(pid, sig); return true; } catch { return false; } }
}
// win32: a PID is only a safe handle while the process has NOT exited. After 'exit' fired the pid may belong to an unrelated process (and Node keeps the child
// in this.children until 'close', which a descendant holding stdio open can delay for a long time), so no PID-based termination is ever issued for it.
// Descendants left behind by a launcher that already exited are therefore NOT killed here (they stay visible to the recovery query through the session id).
export const childExited = (c) => c.a2aExited === true || (c.exitCode !== null && c.exitCode !== undefined) || (c.signalCode !== null && c.signalCode !== undefined);
export function killChild(child, sig, opts = {}) {
  if (!child || !child.pid) return false;
  if ((opts.platform || process.platform) === 'win32' && childExited(child)) return false;
  return killGroup(child.pid, sig, opts);
}
function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

export class ClaudeAdapter {
  constructor(cfg = {}, workspace) {
    this.cfg = cfg; this.workspace = workspace; this.name = 'claude'; this.children = new Set();
    this.tracksProc = true;   // runTurn calls onSpawn (durable pid record) BEFORE the prompt reaches the child: the worker may rely on `procTracked` + no pid = never spawned
    this.bin = cfg.bin || 'claude';
  }

  ready() {
    const errs = validateConfig(this.cfg);
    if (errs.length) return { ok: false, reason: errs.join('; ') };
    if (!this.workspace || !existsSync(this.workspace)) return { ok: false, reason: `workspace missing: ${this.workspace}` };
    try {
      const v = execFileSync(this.bin, ['--version'], { encoding: 'utf-8', timeout: 15000 }).trim();
      const ver = (v.match(/\d+\.\d+\.\d+/) || [''])[0];
      return { ok: true, version: ver, tested: TESTED_VERSION, versionMatch: ver === TESTED_VERSION };
    } catch (e) { return { ok: false, reason: `claude binary not runnable: ${e.code || e.message}` }; }
  }

  // Provision the persisted session identity (a UUID we choose; created lazily on first turn).
  provision(session) { return session && session.sessionId ? session : { harness: 'claude', sessionId: randomUUID(), created: false }; }

  _args(session) {
    const c = this.cfg;
    const a = ['-p', '--output-format', 'stream-json', '--verbose', '--setting-sources', c.settingSources || 'project',
      '--strict-mcp-config', '--disable-slash-commands', '--permission-mode', c.permissionMode || 'default'];
    if (c.model) a.push('--model', c.model);
    if (c.maxBudgetUsd) a.push('--max-budget-usd', String(c.maxBudgetUsd));
    if (Array.isArray(c.allowedTools) && c.allowedTools.length) a.push('--allowedTools', c.allowedTools.join(','));
    if (Array.isArray(c.disallowedTools) && c.disallowedTools.length) a.push('--disallowedTools', c.disallowedTools.join(','));
    if (c.appendSystemPrompt) a.push('--append-system-prompt', c.appendSystemPrompt);
    a.push(session.created ? '--resume' : '--session-id', session.sessionId);
    return a;
  }

  // runTurn → { status, turnId, threadId, text, error, startedAt, firstActivityAt, finishedAt, denials, session }
  //   status ∈ completed | needs_approval | failed | timeout | spawn_failed | crashed
  async runTurn({ prompt, session, onStarted, onSpawn, timeoutMs, guard }) {
    let sess = { ...session };
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await this._once({ prompt, session: sess, onStarted, onSpawn, timeoutMs, guard });
      // `--session-id` of a session that already exists (a previous attempt created it before the
      // worker could persist `created`) → switch to --resume once, same prompt.
      if (r.status === 'failed' && /already in use/i.test(r.error || '') && !sess.created) { sess = { ...sess, created: true }; continue; }
      // `--resume` of a session the harness cannot find: do NOT silently start a new one (that would
      // drop all context under the same mapping) — surface it.
      return r;
    }
  }

  _once({ prompt, session, onStarted, onSpawn, timeoutMs, guard }) {
    return new Promise((resolve) => {
      const out = { status: 'failed', turnId: null, threadId: session.sessionId, text: '', error: '', startedAt: null, firstActivityAt: null, finishedAt: null, denials: [], session };
      let child;
      // The caller's guard (binding active + owner/epoch + delivery claim) is checked synchronously right before the spawn AND again right before the prompt is
      // written to the child's stdin (the real irreversible step: onSpawn persists in between). A refusal is a definite `held`: the model never saw the message.
      const guardOk = () => { if (typeof guard !== 'function') return true; try { return guard() === true; } catch { return false; } };
      const HELD = { status: 'held', error: 'guard_refused: binding or delivery claim changed before the prompt reached the harness; nothing was run' };
      if (!guardOk()) { out.status = HELD.status; out.error = HELD.error; out.finishedAt = new Date().toISOString(); return resolve(out); }
      try {
        child = spawn(this.bin, this._args(session), { cwd: this.workspace, stdio: ['pipe', 'pipe', 'pipe'], detached: true, windowsHide: true, env: { ...process.env, A2A_WORKER: '1' } });
      } catch (e) { out.status = 'spawn_failed'; out.error = e.message; return resolve(out); }
      if (child.pid) { this.children.add(child); child.once('exit', () => { child.a2aExited = true; }); child.once('close', () => this.children.delete(child)); }
      let buf = ''; let err = ''; let result = null; let sawInit = false; let settled = false;
      const done = (o) => { if (settled) return; settled = true; clearTimeout(timer); out.finishedAt = new Date().toISOString(); resolve({ ...out, ...o }); };
      const timer = setTimeout(() => { if (!killChild(child, 'SIGKILL', this.cfg.procOpts)) { try { child.kill('SIGKILL'); } catch {} } done({ status: 'timeout', error: 'turn timed out' }); }, timeoutMs || 600000);
      child.on('error', (e) => done({ status: sawInit ? 'crashed' : 'spawn_failed', error: e.code || e.message }));
      child.stderr.on('data', (d) => { if (err.length < 4000) err += d; });
      child.stdin.on('error', () => {});
      child.stdout.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
          if (!line) continue;
          let ev; try { ev = JSON.parse(line); } catch { continue; }
          const now = new Date().toISOString();
          if (ev.type === 'system' && ev.subtype === 'init') {
            sawInit = true; out.startedAt = now; out.threadId = ev.session_id || out.threadId;
            if (onStarted) { try { onStarted({ threadId: out.threadId }); } catch {} }
          } else if (ev.type === 'assistant' && !out.firstActivityAt) out.firstActivityAt = now;
          else if (ev.type === 'result') result = ev;
        }
      });
      child.on('close', (code) => {
        if (result) {
          out.turnId = result.uuid || null;
          out.denials = Array.isArray(result.permission_denials) ? result.permission_denials.map((d) => d.tool_name || String(d)).slice(0, 10) : [];
          out.session = { ...session, created: true };
          if (result.is_error || result.subtype !== 'success') return done({ status: 'failed', error: `${result.subtype || 'error'}${result.api_error_status ? ':' + result.api_error_status : ''}`.slice(0, 200), text: '' });
          // A tool the operator did not allow was requested and DENIED by the harness: surface it as
          // an approval-needed state; the (possibly degraded) answer is kept but never auto-sent.
          if (out.denials.length) return done({ status: 'needs_approval', text: String(result.result || ''), error: `tool(s) not allowed: ${out.denials.join(',')}` });
          return done({ status: 'completed', text: String(result.result || '') });
        }
        const e = err.trim().split('\n').pop() || `exit ${code}`;
        done({ status: sawInit ? 'crashed' : (code === 127 ? 'spawn_failed' : 'failed'), error: e.slice(0, 300) });
      });
      // The caller durably records the child's pid BEFORE the prompt reaches it, so a crash of this worker leaves a record from which the
      // restarted worker can prove (or fail to prove) that this execution is terminated. If that record cannot be written the model has not
      // seen the message yet: kill the child and report a pre-start failure (retryable) instead of running an untracked turn.
      if (onSpawn) { try { onSpawn({ pid: child.pid, host: hostname(), startedAtMs: Date.now() }); } catch (e) { killChild(child, 'SIGKILL', this.cfg.procOpts); return done({ status: 'spawn_failed', error: `pre_spawn_record_failed:${e.code || e.message}`.slice(0, 200) }); } }
      if (!guardOk()) { killChild(child, 'SIGKILL', this.cfg.procOpts); return done(HELD); }
      try { child.stdin.write(prompt); child.stdin.end(); } catch {}
    });
  }

  // Worker shutdown: end every in-flight turn's whole process group (SIGTERM, then SIGKILL after a short grace; a not-yet-reaped zombie counts as alive here because reaping needs the event loop we are blocking) so no orphan keeps writing
  // to the session while a restarted worker resumes it. Synchronous on purpose: the caller exits right after.
  close(graceMs = 300) {
    const win = (this.cfg.procOpts?.platform || process.platform) === 'win32';
    const kids = [...this.children].filter((c) => c.pid && !(win && childExited(c)));   // win32: never a PID-based action on a child that already exited
    for (const c of kids) killChild(c, 'SIGTERM', this.cfg.procOpts);
    const end = Date.now() + graceMs;
    while (kids.some((c) => groupAlive(c.pid, this.cfg.procOpts)) && Date.now() < end) sleepSync(40);
    for (const c of kids) if (groupAlive(c.pid, this.cfg.procOpts)) killChild(c, 'SIGKILL', this.cfg.procOpts);
    this.children.clear();
  }

  // READ-ONLY reconciliation against the harness's own transcript after an ambiguous crash.
  // found:false,verified:true  → PROVEN that the model never saw this message (safe to re-dispatch)
  // found:true,completed:true  → a terminal assistant message followed it: recover the answer
  // found:true,completed:false → seen but unfinished: AMBIGUOUS, do not re-run
  // found:false,verified:false → cannot prove either way: AMBIGUOUS
  // "No evidence" is NOT "never ran": a killed worker leaves its `claude -p` child running with the prompt
  // already on stdin, and the transcript may not yet contain it. So absence only counts as proof when the
  // transcript is readable AND quiescent (not modified in the last QUIET_MS); a missing file counts only when
  // the session was never created.
  reconcile({ marker, session, dispatchedAt, proc, neverSpawned = false }) {
    // The worker stamped `procTracked` with the dispatch, and onSpawn (the pid record) runs before the prompt is written to the child's stdin
    // (a failed onSpawn kills the child): a dispatched record with the marker but NO pid means the worker died between the stamp and the spawn,
    // so no process ever existed and the model never saw the message. Legacy records (no marker) stay unprovable.
    if (neverSpawned && !proc) return { found: false, verified: true };
    // PROOF that the old execution is over: the pid we durably recorded before handing it the prompt, on THIS host, has no live process-group
    // member. Without that, transcript quiet/absence says nothing: a stalled orphan can still hold the prompt on stdin.
    const terminated = !!(proc && Number.isInteger(proc.pid) && proc.host === hostname() && !groupAlive(proc.pid, { ...this.cfg.procOpts, startedAtMs: proc.startedAtMs, sessionId: session.sessionId }));
    const QUIET_MS = this.cfg.reconcileQuietMs ?? 20000;
    try {
      const root = this.cfg.projectsDir || join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
      const file = join(root, this.workspace.replace(/[^A-Za-z0-9]/g, '-'), `${session.sessionId}.jsonl`);
      if (!existsSync(file)) {
        return session.created ? { found: false, verified: false, error: 'transcript not found for a created session' } : (terminated ? { found: false, verified: true } : { found: false, verified: false, error: 'old execution not proven terminated' });
      }
      const quiet = Date.now() - statSync(file).mtimeMs > QUIET_MS;
      const lines = readFileSync(file, 'utf-8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      const idx = lines.findIndex((e) => e.type === 'user' && JSON.stringify(e.message ?? e).includes(marker));
      if (idx < 0) return terminated ? { found: false, verified: true } : { found: false, verified: false, error: quiet ? 'old execution not proven terminated' : 'transcript still being written' };
      const fin = lines.slice(idx + 1).find((e) => e.type === 'assistant' && e.message?.stop_reason === 'end_turn');
      if (!fin) return { found: true, completed: false };
      const text = (fin.message.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
      return { found: true, completed: true, text, turnId: fin.uuid || null };
    } catch (e) { return { found: false, verified: false, error: e.message }; }
  }
}
