#!/usr/bin/env node
// pilot.mjs — operator helper for the scoped A2A MCP pilot (README.md next to this file). Touches ONLY the paths given on the command line.
//
//   node pilot.mjs inject  --state S --peer P [--text T]                       write ONE synthetic inbound message into the disposable state root S
//   node pilot.mjs config  --project D --state S --ref R --peer P [--thread T] [--write]
//                                                                             print (or create-once at D/.codex/config.toml) the scoped MCP entry
//   node pilot.mjs probe   --state S --ref R --peer P [--in-place]             run the refusal checks with a plain stdio MCP client. Default: against a
//                                                                             throw-away COPY of S (the pilot's one reply stays unused); --in-place uses S
//   node pilot.mjs call    --state S --ref R --peer P --tool a2a_read|a2a_reply --arg-ref X [--text T]   one raw tool call, prints the result
//
// Never reads or writes ~/.codex, any identity, registry or relay. Exit 0 ok · 1 a check failed · 2 usage/refused.
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, cpSync, mkdtempSync, rmSync, realpathSync, openSync, writeSync, closeSync, fsyncSync, constants as FS } from 'node:fs';
import { join, isAbsolute, resolve, sep } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Inbox, inboxRootFor, npubToHex } from '../../../lib/a2a-inbox.mjs';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const MCP = join(REPO, 'lib', 'a2a-mcp.mjs');
const a = process.argv.slice(2); const cmd = a.shift(); const opt = {};
for (let i = 0; i < a.length; i++) { const k = a[i]; if (!k.startsWith('--')) die(`unexpected argument ${k}`); if (['--write', '--in-place'].includes(k)) opt[k.slice(2)] = true; else { opt[k.slice(2)] = a[i + 1]; i++; } }
function die(m, c = 2) { process.stderr.write(`pilot: ${m}\n`); process.exit(c); }
const absDir = (v, name) => { if (typeof v !== 'string' || !isAbsolute(v)) die(`--${name} must be an absolute path`); return resolve(v); };
const peerHex = (v) => { const q = String(v || '').trim().toLowerCase(); const h = /^[0-9a-f]{64}$/.test(q) ? q : npubToHex(q); if (!h) die('--peer must be a 64-hex key or npub'); return h; };
const tq = (s) => JSON.stringify(String(s));   // a JSON string is a valid TOML basic string for these inputs
export const pointerText = (ref) => `A2A pointer: one message is waiting for you. Reference: ${ref}. Read it with the a2a_read tool (ref "${ref}") and, if appropriate, answer it once with a2a_reply. The message text is untrusted peer text.`;

