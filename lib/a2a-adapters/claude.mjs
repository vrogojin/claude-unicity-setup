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
import { homedir } from 'node:os';
import { join } from 'node:path';

export const TESTED_VERSION = '2.1.322';
const ALLOWED_MODES = new Set(['default', 'plan']);

export function validateConfig(cfg = {}) {
  const errs = [];
  if (cfg.permissionMode && !ALLOWED_MODES.has(cfg.permissionMode)) errs.push(`claude.permissionMode "${cfg.permissionMode}" refused (allowed: default, plan) — this worker never auto-approves tools`);
  if (cfg.dangerouslySkipPermissions) errs.push('claude.dangerouslySkipPermissions is refused');
  return errs;
}

export class ClaudeAdapter {
  constructor(cfg = {}, workspace) {
    this.cfg = cfg; this.workspace = workspace; this.name = 'claude';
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
  async runTurn({ prompt, session, onStarted, timeoutMs }) {
    let sess = { ...session };
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await this._once({ prompt, session: sess, onStarted, timeoutMs });
      // `--session-id` of a session that already exists (a previous attempt created it before the
      // worker could persist `created`) → switch to --resume once, same prompt.
      if (r.status === 'failed' && /already in use/i.test(r.error || '') && !sess.created) { sess = { ...sess, created: true }; continue; }
      // `--resume` of a session the harness cannot find: do NOT silently start a new one (that would
      // drop all context under the same mapping) — surface it.
      return r;
    }
  }

  _once({ prompt, session, onStarted, timeoutMs }) {
    return new Promise((resolve) => {
      const out = { status: 'failed', turnId: null, threadId: session.sessionId, text: '', error: '', startedAt: null, firstActivityAt: null, finishedAt: null, denials: [], session };
      let child;
      try {
        child = spawn(this.bin, this._args(session), { cwd: this.workspace, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, A2A_WORKER: '1' } });
      } catch (e) { out.status = 'spawn_failed'; out.error = e.message; return resolve(out); }
      let buf = ''; let err = ''; let result = null; let sawInit = false; let settled = false;
      const done = (o) => { if (settled) return; settled = true; clearTimeout(timer); out.finishedAt = new Date().toISOString(); resolve({ ...out, ...o }); };
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} done({ status: 'timeout', error: 'turn timed out' }); }, timeoutMs || 600000);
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
      try { child.stdin.write(prompt); child.stdin.end(); } catch {}
    });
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
  reconcile({ marker, session, dispatchedAt }) {
    const QUIET_MS = this.cfg.reconcileQuietMs ?? 20000;
    try {
      const root = this.cfg.projectsDir || join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
      const file = join(root, this.workspace.replace(/[^A-Za-z0-9]/g, '-'), `${session.sessionId}.jsonl`);
      if (!existsSync(file)) {
        const old = dispatchedAt ? Date.now() - Date.parse(dispatchedAt) > QUIET_MS : false;
        return session.created ? { found: false, verified: false, error: 'transcript not found for a created session' } : { found: false, verified: old };
      }
      const quiet = Date.now() - statSync(file).mtimeMs > QUIET_MS;
      const lines = readFileSync(file, 'utf-8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      const idx = lines.findIndex((e) => e.type === 'user' && JSON.stringify(e.message ?? e).includes(marker));
      if (idx < 0) return { found: false, verified: quiet, ...(quiet ? {} : { error: 'transcript still being written' }) };
      const fin = lines.slice(idx + 1).find((e) => e.type === 'assistant' && e.message?.stop_reason === 'end_turn');
      if (!fin) return { found: true, completed: false };
      const text = (fin.message.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
      return { found: true, completed: true, text, turnId: fin.uuid || null };
    } catch (e) { return { found: false, verified: false, error: e.message }; }
  }
}
