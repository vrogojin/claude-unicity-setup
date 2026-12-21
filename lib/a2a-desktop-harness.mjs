// a2a-desktop-harness.mjs — EXPERIMENTAL, opt-in worker harness `codex-desktop` (docs/codex-desktop-experimental.md): wakes ONE bound Codex Desktop thread.
//
// Composition: the Desktop adapter (lib/a2a-adapters/codex-desktop.mjs: blind `codex queue` of a pointer with a single-use nonce; pickup proven only by an
// authenticated MCP `a2a_read` claim, lib/a2a-desktop-receipt.mjs) + the answer consumer (lib/a2a-desktop-answer.mjs: the create-once answer `a2a_reply`
// wrote, relayed by the worker as the normal relay-confirmed reply). The worker drives it like the session harness: runTurn -> `pending`, then awaitAnswer.
//
// Rules: never resend on an unknown outcome; an UNCLAIMED delivery whose window ended stays HELD (nothing released, revoked or resent; a late claim is still
// served) until the operator decides (`a2a-desktop-cli.mjs release|clear-ambiguous`); release at window end / on shutdown only as explicit opt-ins
// (`releaseOnWindowEnd`, `releaseOnShutdown`). The thread comes only from codexDesktop.bindings keyed by THIS agent's own pubkey. Operator verbs: a2a-desktop-cli.mjs.
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { CodexDesktopAdapter, validateConfig as vDesktop, markerFor, versionDecision, DEFAULT_ACCEPTED_VERSIONS, parseCodexVersion, queueHelpOk } from './a2a-adapters/codex-desktop.mjs';
import { DesktopAnswerConsumer } from './a2a-desktop-answer.mjs';
import { readPolicyFile, anyLiveUnattended } from './a2a-proactive.mjs';
import { claimReceipt, pickupReceipt, heldFor, publish } from './a2a-desktop-state.mjs';
import { promptFileOf } from './a2a-bridge-lib.mjs';
import { renameRetry, helperPathProblem } from './a2a-platform.mjs';
import { CAUSE, describeResolution, resolveDesktopCli, versionCause, verifyIdentity, idKey } from './a2a-desktop-discover.mjs';

export const HEX64 = /^[0-9a-f]{64}$/; export const SERVER_NAME = /^[A-Za-z0-9_-]{1,40}$/;   // shared with a2a-desktop-cli.mjs
const PROTO_KEYS = ['answerTimeoutSec', 'pollMs', 'maxInFlight'];   // read by this module only; the adapter ignores them
const HOLD_CHUNK_MS = 6 * 60 * 60 * 1000;   // a held wait re-arms its timer every 6 h (a single timer is capped at 2^31-1 ms); it never ends on its own
// What `ready()` reports as the harness version (doctor shows it); there is no external version handshake.
export const PROTO_VERSION = 'codex-desktop-experimental-1';

export function validateDesktopHarnessConfig(cfg = {}) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const e = vDesktop(c);
  if (c.transport !== 'bundled-cli') e.push('codexDesktop.transport must be "bundled-cli" (blind codex queue; the only experimental mode)');
  if (c.observe !== 'receipt') e.push('codexDesktop.observe must be "receipt" (pickup proven by the MCP claim)');
  const keys = c.bindings && typeof c.bindings === 'object' ? Object.keys(c.bindings) : [];
  if (keys.length !== 1 || !HEX64.test(keys[0])) e.push('codexDesktop.bindings must hold exactly one entry {<this agent\'s 64-hex pubkey>: <Desktop thread uuid>}');
  for (const k of PROTO_KEYS) if (c[k] !== undefined && !(Number(c[k]) > 0)) e.push(`codexDesktop.${k} must be a positive number`);
  for (const k of ['releaseOnShutdown', 'releaseOnWindowEnd']) if (c[k] !== undefined && typeof c[k] !== 'boolean') e.push(`codexDesktop.${k} must be true or false`);
  if (c.mcpServerName !== undefined && !SERVER_NAME.test(String(c.mcpServerName))) e.push('codexDesktop.mcpServerName must match [A-Za-z0-9_-]{1,40} (the project-local MCP server the pointer names)');
  return e;
}