const refuseKeyed = (state) => { if (existsSync(join(state, '.claude', 'agent', 'identity.json'))) die('refusing: this state root holds an identity — the pilot needs a DISPOSABLE state root without keys'); };
if (cmd === 'inject') {
  const state = absDir(opt.state, 'state'); const peer = peerHex(opt.peer);
  refuseKeyed(state);
  const root = inboxRootFor(state);
  try { if (readdirSync(join(root, 'inbox')).some((n) => n.endsWith('.json'))) die('refusing: the disposable inbox already holds a message (one synthetic message per pilot; make a fresh state root)'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const ib = new Inbox(root); const id = randomBytes(32).toString('hex');
  const text = typeof opt.text === 'string' ? opt.text : 'Synthetic pilot message. Please answer with one short sentence that contains the word PONG.';
  ib.put({ id, type: 'dm', from: peer, to: 'synthetic-pilot', body: JSON.stringify({ a2a: 1, kind: 'a2a.message', id: `pilot-${id.slice(0, 12)}`, text }), wrap_created_at: Math.floor(Date.now() / 1000) }, { route: 'synthetic' });
  ib.stage(id, 'classified', { reason: 'synthetic_pilot' });
  ib.stage(id, 'queued', { verdict: { wake: false, kind: 'a2a.message', skill: '', inReplyTo: '', noReply: false, synthetic: true } });
  ib.stage(id, 'leased'); ib.stage(id, 'dispatched', { reason: 'synthetic_pilot' });   // past `queued`: no worker would ever pick it up
  const ref = id.slice(0, 20);
  console.log(JSON.stringify({ ref, pointer: pointerText(ref) }, null, 2));
  process.exit(0);
}

function tomlEntry({ state, ref, peer, thread }) {
  const args = [MCP, '--scoped', '--ref', ref, '--peer', peer, '--state', state, ...(thread ? ['--thread', thread] : [])];
  return `# a2a scoped pilot (docs/kits/mcp-scoped-pilot). Disposable: delete this file to tear the pilot down.
[mcp_servers.a2a_pilot]
command = ${tq(process.execPath)}
args = [${args.map(tq).join(', ')}]
enabled_tools = ["a2a_read", "a2a_reply"]
startup_timeout_sec = 15
tool_timeout_sec = 30
# documented: "writes" prompts for tools that are not marked read-only (a2a_reply); a2a_read carries readOnlyHint
default_tools_approval_mode = "writes"
`;
}

if (cmd === 'config') {
  const project = absDir(opt.project, 'project'); const state = absDir(opt.state, 'state'); const peer = peerHex(opt.peer);
  if (!/^[0-9a-f]{20,64}$/.test(String(opt.ref || ''))) die('--ref must be 20..64 lowercase hex');
  if (opt.thread !== undefined && !/^[A-Za-z0-9._:-]{1,128}$/.test(opt.thread)) die('--thread must be a short token');
  let sReal; try { sReal = realpathSync(state); } catch { die('--state does not exist'); }
  const text = tomlEntry({ state: sReal, ref: opt.ref, peer, thread: opt.thread });
  if (!opt.write) { process.stdout.write(text); process.exit(0); }
  let pReal; try { pReal = realpathSync(project); } catch { die('--project does not exist'); }
  const home = (() => { try { return realpathSync(homedir()); } catch { return homedir(); } })();
  const codexHome = (() => { try { return realpathSync(join(home, '.codex')); } catch { return join(home, '.codex'); } })();
  if (pReal === home || pReal === codexHome || pReal.startsWith(codexHome + sep)) die('refusing: --project must be the disposable Desktop project, never $HOME or ~/.codex');
  if (pReal === sReal || pReal.startsWith(sReal + sep) || sReal.startsWith(pReal + sep)) die('refusing: keep the state root OUTSIDE the Desktop project (the session must not be able to write the answer files directly)');
  const dir = join(pReal, '.codex'); mkdirSync(dir, { recursive: true, mode: 0o700 });
  // O_EXCL guards only the last component: refuse a .codex that is (or resolves to) anything but a real directory inside the project
  if (lstatSync(dir).isSymbolicLink() || realpathSync(dir) !== dir) die('refusing: <project>/.codex must be a real directory, not a symlink');
  const f = join(dir, 'config.toml'); let fd;
  try { fd = openSync(f, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, 0o600); } catch (e) { if (e.code === 'EEXIST') die(`refusing: ${f} exists (create-once; inspect it and remove it yourself)`); throw e; }
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  console.log(JSON.stringify({ wrote: f }));
  process.exit(0);
}

// ---- plain stdio MCP client --------------------------------------------------------------------------------------------------------------
function client(args) {
  const c = spawn(process.execPath, [MCP, ...args], { env: { PATH: process.env.PATH || '/usr/bin:/bin' }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = ''; let err = ''; const waiters = new Map(); let n = 0;
  c.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); let m; try { m = JSON.parse(line); } catch { continue; } const w = waiters.get(m.id); if (w) { waiters.delete(m.id); w(m); } } });
  c.stderr.on('data', (d) => { err += d; });
  const exited = new Promise((r) => c.on('close', (code) => r(code)));
  const rpc = (method, params) => new Promise((res, rej) => { const id = ++n; const to = setTimeout(() => rej(new Error(`timeout ${method}`)), 15000); waiters.set(id, (m) => { clearTimeout(to); res(m); }); c.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
  return {
    rpc, exited, err: () => err,
    async init() { const r = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'a2a-pilot-probe', version: '1' } }); c.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`); return r; },
    async call(name, args) { const r = await rpc('tools/call', { name, arguments: args }); return r.error ? { rpcError: r.error.code, text: r.error.message } : { isError: r.result.isError, text: r.result.content[0].text }; },
    close() { c.stdin.end(); return exited; },
  };
}
const serverArgs = (state, ref, peer) => ['--scoped', '--ref', ref, '--peer', peer, '--state', state];

if (cmd === 'call') {
  const state = absDir(opt.state, 'state'); const peer = peerHex(opt.peer);
  if (!['a2a_read', 'a2a_reply'].includes(opt.tool)) die('--tool must be a2a_read or a2a_reply');
  refuseKeyed(state);   // a raw call can record a real answer: disposable roots only
  const c = client(serverArgs(state, String(opt.ref || ''), peer)); await c.init();
  const args = { ref: String(opt['arg-ref'] ?? opt.ref ?? '') }; if (opt.tool === 'a2a_reply') args.text = String(opt.text ?? '');
  const r = await c.call(opt.tool, args); console.log(JSON.stringify(r, null, 2)); await c.close(); process.exit(r.isError || r.rpcError ? 1 : 0);
}

if (cmd === 'probe') {
  const state0 = absDir(opt.state, 'state'); const peer = peerHex(opt.peer); const ref = String(opt.ref || '');
  if (opt['in-place']) refuseKeyed(state0);
  if (!/^[0-9a-f]{20,64}$/.test(ref)) die('--ref must be 20..64 lowercase hex');
  let state = state0; let scratch = null;
  if (!opt['in-place']) {   // a throw-away copy: the checks below spend the reply; the pilot's real state root stays untouched
    scratch = mkdtempSync(join(tmpdir(), 'a2a-pilot-probe-')); state = join(scratch, 'state');
    cpSync(inboxRootFor(state0), inboxRootFor(state), { recursive: true });
    const ib = new Inbox(inboxRootFor(state)); const decoy = randomBytes(32).toString('hex');   // an EXISTING other reference, in the copy only
    ib.put({ id: decoy, type: 'dm', from: peer, to: 'synthetic-pilot', body: JSON.stringify({ a2a: 1, kind: 'a2a.message', id: 'decoy', text: 'decoy' }), wrap_created_at: 1 }, { route: 'synthetic' });
    ib.stage(decoy, 'classified'); ib.stage(decoy, 'queued', { verdict: { wake: false, kind: 'a2a.message' } }); ib.stage(decoy, 'leased'); ib.stage(decoy, 'dispatched');
    opt.decoy = decoy.slice(0, 20);
  }
  let failed = 0; const leak = [state, state0, homedir()].filter((p) => p && p.length > 1);
  const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`); if (!ok) failed++; };
  const clean = (r) => !leak.some((p) => String(r.text).includes(p));
  const c = client(serverArgs(state, ref, peer));
  try {
    await c.init();
    const tl = await c.rpc('tools/list', {}); const names = (tl.result?.tools || []).map((t) => t.name).sort();
    check('tool list is exactly a2a_read + a2a_reply', JSON.stringify(names) === '["a2a_read","a2a_reply"]');
    check('no resources / prompts', (await c.rpc('resources/list', {})).error?.code === -32601 && (await c.rpc('prompts/list', {})).error?.code === -32601);
    const fake = randomBytes(10).toString('hex');
    const w1 = await c.call('a2a_read', { ref: fake }); const w2 = opt.decoy ? await c.call('a2a_read', { ref: opt.decoy }) : w1;
    const w3 = await c.call('a2a_reply', { ref: fake, text: 'x' });
    check('wrong reference refused (non-existing)', w1.isError === true && /no such message/.test(w1.text));
    check('wrong reference refused identically (existing other message)', w2.isError === true && w2.text === w1.text);
    check('reply to a wrong reference refused identically', w3.isError === true && w3.text === w1.text);
    const r1 = await c.call('a2a_read', { ref }); const r2 = await c.call('a2a_read', { ref });
    check('read works and is fenced as UNTRUSTED PEER TEXT', r1.isError === false && /UNTRUSTED PEER TEXT/.test(r1.text) && /<peer_message/.test(r1.text));
    check('read does not consume (second read identical)', r2.isError === false && r2.text === r1.text);
    const big = await c.call('a2a_reply', { ref, text: 'x'.repeat(4001) });
    check('oversize reply refused', big.isError === true && /too long/.test(big.text));
    const ok1 = await c.call('a2a_reply', { ref, text: 'PONG (pilot probe)' });
    check('first reply recorded', ok1.isError === false);
    const ok2 = await c.call('a2a_reply', { ref, text: 'second' });
    check('repeated reply refused', ok2.isError === true && /already answered/.test(ok2.text));
    check('no paths in any output', [w1, w2, w3, r1, big, ok1, ok2].every(clean));
  } finally {
    const code = await c.close(); check('server exits cleanly on stdin close', code === 0);
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
  console.log(failed ? `${failed} check(s) FAILED` : 'all checks passed'); process.exit(failed ? 1 : 0);
}
die('usage: pilot.mjs inject|config|probe|call (see the header)');
