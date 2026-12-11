#!/usr/bin/env node
// a2a-proactive-cli.mjs — the OPERATOR's verbs for the proactive send policy (docs/a2a-proactive-send.md). Run through hooks/a2a-proactive.sh.
//
//   allow --peer <hex|npub|name> --thread <tid|prefix> [--caller-thread <uuid>] [--max-chars N --per-hour N --per-day N --min-interval-sec N --max-unanswered N]
//         [--expires 7d] --yes      write the policy (ONE peer, ONE thread); prints the config.toml block of the prompt-mode `_send` entry
//   show [--json]                   the policy, shortened, with the remaining budget
//   revoke --yes                    disable it (tombstone); queued intents are refused by the worker
//   status [--send-id X] [--json]   intents and their stages (never text)
//   reset-budget --yes              the rate counters count from now
// This is the ONLY writer of `.claude/agent/a2a-proactive.json`: the MCP server and the worker open it read-only. Exit: 0 ok / 2 refusal or usage / 4 policy file unusable.

import { resolve, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync, mkdirSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { readThreadConfig, readSelfHex, resolvePeer, makeRegistry, openStores } from './a2a-thread-runtime.mjs';
import { BridgeStore } from './a2a-bridge-lib.mjs';
import { ownerGate } from './a2a-codex-delivery.mjs';
import { bindingOf } from './a2a-binding.mjs';
import { fsyncDir, writeFileDurable } from './a2a-inbox.mjs';
import { renameRetry } from './a2a-platform.mjs';
import { parseDuration } from './a2a-share-lib.mjs';
import { mcpSendBlock } from './a2a-desktop-cli.mjs';
import { exitFlush } from './exit-flush.mjs';
import { policyFileOf, readPolicyFile, policyProblems, policyStatus, listIntents, deliveryStage, DEFAULT_LIMITS, BOUNDS, DEFAULT_EXPIRY_MS, MAX_EXPIRY_MS } from './a2a-proactive.mjs';

class Refusal extends Error { constructor(m, code = 2) { super(m); this.code = code; } }
const BOOL = new Set(['yes', 'json']);
const LIMIT_FLAGS = { 'max-chars': 'maxChars', 'per-hour': 'perHour', 'per-day': 'perDay', 'min-interval-sec': 'minIntervalSec', 'max-unanswered': 'maxUnanswered' };
function parse(argv) { const o = { _: [] }; for (let i = 0; i < argv.length; i++) { const a = argv[i]; if (!a.startsWith('--')) { o._.push(a); continue; } const k = a.slice(2); if (BOOL.has(k)) o[k] = true; else { if (argv[i + 1] === undefined) throw new Refusal(`--${k} needs a value`); o[k] = argv[++i]; } } return o; }
const short = (h) => (h ? `${h.slice(0, 8)}...` : 'none');

function writePolicy(project, policy) {   // atomic, 0600; the one writer
  const problems = policyProblems(policy); if (problems.length) throw new Refusal(`refusing to write an invalid policy: ${problems.join(', ')}`);
  const f = policyFileOf(project); const tmp = `${f}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  mkdirSync(join(project, '.claude', 'agent'), { recursive: true, mode: 0o700 });
  writeFileDurable(tmp, `${JSON.stringify(policy, null, 2)}\n`, 0o600);
  try { renameRetry(tmp, f); } catch (e) { try { unlinkSync(tmp); } catch {} throw e; }
  fsyncDir(join(project, '.claude', 'agent'));
}
const readWake = (project) => { try { return JSON.parse(readFileSync(join(project, '.claude', 'agent', 'a2a-wake.json'), 'utf-8')); } catch { return null; } };

// which Codex thread is bound to this identity, and through which harness? -> { harness, threadId } | null
function boundCaller(project, self) {
  const w = readWake(project);
  if (w && w.harness === 'codex-desktop') { const t = w.codexDesktop?.bindings?.[self]; return typeof t === 'string' && t ? { harness: 'codex-desktop', threadId: t.toLowerCase() } : null; }
  const e = new BridgeStore(undefined, { create: false }).entryFor(self);
  return e && e.harness === 'codex' && e.project === project && typeof e.threadId === 'string' ? { harness: 'codex', threadId: e.threadId.toLowerCase() } : null;
}

function allow(project, o, now) {
  if (!o.yes) throw new Refusal('allow changes what the model may send: re-run with --yes after checking the peer and the thread');
  if (!readThreadConfig(project).enabled) throw new Refusal('threads are disabled ("thread": {"enabled": true} in a2a-wake.json): the proactive send is a thread message');
  if (!o.peer || !o.thread) throw new Refusal('--peer and --thread are required');
  let self; try { self = readSelfHex(project); } catch (e) { throw new Refusal(e.message); }
  const hooksDir = join(project, '.claude', 'hooks'); const peer = resolvePeer(project, hooksDir, o.peer);
  if (!peer) throw new Refusal(`cannot resolve "${o.peer}" (hex, npub or authorized-agents registry name)`);
  if (peer === self) throw new Refusal('the peer is this identity');
  const st = makeRegistry({ project, hooksDir, staleOnError: false, ttlMs: 0 }).status(peer);
  if (!st.authorized || !st.caps.includes('chat')) throw new Refusal('the peer is not an authorized agent with the "chat" capability (/authorize-agent first)');
  const { store } = openStores(project); const prefix = String(o.thread).toLowerCase();
  if (!/^[0-9a-f]{4,64}$/.test(prefix)) throw new Refusal('--thread needs a thread id (hex, unique prefix allowed)');
  const hits = store.listThreads().filter((t) => t.startsWith(prefix));
  if (hits.length !== 1) throw new Refusal(hits.length ? `thread prefix ${prefix} is ambiguous` : `no such thread locally: ${prefix}`);
  const tid = hits[0]; const meta = store.getThread(tid); const parts = meta && Array.isArray(meta.participants) ? [...meta.participants].sort() : [];
  if (parts.length !== 2 || !parts.includes(self) || !parts.includes(peer)) throw new Refusal('the thread must have exactly two participants: this identity and the peer (no group or cc thread)');
  const caller = boundCaller(project, self); if (!caller) throw new Refusal('no Codex thread is bound to this identity (Desktop: a2a-desktop-cli.mjs enable; Codex session: a2a-bridge.sh register --harness codex)');
  if (o['caller-thread'] !== undefined && String(o['caller-thread']).toLowerCase() !== caller.threadId) throw new Refusal('--caller-thread is not the thread bound to this identity');
  const b = bindingOf(project);
  if (b && (b.corrupt || b.state !== 'active')) throw new Refusal('the identity profile binding is not active');
  if (!ownerGate(project, caller.threadId).ok) throw new Refusal('the caller thread is not the native owner of the active identity binding');
  const limits = { ...DEFAULT_LIMITS };
  for (const [flag, key] of Object.entries(LIMIT_FLAGS)) if (o[flag] !== undefined) { const v = Number(o[flag]); if (!Number.isInteger(v) || v < BOUNDS[key][0] || v > BOUNDS[key][1]) throw new Refusal(`--${flag} must be an integer in ${BOUNDS[key][0]}..${BOUNDS[key][1]}`); limits[key] = v; }
  let ttl = DEFAULT_EXPIRY_MS; if (o.expires !== undefined) { try { ttl = parseDuration(o.expires); } catch (e) { throw new Refusal(e.message); } }
  if (ttl <= 0 || ttl > MAX_EXPIRY_MS) throw new Refusal('--expires must be greater than 0 and at most 30d');
  const policy = { v: 1, policyId: randomBytes(8).toString('hex'), enabled: true, self, bindingId: b ? b.id : null, peer, tid, caller, limits,
    expiresAt: new Date(now + ttl).toISOString(), createdAt: new Date(now).toISOString(), createdBy: `uid:${typeof process.getuid === 'function' ? process.getuid() : 'win'}:${userInfo().username}` };
  writePolicy(project, policy);
  const w = readWake(project); const out = [`proactive send ALLOWED: peer ${short(peer)}, thread ${short(tid)}, caller thread ${caller.threadId.slice(0, 8)} (${caller.harness}), expires ${policy.expiresAt}`,
    `  limits: ${Object.entries(limits).map(([k, v]) => `${k}=${v}`).join(' ')}`];
  if (caller.harness === 'codex-desktop' && w?.codexDesktop?.stateDir) {
    out.push('add this PROMPT-MODE entry beside the answer entry (runbook step 3d: `a2a-desktop-cli.mjs mcp-config --send-only --write` appends it), start a NEW thread, and prove that every call shows an approval prompt:', mcpSendBlock({ name: w.codexDesktop.mcpServerName || 'a2a', project, stateDir: w.codexDesktop.stateDir }));
  } else out.push(`add a second MCP server entry running: node <clone>/lib/a2a-mcp.mjs --project ${project} --surface send, with default_tools_approval_mode = "prompt" (every call must prompt)`);
  return out;
}

function budgetOf(project, p, now) {
  const mine = listIntents(project).filter((i) => i.policyId === p.policyId && i.state !== 'refused'); const reset = Date.parse(p.budgetResetAt || 0) || 0;
  const n = (ms) => mine.filter((i) => Date.parse(i.at) > Math.max(now - ms, reset)).length;
  return { hour: Math.max(0, p.limits.perHour - n(3600000)), day: Math.max(0, p.limits.perDay - n(86400000)) };
}
function show(project, o, now) {
  const r = readPolicyFile(project);
  if (r.kind === 'missing') return o.json ? [JSON.stringify({ policy: null })] : ['no proactive send policy: a2a_send is off'];
  if (r.kind === 'corrupt') throw new Refusal(`the policy file is unusable (${r.problems.join(', ')}): a2a_send is refused; re-run allow or revoke --yes`, 4);
  const p = r.policy; const view = { status: policyStatus(p, now), peer: short(p.peer), thread: short(p.tid), callerThread: p.caller.threadId.slice(0, 8), harness: p.caller.harness, bindingId: p.bindingId, limits: p.limits, left: budgetOf(project, p, now), expiresAt: p.expiresAt, createdAt: p.createdAt, createdBy: p.createdBy, ...(p.revokedAt ? { revokedAt: p.revokedAt } : {}), ...(p.budgetResetAt ? { budgetResetAt: p.budgetResetAt } : {}) };
  return o.json ? [JSON.stringify(view)] : [`proactive send: ${view.status}`, ...Object.entries(view).filter(([k]) => k !== 'status').map(([k, v]) => `  ${k}: ${typeof v === 'object' && v ? JSON.stringify(v) : v}`)];
}
function revoke(project, o, now) {
  if (!o.yes) throw new Refusal('re-run with --yes');
  const r = readPolicyFile(project);
  if (r.kind === 'missing') return ['no proactive send policy: nothing to revoke'];
  if (r.kind === 'corrupt') { const f = policyFileOf(project); renameSync(f, `${f}.corrupt-${now}`); fsyncDir(join(project, '.claude', 'agent')); return [`the unusable policy file was moved aside (${f}.corrupt-${now}): a2a_send stays refused`]; }
  writePolicy(project, { ...r.policy, enabled: false, revokedAt: new Date(now).toISOString() });
  return ['proactive send REVOKED: a2a_send is refused from the next call; queued intents are refused by the worker. Also remove the _send MCP block and any approval Desktop recorded (runbook step 8)'];
}
function resetBudget(project, o, now) {
  if (!o.yes) throw new Refusal('re-run with --yes');
  const r = readPolicyFile(project); if (r.kind !== 'ok') throw new Refusal('there is no usable policy', r.kind === 'corrupt' ? 4 : 2);
  writePolicy(project, { ...r.policy, budgetResetAt: new Date(now).toISOString() }); return ['budget counters now count from this moment'];
}
function status(project, o) {
  const all = listIntents(project).filter((i) => !o['send-id'] || i.sendId.startsWith(String(o['send-id']))); const rows = all.map((i) => ({ sendId: i.sendId, at: i.at, textChars: String(i.text || '').length, mid: i.mid || null, ...deliveryStage(project, i) }));
  return o.json ? [JSON.stringify(rows)] : rows.length ? rows.map((r) => `${r.sendId.slice(0, 12)}  ${r.at}  ${r.stage}${r.reason ? `(${r.reason})` : ''}  ${r.textChars} chars${r.mid ? `  mid ${r.mid.slice(0, 8)}` : ''}`) : ['no proactive sends'];
}

export function runCli(argv, { now = Date.now() } = {}) {
  let o; try { o = parse(argv.slice(1)); } catch (e) { return { code: 2, err: e.message }; }
  const project = resolve(o.project || process.env.CLAUDE_PROJECT_DIR || process.cwd()); const verb = argv[0];
  const verbs = { allow, show, revoke, status, 'reset-budget': resetBudget };
  if (!Object.hasOwn(verbs, verb)) return { code: 2, err: 'usage: a2a-proactive.sh allow|show|revoke|status|reset-budget' };
  try { return { code: 0, out: verbs[verb](project, o, now) }; } catch (e) { if (e instanceof Refusal) return { code: e.code, err: e.message }; throw e; }
}
const isMain = (() => { try { return realpathSync(process.argv[1] || '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  const r = runCli(process.argv.slice(2));
  if (r.out) console.log(r.out.join('\n')); if (r.err) console.error(`a2a-proactive: ${r.err}`);
  await exitFlush(r.code);
}