// The marker a held delivery leaves when its answer window ended with no claim (`status` lists it as HELD).
const windowEndFile = (stateDir, marker) => join(stateDir, `cdx-windowend-${marker}.json`);
// Read-only summary of the adapter state dir for the doctor and `status` (refs and states only, never text). Ids are FULL message ids (what release/clear-ambiguous take).
export function desktopStatus(stateDir, now = Date.now()) {
  const out = { stateDir, unclaimed: [], submitting: [], ambiguous: [], held: [], claimedNotDelivered: [], released: 0, claimed: 0, corrupt: 0 };
  let names = []; try { names = readdirSync(stateDir); } catch (e) { return { ...out, error: e.code || String(e.message).slice(0, 60) }; }
  const age = (r) => { const t = Date.parse(r.queuedAt || r.updatedAt || ''); return Number.isFinite(t) ? Math.round((now - t) / 1000) : null; };
  for (const n of names) {
    const m = /^cdx-([0-9a-f]{24})\.json$/.exec(n); if (!m) continue;
    let r = null; try { r = JSON.parse(readFileSync(join(stateDir, n), 'utf-8')); } catch { out.corrupt++; continue; }
    if (!r || typeof r.state !== 'string') { out.corrupt++; continue; }
    if (claimReceipt(stateDir, m[1])) { out.claimed++; continue; }
    const id = typeof r.dref === 'string' ? r.dref : null;
    // a claim receipt without its delivered entry: a read in progress (milliseconds), or one whose undo could not finish (no body was served): the operator releases it
    const pk = r.state === 'accepted' ? pickupReceipt(stateDir, m[1]) : null;
    if (pk && pk.duplicate !== true) { const t = Date.parse(pk.claimedAt || ''); out.claimedNotDelivered.push({ id, turn: pk.turnId, ageS: Number.isFinite(t) ? Math.round((now - t) / 1000) : null }); continue; }
    if (r.state === 'released') out.released++;
    else if (r.state === 'intent') out.submitting.push({ id, ageS: age(r) });   // a `codex queue` run in progress (a problem only if it never finishes)
    else if (r.state === 'ambiguous') out.ambiguous.push({ id, ageS: age(r) });
    else if (r.state === 'accepted') {
      out.unclaimed.push({ id, held: !!heldFor(stateDir, r.nonceHash), ageS: age(r) });
      let w = null; try { w = JSON.parse(readFileSync(windowEndFile(stateDir, m[1]), 'utf-8')); } catch { w = null; }
      if (w) { const t = Date.parse(w.at || ''); out.held.push({ id, marker: m[1], heldS: Number.isFinite(t) ? Math.round((now - t) / 1000) : null, evidence: `look in the Desktop thread for a turn whose pointer text carries [a2a-ref:${m[1]}]; nothing is resent; the operator decides: release --id ${id} --yes (pointer never read) or keep waiting (a later read is still served)` }); }
    }
  }
  return out;
}

