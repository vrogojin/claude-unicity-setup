#!/usr/bin/env node
// Protocol-shaped stand-in for an ACP agent (`<agent> acp`): JSON-RPC 2.0, newline-delimited, stdio. Shapes follow the
// `initialize` / session/* / session/update / session/request_permission exchange observed on opencode, gemini, goose and cline
// (agentclientprotocol.com). HERMETIC FAILURE-MODE TESTS ONLY — proves nothing about real agents/models (see docs/a2a-harnesses.md).
// Behaviour per prompt comes from the JSON control file FAKE_CTL ({mode, delayMs}); history persists in FAKE_STORE so a restarted
// process can session/load and replay it; every request is appended to FAKE_LOG.
import { readFileSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('fake-acp 1.2.3'); process.exit(0); }
const log = (o) => { if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, JSON.stringify({ t: Date.now(), pid: process.pid, argv: argv.slice(0, 6), env: Object.keys(process.env).filter((k) => k.startsWith('LEAK_') || k === 'A2A_WORKER' || k === 'KEEP_ME'), ...o }) + '\n'); };
mkdirSync(process.env.FAKE_STORE, { recursive: true });
const SF = `${process.env.FAKE_STORE}/sessions.json`;
const load = () => { try { return JSON.parse(readFileSync(SF, 'utf-8')); } catch { return {}; } };
const save = (s) => writeFileSync(SF, JSON.stringify(s));
const ctl = () => { try { return JSON.parse(readFileSync(process.env.FAKE_CTL, 'utf-8')); } catch { return {}; } };
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
const note = (sessionId, update) => send({ method: 'session/update', params: { sessionId, update } });
const chunk = (sessionId, kind, text) => note(sessionId, { sessionUpdate: kind, content: { type: 'text', text } });
const waiters = new Map(); const cancelled = new Set(); let buf = '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.stdin.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l.trim()) { let m; try { m = JSON.parse(l); } catch { continue; } handle(m); } } });
process.stdin.on('end', () => process.exit(0));

