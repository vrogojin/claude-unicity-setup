// acp.mjs — generic Agent Client Protocol (ACP) adapter: one long-lived `<agent> acp` child per worker, JSON-RPC 2.0 over stdio
// (newline-delimited). Covers OpenCode, Gemini CLI, Goose, Cline, Hermes, Grok Build/Cursor and any other ACP agent through a
// per-harness PROFILE (data, below) — see docs/a2a-harnesses.md.
//
// ACP shapes used (agentclientprotocol.com; observed on opencode/gemini/goose/cline `initialize`, see the harness survey):
//   client→agent  initialize{protocolVersion:1,clientCapabilities,clientInfo}, session/new{cwd,mcpServers}, session/load{sessionId,cwd,mcpServers},
//                 session/prompt{sessionId,prompt:[{type:'text',text}]} → {stopReason}, session/cancel{sessionId} (notification)
//   agent→client  session/update{sessionId,update:{sessionUpdate: agent_message_chunk|user_message_chunk|…}} (notification),
//                 session/request_permission{sessionId,toolCall,options} (REQUEST), fs/*, terminal/* (REQUESTS, refused: we advertise no fs/terminal)
//
// Rules this file enforces (same contract as codex.mjs — ready / provision / runTurn / reconcile / close):
//   * the prompt reaches the agent ONLY inside a JSON-RPC frame on stdin; argv holds the operator's fixed profile args, never peer text
//   * session/new happens ONLY while no session id is persisted; afterwards session/load of the persisted id. A missing session is an
//     error, never silently replaced (that would orphan the conversation)
//   * one prompt at a time: while one is pending a second runTurn is `busy` (worker retries); nothing is ever queued inside the agent
//   * a permission request is DECLINED (`cancelled`, never an allow option); the turn then ends `needs_approval`
//   * timeout → session/cancel, a grace period, then the child's whole process group is killed (a turn that outlives its worker slot
//     must not keep acting on the session); the result is `timeout` (⇒ ambiguous, never re-run)
//   * the pid is recorded (onSpawn) BEFORE every prompt; a crash after the prompt left is `crashed` (⇒ ambiguous), a definite JSON-RPC
//     error response is `failed` without start (retryable)
//   * the child gets an allowlisted environment (proc.mjs), stderr is never logged (may echo prompts)