// The worker harness: adapter submit + consumer answer protocol. ctx: {project, selfHex, spawn?}.
export class DesktopHarness {
  constructor(cfg = {}, ctx = {}) {
    this.cfg = cfg || {}; this.ctx = ctx; this.name = 'codex-desktop'; this.async = true; this.identity = ctx.selfHex || '';
    this.adapter = new CodexDesktopAdapter(this.cfg, { spawn: ctx.spawn });
    this.consumer = new DesktopAnswerConsumer({ answerTimeoutSec: this.cfg.answerTimeoutSec, pollMs: this.cfg.pollMs, maxInFlight: this.cfg.maxInFlight }, { project: ctx.project, stateDir: this.cfg.stateDir, threadId: this.adapter.threadFor(this.identity), markerOf: (msgId) => markerFor(this.identity, msgId) });
    this.maxInFlight = this.consumer.maxInFlight;
    this.outstanding = new Set();   // message ids whose answer this process is waiting for (released on shutdown unless claimed)
    this.holdChunkMs = HOLD_CHUNK_MS;   // tests shorten it
  }
  threadId() { return this.adapter.threadFor(this.identity); }
  ready() {
    const errs = validateDesktopHarnessConfig(this.cfg); if (errs.length) return { ok: false, reason: errs.join('; ').slice(0, 300) };
    if (!this.threadId()) return { ok: false, reason: 'codexDesktop.bindings is not keyed by this agent\'s pubkey (re-run a2a-wake.sh enable --harness codex-desktop)' };
    this.adapter.verifiedCli(); const cli = this.adapter.resolveCli();   // the configured codexBin is a HINT: the installed Desktop CLI is discovered when it is gone (never written back)
    if (cli.cause === CAUSE.MISSING || cli.cause === CAUSE.UNAVAILABLE) return { ok: false, cause: cli.cause, reason: describeResolution(cli).slice(0, 300) };
    const kv = this.adapter.knownVersion(cli.path ? cli : null);   // a known version of THIS file identity is judged exactly as submit judges it (no periodic expiry)
    if (kv) { const vd = versionDecision(kv, this.cfg); const vc = versionCause(kv, vd, this.cfg.acceptedVersions ?? DEFAULT_ACCEPTED_VERSIONS); if (!vd.ok) return { ok: false, cause: vc ? vc.code : 'codex_version_refused', reason: `${vc ? vc.code : 'codex_version_refused'}: ${vc ? vc.detail : vd.reason}`.slice(0, 300) }; }
    // the last version/probe refusal of THIS file identity (set by submit): an explicit cause; it expires with the resolution window, so it clears when the file changes or is re-evaluated
    const cp = this.adapter.cliProblem; if (cp && cp.key === idKey(cli) && Date.now() - cp.at < 20000) return { ok: false, cause: cp.code, reason: `${cp.code}: ${cp.detail}`.slice(0, 300) };
    if (!existsSync(this.cfg.stateDir)) return { ok: false, reason: `stateDir not found: ${this.cfg.stateDir}` };
    return { ok: true, version: PROTO_VERSION, tested: PROTO_VERSION, versionMatch: true, thread: this.threadId().slice(0, 8), mode: 'receipt (blind queue, claim = pickup evidence)', cli: { source: cli.source, ...(cli.cause ? { cause: cli.cause } : {}) } };
  }
  async provision(session) { return { ...(session || {}), sessionId: 'codex-desktop', created: true }; }
  // How the Desktop model answers (put into the worker's prompt): the a2a MCP tools with the nonce from the pointer, never a shell command.
  replyHow(msgId) { const id = String(msgId).slice(0, 20); return { reply: `call the a2a MCP tool a2a_reply with {"id":"${id}","nonce":"<the nonce from the pointer that woke you>","text":"<your answer, plain text>"} (one answer only)`, ack: `call the a2a MCP tool a2a_ack with {"id":"${id}","nonce":"<the nonce from the pointer>"}` }; }
  // The worker's full prompt (registry label, capabilities, thread context, UNTRUSTED fence) is staged where a2a_read serves it, BEFORE the pointer is queued (0600, atomic).
  stagePrompt(msgId, prompt) {
    if (!this.ctx.project || typeof prompt !== 'string' || !/^[0-9a-f]{64}$/.test(String(msgId))) return;
    const f = promptFileOf(this.ctx.project, msgId); mkdirSync(dirname(f), { recursive: true, mode: 0o700 }); const tmp = `${f}.tmp.${process.pid}`; writeFileSync(tmp, prompt, { mode: 0o600 }); renameRetry(tmp, f);
  }

  async runTurn({ msgId, guard, prompt }) {
    const out = { turnId: msgId, threadId: 'codex-desktop', text: '', error: '', startedAt: null, session: { sessionId: 'codex-desktop', created: true } };
    const holds = () => { if (typeof guard !== 'function') return true; try { return guard() === true; } catch { return false; } };
    if (!holds()) return { ...out, status: 'held', error: 'guard_refused before the submit (nothing sent)' };
    try { this.stagePrompt(msgId, prompt); } catch (e) { return { ...out, status: 'failed', error: `cannot stage the prompt (nothing sent): ${String(e && e.code || e && e.message).slice(0, 60)}` }; }
    let r; try { r = await this.adapter.submit({ identity: this.identity, delivery_ref: msgId, prompt_ref: 'ledger' }, { holds }); } catch (e) { r = { accepted: false, ambiguous: true, error: `submit_threw:${String(e && e.message).slice(0, 80)}` }; }
    if (r.accepted) { this.outstanding.add(msgId); return { ...out, status: 'pending', note: r.note || '' }; }
    if (r.cliCause) return { ...out, status: 'busy', error: String(r.error || r.cliCause).slice(0, 200) };   // the CLI is missing / not accepted: nothing was sent, the message stays queued (no attempt is consumed) and `ready` names the cause
    if (r.busy) return { ...out, status: 'busy', error: String(r.error || 'busy').slice(0, 200) };
    if (r.ambiguous || r.released) return { ...out, status: 'crashed', error: `submit_outcome_unknown (never resent): ${String(r.error || '').slice(0, 160)}` };
    if (/^claim_lost/.test(String(r.error || ''))) return { ...out, status: 'held', error: String(r.error) };
    return { ...out, status: 'failed', error: String(r.error || 'refused').slice(0, 200) };   // definite refusal: the adapter record says nothing was sent
  }

