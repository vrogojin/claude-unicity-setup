// a2a-desktop-answer.test.mjs — HERMETIC tests for the worker-side Desktop answer consumer (lib/a2a-desktop-answer.mjs, docs/codex-desktop-experimental.md).
// A REAL Worker drives a REAL CodexDesktopAdapter (receipt mode, fake `codex` binary: no server) and the consumer; the "model" calls the REAL MCP handler with Codex-written turn metadata.
//   node test/a2a-desktop-answer.test.mjs
import { mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync, mkdtempSync, chmodSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';
import { Worker, loadWakeConfig } from '../lib/a2a-worker.mjs';
import { CodexDesktopAdapter, markerFor } from '../lib/a2a-adapters/codex-desktop.mjs';
import { DesktopAnswerConsumer } from '../lib/a2a-desktop-answer.mjs';
import { handle, loadDesktopPath } from '../lib/a2a-mcp.mjs';
await loadDesktopPath();   // the MCP server loads the Desktop claim path only when A2A_DESKTOP_STATE_DIR is set; in-process tests pass the dir explicitly
import { answerFileOf } from '../lib/a2a-bridge-lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'a2ada-'));
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
const hex = (n) => createHash('sha256').update(`desktop-answer-test|${n}`).digest('hex');
const PEER = 'a'.repeat(64); const SELF = 'b'.repeat(64); const ID = 'a1b2c3d4';
const T1 = '019a0000-0000-7000-8000-000000000001'; const T2 = '019a0000-0000-7000-8000-000000000002';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0; let passed = 0;
async function t(name, fn) { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; try { await fn(); passed++; console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n   ${String(e && e.stack || e).split('\n').slice(0, 6).join('\n   ')}`); } }
const waitFor = async (fn, ms = 15000) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout'); await sleep(30); } };

// fake `codex queue`: logs argv, accepts
const ARGV = join(TMP, 'argv.jsonl'); const FAKE = join(TMP, 'fakecodex.mjs');
writeFileSync(FAKE, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const a = process.argv.slice(2); if (a[0] === 'queue' && a[1] === '--help') { console.log('Usage: codex queue --thread <THREAD> --message <MESSAGE>'); process.exit(0); }   // the capability probe is not a queue call: not logged
appendFileSync(${JSON.stringify(ARGV)}, JSON.stringify(a) + '\\n');
if (a[0] === '--version') { console.log('codex-cli 0.163.0'); process.exit(0); }
if (a[0] === 'queue') console.log(JSON.stringify({ queuedSubmission: { id: 'sub' + Date.now() } }));
`); chmodSync(FAKE, 0o755);
const pointers = () => (existsSync(ARGV) ? readFileSync(ARGV, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []).filter((a) => a[0] === 'queue').map((q) => JSON.parse(/a2a_read (\{[^}]*\})/.exec(q[q.indexOf('--message') + 1])[1]));

let seq = 0;
function mkProject({ answerTimeoutSec = 20 } = {}) {
  writeFileSync(ARGV, '');   // the pointer log is per test
  const base = join(TMP, `p${++seq}`); const project = join(base, 'project'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true });
  cpSync(join(REPO, 'claude_conf', 'hooks'), join(project, '.claude', 'hooks'), { recursive: true });
  const selfHex = (seq.toString(16).padStart(2, '0') + SELF).slice(0, 64);
  writeFileSync(join(project, '.claude/agent/identity.json'), JSON.stringify({ public_key: '02' + selfHex }));
  writeFileSync(join(project, '.claude/agent/config.json'), JSON.stringify({ group: { relays: ['ws://127.0.0.1:1'] } }));
  const env = { CLAUDE_PROJECT_DIR: project, AGENT_REGISTRY_FILE: join(project, '.claude/agent/agent-registry.json'), TEAM_SPHERE_HELPER: join(HERE, 'lib/fake-helper.mjs'),
    FAKE_HELPER_LOG: join(base, 'sent.jsonl'), FAKE_HELPER_COUNT: join(base, 'sent.count'), FAKE_HELPER_FAIL_FIRST: '0' };
  Object.assign(process.env, env);
  const reg = (...a) => execFileSync('bash', [join(project, '.claude/hooks/agent-registry.sh'), ...a], { encoding: 'utf-8', env: process.env });
  reg('upsert-pending', '--pubkey', PEER, '--name', 'peer-bee', '--intro', 'hi'); reg('authorize', PEER, 'chat');
  const cfg = { version: 1, enabled: true, harness: 'claude', workspace: join(base, 'ws'), session: 'a2a-test', timeoutSec: 20, sweepSec: 3600, backoffSec: [0.01], replyBackoffMs: 10, maxDispatchAttempts: 2, maxReplyAttempts: 3 };
  mkdirSync(join(base, 'ws'), { recursive: true }); writeFileSync(join(project, '.claude/agent/a2a-wake.json'), JSON.stringify(cfg));
  const stateDir = join(base, 'desktop-state');
  return { base, project, selfHex, stateDir, answerTimeoutSec, ib: new Inbox(inboxRootFor(project)),
    answerFile: (id) => { const f = answerFileOf(project, id); mkdirSync(dirname(f), { recursive: true }); return f; },
    sent: () => (existsSync(env.FAKE_HELPER_LOG) ? readFileSync(env.FAKE_HELPER_LOG, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) };
}
function queue(P, n, text) {
  const id = hex(n + seq * 1000); const kind = 'a2a.message';
  P.ib.put({ id, type: 'dm', from: PEER, to: P.selfHex, body: JSON.stringify({ a2a: 1, kind, id: `env-${id.slice(-8)}`, correlationId: `conv-${n}`, receipts: true, text }), wrap_created_at: 1 }, { route: 'live' });
  P.ib.stage(id, 'classified'); P.ib.stage(id, 'queued', { verdict: { wake: true, kind, skill: '', inReplyTo: '', noReply: false } });
  return id;
}
// The worker's harness for this test = the real Desktop adapter (submit a pointer) + the real consumer (answer protocol), composed by hand so each answer rule is isolated
// (the registered harness lib/a2a-desktop-harness.mjs is driven end to end by test/a2a-desktop-passthrough.test.mjs).
const stamp = (P, id, o) => ({ text: 'x', repliedAt: new Date().toISOString(), via: 'reply', owner: T1, turn: 'turn-1', marker: markerFor(ID, id), harness: 'codex-desktop', ...o });
function harnessFor(P) {
  const desktop = new CodexDesktopAdapter({ transport: 'bundled-cli', observe: 'receipt', codexBin: FAKE, bindings: { [ID]: T1 }, stateDir: P.stateDir, acceptedVersions: ['0.163.0'], cliTimeoutMs: 10000 }, {});
  const consumer = new DesktopAnswerConsumer({ answerTimeoutSec: P.answerTimeoutSec, pollMs: 40 }, { project: P.project, stateDir: P.stateDir, threadId: T1, markerOf: (msgId) => markerFor(ID, msgId) });
  return Object.assign(consumer, {
    name: 'codex-desktop', ready: () => ({ ok: true }), provision: async (s) => ({ ...(s || {}), sessionId: 'desktop', created: true }),
    async runTurn({ msgId }) {
      const r = await desktop.submit({ identity: ID, delivery_ref: msgId, prompt_ref: 'p' });
      return r.accepted ? { status: 'pending', turnId: msgId, threadId: 'desktop', text: '', error: '', startedAt: new Date().toISOString(), session: { sessionId: 'desktop', created: true } } : { status: 'failed', turnId: msgId, text: '', error: r.error || 'refused', startedAt: null };
    },
  });
}
async function startWorker(P) { const lc = loadWakeConfig(P.project); assert.ok(lc.ok, `config: ${lc.errors}`); const w = new Worker({ project: P.project, cfg: lc.cfg, log: () => {} }); w.adapter.close?.(); w.adapter = harnessFor(P); await w.start(); return w; }
const settleAll = async (w, P, ms = 20000) => { const t0 = Date.now(); for (;;) { await w.drain(); await w.pump(); const open = P.ib.list((r) => ['queued', 'leased', 'dispatched', 'started', 'finished', 'reply_queued'].includes(r.state) && r.verdict?.wake); const pend = P.ib.outboxList((o) => ['pending', 'sending'].includes(o.state)); if (!open.length && !pend.length) return; if (Date.now() - t0 > ms) return; await sleep(50); } };
const meta = (thread, turn) => ({ 'x-codex-turn-metadata': { thread_id: thread, turn_id: turn } });
const mcp = (P, name, args, m) => handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, ...(m ? { _meta: m } : {}) } }, P.project, undefined, P.stateDir).result;
const desktopRead = (P, p, turn = 'turn-1', thread = T1) => mcp(P, 'a2a_read', p, meta(thread, turn));
const desktopReply = (P, p, text, turn = 'turn-1', thread = T1) => mcp(P, 'a2a_reply', { ...p, text }, meta(thread, turn));
const relayed = (P, s) => P.sent().filter((x) => JSON.stringify(x).includes(s)).length;
const pointerFor = async (P, w, id) => { await w.drain(); await w.pump(); return waitFor(() => (P.ib.get(id)?.state === 'dispatched' || P.ib.get(id)?.state === 'started') && pointers().at(-1)); };

