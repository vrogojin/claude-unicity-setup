#!/usr/bin/env node
// a2a-desktop-harness.mjs — PROTOTYPE worker harness `codex-desktop` (docs/proto-desktop-passthrough.md): wakes ONE bound Codex Desktop thread for incoming A2A messages.
//
// Composition (no new protocol): the Desktop adapter (lib/a2a-adapters/codex-desktop.mjs, transport `bundled-cli` + `observe:"receipt"`: blind `codex queue`, single-use
// nonce in the pointer, pickup proven only by an authenticated MCP `a2a_read` claim) + the answer consumer (lib/a2a-desktop-answer.mjs: the create-once answer file written by
// `a2a_reply`, relayed by the worker as the normal relay-confirmed reply). The worker drives it like the session harness: runTurn -> `pending`, then awaitAnswer.
//
//   node a2a-desktop-harness.mjs probe --codex-bin <abs> [--reach] [--project P]   TRANSPORT-ONLY probe: checkout, line endings, node, bash/jq, codex --version vs the pin,
//                                                                                 `queue --help`; --reach queues to a RANDOM non-existent thread id (never a real thread)
//   node a2a-desktop-harness.mjs enable --project P --thread-id <uuid> --codex-bin <abs> --state-dir <abs> [--accepted-version V (default: the pin)] [--session N] [--answer-timeout-sec S] [--mcp-server-name N]
//   node a2a-desktop-harness.mjs mcp-config --project P --workspace DIR [--state-dir ABS] [--write] [--server-name N]   the PROJECT-LOCAL MCP block for DIR/.codex/config.toml (DIR = the
//                                                                folder Desktop opens as the test thread's project); --target global = FALLBACK (shared user config + restart)
//   node a2a-desktop-harness.mjs user-mcp-check                 read-only: exit 1 if the USER Codex config defines any a2a* MCP server
//   node a2a-desktop-harness.mjs arm-nonce --project P [--server-name N] | --clear   one-off Desktop nonce for the arm check (proves A2A_DESKTOP_STATE_DIR)
//   node a2a-desktop-harness.mjs status --project P [--json]     read-only: claimed / unclaimed / submitting / ambiguous / released, with FULL message ids
//   node a2a-desktop-harness.mjs release|clear-ambiguous --project P --id <msg id or unique prefix> --yes      OPERATOR: unblock the per-thread gate after checking Desktop
//
// Rules: never resend on an unknown outcome (ambiguous ends `ambiguous` in the ledger); a definite refusal (nothing sent) may be retried; a busy thread keeps the message
// queued; the thread comes only from codexDesktop.bindings keyed by THIS agent's own pubkey; peer text never reaches the queue (pointer only).
import { existsSync, readFileSync, readdirSync, writeFileSync, renameSync, copyFileSync, chmodSync, realpathSync, mkdirSync, lstatSync, openSync, writeSync, closeSync, unlinkSync } from 'node:fs';
import { join, resolve, isAbsolute, dirname, delimiter } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { CodexDesktopAdapter, validateConfig as vDesktop, markerFor, versionDecision } from './a2a-adapters/codex-desktop.mjs';
import { DesktopAnswerConsumer } from './a2a-desktop-answer.mjs';
import { claimReceipt, heldFor, publish, issueNonce, revokeNonce } from './a2a-desktop-state.mjs';
import { inboxRootFor } from './a2a-inbox.mjs';

const HEX64 = /^[0-9a-f]{64}$/; const SERVER_NAME = /^[A-Za-z0-9_-]{1,40}$/; const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROTO_KEYS = ['answerTimeoutSec', 'pollMs', 'maxInFlight'];   // read by this module only; the adapter ignores them
const HOLD_CHUNK_MS = 6 * 60 * 60 * 1000;   // a held wait re-arms its timer every 6 h (a single timer is capped at 2^31-1 ms); it never ends on its own
const __filename = fileURLToPath(import.meta.url); const LIB = dirname(__filename);
// What `ready()` reports as the harness version (doctor shows it); the prototype has no external version handshake.
export const PROTO_VERSION = 'codex-desktop-proto-1';
// The ONE codex build the prototype accepts by default: the CLI bundled with Codex Desktop 26.1201.5006.0 on the canary VM. Exact string (prerelease included); any other build needs --accepted-version.
export const PROTO_PINNED_VERSION = '0.174.0-alpha.17';