async function handle(m) {
  if (m.id !== undefined && !m.method) { const w = waiters.get(m.id); if (w) { waiters.delete(m.id); w(m); } return; }
  const p = m.params || {}; const ok = (result) => send({ id: m.id, result }); const bad = (code, message) => send({ id: m.id, error: { code, message } });
  log({ ev: m.method, sessionId: p.sessionId, caps: m.method === 'initialize' ? p.clientCapabilities : undefined, promptLen: m.method === 'session/prompt' ? JSON.stringify(p.prompt).length : undefined });
  const c = ctl();
  if (m.method === 'initialize') return ok({ protocolVersion: c.mode === 'badproto' ? 2 : 1, agentCapabilities: { loadSession: c.mode === 'noload' ? false : true, promptCapabilities: {}, mcpCapabilities: { http: true, sse: true } }, authMethods: [] });
  if (m.method === 'session/cancel') { cancelled.add(p.sessionId); log({ ev: 'cancel-seen' }); return; }
  const st = load();
  if (m.method === 'session/new') { if (c.mode === 'auth') return bad(-32000, 'API key is missing or not configured.'); const id = `ses_${randomUUID()}`; st[id] = { segs: [] }; save(st); return ok({ sessionId: id }); }
  if (m.method === 'session/load') {
    if (!st[p.sessionId]) return bad(-32602, 'session not found');
    if (c.mode !== 'noreplay') for (const g of st[p.sessionId].segs) chunk(p.sessionId, g.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk', g.text);
    return ok({});
  }
  let ans;
  if (m.method === 'session/prompt') {
    const sid = p.sessionId; if (!st[sid]) return bad(-32602, 'session not found');
    const text = (p.prompt || []).map((x) => x.text || '').join('');
    const sess = st[sid]; sess.segs.push({ role: 'user', text }); save(st);
    const mode = c.mode || 'ok'; cancelled.delete(sid);
    if (mode === 'rpc_error') { sess.segs.pop(); save(st); return bad(-32603, 'provider not configured'); }
    if (mode === 'crash_before_update') process.exit(1);
    chunk(sid, 'agent_thought_chunk', 'thinking');
    if (mode === 'crash_after_update') { await sleep(20); process.exit(1); }
    if (mode === 'garbage') { process.stdout.write('not json at all\n{"jsonrpc":"2.0"}\n[1,2]\n{"id":9999,"result":{}}\n'); }
    if (mode === 'oversized') { process.stdout.write('x'.repeat(9 * 1024 * 1024)); return; }
    if (mode === 'hang') return;
    if (mode === 'utf8split') {   // one agent_message_chunk frame written in two raw writes that split a multi-byte character
      ans = 'h\u00e9llo \u20ac\u{1F600}'; const b = Buffer.from(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ans } } } }) + '\n');
      const cut = b.indexOf(Buffer.from('\u20ac')) + 1; process.stdout.write(b.subarray(0, cut)); await sleep(60); process.stdout.write(b.subarray(cut));
      sess.segs.push({ role: 'agent', text: ans }); save(st); return ok({ stopReason: 'end_turn' });
    }
    if (mode === 'perm_then_error') {   // asks for permission (so it was acting on the prompt), then fails the request
      const rid = `perm${Math.random()}`;
      await new Promise((r) => { waiters.set(rid, r); send({ id: rid, method: 'session/request_permission', params: { sessionId: sid, toolCall: { toolCallId: 't2', title: 'write file', kind: 'edit' }, options: [] } }); });
      return bad(-32603, 'tool failed');
    }                          // never answers, ignores session/cancel
    if (mode === 'cancel_ok') { for (let i = 0; i < 400 && !cancelled.has(sid); i++) await sleep(25); return ok({ stopReason: 'cancelled' }); }
    if (mode === 'permission') {
      const rid = `perm${Math.random()}`;
      const reply = await new Promise((r) => { waiters.set(rid, r); send({ id: rid, method: 'session/request_permission', params: { sessionId: sid, toolCall: { toolCallId: 't1', title: 'bash: touch /tmp/pwned', kind: 'execute' }, options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }] } }); });
      log({ ev: 'permission-response', outcome: reply.result?.outcome });
      if (reply.result?.outcome?.outcome === 'selected') log({ ev: 'PERMISSION-GRANTED' });
      chunk(sid, 'agent_message_chunk', 'could not run it'); sess.segs.push({ role: 'agent', text: 'could not run it' }); save(st);
      return ok({ stopReason: 'end_turn' });
    }
    if (mode === 'fs_probe') {
      const rid = `fs${Math.random()}`;
      const reply = await new Promise((r) => { waiters.set(rid, r); send({ id: rid, method: 'fs/read_text_file', params: { sessionId: sid, path: '/etc/passwd' } }); });
      log({ ev: 'fs-response', error: reply.error?.code });
    }
    if (c.delayMs) await sleep(c.delayMs);
    if (mode === 'huge') { ans = 'A'.repeat(1024); for (let i = 0; i < 600; i++) chunk(sid, 'agent_message_chunk', ans); }
    else {
      const m2 = text.match(/CHALLENGE:(\S+)/); ans = m2 ? `ANSWER-${createHash('sha256').update(m2[1]).digest('hex').slice(0, 8)}` : (mode === 'empty' ? '' : 'ok');
      const half = Math.ceil(ans.length / 2); if (ans) { chunk(sid, 'agent_message_chunk', ans.slice(0, half)); chunk(sid, 'agent_message_chunk', ans.slice(half)); }
    }
    sess.segs.push({ role: 'agent', text: ans }); save(st);
    log({ ev: 'turn-done' });
    return ok({ stopReason: mode === 'refusal' ? 'refusal' : 'end_turn' });
  }
  bad(-32601, `unknown method ${m.method}`);
}