console.log('codex-desktop answer consumer (real Worker + real adapter + real MCP handler)');

await t('a Desktop reply is relayed exactly once as the normal reply; a second reply is refused (first valid reply wins)', async () => {
  const P = mkProject(); const w = await startWorker(P); const id = queue(P, 1, 'CHALLENGE:one');
  try {
    const p = await pointerFor(P, w, id); assert.equal(desktopRead(P, p).isError, false);
    assert.equal(desktopReply(P, p, 'ANSWER-ONE').isError, false);
    const second = desktopReply(P, p, 'ANSWER-TWO'); assert.equal(second.isError, true);
    await settleAll(w, P); assert.equal(relayed(P, 'ANSWER-ONE'), 1); assert.equal(relayed(P, 'ANSWER-TWO'), 0);
    assert.equal(P.ib.get(id).state, 'replied'); assert.equal(pointers().length, 1, 'one pointer, never resent');
  } finally { w.stop(); }
});

await t('an answer file written before any claimed read is never relayed (hand-written)', async () => {
  const P = mkProject({ answerTimeoutSec: 2 }); const w = await startWorker(P); const id = queue(P, 2, 'CHALLENGE:forged');
  try {
    await pointerFor(P, w, id);
    writeFileSync(P.answerFile(id), JSON.stringify({ text: 'FORGED-ANSWER', repliedAt: new Date().toISOString(), via: 'reply', owner: T1 }));
    await settleAll(w, P, 8000); assert.equal(relayed(P, 'FORGED-ANSWER'), 0); assert.equal(P.ib.get(id).state, 'ambiguous');
  } finally { w.stop(); }
});