// Wake-config validation for the `codexDesktop` section: the adapter's own rules plus the prototype's (receipt mode only, exactly one binding keyed by a 64-hex pubkey).
export function validateDesktopHarnessConfig(cfg = {}, platform = process.platform) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const e = vDesktop(c, platform);
  if (c.transport !== 'bundled-cli') e.push('codexDesktop.transport must be "bundled-cli" for the prototype (blind codex queue)');
  if (c.observe !== 'receipt') e.push('codexDesktop.observe must be "receipt" for the prototype (pickup proven by the MCP claim)');
  const keys = c.bindings && typeof c.bindings === 'object' ? Object.keys(c.bindings) : [];
  if (keys.length !== 1 || !HEX64.test(keys[0])) e.push('codexDesktop.bindings must hold exactly one entry {<this agent\'s 64-hex pubkey>: <Desktop thread uuid>}');
  for (const k of PROTO_KEYS) if (c[k] !== undefined && !(Number(c[k]) > 0)) e.push(`codexDesktop.${k} must be a positive number`);
  for (const k of ['releaseOnShutdown', 'releaseOnWindowEnd']) if (c[k] !== undefined && typeof c[k] !== 'boolean') e.push(`codexDesktop.${k} must be true or false`);
  if (c.mcpServerName !== undefined && !SERVER_NAME.test(String(c.mcpServerName))) e.push('codexDesktop.mcpServerName must match [A-Za-z0-9_-]{1,40} (the project-local MCP server the pointer names)');
  return e;
}

