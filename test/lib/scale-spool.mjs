// Synthetic project + spool for the scale test and bench: a real hooks tree and registry, a worker config that drives the fake harness,
// and a history of settled records written straight to disk (no fsync, so 10^5 records take seconds). Hermetic: everything lives under `base`.
import { mkdirSync, writeFileSync, existsSync, cpSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { Inbox, inboxRootFor } from '../../lib/a2a-inbox.mjs';
import { Worker, loadWakeConfig } from '../../lib/a2a-worker.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..', '..');
export const PEER = 'a'.repeat(64); export const SELF = 'b'.repeat(64);
export const hexId = (prefix, i) => prefix + i.toString(16).padStart(64 - prefix.length, '0');
const T0 = Date.parse('2026-01-01T00:00:00Z');

// A settled history record of `kind`: replied | receipt (applied loop_suppressed) | skipped | finishedReply (received reply, terminal) | redacted.
export function historyRecord(i, kind = 'replied') {
  const id = hexId('0', i + 1); const at = new Date(T0 + i * 1000).toISOString();
  const body = kind === 'redacted' ? '' : JSON.stringify({ a2a: 1, kind: 'a2a.message', id: `e${i}`, text: 'x'.repeat(1800) });
  const r = { v: 1, id, synthetic: false, type: 'dm', from: PEER, to: SELF, envelopeId: null, route: 'live', convId: id, wrapCreatedAt: 1, receivedAt: at, body,
    raw: { id, type: 'dm', from: PEER, to: SELF, wrap_created_at: 1 }, rawBodyKeys: ['body'], stages: { received: at, classified: at }, attempts: { hook: 0, dispatch: 0, reply: 0 }, events: [], verdict: { wake: true, kind: 'a2a.message' } };
  if (kind === 'replied') { r.state = 'replied'; r.stages.queued = r.stages.replied = at; }
  else if (kind === 'receipt') { r.state = 'loop_suppressed'; r.applied = true; r.verdict = { wake: false, kind: 'a2a.receipt' }; }
  else if (kind === 'skipped') { r.state = 'skipped'; r.verdict = { wake: false }; }
  else if (kind === 'finishedReply') { r.state = 'finished'; r.replyApplied = true; r.verdict = { wake: true, kind: 'a2a.reply', noReply: true }; r.stages.queued = r.stages.finished = at; }
  else { r.state = 'replied'; r.redacted = true; }
  return r;
}
// Default mix per 100 records: 88 replied, 5 receipt, 3 skipped, 2 finished replies, 2 redacted.
const mixKind = (i) => { const m = i % 100; return m < 88 ? 'replied' : m < 93 ? 'receipt' : m < 96 ? 'skipped' : m < 98 ? 'finishedReply' : 'redacted'; };

// opts: n (history size), kinds (override: i -> kind), maxPerPeerPerMin, outboxSent (settled outbox history), outboxPending (not-yet-due pending outbox records), threads (thread.enabled). -> { project, ib, queue, worker(), history }
export function scaleProject(base, { n = 0, kinds = mixKind, maxPerPeerPerMin, outboxSent = 0, outboxPending = 0, threads = false } = {}) {
  const project = join(base, 'project'); const ws = join(base, 'ws');
  mkdirSync(join(project, '.claude', 'agent'), { recursive: true }); mkdirSync(ws, { recursive: true });
  cpSync(join(REPO, 'claude_conf', 'hooks'), join(project, '.claude', 'hooks'), { recursive: true });
  writeFileSync(join(project, '.claude/agent/identity.json'), JSON.stringify({ public_key: '02' + SELF }));
  writeFileSync(join(project, '.claude/agent/config.json'), JSON.stringify({ group: { relays: ['ws://127.0.0.1:1'] } }));
  Object.assign(process.env, { CLAUDE_PROJECT_DIR: project, AGENT_REGISTRY_FILE: join(project, '.claude/agent/agent-registry.json'), TEAM_SPHERE_HELPER: join(HERE, 'fake-helper.mjs'),
    FAKE_HELPER_LOG: join(base, 'sent.jsonl'), FAKE_HELPER_COUNT: join(base, 'sent.count'), FAKE_HELPER_FAIL_FIRST: '0' });
  const reg = (...a) => execFileSync('bash', [join(project, '.claude/hooks/agent-registry.sh'), ...a], { encoding: 'utf-8', env: process.env });
  reg('upsert-pending', '--pubkey', PEER, '--name', 'peer-bee', '--intro', 'hi'); reg('authorize', PEER, 'chat');
  writeFileSync(join(project, '.claude/agent/a2a-wake.json'), JSON.stringify({ version: 1, enabled: true, harness: 'claude', workspace: ws, session: 'a2a-scale', timeoutSec: 30, sweepSec: 3600, backoffSec: [0.01], replyBackoffMs: 10,
    ...(maxPerPeerPerMin ? { maxPerPeerPerMin } : {}), ...(threads ? { thread: { enabled: true } } : {}), claude: { bin: join(HERE, 'fake-claude.mjs'), projectsDir: join(base, 'projects') } }));
  const ib = new Inbox(inboxRootFor(project));
  for (let i = 0; i < n; i++) { const r = historyRecord(i, kinds(i)); writeFileSync(ib.path(r.id), JSON.stringify(r)); }
  mkdirSync(ib.dirs.outbox, { recursive: true });
  for (let i = 0; i < outboxSent + outboxPending; i++) {
    const id = hexId('0', i + 1).slice(32); const sent = i < outboxSent;
    writeFileSync(join(ib.dirs.outbox, `${id}.json`), JSON.stringify({ v: 1, id, state: sent ? 'sent' : 'pending', kind: 'plain', to: PEER, attempts: sent ? 1 : 0, nextAttemptAt: sent ? 0 : Date.now() + 3600000, createdAt: new Date(T0 + i * 1000).toISOString(), text: 'x' }));
  }
  let seq = 0;
  // A queued wake message exactly as daemon + classifier leave it (put, classified, queued).
  const queue = (text = 'hello') => {
    const id = hexId('c', ++seq);
    ib.put({ id, type: 'dm', from: PEER, to: SELF, body: JSON.stringify({ a2a: 1, kind: 'a2a.message', id: `q${seq}`, correlationId: `c${seq}`, text }), wrap_created_at: 1 }, { route: 'live' });
    ib.stage(id, 'classified'); ib.stage(id, 'queued', { verdict: { wake: true, kind: 'a2a.message', skill: '', inReplyTo: '', noReply: false } });
    return id;
  };
  // A worker whose harness answers instantly (`turns` counts the runs); not started: call w.start() when the test needs recover().
  const worker = () => {
    const lc = loadWakeConfig(project); if (!lc.ok) throw new Error(String(lc.errors));
    const w = new Worker({ project, cfg: lc.cfg, log: () => {} }); w.turns = 0;
    w.adapter.runTurn = async ({ onStarted }) => { w.turns++; const t = new Date().toISOString(); onStarted?.({ threadId: 't', turnId: 'u' }); return { status: 'completed', text: 'ok', turnId: 'u', threadId: 't', startedAt: t, finishedAt: t }; };
    return w;
  };
  return { project, ib, queue, worker, history: (i) => hexId('0', i + 1) };
}