await t('an answer whose writer is not the Desktop thread that read the pointer is ignored', async () => {
  const P = mkProject({ answerTimeoutSec: 2 }); const w = await startWorker(P); const id = queue(P, 3, 'CHALLENGE:owner');
  try {
    const p = await pointerFor(P, w, id); assert.equal(desktopRead(P, p).isError, false);
    writeFileSync(P.answerFile(id), JSON.stringify(stamp(P, id, { text: 'OTHER-OWNER', owner: T2 })));
    await settleAll(w, P, 8000); assert.equal(relayed(P, 'OTHER-OWNER'), 0); assert.equal(P.ib.get(id).state, 'ambiguous');
  } finally { w.stop(); }
});

await t('an answer stamped for another delivery (marker) is ignored', async () => {
  const P = mkProject({ answerTimeoutSec: 2 }); const w = await startWorker(P); const id = queue(P, 4, 'CHALLENGE:stale');
  try {
    const p = await pointerFor(P, w, id); assert.equal(desktopRead(P, p).isError, false);
    writeFileSync(P.answerFile(id), JSON.stringify(stamp(P, id, { text: 'STALE-MARKER', marker: 'c'.repeat(24) })));
    await settleAll(w, P, 8000); assert.equal(relayed(P, 'STALE-MARKER'), 0); assert.equal(P.ib.get(id).state, 'ambiguous');
  } finally { w.stop(); }
});

await t('no answer in the window: create-once tombstone, message ambiguous (never re-run, never resent); a late reply is refused and relays nothing', async () => {
  const P = mkProject({ answerTimeoutSec: 1 }); const w = await startWorker(P); const id = queue(P, 5, 'CHALLENGE:timeout');
  try {
    const p = await pointerFor(P, w, id); await settleAll(w, P, 8000);
    assert.equal(P.ib.get(id).state, 'ambiguous'); assert.equal(JSON.parse(readFileSync(P.answerFile(id), 'utf-8')).tombstone, true);
    desktopRead(P, p);   // a late claim is refused (ambiguous message) or, if it happens, its answer must not count
    assert.equal(desktopReply(P, p, 'LATE-ANSWER').isError, true);
    await w.drain(); await w.pump(); assert.equal(relayed(P, 'LATE-ANSWER'), 0); assert.equal(pointers().length, 1, 'never resent');
  } finally { w.stop(); }
});

