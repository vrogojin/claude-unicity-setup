// a2a-codex-rpc.test.mjs — transport of the interactive Codex wake (lib/a2a-codex-rpc.mjs, lib/a2a-ws.mjs): method allow-list, explicit call outcomes,
// version pin, control-socket trust check, read-only probes, WebSocket conformance. Hermetic (fake App Server on a unix socket).
//
//   node test/a2a-codex-rpc.test.mjs
import { mkdirSync, writeFileSync, rmSync, mkdtempSync, symlinkSync, chmodSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import net from 'node:net';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { CodexRpc, ALLOWED_METHODS, OUTCOMES, versionGate, versionOf, checkSocket, threadState, listQueued, findStarted, probeThread, withRpc } from '../lib/a2a-codex-rpc.mjs';
import { wsConnect, MAX_MESSAGE } from '../lib/a2a-ws.mjs';
import { startFakeAppServer, shortSocketDir } from './lib/fake-app-server.mjs';

// The socket trust check refuses a group/other-writable, non-sticky ancestor directory: run this with a TMPDIR whose ancestors are not (the parallel runner
// creates its per-suite directories 0700; the system default /tmp is sticky).
const TMP = shortSocketDir('a2acr-');   // short path: see shortSocketDir
let failed = 0; let passed = 0; let n = 0;
async function t(name, fn) { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; try { await fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 6).join('\n        ')}`); } }
const sock = () => join(TMP, `s${++n}.sock`); const T = 'thread-0001';
const up = (o = {}) => { const socket = sock(); return startFakeAppServer({ socket, threads: { [T]: {}, 'thread-eph': { ephemeral: true } }, ...o }); };
console.log('a2a-codex-rpc');

await t('I1 allow-list: turn/start|steer|interrupt and thread/start|resume|fork never reach the socket (outcome not_sent, FORBIDDEN_METHOD); exactly six methods are sendable', async () => {
  const srv = await up(); const c = await CodexRpc.connect(srv.socket);
  try {
    assert.deepEqual([...ALLOWED_METHODS].sort(), ['initialize', 'thread/loaded/list', 'thread/queue/add', 'thread/queue/delete', 'thread/queue/list', 'thread/read']);
    for (const m of ['turn/start', 'turn/steer', 'turn/interrupt', 'thread/start', 'thread/resume', 'thread/fork', 'item/commandExecution/respond']) {
      const r = await c.call(m, { threadId: T, model: 'x', approvalPolicy: 'never' }); assert.equal(r.outcome, 'not_sent'); assert.equal(r.code, 'FORBIDDEN_METHOD');
      await assert.rejects(c.request(m, {}), (e) => e.code === 'FORBIDDEN_METHOD' && e.outcome === 'not_sent');
    }
    await c.request('thread/queue/list', { threadId: T }); assert.deepEqual(srv.calls.filter((x) => !x.notification).map((x) => x.method), ['initialize', 'thread/queue/list']); assert.equal(srv.forbidden.length, 0);
  } finally { c.close(); await srv.stop(); }
});
await t('explicit outcomes: accepted (result), rejected (JSON-RPC error), unknown (written, then the connection drops or the answer never comes), not_sent (connection already closed); call() never rejects', async () => {
  const srv = await up(); srv.autoStart = false; let c = await CodexRpc.connect(srv.socket);
  try {
    assert.deepEqual([...OUTCOMES], ['not_sent', 'rejected', 'accepted', 'unknown']);
    const add = { threadId: T, clientUserMessageId: 'c1', input: [{ type: 'text', text: 'p' }] };
    let r = await c.call('thread/queue/add', add); assert.equal(r.outcome, 'accepted'); assert.equal(typeof r.result.queuedSubmission.id, 'string');
    srv.addMode = 'reject'; r = await c.call('thread/queue/add', add); assert.equal(r.outcome, 'rejected'); assert.match(r.error, /refused/);
    srv.addMode = 'drop_after'; r = await c.call('thread/queue/add', add); assert.equal(r.outcome, 'unknown'); assert.equal(srv.adds.length, 2, 'it WAS accepted: unknown is not "not sent"');
    r = await c.call('thread/queue/add', add); assert.equal(r.outcome, 'not_sent'); assert.equal(srv.adds.length, 2);
    srv.addMode = null; c = await CodexRpc.connect(srv.socket); srv.gate['thread/queue/list'] = () => new Promise(() => {});
    r = await c.call('thread/queue/list', { threadId: T }, 60); assert.equal(r.outcome, 'unknown'); assert.match(r.error, /^timeout/);
  } finally { c.close(); await srv.stop(); }
});
await t('server requests (approvals) are counted and never answered', async () => {
  const srv = await up(); const c = await CodexRpc.connect(srv.socket);
  try { srv.approval(T); await c.request('thread/queue/list', { threadId: T }); await new Promise((r) => setTimeout(r, 30)); assert.equal(c.unanswered, 1); assert.equal(srv.clientAnswers.length, 0); }
  finally { c.close(); await srv.stop(); }
});
await t('version pin: only the exact pinned version passes; strict:false relaxes a KNOWN mismatch only; an unknown version or a malformed pin never passes; no queue call is made on a refused daemon', async () => {
  assert.equal(versionGate('0.163.0').ok, true); assert.match(versionGate('0.173.0').reason, /not_pinned/); assert.match(versionGate('').reason, /version_unknown/); assert.match(versionGate('0.163.0', 'latest').reason, /pinned_version_invalid/);
  assert.equal(versionOf('codex/0.163.0 (Linux)'), '0.163.0'); assert.equal(versionOf('nothing'), '');
  const srv = await up({ version: '0.173.0' });
  try {
    await assert.rejects(CodexRpc.connect(srv.socket), (e) => e.code === 'VERSION');
    const c = await CodexRpc.connect(srv.socket, { strict: false }); assert.equal(c.version, '0.173.0'); c.close();
    await assert.rejects(CodexRpc.connect(srv.socket, { strict: false, pinned: 'bogus' }), (e) => e.code === 'VERSION');
    srv.version = 'x'; await assert.rejects(CodexRpc.connect(srv.socket, { strict: false }), (e) => e.code === 'VERSION');
    const p = await probeThread({ socket: srv.socket, threadId: T }); assert.equal(p.ok, false); assert.match(p.reason, /codex_version_unknown/);
    assert.equal(srv.calls.filter((x) => String(x.method).startsWith('thread/queue')).length, 0);
  } finally { await srv.stop(); }
});
await t('socket trust: relative, missing and non-socket paths, a dangling or over-long symlink chain, a group-writable target directory and a foreign owner are refused before any connect; the Codex 0.163.0 symlink layout is accepted', async () => {
  const srv = await up(); const priv = join(TMP, 'priv'); mkdirSync(priv, { mode: 0o700 });
  try {
    {   // sun_path guard: boundary (macOS 103 bytes, elsewhere 107), bytes not characters, and the resolved target of a symlink (the Codex 0.163.0 layout) is what is measured
      const MAX = process.platform === 'darwin' ? 103 : 107; const sock = (n, ch = 'd') => `/${ch.repeat(Math.ceil((n - '/c.sock'.length - 1) / Buffer.byteLength(ch)))}/c.sock`;
      const mk = (links = {}) => ({ uid: () => 1, readlink: (q) => links[q], realpath: (q) => { let c = q; while (links[c]) c = links[c]; return c; },
        lstat: (q) => ({ uid: 1, mode: 0o40700, isSymbolicLink: () => q in links, isSocket: () => q.endsWith('.sock') && !(q in links) }) });
      const fit = '/' + 'd'.repeat(MAX - '/c.sock'.length - 1) + '/c.sock', over = fit.replace('/c.sock', 'd/c.sock');
      assert.equal(Buffer.byteLength(fit), MAX); assert.equal(checkSocket(fit, mk()).ok, true); assert.match(checkSocket(over, mk()).reason, /^socket_path_too_long:/);
      const mb = '/' + 'é'.repeat(Math.floor(MAX / 2)) + '/c.sock'; assert.ok(mb.length <= MAX && Buffer.byteLength(mb) > MAX); assert.match(checkSocket(mb, mk()).reason, /^socket_path_too_long:/);
      assert.equal(checkSocket('/s/ctl.sock', mk({ '/s/ctl.sock': fit })).ok, true);   // a short link to a socket that fits: fine
      assert.match(checkSocket('/s/ctl.sock', mk({ '/s/ctl.sock': over })).reason, /^socket_path_too_long:/);   // connect() dials the RESOLVED path
      const longLink = sock(MAX + 20); assert.equal(checkSocket(longLink, mk({ [longLink]: '/s/real.sock' })).ok, true);   // a long link to a short target dials the short one
    }
    assert.equal(checkSocket('rel/path').reason, 'socket_path_not_absolute'); assert.equal(checkSocket(join(TMP, 'nope.sock')).reason, 'ENOENT');
    const file = join(TMP, 'plain'); writeFileSync(file, ''); assert.equal(checkSocket(file).reason, 'not_a_socket');
    await assert.rejects(CodexRpc.connect(file), (e) => e.code === 'DAEMON_DOWN');
    const real = await startFakeAppServer({ socket: join(priv, 'real.sock'), threads: { [T]: {} } });
    const link = join(TMP, 'ctl.sock'); symlinkSync(join(priv, 'real.sock'), link); const ok = checkSocket(link); assert.equal(ok.ok, true, ok.reason); assert.equal(ok.path, realpathSync(join(priv, 'real.sock')), 'the RESOLVED path is what gets dialled (the temp dir itself may sit behind a symlink, as on macOS)');
    const c = await CodexRpc.connect(link); assert.equal((await threadState(c, T)).loaded, true); c.close();
    chmodSync(priv, 0o770); assert.equal(checkSocket(link).reason, 'socket_dir_unsafe'); chmodSync(priv, 0o700);
    const dang = join(TMP, 'dang.sock'); symlinkSync(join(TMP, 'gone'), dang); assert.equal(checkSocket(dang).ok, false);
    const toFile = join(TMP, 'tofile.sock'); symlinkSync(file, toFile); assert.equal(checkSocket(toFile).reason, 'not_a_socket');
    let prev = link; for (let i = 0; i < 9; i++) { const l = join(TMP, `chain${i}`); symlinkSync(prev, l); prev = l; } assert.equal(checkSocket(prev).reason, 'socket_symlink_chain_too_long');
    assert.equal(checkSocket(srv.socket, { uid: () => 424242 }).reason, 'socket_not_owned_by_this_user'); assert.equal(checkSocket(link, { uid: () => 424242 }).reason, 'socket_symlink_not_owned_by_this_user');
    await real.stop();
  } finally { await srv.stop(); }
});
await t('probes are read-only and never read a failure as absence: paginated loaded list, ephemeral / not-loaded threads, queue and history evidence, a failing read throws', async () => {
  const srv = await up({ loadedPageSize: 1 }); srv.autoStart = false;
  try {
    await withRpc(srv.socket, {}, async (c) => {
      assert.equal((await threadState(c, 'thread-eph')).ephemeral, true, 'found on the second page'); assert.deepEqual(await threadState(c, 'unknown'), { loaded: false, status: 'notLoaded' });
      assert.deepEqual(await listQueued(c, T, 'cx'), []); await c.call('thread/queue/add', { threadId: T, clientUserMessageId: 'cx', input: [] });
      await c.call('thread/queue/add', { threadId: T, clientUserMessageId: 'cx', input: [] }); assert.equal((await listQueued(c, T, 'cx')).length, 2, 'every copy is listed (no dedupe)'); srv.threads.get(T).queue.pop(); assert.equal(await findStarted(c, T, 'cx'), null);
      srv.historyVisible = false; const turn = srv.startNow(T); assert.equal(await findStarted(c, T, 'cx'), null, 'history can lag the dequeue'); srv.reveal(); assert.equal((await findStarted(c, T, 'cx')).turnId, turn.id);
      srv.listError = 'boom'; await assert.rejects(listQueued(c, T, 'cx'), /boom/); srv.readError = 'boom'; await assert.rejects(findStarted(c, T, 'cx'), /boom/); await assert.rejects(threadState(c, T), /boom/);
    });
    srv.readError = null; assert.equal((await probeThread({ socket: srv.socket, threadId: 'thread-eph' })).reason, 'thread_is_ephemeral'); assert.equal((await probeThread({ socket: srv.socket, threadId: 'zz' })).reason, 'session_not_loaded');
    assert.match((await probeThread({ socket: join(TMP, 'down.sock'), threadId: T })).reason, /codex_daemon_unreachable/);
    assert.ok(srv.calls.every((x) => x.notification || ALLOWED_METHODS.has(x.method)));
  } finally { await srv.stop(); }
});
// a raw WebSocket server that completes the handshake and then sends the given bytes
async function rawServer(bytes, { upgrade = true } = {}) {
  const path = sock(); const srv = net.createServer((s) => { let buf = ''; s.on('error', () => {}); s.on('data', (d) => { buf += d.toString('latin1'); const m = /sec-websocket-key:\s*(.+)\r\n/i.exec(buf); if (!m || !buf.includes('\r\n\r\n')) return;
    const acc = createHash('sha1').update(m[1].trim() + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    s.write(`HTTP/1.1 101 Switching Protocols\r\n${upgrade ? 'Upgrade: websocket\r\n' : ''}Connection: Upgrade\r\nSec-WebSocket-Accept: ${acc}\r\n\r\n`); if (bytes) s.write(bytes); buf = ''; }); });
  await new Promise((r) => srv.listen(path, r)); return { path, stop: () => new Promise((r) => srv.close(r)) };
}
await t('ws client: a masked server frame, RSV bits, an oversized control frame, an orphan continuation, an unknown opcode and a frame above the message cap each fail the connection; a handshake without Upgrade is refused', async () => {
  const cases = { masked: Buffer.from([0x81, 0x81, 1, 2, 3, 4, 0x41]), rsv: Buffer.from([0xc1, 0x01, 0x41]), control: Buffer.concat([Buffer.from([0x89, 126, 0, 126]), Buffer.alloc(126)]), orphan: Buffer.from([0x80, 0x01, 0x41]), opcode: Buffer.from([0x83, 0x01, 0x41]),
    huge: (() => { const b = Buffer.alloc(10); b[0] = 0x81; b[1] = 127; b.writeBigUInt64BE(BigInt(MAX_MESSAGE) + 1n, 2); return b; })() };
  for (const [name, bytes] of Object.entries(cases)) {
    const rs = await rawServer(bytes); const ws = await wsConnect(rs.path); let got = null; ws.onmessage = (m) => { got = m; };
    const why = await new Promise((res) => { ws.onclose = res; setTimeout(() => res('still_open'), 1500); });
    assert.notEqual(why, 'still_open', name); assert.match(String(why), /protocol_error|frame_too_large/, name); assert.equal(got, null, name); await rs.stop();
  }
  const bad = await rawServer(null, { upgrade: false }); await assert.rejects(wsConnect(bad.path), /ws_bad_upgrade_headers/); await bad.stop();
});

console.log(failed ? `\nFAILED (${passed} passed, ${failed} failed)` : `\nALL PASSED (${passed} passed, 0 failed)`);
process.exit(failed ? 1 : 0);