import { spawn, execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { validateEnvConfig, buildEnv, envApproveAll, refusedArgs, launcherViolation, exeViolation, groupAlive, killGroup, closeGroups } from './proc.mjs';
import { isAbsolute } from 'node:path';

export const TESTED_VERSION = 'acp-1';          // protocolVersion 1 (hermetic fake); live versions are per profile (`tested`)
export const PROTOCOL_VERSION = 1;
const MAX_LINE = 8 * 1024 * 1024;               // one JSON-RPC line (a replay frame can be large, a runaway producer must not exhaust memory)
const DEFAULT_MAX_ANSWER = 256 * 1024;          // bytes of agent text kept for one reply

// Per-harness profiles — DATA only. `reconcile: 'replay'` = session/load replays the FULL history as session/update notifications (opencode
// verified, goose documented). gemini/cline only had `loadSession:true` verified, not the completeness of the replay, so they stay 'none': a
// partial replay would turn "marker not in the replayed tail" into a false "never seen" proof and a re-run. `refuse` = extra flags refused for that harness on top of the
// common approve-everything list. `tested` = the version the profile was last verified against (informational unless pinnedVersion is set).
export const PROFILES = {
  opencode: { bin: 'opencode', args: ['acp'], versionArgs: ['--version'], tested: '1.19.6', reconcile: 'replay', refuse: ['--auto', '--dangerously-skip-permissions'], note: 'permission asks go through ACP; never run with --auto' },
  gemini:   { bin: 'gemini', args: ['--acp'], versionArgs: ['--version'], tested: '0.72.0', reconcile: 'none', refuse: ['-y', '--yolo', '--experimental-acp'], note: 'needs a paid API key / Vertex / gateway since 2026-06 (free access moved to the closed Antigravity CLI)' },
  goose:    { bin: 'goose', args: ['acp'], versionArgs: ['--version'], tested: '1.61.1', reconcile: 'replay', refuse: [], note: 'keep GOOSE_MODE out of the env allowlist as "auto"; set GOOSE_PROVIDER/GOOSE_MODEL via envSet' },
  cline:    { bin: 'cline', args: ['--acp'], versionArgs: ['--version'], tested: '3.0.76', reconcile: 'none', refuse: [], note: 'prompt mode defaults to yolo; this profile only uses --acp, and --auto-approve (true) is refused' },
  hermes:   { bin: 'hermes', args: ['acp'], versionArgs: ['--version'], tested: null, reconcile: 'none', refuse: [], note: 'docs only, not verified locally' },
  grok:     { bin: 'grok', args: ['agent', 'stdio'], versionArgs: ['--version'], tested: null, reconcile: 'none', refuse: ['--always-approve'], note: 'renamed from Cursor CLI 2026-11-30; flags in flux, pin the version' },
  qwen:     { bin: 'qwen', args: ['--acp'], versionArgs: ['--version'], tested: null, reconcile: 'none', refuse: ['-y', '--yolo'], note: 'Gemini CLI fork; unverified' },
  generic:  { bin: null, args: null, versionArgs: ['--version'], tested: null, reconcile: 'none', refuse: [], note: 'operator supplies acp.bin and acp.args' },
};

export function resolveProfile(cfg = {}) {
  const name = cfg.profile || 'generic';
  const p = PROFILES[name];
  if (!p) return null;
  return { name, ...p, bin: cfg.bin || p.bin, args: Array.isArray(cfg.args) ? cfg.args : p.args, versionArgs: Array.isArray(cfg.versionArgs) ? cfg.versionArgs : p.versionArgs, reconcile: cfg.reconcile || p.reconcile };
}

export function validateConfig(cfg = {}) {
  const errs = [];
  if (cfg.profile !== undefined && !PROFILES[cfg.profile]) errs.push(`acp.profile "${cfg.profile}" unknown (known: ${Object.keys(PROFILES).join(', ')})`);
  const p = PROFILES[cfg.profile || 'generic'] ? resolveProfile(cfg) : null;
  if (p) {
    if (!p.bin || typeof p.bin !== 'string') errs.push('acp.bin is required (no profile, or the generic profile)');
    else if (/[\\/]/.test(p.bin) && !isAbsolute(p.bin)) errs.push(`acp.bin "${p.bin}" is a relative path — use an absolute path or a bare name on PATH`);
    if (!Array.isArray(p.args) || !p.args.every((a) => typeof a === 'string' && !a.includes('\0'))) errs.push('acp.args must be an array of strings (argv, never a shell string)');
    else {
      const bad = refusedArgs(p.args, p.refuse);
      if (bad.length) errs.push(`acp.args contains ${bad.join(', ')} — refused: this worker never auto-approves tools`);
      if (typeof p.bin === 'string' && p.bin) { const lv = launcherViolation([p.bin, ...p.args], 'acp argv'); if (lv) errs.push(lv); }
    }
    if (p.reconcile !== 'replay' && p.reconcile !== 'none') errs.push('acp.reconcile must be "replay" or "none"');
  }
  if (cfg.permissionMode || cfg.autoApprove || cfg.dangerouslySkipPermissions) errs.push('acp: auto-approval settings are refused (permission requests are always declined)');
  for (const k of ['maxAnswerBytes', 'cancelGraceMs', 'requestTimeoutMs']) if (cfg[k] !== undefined && !(Number(cfg[k]) > 0)) errs.push(`acp.${k} must be a positive number`);
  errs.push(...validateEnvConfig(cfg, 'acp.'));
  return errs;
}

// Host-side checks of a VALID config (shared with `a2a-worker.mjs check-harness --workspace`): the executable resolves (absolute PATH
// entries only), is not inside the agent-writable workspace, is not a shell/launcher behind a symlink, and the effective environment does
// not switch the agent into approve-all mode. Returns an error string or null.
export function preflight(cfg = {}, workspace) {
  const p = resolveProfile(cfg); if (!p || !p.bin) return 'acp.bin is required';
  const env = buildEnv(cfg);
  const xv = exeViolation([p.bin, ...(p.args || [])], workspace, env.PATH || '', 'acp argv'); if (xv) return xv;
  const ev = envApproveAll(env); if (ev.length) return `environment ${ev.join(', ')} would auto-approve — refused`;
  return null;
}

// Newline-delimited JSON-RPC 2.0 client over a spawned child. Malformed lines are counted and skipped (never fatal), an oversized line kills
// the child (a runaway producer), server→client requests go to `onServerRequest`.
class AcpClient extends EventEmitter {
  constructor({ bin, args, env, cwd }) { super(); Object.assign(this, { bin, args, env, cwd }); this.nextId = 1; this.pending = new Map(); this.child = null; this.exited = false; this.buf = ''; this.onServerRequest = null; this.malformed = 0; this.oversized = false; }
  start() {
    return new Promise((resolve, reject) => {
      try { this.child = spawn(this.bin, this.args, { cwd: this.cwd, env: this.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true }); } catch (e) { return reject(e); }
      this.pid = this.child.pid;
      this.child.on('error', (e) => { this.exited = true; this._failAll(e); this.emit('exit', e.code || e.message); reject(e); });
      this.child.on('close', (code) => { this.exited = true; this._failAll(new Error(`acp agent exited (${code})`)); this.emit('exit', code); });
      this.child.stdin.on('error', () => {});
      this.child.stderr.on('data', () => {});            // diagnostics only; never logged (may echo prompts / secrets)
      this.child.stdout.setEncoding('utf-8');            // StringDecoder: a multi-byte character split across chunks is not mangled
      this.child.stdout.on('data', (d) => this._data(d));
      resolve();
    });
  }
  _failAll(e) { for (const [, p] of this.pending) p.reject(e); this.pending.clear(); }
  _write(o) { if (this.exited) return false; try { this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n'); return true; } catch { return false; } }
  notify(method, params) { return this._write({ method, params }); }
  request(method, params, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const notSent = () => Object.assign(new Error('acp agent not running'), { notSent: true });   // the frame never left: provably unseen
      if (this.exited) return reject(notSent());
      const id = this.nextId++;
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`timeout: ${method}`)); }, timeoutMs);
      this.pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      if (!this._write({ id, method, params })) { this.pending.delete(id); clearTimeout(t); reject(notSent()); }
    });
  }
  _data(d) {
    this.buf += d;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim(); this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let m; try { m = JSON.parse(line); } catch { this.malformed++; continue; }
      if (!m || typeof m !== 'object' || Array.isArray(m)) { this.malformed++; continue; }
      if (m.id !== undefined && m.method) {
        // agent → client REQUEST (permission, fs, terminal …) — must be answered
        Promise.resolve(this.onServerRequest ? this.onServerRequest(m) : { error: { code: -32601, message: 'unsupported' } })
          .then((r) => this._write({ id: m.id, ...(r && r.error ? { error: r.error } : { result: r }) }))
          .catch(() => this._write({ id: m.id, error: { code: -32603, message: 'handler failed' } }));
      } else if (m.id !== undefined && (m.result !== undefined || m.error !== undefined)) {
        const p = this.pending.get(m.id); if (!p) continue; this.pending.delete(m.id);
        if (m.error) { const e = new Error(`${String(m.error.message || 'rpc error').slice(0, 200)} (${m.error.code})`); e.rpc = true; p.reject(e); } else p.resolve(m.result);
      } else if (m.method) this.emit('notification', m);
      else this.malformed++;
    }
    if (this.buf.length > MAX_LINE) { this.oversized = true; this.buf = ''; killGroup(this.pid, 'SIGKILL'); }
  }
  kill(sig = 'SIGKILL') { if (this.pid) killGroup(this.pid, sig); }
}