  answerWindowMs(timeoutMs) { return this.consumer.answerWindowMs(timeoutMs); }
  // A window that closes with NO claim releases the per-thread gate (revokes the dead pointer's nonce, tombstones the delivery: it is never queued again), so the next
  // message is not blocked behind a pointer nobody will read. A claimed-but-unanswered delivery already released the gate.
  // AMBIGUOUS STAYS HELD (default, `releaseOnWindowEnd` not true): if the window ends with NO claim, nothing is released, revoked or resent. The ledger record stays
  // `dispatched`, the nonce stays valid, the per-thread gate stays held, a `cdx-windowend-<marker>.json` marker makes `status`/doctor list it as held, and the wait goes on
  // with no time limit: a later claim (the queued pointer runs late) is served and its answer relayed as usual; an operator `release --id` ends it as `ambiguous`.
  // A CLAIMED delivery gets its normal window from the claim (answer or tombstone -> ambiguous). `releaseOnWindowEnd:true` restores release-at-window-end.
  async awaitAnswer(args) {
    this.outstanding.add(args.msgId);
    const res = await this._await(args);
    if (res.status !== 'cancelled') this.outstanding.delete(args.msgId);   // a cancelled wait (shutdown) stays outstanding for close()
    return res;
  }
  async _await(args) {
    const { msgId } = args; const m = markerFor(this.identity, msgId); const sd = this.cfg.stateDir;
    if (this.cfg.releaseOnWindowEnd === true) {
      const res = await this.consumer.awaitAnswer(args);
      if (res.status === 'timeout') { try { if (!claimReceipt(sd, m)) this.adapter.clearAccepted({ identity: this.identity, delivery_ref: msgId }); } catch {} }
      return res;
    }
    const win = Number(args.timeoutMs) > 0 ? Math.min(Number(args.timeoutMs), this.consumer.answerWindowMs(args.timeoutMs)) : this.consumer.answerWindowMs(args.timeoutMs);
    const t0 = Date.now(); let marked = false;
    const state = () => { try { return this.adapter.getRec(m)?.state || null; } catch { return null; } };
    const probe = () => {
      if (claimReceipt(sd, m)) return 'claimed';
      if (this.consumer.readAnswer(msgId)) return 'answer';
      if (state() === 'released') return 'released';
      if (!marked && Date.now() - t0 >= win) { marked = true; try { if (!existsSync(windowEndFile(sd, m))) publish(windowEndFile(sd, m), JSON.stringify({ v: 1, msgId, marker: m, at: new Date().toISOString() })); } catch {} }
      return null;
    };
    let got = null;
    while (got === null) got = await this.consumer.waitFor(probe, this.holdChunkMs);   // a timer chunk that ends with nothing re-arms: the hold never ends by itself
    if (typeof got === 'symbol') return { status: 'cancelled', turnId: msgId, threadId: 'codex-desktop', text: '', error: 'adapter closed', startedAt: null };   // shutdown: stays held
    if (got === 'released') return this.consumer.awaitAnswer({ ...args, timeoutMs: 1 });   // operator release: close the window -> ambiguous, never resent
    // claimed or answered: the normal answer protocol, with the FULL answer window from now (a restart may have handed this wait only what was left of the first window)
    return this.consumer.awaitAnswer({ ...args, timeoutMs: this.consumer.answerWindowMs(0) });
  }
  // Read-only after a crash: an answer/tombstone decides; otherwise NO adapter record at all (it is written before `codex queue` runs) is a verified absence and the
  // worker may dispatch again; anything else is pending (keep waiting, never re-run).
  async reconcile({ msgId }) {
    const ans = this.consumer.reconcile({ msgId });
    if (!ans.pending) return ans;
    try { if (this.adapter.getRec(markerFor(this.identity, msgId))?.state === 'released') return { found: true, completed: false }; } catch {}   // released (shutdown/operator): its read is refused -> ambiguous now, not after a window
    let a = null; try { a = await this.adapter.reconcile({ identity: this.identity, delivery_ref: msgId }); } catch { a = null; }
    if (a && a.result === 'absent') return { found: false, verified: true };
    return ans;
  }
  // Shutdown (SIGINT/SIGTERM -> Worker.stop('signal') -> close): every outstanding delivery that has NO claim is released (nonce revoked, `released` tombstone), so a pointer still
  // sitting in the Desktop queue can no longer be read or answered once the worker is gone. Idempotent; a claimed delivery is left alone (its turn may still answer;
  // the answer is consumed by the next worker start). OPT-IN: only with `codexDesktop.releaseOnShutdown:true`; by default a stop releases nothing (ambiguous stays held). A crash (SIGKILL) releases
  // nothing: `status` lists the unclaimed ids for `release`.
  releaseOutstanding() {
    let n = 0;
    for (const id of this.outstanding) {
      try { const m = markerFor(this.identity, id); if (claimReceipt(this.cfg.stateDir, m)) continue; const st = this.adapter.getRec(m)?.state; if (st === 'accepted' || st === 'released') { if (this.adapter.clearAccepted({ identity: this.identity, delivery_ref: id }).cleared) n++; } } catch {}
    }
    return n;
  }
  // Only a DELIBERATE operator shutdown (reason 'signal') releases: a worker that lost its lease (VM suspend, clock jump) must not revoke pointers a new lease holder
  // may be waiting on, and test teardown / other callers release nothing.
  close({ reason } = {}) {
    this.consumer.close();
    if (reason === 'signal' && this.cfg.releaseOnShutdown === true) { try { this.releaseOutstanding(); } catch {} }
    try { this.adapter.close(); } catch {}
  }
}