// The marker a held delivery leaves when its answer window ended with no claim (prototype-only file; `status` lists it as held/ambiguous).
const windowEndFile = (stateDir, marker) => join(stateDir, `cdx-windowend-${marker}.json`);
// Read-only summary of the adapter state dir for the doctor and `status` (refs and states only, never text). Ids are FULL message ids (what release/clear-ambiguous take).
export function desktopStatus(stateDir, now = Date.now()) {
  const out = { stateDir, unclaimed: [], submitting: [], ambiguous: [], held: [], released: 0, claimed: 0, corrupt: 0 };
  let names = []; try { names = readdirSync(stateDir); } catch (e) { return { ...out, error: e.code || String(e.message).slice(0, 60) }; }
  const age = (r) => { const t = Date.parse(r.queuedAt || r.updatedAt || ''); return Number.isFinite(t) ? Math.round((now - t) / 1000) : null; };
  for (const n of names) {
    const m = /^cdx-([0-9a-f]{24})\.json$/.exec(n); if (!m) continue;
    let r = null; try { r = JSON.parse(readFileSync(join(stateDir, n), 'utf-8')); } catch { out.corrupt++; continue; }
    if (!r || typeof r.state !== 'string') { out.corrupt++; continue; }
    if (claimReceipt(stateDir, m[1])) { out.claimed++; continue; }
    const id = typeof r.dref === 'string' ? r.dref : null;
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

// The worker harness: adapter submit + consumer answer protocol. ctx: {project, selfHex, platform?, spawn?}.
export class DesktopHarness {
  constructor(cfg = {}, ctx = {}) {
    this.cfg = cfg || {}; this.ctx = ctx; this.name = 'codex-desktop'; this.async = true; this.identity = ctx.selfHex || '';
    this.platform = ctx.platform || process.platform;
    this.adapter = new CodexDesktopAdapter(this.cfg, { platform: this.platform, spawn: ctx.spawn });
    this.consumer = new DesktopAnswerConsumer({ answerTimeoutSec: this.cfg.answerTimeoutSec, pollMs: this.cfg.pollMs, maxInFlight: this.cfg.maxInFlight }, { project: ctx.project, stateDir: this.cfg.stateDir });
    this.maxInFlight = this.consumer.maxInFlight;
    this.outstanding = new Set();   // message ids whose answer this process is waiting for (released on shutdown unless claimed)
    this.holdChunkMs = HOLD_CHUNK_MS;   // tests shorten it
  }
  threadId() { return this.adapter.threadFor(this.identity); }
  ready() {
    const errs = validateDesktopHarnessConfig(this.cfg, this.platform); if (errs.length) return { ok: false, reason: errs.join('; ').slice(0, 300) };
    if (!this.threadId()) return { ok: false, reason: 'codexDesktop.bindings is not keyed by this agent\'s pubkey (re-run a2a-wake.sh enable --harness codex-desktop)' };
    if (!existsSync(this.cfg.codexBin)) return { ok: false, reason: `codexBin not found: ${this.cfg.codexBin}` };
    if (!existsSync(this.cfg.stateDir)) return { ok: false, reason: `stateDir not found: ${this.cfg.stateDir}` };
    return { ok: true, version: PROTO_VERSION, tested: PROTO_VERSION, versionMatch: true, thread: this.threadId().slice(0, 8), mode: 'receipt (blind queue, claim = pickup evidence)' };
  }
  async provision(session) { return { ...(session || {}), sessionId: 'codex-desktop', created: true }; }
  // How the Desktop model answers (put into the worker's prompt): the a2a MCP tools with the nonce from the pointer, never a shell command.
  replyHow(msgId) { const id = String(msgId).slice(0, 20); return { reply: `call the a2a MCP tool a2a_reply with {"id":"${id}","nonce":"<the nonce from the pointer that woke you>","text":"<your answer, plain text>"} (one answer only)`, ack: `call the a2a MCP tool a2a_ack with {"id":"${id}","nonce":"<the nonce from the pointer>"}` }; }
  // The worker's full prompt (registry label, capabilities, thread context, UNTRUSTED fence) is staged where a2a_read serves it, BEFORE the pointer is queued (0600, atomic).
  stagePrompt(msgId, prompt) {
    if (!this.ctx.project || typeof prompt !== 'string' || !/^[0-9a-f]{64}$/.test(String(msgId))) return;
    const dir = join(inboxRootFor(this.ctx.project), 'session-prompts'); mkdirSync(dir, { recursive: true, mode: 0o700 });
    const f = join(dir, `${msgId}.txt`); const tmp = `${f}.tmp.${process.pid}`; writeFileSync(tmp, prompt, { mode: 0o600 }); renameSync(tmp, f);
  }

  async runTurn({ msgId, guard, prompt }) {
    const out = { turnId: msgId, threadId: 'codex-desktop', text: '', error: '', startedAt: null, session: { sessionId: 'codex-desktop', created: true } };
    const holds = () => { if (typeof guard !== 'function') return true; try { return guard() === true; } catch { return false; } };
    if (!holds()) return { ...out, status: 'held', error: 'guard_refused before the submit (nothing sent)' };
    try { this.stagePrompt(msgId, prompt); } catch (e) { return { ...out, status: 'failed', error: `cannot stage the prompt (nothing sent): ${String(e && e.code || e && e.message).slice(0, 60)}` }; }
    let r; try { r = await this.adapter.submit({ identity: this.identity, delivery_ref: msgId, prompt_ref: 'ledger' }, { holds }); } catch (e) { r = { accepted: false, ambiguous: true, error: `submit_threw:${String(e && e.message).slice(0, 80)}` }; }
    if (r.accepted) { this.outstanding.add(msgId); return { ...out, status: 'pending', note: r.note || '' }; }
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

// ---------------------------------------------------------------- operator CLI
const BOOL = new Set(['--yes', '--json', '--reach', '--write', '--clear']);
const ARM_ID = '00000000000000000000'; const ARM_MARKER = 'f'.repeat(24);   // the arm nonce names an id no ledger record can have
function opts(argv) { const o = { _: [] }; for (let i = 0; i < argv.length; i++) { const a = argv[i]; if (BOOL.has(a)) o[a.slice(2)] = true; else if (a.startsWith('--')) { o[a.slice(2)] = argv[i + 1]; i++; } else o._.push(a); } return o; }
const wakeFile = (project) => join(project, '.claude', 'agent', 'a2a-wake.json');
function selfHexOf(project) { const k = String(JSON.parse(readFileSync(join(project, '.claude', 'agent', 'identity.json'), 'utf-8')).public_key || ''); return k.length === 66 ? k.slice(2) : k; }
function readWake(project) { try { return JSON.parse(readFileSync(wakeFile(project), 'utf-8')); } catch { return null; } }
// A TOML basic string: JSON string escapes (\\ \" \n \uXXXX) are valid TOML, so any path (apostrophes, backslashes) round-trips.
export const tomlStr = (s) => {
  const v = String(s);
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(v)) throw new Error('value contains a lone surrogate: not representable in TOML');
  return JSON.stringify(v).replace(/\u007f/g, '\\u007F');   // JSON escapes every other control character the TOML way; DEL must be escaped too
};
// A full 64-hex message id from a unique prefix (>= 8 hex) among the adapter's records (status prints full ids). Returns {id} | {error}.
export function resolveDeliveryId(stateDir, idOrPrefix) {
  const p = String(idOrPrefix || '').toLowerCase(); if (!/^[0-9a-f]{8,64}$/.test(p)) return { error: '--id must be a message id or a unique prefix of at least 8 hex characters' };
  const hits = new Set(); let names;
  try { names = readdirSync(stateDir); } catch (e) { return { error: `cannot read ${stateDir}: ${e.code || e.message}` }; }
  for (const n of names) { if (!/^cdx-[0-9a-f]{24}\.json$/.test(n)) continue; try { const d = JSON.parse(readFileSync(join(stateDir, n), 'utf-8')).dref; if (typeof d === 'string' && HEX64.test(d) && d.startsWith(p)) hits.add(d); } catch {} }
  if (hits.size !== 1) return { error: hits.size ? `"${p}" matches ${hits.size} deliveries: use more characters` : `no delivery record for "${p}" in ${stateDir}` };
  return { id: [...hits][0] };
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
// The `[mcp_servers.<name>]` TOML block that starts the a2a MCP server for one project (receipt mode: A2A_DESKTOP_STATE_DIR = the adapter's state dir).
export function mcpBlock({ name = 'a2a', project, stateDir, node = process.execPath, lib = LIB }) {
  return [`[mcp_servers.${name}]`, `command = ${tomlStr(node)}`, `args = [${tomlStr(join(lib, 'a2a-mcp.mjs'))}, "--project", ${tomlStr(project)}]`, 'default_tools_approval_mode = "approve"', `env = { A2A_DESKTOP_STATE_DIR = ${tomlStr(stateDir)} }`].join('\n');
}
// Builds the a2a-wake.json content `enable` writes (existing keys such as peers/thread are kept). Returns {cfg, errors}.
export function desktopWakeConfig(base, { selfHex, threadId, codexBin, stateDir, acceptedVersion = PROTO_PINNED_VERSION, session, answerTimeoutSec, mcpServerName }, platform = process.platform) {
  const cd = { transport: 'bundled-cli', observe: 'receipt', codexBin, stateDir, bindings: { [selfHex]: String(threadId || '').toLowerCase() }, acceptedVersions: [acceptedVersion], ...(answerTimeoutSec ? { answerTimeoutSec: Number(answerTimeoutSec) } : {}), ...((mcpServerName ?? base?.codexDesktop?.mcpServerName) !== undefined ? { mcpServerName: mcpServerName ?? base.codexDesktop.mcpServerName } : {}) };   // a re-run keeps a saved server name
  const errors = [];
  if (!HEX64.test(selfHex || '')) errors.push('identity.json has no 64-hex public key');
  if (!UUID.test(String(threadId || ''))) errors.push('--thread-id must be the exact Desktop thread uuid');
  errors.push(...validateDesktopHarnessConfig(cd, platform));
  const { workspace, ...rest } = base && typeof base === 'object' ? base : {};   // the interactive harness defaults its workspace to the project (worker isAbsPath is platform-aware)
  return { errors, cfg: { ...rest, version: 1, enabled: true, harness: 'codex-desktop', session: session || rest.session || 'a2a-main', codexDesktop: cd } };
}

// The reach verdict of `codex queue --thread <random uuid>`: PASS only for a rejection that names that exact uuid as an unknown thread; returns [status, detail].
export function classifyReach(r, uuid) {
  const txt = `exit ${r.code ?? r.err}: ${r.out}`;
  if (r.code === 0) return ['FAIL', `UNEXPECTED: the CLI ACCEPTED an item for random thread ${uuid}; stop and paste this line back (${txt})`];
  // transport / fallback signatures FIRST: a message that also names the uuid ("failed to connect ... for thread <uuid>", "embedded server ... thread <uuid> not found") is not a PASS
  if (r.err || /10050|ECONNREFUSED|ECONNRESET|ENOENT|EPIPE|connect|socket|named pipe|\bpipe\b|daemon|embedded|no such file|os error 2\b|cannot find the (file|path)|refused|unreachable|timed? ?out|not running|no app server|fallback|\blocal\b|offline|rollout store/i.test(r.out)) return ['FAIL', `the CLI could not reach an app server, or used a fallback (${txt})`];
  const u = uuid.toLowerCase(); const lines = r.out.toLowerCase().split(/\r?\n|\s\|\s/);
  const lookup = lines.some((l) => l.includes(u) && /\b(thread|conversation)\b[^\n]{0,80}\b(not found|unknown|does not exist|no such thread)\b|\b(unknown|no such) (thread|conversation)\b/.test(l));
  if (lookup) return ['PASS', `a server rejected the random id as an unknown thread (${txt}); this does not prove it is DESKTOP's own server: only the step 6 claim does`];
  return ['INFO', `unclassified (no thread-lookup rejection naming ${uuid}); paste back (${txt})`];
}

// The jq prerequisite, verbatim in the probe output: --binary/-b exists since jq 1.7 ("Add --binary/-b on Windows for binary output", jq 1.7 release notes).
export const JQ_FIX = 'install the official jq 1.7 or newer for Windows (--binary/-b exists since jq 1.7): winget install --id jqlang.jq -e ; open a NEW Git Bash; check: jq --version  and  printf \'{"a":"x"}\' | jq -b -r .a | od -c  must show  x  \\n  (no \\r); then put the shim first on PATH: export PATH="<clone>/proto-shim:$PATH"';
// TRANSPORT-ONLY probe: sends nothing to any real thread. Prints one PASS/FAIL/INFO line per check and a final `PROBE RESULT: PASS|FAIL|INCONCLUSIVE` line to paste back.
async function probe(o, out) {
  const res = []; const add = (st, name, detail) => { res.push(st); out(`${st.padEnd(4)} ${name}: ${String(detail).replace(/\s+/g, ' ').slice(0, 1200)}`); };
  const run = (bin, args, ms = 20000, input) => { const r = spawnSync(bin, args, { encoding: 'utf-8', timeout: ms, windowsHide: true, shell: false, ...(input !== undefined ? { input } : {}) }); return { code: r.status, err: r.error ? (r.error.code || r.error.message) : null, stdout: r.stdout || '', out: `${r.stdout || ''}${r.stderr ? ` | stderr: ${r.stderr}` : ''}`.trim() }; };
  const major = Number(process.versions.node.split('.')[0]);
  add(major >= 20 ? 'PASS' : 'FAIL', 'node', `${process.version} ${process.platform}/${process.arch} (hermetic suites run on v22.23.4 and v26.13.0 linux; >= 20 required)`);
  const bad = [];
  for (const f of ['a2a-inbox.mjs', 'a2a-harnesses.mjs', 'a2a-adapters/codex-desktop.mjs', 'a2a-desktop-receipt.mjs', 'a2a-desktop-answer.mjs', 'a2a-codex-lib.mjs']) { try { await import(pathToFileURL(join(LIB, f)).href); } catch (e) { bad.push(`${f}: ${String(e.message).slice(0, 80)}`); } }
  for (const f of ['a2a-mcp.mjs', 'a2a-worker.mjs', 'a2a-doctor.mjs', 'sphere-daemon.mjs']) { const c = run(process.execPath, ['--check', join(LIB, f)]); if (c.code !== 0) bad.push(`${f}: ${c.out.slice(0, 80)}`); }   // entry points run on import: syntax check only
  add(bad.length ? 'FAIL' : 'PASS', 'checkout', bad.length ? bad.join('; ') : `${LIB} (modules import, entry points syntax-check)`);
  const crlf = []; try { for (const n of readdirSync(join(LIB, '..', 'claude_conf', 'hooks'))) if (n.endsWith('.sh') && readFileSync(join(LIB, '..', 'claude_conf', 'hooks', n), 'latin1').includes('\r\n')) crlf.push(n); } catch {}
  try { if (readFileSync(join(LIB, '..', 'setup.sh'), 'latin1').includes('\r\n')) crlf.push('setup.sh'); } catch {}
  add(crlf.length ? 'FAIL' : 'PASS', 'line endings', crlf.length ? `CRLF in ${crlf.slice(0, 5).join(', ')}${crlf.length > 5 ? ` (+${crlf.length - 5})` : ''}: re-clone with core.autocrlf=false` : 'claude_conf/hooks/*.sh and setup.sh are LF');
  add(existsSync(join(LIB, '..', 'node_modules', '@unicitylabs', 'sphere-sdk')) ? 'PASS' : 'FAIL', 'deps', 'node_modules/@unicitylabs/sphere-sdk (run npm install in the clone if FAIL)');
  const b = run('bash', ['-c', 'printf ok']); add(b.code === 0 && b.stdout === 'ok' ? 'PASS' : 'FAIL', 'bash', b.code === 0 ? (run('bash', ['--version']).stdout.split('\n')[0] || 'ok') : `not runnable (${b.err || b.code})`);
  // jq (docs "jq on Windows"): the raw jq and its CRLF behaviour with and without --binary/-b (jq >= 1.7), then the PATH shim the hooks actually run through
  const run2 = (bin, args, env, input) => { const r = spawnSync(bin, args, { encoding: 'utf-8', timeout: 20000, windowsHide: true, shell: false, env, ...(input !== undefined ? { input } : {}) }); return { code: r.status, err: r.error ? (r.error.code || r.error.message) : null, stdout: r.stdout || '', stderr: r.stderr || '' }; };
  let jqBinaryOk = false; const jv = run('jq', ['--version']);
  if (jv.code !== 0) add('FAIL', 'jq', `jq present: no (${jv.err || `exit ${jv.code}`}). ${JQ_FIX}`);
  else {
    const plain = run('jq', ['-r', '.a'], 10000, '{"a":"x"}'); const bin = run('jq', ['-b', '-r', '.a'], 10000, '{"a":"x"}');
    const binOk = bin.code === 0 && bin.stdout === 'x\n'; jqBinaryOk = binOk;
    add(binOk ? 'PASS' : 'FAIL', 'jq', `jq present: yes; version: ${jv.stdout.trim() || '?'}; emits CRLF without -b: ${plain.stdout.includes('\r') ? 'yes' : 'no'}; with -b: ${bin.code !== 0 ? 'n/a (-b rejected: jq older than 1.7)' : bin.stdout.includes('\r') ? 'yes' : 'no'}${binOk ? '' : `. ${JQ_FIX}`}`);
  }
  const shimDir = join(LIB, '..', 'proto-shim'); const shimEnv = { ...process.env, PATH: `${shimDir}${delimiter}${process.env.PATH || ''}` };
  const sh = run2('bash', ['-c', 'v="$(printf \'{"a":"x"}\' | jq -r .a)"; rc=$?; printf "rc=%s;" "$rc"; [ "$v" = x ] && printf "equal;"; printf "%s" "$v" | od -An -c | tr -s " " | tr "\\n" ";"; printf "using=%s" "$(command -v jq)"'], shimEnv);
  const shimOk = /rc=0;equal;/.test(sh.stdout) && /using=.*proto-shim\/jq$/.test(sh.stdout.trim());
  const which = run2('bash', ['-c', 'A2A_JQ_SHIM_WHICH=1 jq'], shimEnv); const resolved = (which.stdout.trim() || which.stderr.trim() || 'unknown').slice(0, 300);
  add(shimOk ? 'PASS' : 'FAIL', 'jq shim', shimOk ? `the hooks' jq (PATH shim ${shimDir}) gives LF output that compares equal in bash; shim resolves: ${resolved}` : `the hooks' jq through the PATH shim is not clean (${sh.err || sh.stdout.trim() || sh.stderr.trim()}); shim resolves: ${resolved}`);
  if (!shimOk) out(`     fix: ${JQ_FIX}`);
  // the line env.sh needs once raw jq honours -b: the shim then starts ONE jq per call instead of two (the hooks call jq ~120 times per intake)
  if (jqBinaryOk && shimOk) add('PASS', 'jq shim mode', 'raw jq honours -b: add this line to env.sh: export A2A_JQ_SHIM_MODE=binary');
  const jb = run2('bash', ['-c', '[ "$(printf \'{"a":"x"}\' | jq -r .a)" = x ] && echo same'], process.env);
  add(jb.stdout.trim() === 'same' ? 'PASS' : 'INFO', 'bash+jq (no shim)', jb.stdout.trim() === 'same' ? 'raw jq output also compares equal inside bash' : 'raw jq output does NOT compare equal inside bash: every daemon/worker/setup/hook window must put the shim first on PATH (runbook)');
  const userCfg = join(process.env.CODEX_HOME || join(process.env.USERPROFILE || process.env.HOME || '', '.codex'), 'config.toml');
  { let t = ''; try { t = readFileSync(userCfg, 'utf-8'); } catch { t = ''; } const names = a2aServersInToml(t);
    add('INFO', 'user config a2a servers', names.length ? `${userCfg} defines [mcp_servers.${names.join('], [mcp_servers.')}]: they would answer a dummy a2a_read too; the project-local block must use a UNIQUE --server-name and the arm check must name it` : `none in ${userCfg}`); }
  let w = null; if (o.project) { try { w = JSON.parse(readFileSync(wakeFile(resolve(o.project)), 'utf-8')); } catch { w = null; } }
  const cd = w?.codexDesktop; const bin = o['codex-bin'] || cd?.codexBin;
  if (cd) { const e = validateDesktopHarnessConfig(cd); add(e.length ? 'FAIL' : 'PASS', 'config', e.length ? e.join('; ') : `codexDesktop ok (thread ${String(Object.values(cd.bindings || {})[0]).slice(0, 8)}, stateDir ${cd.stateDir})`); }
  if (!(typeof bin === 'string' && isAbsolute(bin))) add('FAIL', 'codex-bin', 'pass --codex-bin <absolute path of Desktop\'s bundled codex.exe>');
  else {
    const v = run(bin, ['--version']); const m = v.code === 0 ? /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(v.out) : null; let vOk = false;
    if (!m) add('FAIL', 'codex --version', `not runnable (${v.err || `exit ${v.code}`}) ${v.out}`);
    else { const accepted = cd?.acceptedVersions || [PROTO_PINNED_VERSION]; const d = versionDecision(m[1], { acceptedVersions: accepted }); vOk = d.ok; add(d.ok ? 'PASS' : 'FAIL', 'codex --version', `${m[1]} (accepted: ${accepted.join(',')})${d.ok ? '' : ` ${d.reason}`}`); }
    const h = run(bin, ['queue', '--help']); const okHelp = h.code === 0 && /--thread/.test(h.out) && /--message/.test(h.out);
    add(okHelp ? 'PASS' : 'FAIL', 'codex queue --help', okHelp ? `lists --thread and --message${/--remote/.test(h.out) ? ' (also --remote)' : ''}` : `${h.err || `exit ${h.code}`} ${h.out}`);
    if (!o.reach) add('INFO', 'reach', 'skipped (add --reach to queue to a random, non-existent thread id)');
    else if (!vOk || !okHelp) add('FAIL', 'reach', 'not attempted: the version / queue --help checks above failed');
    else { const uuid = randomUUID(); const [st, detail] = classifyReach(run(bin, ['queue', '--thread', uuid, '--message', 'a2a transport probe (no-op; random thread id)'], 30000), uuid); add(st, 'reach', detail); }   // a fresh random id: no real thread can be targeted
  }
  const verdict = res.includes('FAIL') ? 'FAIL' : (o.reach && res.includes('INFO')) ? 'INCONCLUSIVE' : 'PASS';
  out(`PROBE RESULT: ${verdict}${verdict === 'INCONCLUSIVE' ? ' (paste the INFO line back; do not continue)' : ''}`);
  return verdict === 'PASS' ? 0 : 1;
}

async function main(argv) {
  const cmd = argv[0]; const o = opts(argv.slice(1)); const out = (s) => process.stdout.write(`${s}\n`); const die = (m, c = 2) => { process.stderr.write(`a2a-desktop-harness: ${m}\n`); process.exit(c); };
  const project = resolve(o.project || process.env.CLAUDE_PROJECT_DIR || process.cwd());
  if (cmd === 'probe') return probe(o, out);
  if (cmd === 'user-mcp-check') {   // read-only: exit 1 when the USER Codex config defines any a2a* MCP server (it would answer the arm checks / pointers too)
    const uc = join(process.env.CODEX_HOME || join(process.env.USERPROFILE || process.env.HOME || '', '.codex'), 'config.toml'); let t = '';
    try { t = readFileSync(uc, 'utf-8'); } catch (e) { if (e.code !== 'ENOENT') { out(`STOP: cannot read ${uc} (${e.code || e.message}): cannot prove it has no a2a* MCP server`); return 2; } }   // fail closed
    const names = a2aServersInToml(t); out(names.length ? `STOP: ${uc} defines a2a MCP server(s): ${names.join(', ')}` : `ok: no a2a* MCP server in ${uc}`); return names.length ? 1 : 0;
  }
  if (cmd === 'arm-nonce') {   // a one-off Desktop nonce for an id no record has: a2a_read with it takes the DESKTOP path, so its distinct refusal proves A2A_DESKTOP_STATE_DIR
    const w = readWake(project); const cd = w?.codexDesktop; if (!cd?.stateDir) die('no codexDesktop block: run enable first');
    const f = join(cd.stateDir, 'proto-arm-nonce.json');
    if (o.clear) {   // revokes every nonce issued for the arm marker (the tracking file's hash is a hint, never required), then drops the tracking file
      let n = 0; let names = []; try { names = readdirSync(cd.stateDir); } catch (e) { die(`cannot read ${cd.stateDir}: ${e.code || e.message}`); }
      for (const x of names) { const mm = /^cdx-nonce-([0-9a-f]{32})\.json$/.exec(x); if (!mm) continue; let j = null; try { j = JSON.parse(readFileSync(join(cd.stateDir, x), 'utf-8')); } catch { j = null; } if (j && j.marker === ARM_MARKER && typeof j.hash === 'string') { revokeNonce(cd.stateDir, j.hash); n++; } }
      try { unlinkSync(f); } catch (e) { if (e.code !== 'ENOENT') die(`cannot remove ${f}: ${e.code}`); }
      out(`arm nonce revoked (${n})`); return 0;
    }
    if (o['server-name'] !== undefined && !SERVER_NAME.test(String(o['server-name']))) die('--server-name must match [A-Za-z0-9_-]{1,40} (empty is refused)');
    const tid = String(Object.values(cd.bindings || {})[0] || ''); if (!UUID.test(tid)) die('no bound thread');
    try { const inb = join(inboxRootFor(project), 'inbox'); if (readdirSync(inb).some((x) => x.startsWith(ARM_ID))) die(`a ledger record id starts with ${ARM_ID}: the arm nonce could match it; refusing`); } catch (e) { if (e && e.code && e.code !== 'ENOENT') die(`cannot read the ledger: ${e.code}`); }
    const { nonce, hash } = issueNonce(cd.stateDir, { marker: ARM_MARKER, threadId: tid.toLowerCase(), id20: ARM_ID });
    try { writeFileSync(f, JSON.stringify({ v: 1, hash, at: new Date().toISOString() }), { mode: 0o600, flag: 'wx' }); } catch (e) { revokeNonce(cd.stateDir, hash); die(e.code === 'EEXIST' ? `an arm nonce exists (${f}): run arm-nonce --clear first` : `cannot write ${f}: ${e.code}`); }
    const name = o['server-name'] || cd.mcpServerName || 'a2a';
    out(`type in the test thread: Call the tool a2a_read of the MCP server ${name} with {"id":"${ARM_ID}","nonce":"${nonce}"} and tell me exactly what it returned.`);
    out('expected (exactly): no such message for this session');
    out(`(the generic path would answer: no such message "${ARM_ID}" for this session; afterwards run: arm-nonce --project <P> --clear)`);
    return 0;
  }
  if (cmd === 'enable') {
    let self; try { self = selfHexOf(project); } catch { die(`no identity at ${project}/.claude/agent/identity.json: pair this agent first (wake never creates identities)`); }
    for (const k of ['codex-bin', 'state-dir']) if (!(typeof o[k] === 'string' && isAbsolute(o[k]))) die(`--${k} must be an absolute path`);
    const base = readWake(project);   // paths are stored canonical (resolve): the MCP server only accepts A2A_DESKTOP_STATE_DIR when resolve(x) === x (on Windows: C:\...)
    const { cfg, errors } = desktopWakeConfig(base, { selfHex: self, threadId: o['thread-id'], codexBin: resolve(o['codex-bin']), stateDir: resolve(o['state-dir']), acceptedVersion: o['accepted-version'] || PROTO_PINNED_VERSION, session: o.session, answerTimeoutSec: o['answer-timeout-sec'], mcpServerName: o['mcp-server-name'] || undefined });
    if (errors.length) die(`config refused:\n  - ${errors.join('\n  - ')}`);
    const f = wakeFile(project); const bak = `${f}.bak-codex-desktop`;
    if (existsSync(f) && !existsSync(bak)) copyFileSync(f, bak);   // the FIRST pre-prototype file is kept; a re-run never overwrites it
    const tmp = `${f}.tmp.${process.pid}`; writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 }); chmodSync(tmp, 0o600); renameSync(tmp, f);
    out(`wrote ${f} (harness=codex-desktop thread=${cfg.codexDesktop.bindings[self].slice(0, 8)} stateDir=${cfg.codexDesktop.stateDir} acceptedVersions=${cfg.codexDesktop.acceptedVersions.join(',')})${existsSync(bak) ? `; original file kept as ${bak}` : ''}`);
    out('next: register the MCP server in Codex Desktop (node a2a-desktop-harness.mjs mcp-config --project <project>), restart Desktop, start the daemon + worker');
    return 0;
  }
  if (cmd === 'mcp-config') {
    if (o['state-dir'] !== undefined && !(typeof o['state-dir'] === 'string' && isAbsolute(o['state-dir']))) die('--state-dir must be an absolute path');
    const w = readWake(project); const sd = o['state-dir'] ? resolve(o['state-dir']) : w?.codexDesktop?.stateDir;   // --state-dir: write the block BEFORE enable (the thread must exist first); enable must then use the same dir
    if (!sd) die('no codexDesktop.stateDir in a2a-wake.json and no --state-dir');
    if (w?.codexDesktop?.stateDir && w.codexDesktop.stateDir !== sd) die(`--state-dir ${sd} differs from codexDesktop.stateDir ${w.codexDesktop.stateDir}`);
    if (o['server-name'] !== undefined && !SERVER_NAME.test(String(o['server-name']))) die('--server-name must match [A-Za-z0-9_-]{1,40} (empty is refused)');
    const name = o['server-name'] || w?.codexDesktop?.mcpServerName || 'a2a';
    const block = mcpBlock({ name, project, stateDir: sd });
    if (o.target === 'global') {   // FALLBACK ONLY: edits Desktop's shared user config and needs a Desktop restart
      out('# !!! FALLBACK: this edits the SHARED user config (CODEX_HOME/config.toml, read by every thread) and needs a Desktop RESTART.');
      out('# !!! STOP and flag it to the coordinator BEFORE using it; the canary uses the project-local file (mcp-config --workspace DIR --write).');
      out(block); return 0;
    }
    if (o.target !== undefined && o.target !== 'project') die('--target project|global');
    const ws = o.workspace; if (!(typeof ws === 'string' && isAbsolute(ws))) die('--workspace <absolute dir> is required: the folder Desktop opens as the test thread\'s PROJECT (its .codex/config.toml is read only when the project is trusted)');
    if (!existsSync(join(ws, '.git'))) die(`${ws} is not a project root for Codex (no .git): run git init there first (Codex treats a directory containing .git as the project root)`);
    const f = join(resolve(ws), '.codex', 'config.toml');
    out(`# project-local MCP server for the Desktop test thread: ${f}`);
    out('# loaded only for threads whose project is this folder, and only once Desktop trusts the project; no user-config edit, no restart expected (unverified on Desktop: the arm check proves it)');
    out(block);
    if (o.write) {
      const dotc = dirname(f); let st = null; try { st = lstatSync(dotc); } catch { st = null; }
      if (st && (st.isSymbolicLink() || !st.isDirectory())) die(`${dotc} is a symlink or not a directory: refusing`);
      if (!st) mkdirSync(dotc, { mode: 0o700 });
      let fd; try { fd = openSync(f, 'wx', 0o600); } catch (e) { die(e.code === 'EEXIST' ? `${f} already exists: refusing to overwrite it (this folder must be NEW for the test)` : `cannot create ${f}: ${e.code || e.message}`); }
      try { writeSync(fd, `${block}\n`); } finally { closeSync(fd); }
      out(`# written: ${f}`);
    }
    return 0;
  }
  if (cmd === 'status') {
    const w = readWake(project); const sd = w?.codexDesktop?.stateDir; if (!sd) die('no codexDesktop.stateDir in a2a-wake.json');
    const st = desktopStatus(sd); const list = (a, extra = () => '') => a.map((u) => `${u.id}:${u.ageS}s${extra(u)}`).join(', ');
    if (o.json) { out(JSON.stringify(st)); return 0; }
    out(`codex-desktop: claimed ${st.claimed} · unclaimed ${st.unclaimed.length} (held ${st.held.length}) · submitting ${st.submitting.length} · ambiguous ${st.ambiguous.length} · released ${st.released} · corrupt ${st.corrupt}${st.error ? ` · error ${st.error}` : ''}`);
    if (st.unclaimed.length) out(`  unclaimed: ${list(st.unclaimed, (u) => (u.held ? ':read-waiting-for-parent' : ''))}`);
    if (st.submitting.length) out(`  submitting: ${list(st.submitting)}`);
    if (st.ambiguous.length) out(`  ambiguous: ${list(st.ambiguous)}`);
    for (const h of st.held) out(`  HELD (window ended, no claim) ${h.id} for ${h.heldS}s: ${h.evidence}`);
    return 0;
  }
  if (cmd === 'release' || cmd === 'clear-ambiguous') {
    if (!o.yes) die(`${cmd} changes the delivery state: check the Desktop thread first, then re-run with --yes`);
    const w = readWake(project); if (!w?.codexDesktop) die('no codexDesktop block in a2a-wake.json');
    const rid = resolveDeliveryId(w.codexDesktop.stateDir, o.id); if (rid.error) die(rid.error);
    const h = new CodexDesktopAdapter(w.codexDesktop, {}); const id = { identity: selfHexOf(project), delivery_ref: rid.id };
    const r = cmd === 'release' ? h.clearAccepted(id) : h.clearAmbiguous(id); out(JSON.stringify({ id: rid.id, ...r })); return r.cleared ? 0 : 1;
  }
  process.stderr.write('usage: a2a-desktop-harness.mjs probe|user-mcp-check|enable|mcp-config|arm-nonce|status|release|clear-ambiguous [--project DIR] ...\n'); return 64;
}

let isMain = false; try { isMain = !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(__filename); } catch { /* imported */ }
if (isMain) main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { process.stderr.write(`a2a-desktop-harness: ${String(e && e.message).slice(0, 200)}\n`); process.exit(5); });