const textOfContent = (c) => (c && c.type === 'text' && typeof c.text === 'string' ? c.text : '');

export class AcpAdapter {
  constructor(cfg = {}, workspace) {
    this.cfg = cfg; this.workspace = workspace; this.name = 'acp';
    this.prof = resolveProfile(cfg);
    this.tracksProc = true;                  // onSpawn (durable pid record) runs before every prompt reaches the agent
    this.srv = null; this.loaded = new Set(); this.turn = null; this.inTurn = false; this.caps = null; this.replay = null; this.starting = null;
  }

  ready() {
    const errs = validateConfig(this.cfg);
    if (errs.length) return { ok: false, reason: errs.join('; ') };
    if (!this.workspace || !existsSync(this.workspace)) return { ok: false, reason: `workspace missing: ${this.workspace}` };
    const p = this.prof; const label = `acp:${p.name}`;
    const env = buildEnv(this.cfg);
    const pf = preflight(this.cfg, this.workspace); if (pf) return { ok: false, reason: pf };
    if (this.cfg.versionCheck === false) return { ok: true, version: null, tested: p.tested, versionMatch: null };
    try {
      const v = execFileSync(p.bin, p.versionArgs, { encoding: 'utf-8', timeout: 15000, env, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      const ver = (v.match(/\d+\.\d+\.\d+/) || [''])[0];
      const pinned = this.cfg.pinnedVersion || null;
      if (pinned && ver !== pinned) return { ok: false, reason: `${label} ${ver} != pinned ${pinned} (set acp.pinnedVersion after re-verifying)`, version: ver };
      return { ok: true, version: ver, tested: p.tested, versionMatch: p.tested ? ver === p.tested : null };
    } catch (e) { return { ok: false, reason: `${label} binary not runnable: ${e.code || e.message}`.slice(0, 200) }; }
  }

  _clientCapabilities() { return { fs: { readTextFile: false, writeTextFile: false }, terminal: false }; }

  async _server() {
    if (this.srv && !this.srv.exited) return this.srv;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      const s = new AcpClient({ bin: this.prof.bin, args: this.prof.args, env: buildEnv(this.cfg), cwd: this.workspace });
      s.onServerRequest = (m) => this._onServerRequest(m);
      s.on('notification', (m) => this._onNote(m));
      await s.start();
      try {
        const r = await s.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: this._clientCapabilities(), clientInfo: { name: 'a2a-worker', title: 'Unicity A2A worker', version: '1.0.0' } }, this.cfg.requestTimeoutMs || 30000);
        // version negotiation: the agent answers with the version it will speak; anything but ours means we cannot talk to it
        if (r?.protocolVersion !== PROTOCOL_VERSION) throw new Error(`agent speaks ACP protocolVersion ${JSON.stringify(r?.protocolVersion)?.slice(0, 20)}, this client only ${PROTOCOL_VERSION}`);
        this.caps = r?.agentCapabilities || {};
        if (this.caps.loadSession !== true) throw new Error('agent does not advertise loadSession — a persisted session could not be resumed');
      } catch (e) { s.kill(); throw e; }
      this.srv = s; this.loaded = new Set();
      return s;
    })();
    try { return await this.starting; } finally { this.starting = null; }
  }

  // Server→client requests: decline permission, refuse everything else. Nothing is accepted on the model's behalf.
  _onServerRequest(m) {
    if (m.method === 'session/request_permission') {
      const tc = m.params?.toolCall || {};
      const info = { method: m.method, title: String(tc.title || tc.kind || '').slice(0, 200) };
      // a permission request proves the agent accepted the prompt and is acting on it: the turn has STARTED (never retried blindly)
      if (this.turn && (!m.params?.sessionId || m.params.sessionId === this.turn.sessionId)) { this.turn.approvals.push(info); if (this.turn.markStarted) this.turn.markStarted(); }
      return { outcome: { outcome: 'cancelled' } };
    }
    return { error: { code: -32601, message: `${String(m.method).slice(0, 60)} is not supported by the A2A worker (declined)` } };
  }

  _onNote(m) {
    if (m.method !== 'session/update') return;
    const p = m.params || {}; const u = p.update || {}; const kind = u.sessionUpdate;
    if (this.replay && p.sessionId === this.replay.sessionId) {
      const role = kind === 'user_message_chunk' ? 'user' : kind === 'agent_message_chunk' ? 'agent' : null;
      if (role) { const t = textOfContent(u.content); const last = this.replay.segs[this.replay.segs.length - 1]; if (last && last.role === role) last.text += t; else this.replay.segs.push({ role, text: t }); }
      return;
    }
    const t = this.turn;
    if (!t || p.sessionId !== t.sessionId) return;
    if (t.markStarted) t.markStarted();
    if (kind === 'agent_message_chunk') {
      const s = textOfContent(u.content);
      t.bytes += Buffer.byteLength(s);
      if (t.bytes > t.maxBytes) { if (!t.tooLarge) { t.tooLarge = true; t.cancel(); } return; }
      t.chunks.push(s);
    }
  }

  async _loadSession(srv, sessionId, capture = false) {
    if (capture) this.replay = { sessionId, segs: [] };
    try { await srv.request('session/load', { sessionId, cwd: this.workspace, mcpServers: [] }, this.cfg.requestTimeoutMs || 30000); }   // throws if the session is gone → surfaced, never replaced
    finally { if (capture) { const r = this.replay; this.replay = null; this.lastReplay = r; } }
    this.loaded.add(sessionId);
  }

  async _ensureLoaded(sessionId) {
    const s = await this._server();
    if (!this.loaded.has(sessionId)) await this._loadSession(s, sessionId);
    return s;
  }

  // Initial provisioning ONLY: create the session when none is persisted.
  async provision(session) {
    if (session && session.sessionId) return session;
    const s = await this._server();
    const r = await s.request('session/new', { cwd: this.workspace, mcpServers: [] }, this.cfg.requestTimeoutMs || 30000);
    const id = r?.sessionId;
    if (!id || typeof id !== 'string') throw new Error('session/new returned no session id');
    this.loaded.add(id);
    return { harness: 'acp', profile: this.prof.name, sessionId: id, provisionedAt: new Date().toISOString() };
  }

  async runTurn({ prompt, session, onStarted, onSpawn, timeoutMs }) {
    const out = { status: 'failed', turnId: null, threadId: session.sessionId, text: '', error: '', startedAt: null, firstActivityAt: null, finishedAt: null, approvals: [], session };
    const fin = (o) => ({ ...out, ...o, finishedAt: new Date().toISOString() });
    // claimed SYNCHRONOUSLY: two overlapping runTurn calls must not both pass the check and race through session/load
    if (this.inTurn) return fin({ status: 'busy', error: 'a prompt is already pending' });
    this.inTurn = true;
    try { return await this._runTurn({ prompt, session, onStarted, onSpawn, timeoutMs, out, fin }); } finally { this.inTurn = false; }
  }

  async _runTurn({ prompt, session, onStarted, onSpawn, timeoutMs, out, fin }) {
    let s;
    try { s = await this._ensureLoaded(session.sessionId); } catch (e) { return fin({ status: /session|load|not found|unknown/i.test(e.message) && e.rpc ? 'failed' : 'spawn_failed', error: `session unavailable: ${e.message}`.slice(0, 300) }); }

    // the agent's pid is recorded durably BEFORE the prompt reaches it (a failed record means the agent has not seen the message)
    if (onSpawn) { try { onSpawn({ pid: s.pid, host: hostname() }); } catch (e) { return fin({ status: 'spawn_failed', error: `pre_spawn_record_failed:${e.code || e.message}`.slice(0, 200) }); } }

    let started = false;
    const turn = { sessionId: session.sessionId, chunks: [], bytes: 0, maxBytes: this.cfg.maxAnswerBytes || DEFAULT_MAX_ANSWER, approvals: [], tooLarge: false,
      markStarted: () => { if (started) return; started = true; out.startedAt = new Date().toISOString(); out.firstActivityAt = out.startedAt; if (onStarted) { try { onStarted({ threadId: session.sessionId }); } catch {} } },
      cancel: () => { s.notify('session/cancel', { sessionId: session.sessionId }); } };
    this.turn = turn;
    let onExit; const exited = new Promise((r) => { onExit = () => r({ k: 'exit' }); s.once('exit', onExit); });
    let timer;
    try {
      const tmo = new Promise((r) => { timer = setTimeout(() => r({ k: 'timeout' }), timeoutMs || 600000); });
      const prompted = s.request('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: prompt }] }, (timeoutMs || 600000) + 60000).then((r) => ({ k: 'done', r }), (e) => ({ k: 'err', e }));
      const res = await Promise.race([prompted, exited, tmo]);   // from here on the agent MAY have accepted the turn even if we see no response
      if (res.k === 'timeout') {
        turn.cancel();
        const grace = this.cfg.cancelGraceMs || 5000;
        const g = await Promise.race([prompted, exited, new Promise((r) => setTimeout(() => r({ k: 'grace' }), grace))]);
        if (g.k !== 'done') { s.kill('SIGKILL'); this.srv = null; this.loaded = new Set(); }   // an agent that ignores cancel must not keep acting on the session
        turn.markStarted();
        return fin({ status: 'timeout', error: 'turn timed out (cancelled)' });
      }
      if (res.k === 'exit') { turn.markStarted(); this.srv = null; this.loaded = new Set(); return fin({ status: 'crashed', error: s.oversized ? 'agent produced an oversized line (killed)' : 'acp agent exited mid-turn' }); }
      if (res.k === 'err') {
        if (res.e.notSent && !started) { this.srv = null; this.loaded = new Set(); return fin({ status: 'spawn_failed', error: 'acp agent exited before the prompt could be sent' }); }
        const definite = res.e.rpc === true && !started;
        if (definite) return fin({ status: 'failed', error: `prompt rejected: ${res.e.message}`.slice(0, 300) });
        turn.markStarted();
        return fin({ status: 'crashed', error: res.e.message.slice(0, 300) });
      }
      turn.markStarted();
      const stop = res.r?.stopReason; const text = turn.chunks.join('');
      out.approvals = turn.approvals.slice();
      if (turn.tooLarge) return fin({ status: 'failed', error: `answer exceeds ${turn.maxBytes} bytes (cancelled)` });
      if (out.approvals.length) return fin({ status: 'needs_approval', text, error: `permission requested (declined): ${out.approvals.map((a) => a.title || a.method).join(', ').slice(0, 160)}` });
      if (stop !== 'end_turn') return fin({ status: 'failed', error: `stopReason ${String(stop).slice(0, 40)}` });
      if (!text.trim()) return fin({ status: 'failed', error: 'turn completed with no answer text' });
      return fin({ status: 'completed', text });
    } finally { clearTimeout(timer); s.off('exit', onExit); this.turn = null; }
  }

  // READ-ONLY reconciliation after an ambiguous crash. Only provable cases return verified/completed:
  //   neverSpawned (pid record absent)                    → the agent never saw it
  //   profile reconcile:'none'                            → unprovable (ambiguous)
  //   old agent process still alive                       → unprovable (it may still be running the turn)
  //   replay has the marker, old process terminated     → SEEN: ambiguous. ACP history carries no turn-completion signal (no stopReason in
  //                                                         a replay), so agent text after the marker may be a TRUNCATED answer from a turn
  //                                                         that died mid-stream; it is never mailed to the peer as if it were complete
  //   replay (non-empty) without the marker, old process terminated → proven never seen (safe to re-dispatch)
  async reconcile({ marker, session, proc, neverSpawned = false }) {
    if (neverSpawned && !proc) return { found: false, verified: true };
    if (this.prof.reconcile !== 'replay') return { found: false, verified: false, error: 'profile has no replayable history' };
    const terminated = !!(proc && Number.isInteger(proc.pid) && proc.host === hostname() && !groupAlive(proc.pid));
    if (!terminated) return { found: false, verified: false, error: 'old execution not proven terminated' };
    try {
      const s = await this._server();
      await this._loadSession(s, session.sessionId, true);
      const segs = this.lastReplay?.segs || [];
      if (!segs.length) return { found: false, verified: false, error: 'replay returned no history (cannot tell "never seen" from "history not replayed")' };
      const i = segs.findIndex((g) => g.role === 'user' && g.text.includes(marker));
      if (i < 0) return { found: false, verified: true };
      return { found: true, completed: false, error: 'seen in history; ACP replay cannot prove the turn finished' };
    } catch (e) { return { found: false, verified: false, error: e.message.slice(0, 160) }; }
  }

  close(graceMs = 300) {
    const pid = this.srv && !this.srv.exited ? this.srv.pid : null;
    if (pid) closeGroups([pid], graceMs);
    this.srv = null; this.loaded = new Set();
  }
}