// The proactive send's MCP entries (docs/a2a-proactive-send.md). A server is a SEND entry when it is named `*_send` OR runs `--surface send` under any name. Every send entry must be a
// `[mcp_servers.<name>]` table named `*_send` with default_tools_approval_mode = "prompt"; its only allowed per-tool table is `[mcp_servers.<name>.tools.a2a_send]` with approval_mode
// "prompt", or "approve" ONLY when the caller proved a live unattended policy (`unattendedOk`). FAIL CLOSED: a send entry in any other TOML form (inline table, dotted keys) has no
// recognizable mode and is a problem. -> list of problems.
export function sendEntryProblems(text, { unattendedOk = false } = {}) {
  const tables = new Map(); const tools = []; const other = []; let cur = null;   // name -> { lines }, [{ name, tool, lines }]
  const NAME = String.raw`(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))`;
  const hMain = new RegExp(String.raw`^\[\s*mcp_servers\s*\.\s*` + NAME + String.raw`\s*\]`); const hTool = new RegExp(String.raw`^\[\s*mcp_servers\s*\.\s*` + NAME + String.raw`\s*\.\s*tools\s*\.\s*` + NAME + String.raw`\s*\]`);
  for (const raw of String(text || '').split(/\r?\n/)) {
    const l = raw.trim(); let m = hTool.exec(l);
    if (m) { cur = { name: m[1] || m[2] || m[3], tool: m[4] || m[5] || m[6], lines: [] }; tools.push(cur); continue; }
    m = hMain.exec(l); if (m) { const n = m[1] || m[2] || m[3]; cur = tables.get(n) || { lines: [] }; tables.set(n, cur); continue; }
    const sub = /^\[\[?\s*mcp_servers\s*\.\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*\./.exec(l); if (sub) other.push(sub[1] || sub[2] || sub[3]);   // any OTHER sub-table of a server (a parent `tools` table, env, an array table...)
    if (/^\[/.test(l)) { cur = null; continue; }
    if (cur) cur.lines.push(l);
  }
  const modeOf = (lines, key) => { for (const l of lines) { const m = new RegExp(String.raw`^${key}\s*=\s*(?:"([^"]*)"|'([^']*)')`).exec(l); if (m) return m[1] ?? m[2]; } return null; };
  const runsSend = (t) => /--surface["']?\s*,\s*["']send["']/.test(t.lines.join(' '));   // joined: a multi-line args array is still seen
  const candidates = new Set([...a2aServersInToml(text).filter((n) => /_send$/i.test(n)), ...[...tables].filter(([, t]) => runsSend(t)).map(([n]) => n)]);
  const out = [];
  const dotted = new RegExp(String.raw`^\s*mcp_servers\s*\.\s*` + NAME + String.raw`\s*\.\s*tools\b`, 'gm');   // a per-tool override written as a root-level dotted key
  for (const m of String(text || '').matchAll(dotted)) { const n = m[1] || m[2] || m[3]; if (candidates.has(n)) out.push(`MCP server ${n}: a dotted per-tool key (mcp_servers.${n}.tools...) is an unsupported form: write it as a [mcp_servers.${n}.tools.<tool>] table`); }
  for (const n of candidates) {
    const t = tables.get(n);
    if (other.includes(n)) out.push(`MCP server ${n}: an unrecognized sub-table ([mcp_servers.${n}.<...>], e.g. a parent tools table) is not supported inside a send server (rejected: fail closed)`);
    if (t && t.lines.some((l) => /^tools\s*[.=]/.test(l))) out.push(`MCP server ${n}: an inline or dotted "tools" key inside its table is an unsupported form (rejected: fail closed)`);
    if (!t || modeOf(t.lines, 'default_tools_approval_mode') !== 'prompt') out.push(`MCP server ${n} must be a [mcp_servers.${n}] table with default_tools_approval_mode = "prompt" (found ${t ? JSON.stringify(modeOf(t.lines, 'default_tools_approval_mode')) : 'no recognizable table'})`);
    if (t && runsSend(t) && !/_send$/i.test(n)) out.push(`MCP server ${n} runs --surface send but is not named *_send`);
    for (const x of tools.filter((y) => y.name === n)) {
      const mode = modeOf(x.lines, 'approval_mode');
      if (x.tool !== 'a2a_send' || !(mode === 'prompt' || (mode === 'approve' && unattendedOk))) out.push(`MCP server ${n}: per-tool entry ${x.tool} (approval_mode ${JSON.stringify(mode)}) is not allowed${x.tool === 'a2a_send' && mode === 'approve' ? ': approve needs a live unattended policy (a2a-proactive.sh unattended-on)' : ''}`);
    }
  }
  return out;
}
// The send-entry checks are a line-based reader, not a TOML parser (none is a dependency): forms it cannot read are REJECTED (inline tables, dotted tool keys, `tools` keys inside a table), never accepted.
// Doctor: an approve-mode a2a_send entry in the workspace config recorded on the grant (kept after the window ends) that is not backed by a LIVE, unexpired unattended grant. -> list of findings
export function unattendedEntryFindings(project, now = Date.now()) {
  const r = readPolicyFile(project); if (r.kind !== 'ok') return [];
  const live = anyLiveUnattended(r.policy, now); const out = [];
  for (const ws of new Set(r.policy.grants.map((g) => g.workspace).filter(Boolean))) {
    let text = ''; try { text = readFileSync(join(ws, '.codex', 'config.toml'), 'utf-8'); } catch { continue; }
    for (const detail of sendEntryProblems(text, { unattendedOk: live })) out.push({ code: 'proactive_unattended_entry', detail, fix: 'a send entry in the Desktop project config is approve-mode without a live unattended grant: remove [mcp_servers.<name>_send.tools.a2a_send] (runbook step 8) or reopen the window deliberately' });
  }
  return out;
}
// Names of MCP servers starting with "a2a" defined in a Codex config.toml text: [mcp_servers.NAME] / ["NAME"] / ['NAME'] tables, dotted keys
// (mcp_servers.NAME = {...}) and inline entries inside a [mcp_servers] table. Read-only, best effort (not a TOML parser).
export function a2aServersInToml(text) {
  const out = new Set(); const NAME = String.raw`(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))`; const nm = (m, k = 1) => m[k] || m[k + 1] || m[k + 2];
  const hdr = new RegExp(String.raw`^\[\s*(?:profiles\s*\.\s*` + NAME + String.raw`\s*\.\s*)?mcp_servers\s*\.\s*` + NAME);
  const tbl = new RegExp(String.raw`^\[\s*(?:profiles\s*\.\s*` + NAME + String.raw`\s*\.\s*)?mcp_servers\s*\]`);
  const dotted = new RegExp(String.raw`^(?:profiles\s*\.\s*` + NAME + String.raw`\s*\.\s*)?mcp_servers\s*\.\s*` + NAME + String.raw`\s*[.=]`);
  const entry = new RegExp(String.raw`^` + NAME + String.raw`\s*[.=]`);
  const inlineEntries = (l) => { for (const m of l.matchAll(new RegExp(String.raw`[{,]\s*` + NAME + String.raw`\s*=\s*\{`, 'g'))) { const n = nm(m); if (/^a2a/i.test(n)) out.add(n); } };
  const add = (n, l) => { if (n && (/^a2a/i.test(n) || /a2a-mcp\.mjs/.test(l))) out.add(n); };
  let inTable = false; let cur = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const l = raw.replace(/^\s+/, '');
    let m = hdr.exec(l);
    if (m) { cur = nm(m, 4); add(cur, ''); inTable = false; continue; }
    if (/^\[/.test(l)) { inTable = tbl.test(l); cur = null; continue; }
    if (cur && /a2a-mcp\.mjs/.test(l)) out.add(cur);   // any server, whatever its name, that runs the a2a MCP server
    m = dotted.exec(l); if (m) { add(nm(m, 4), l); continue; }
    if (/^(?:profiles\s*\.\s*\S+\s*\.\s*)?mcp_servers\s*=\s*\{/.test(l)) { inlineEntries(l); continue; }   // mcp_servers = { a2a = {...} }
    if (inTable) { m = entry.exec(l); if (m) add(nm(m), l); }
  }
  return [...out];
}

// The CLI findings with explicit causes (read-only: resolves the CLI, runs `--version` and `queue --help` once, bounded; never writes the config).
// ctx: { run(bin, args) -> {code, out}, discover: {platform, env, fs} } (tests inject both).
function cliFindings(cd, env, platform, ctx, notes, degraded) {
  const runOne = ctx.run || ((bin, args) => { const r = spawnSync(bin, args, { encoding: 'utf-8', timeout: 10000, windowsHide: true, shell: false, maxBuffer: 64 * 1024 }); return { code: r.error ? null : r.status, stdout: r.stdout || '', out: `${r.stdout || ''}\n${r.stderr || ''}` }; });
  const dctx = { platform, env, ...(ctx.discover || {}) }; const res = resolveDesktopCli(cd.codexBin, dctx);
  if (res.cause === CAUSE.UNAVAILABLE) { degraded.push({ code: CAUSE.UNAVAILABLE, detail: { configured: res.hint }, fix: describeResolution(res) }); return; }
  if (res.cause === CAUSE.MISSING) { degraded.push({ code: CAUSE.MISSING, detail: { configured: res.hint, tried: res.tried.slice(0, 6) }, fix: describeResolution(res) }); return; }
  if (res.cause === CAUSE.HINT_STALE) notes.push({ code: CAUSE.HINT_STALE, detail: describeResolution(res) });
  // every execution goes through the verified REAL path, re-checked (same file identity) immediately before each run
  const runV = (args) => (verifyIdentity(res, dctx) ? runOne(res.path, args) : { code: null, out: 'the CLI file changed while it was being checked' });
  let v = null; try { v = runV(['--version']); } catch { v = null; }
  const ver = v && v.code === 0 ? parseCodexVersion(v.stdout ?? v.out) : null; const m = ver ? [null, ver] : null;
  if (!m) { degraded.push({ code: CAUSE.INCOMPATIBLE, detail: `${res.path}: --version failed`, fix: 'the CLI does not run or prints no version: repair/reinstall Codex Desktop or point codexDesktop.codexBin at a working build' }); return; }
  const accepted = cd.acceptedVersions ?? DEFAULT_ACCEPTED_VERSIONS; const vd = versionDecision(m[1], { acceptedVersions: accepted }); const vc = versionCause(m[1], vd, accepted);
  if (vc) degraded.push({ code: vc.code, detail: { detected: m[1], accepted }, fix: vc.detail });
  else if (!vd.ok) degraded.push({ code: CAUSE.INCOMPATIBLE, detail: `${m[1]}: ${vd.reason}`, fix: 'this build has no queue API: install a Codex Desktop build with `codex queue`' });
  let h = null; try { h = runV(['queue', '--help']); } catch { h = null; }
  if (!(h && h.code === 0 && queueHelpOk(h.out))) degraded.push({ code: CAUSE.INCOMPATIBLE, detail: `${m[1]}: queue --help does not list --thread and --message`, fix: 'this CLI cannot queue a pointer into a thread: install a compatible Codex Desktop build' });
}

// The doctor's read-only view of a codex-desktop install -> {report, notes, degraded} (refs, ages and states only; never text).
export function desktopDoctor(cd = {}, env = process.env, platform = process.platform, ctx = {}) {
  const st = desktopStatus(cd.stateDir); const notes = []; const degraded = []; const old = st.unclaimed.filter((u) => (u.ageS || 0) > 300);
  const report = { stateDir: st.stateDir, unclaimed: st.unclaimed.length, oldestUnclaimedAgeS: st.unclaimed.length ? Math.max(...st.unclaimed.map((u) => u.ageS || 0)) : 0, held: st.held.map((h) => ({ id: h.id, heldS: h.heldS })), submitting: st.submitting.length, ambiguous: st.ambiguous.length, released: st.released, claimed: st.claimed, claimedNotDelivered: st.claimedNotDelivered.length, corrupt: st.corrupt, ...(st.error ? { error: st.error } : {}) };
  try { const names = a2aServersInToml(readFileSync(join(env.CODEX_HOME || join(env.USERPROFILE || env.HOME || '', '.codex'), 'config.toml'), 'utf-8')); if (names.length) notes.push({ code: 'codex_user_config_a2a_server', detail: names, fix: 'the user Codex config defines an a2a MCP server too: the project-local block must use a unique --server-name and the arm check must call that name' }); } catch { /* no user config */ }
  if (st.error) degraded.push({ code: 'codex_desktop_state_unreadable', detail: st.error, fix: 'the Desktop adapter state dir (codexDesktop.stateDir) cannot be read: create it / fix permissions; nothing is queued meanwhile' });
  if (old.length) degraded.push({ code: 'codex_desktop_pointer_unclaimed', detail: old.map((u) => `${u.id}:${u.ageS}s`), fix: 'a pointer was queued into the Desktop thread but no a2a_read claimed it: Desktop closed / thread not loaded / MCP server not registered / approval pending. The delivery stays HELD (never released or resent automatically; a late read is still served) and the next message waits behind it; after checking the thread the operator decides: node <clone>/lib/a2a-desktop-cli.mjs release --project . --id <id> --yes' });
  const hpp = helperPathProblem(env.TEAM_SPHERE_HELPER, platform);
  if (hpp) (hpp.level === 'fail' ? degraded : notes).push({ code: 'codex_desktop_helper_path', detail: hpp.text, fix: 'native Windows Node gets TEAM_SPHERE_HELPER from Git Bash: export it as TEAM_SPHERE_HELPER="$(cygpath -w <clone>/lib/sphere-helper.mjs)" (or unset it) in every window that starts the daemon or the worker' });
  const cnd = st.claimedNotDelivered.filter((u) => (u.ageS || 0) > 60);
  if (cnd.length) degraded.push({ code: 'codex_desktop_claimed_not_delivered', detail: cnd.map((u) => `${u.id}:${u.ageS}s`), fix: 'a claim receipt has no delivered entry (a refused read whose undo could not finish; no body was served): the message is not delivered and is never re-sent. After checking the Desktop thread: a2a-desktop-cli.mjs release --project . --id <id> --yes' });
  const stuck = st.submitting.filter((u) => (u.ageS || 0) > 600);   // a `codex queue` run lasts seconds; an `intent` older than 10 min is a crashed submit (never resent)
  if (st.ambiguous.length || st.corrupt || stuck.length) degraded.push({ code: 'codex_desktop_ambiguous', detail: { ambiguous: st.ambiguous.map((u) => u.id), stuckSubmit: stuck.map((u) => u.id), corrupt: st.corrupt }, fix: '`codex queue` ended with an unknown outcome (or a state record is unreadable): the pointer may be in the thread; it is never resent. Check the Desktop thread, then: a2a-desktop-cli.mjs clear-ambiguous --project . --id <id> --yes' });
  if (typeof cd.codexBin === 'string' && cd.codexBin) cliFindings(cd, env, platform, ctx, notes, degraded);   // an unset codexBin is the config validator's finding
  return { report, notes, degraded };
}