await t('crash between the answer read and the relay: the restarted worker relays the same answer once, and never again', async () => {
  const P = mkProject(); const w1 = await startWorker(P); const id = queue(P, 6, 'CHALLENGE:crash');
  const p = await pointerFor(P, w1, id); assert.equal(desktopRead(P, p).isError, false); assert.equal(desktopReply(P, p, 'CRASH-ANSWER').isError, false);
  // the old worker read the answer (and closed its delivery record) but died before settling: nothing was relayed
  const read = await w1.adapter.awaitAnswer({ msgId: id, timeoutMs: 5000 }); assert.equal(read.status, 'completed'); w1.stop();
  assert.equal(relayed(P, 'CRASH-ANSWER'), 0); assert.ok(['dispatched', 'started'].includes(P.ib.get(id).state));
  for (let i = 0; i < 2; i++) { const w2 = await startWorker(P); await settleAll(w2, P); w2.stop(); }   // restart twice: recovery re-reads the immutable answer, the inbox decides
  assert.equal(relayed(P, 'CRASH-ANSWER'), 1); assert.equal(P.ib.get(id).state, 'replied'); assert.equal(pointers().length, 1);
});

await t('crash while the session has not answered yet: restart keeps waiting (never re-sends the pointer) and relays the later reply once', async () => {
  const P = mkProject(); const w1 = await startWorker(P); const id = queue(P, 7, 'CHALLENGE:pending');
  const p = await pointerFor(P, w1, id); assert.equal(desktopRead(P, p).isError, false); w1.stop();
  const w2 = await startWorker(P);
  try {
    await w2.drain(); await w2.pump(); assert.equal(desktopReply(P, p, 'LATER-ANSWER').isError, false);
    await settleAll(w2, P); assert.equal(relayed(P, 'LATER-ANSWER'), 1); assert.equal(pointers().length, 1, 'pointer never resent after the restart');
  } finally { w2.stop(); }
});

await t('an answer is ignored when its turn disagrees with the claim receipt (turn mismatch)', async () => {
  const P = mkProject({ answerTimeoutSec: 2 }); const w = await startWorker(P); const id = queue(P, 8, 'CHALLENGE:receipt');
  try {
    const p = await pointerFor(P, w, id); assert.equal(desktopRead(P, p).isError, false);
    writeFileSync(P.answerFile(id), JSON.stringify(stamp(P, id, { text: 'NO-RECEIPT-MATCH', turn: 'turn-other' })));
    await settleAll(w, P, 8000); assert.equal(relayed(P, 'NO-RECEIPT-MATCH'), 0); assert.equal(P.ib.get(id).state, 'ambiguous');
  } finally { w.stop(); }
});

await t('reconcile never concludes "not started": no answer yet is pending, an answer is completed, a tombstone is closed', async () => {
  const P = mkProject(); const w = await startWorker(P); const id = queue(P, 9, 'CHALLENGE:reconcile');
  try {
    const c = w.adapter; assert.deepEqual(c.reconcile({ msgId: id }), { found: true, completed: false, pending: true });
    const p = await pointerFor(P, w, id); assert.equal(desktopRead(P, p).isError, false); assert.equal(desktopReply(P, p, 'RECON-ANSWER').isError, false);
    const r = c.reconcile({ msgId: id }); assert.equal(r.completed, true); assert.equal(r.text, 'RECON-ANSWER');
    const P2 = mkProject(); const id2 = queue(P2, 10, 'CHALLENGE:tomb'); writeFileSync(P2.answerFile(id2), JSON.stringify({ tombstone: true, closedAt: new Date().toISOString() }));
    assert.deepEqual(harnessFor(P2).reconcile({ msgId: id2 }), { found: true, completed: false });
  } finally { w.stop(); }
});

await t('identity PROFILE topology (binding.json, epoch 3, native_ref = the Desktop thread): read + reply is consumed and relayed exactly once (answer stamped with the epoch)', async () => {
  const P = mkProject();
  writeFileSync(join(P.project, '.claude/agent/binding.json'), JSON.stringify({ id: P.selfHex, state: 'active', epoch: 3, native_ref: T1, adapter: 'codex-desktop' }));
  const w = await startWorker(P); const id = queue(P, 11, 'CHALLENGE:profile');
  try {
    const p = await pointerFor(P, w, id); assert.equal(desktopRead(P, p).isError, false);
    assert.equal(desktopReply(P, p, 'PROFILE-ANSWER').isError, false);
    assert.equal(JSON.parse(readFileSync(P.answerFile(id), 'utf-8')).epoch, 3, 'the answer carries the binding epoch');
    await settleAll(w, P); assert.equal(relayed(P, 'PROFILE-ANSWER'), 1); assert.equal(P.ib.get(id).state, 'replied');
  } finally { w.stop(); }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
