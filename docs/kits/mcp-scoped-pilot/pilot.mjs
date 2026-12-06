#!/usr/bin/env node
// pilot.mjs — the ONE operator script of the scoped A2A MCP pilot (README.md next to this file). Plain Node, same on Windows, macOS and Linux:
// no shell scripts, no PowerShell, no encoded commands, and no child process except the MCP server that `verify` probes (always started with
// THIS Node, process.execPath).
//
// Run from the repository root:
//   node docs/kits/mcp-scoped-pilot/pilot.mjs setup    --peer P [--thread T]   create the disposable project + state root in the OS temp dir,
//                                                     write the PROJECT .codex/config.toml entry, back up the user's global Codex config
//                                                     (copy + SHA-256, the hash is PRINTED: keep it for --restore-global)
//   node docs/kits/mcp-scoped-pilot/pilot.mjs inject   --pilot DIR             write ONE synthetic inbound message into the disposable state root
//   node docs/kits/mcp-scoped-pilot/pilot.mjs verify   --pilot DIR             run the probe client against the registered server (PASS/FAIL)
//   node docs/kits/mcp-scoped-pilot/pilot.mjs status   --pilot DIR             what exists, whether the global config still matches its backup
//   node docs/kits/mcp-scoped-pilot/pilot.mjs teardown --pilot DIR [--restore-global --expect-sha256 HEX]
//
// It NEVER edits the global Codex config on its own. `setup` only READS it (to back it up). The one global change a pilot can need (trusting
// the project folder) is made by Codex Desktop's own prompt or by the operator by hand; `teardown` then diffs the global config against the
// backup (key names and section headers only, every value redacted) and `--restore-global --expect-sha256 <hash printed by setup>` (explicit,
// never automatic) puts the backup back. The kit never DELETES the global config. The snapshot is never deleted while the global config differs.
//
// The pilot state file (pilot-state.json) is UNTRUSTED input: the model/session may be able to write next to project/. It is schema-validated,
// and no path, hash or executable it names is ever used for a destructive or executing action: every such path is recomputed from the pilot
// dir / environment and must EQUAL what was recorded, and a restore needs the operator to type the SHA-256 that setup printed.
//
// Exit: 0 ok · 1 a check failed / global config differs · 2 usage or refused.
import { spawn } from 'node:child_process';
import {
  existsSync, lstatSync, mkdirSync, readdirSync, cpSync, mkdtempSync, rmSync, rmdirSync, unlinkSync, realpathSync, readFileSync, writeFileSync,
  copyFileSync, chmodSync, openSync, writeSync, closeSync, fsyncSync, constants as FS,
} from 'node:fs';
import { join, isAbsolute, resolve, sep, basename, dirname } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { randomBytes, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Inbox, inboxRootFor, npubToHex } from '../../../lib/a2a-inbox.mjs';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const MCP = join(REPO, 'lib', 'a2a-mcp.mjs');
const STATE_FILE = 'pilot-state.json';
const MARKER = '.a2a-pilot-id';
const SNAP_FILE = 'global-config.toml';
const THREAD_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const DIR_RE = /^a2a-pilot-[A-Za-z0-9]{6}$/;   // mkdtemp('a2a-pilot-') -> 6 random alphanumerics (probe scratch dirs never match)
const KIT_CMD = 'node docs/kits/mcp-scoped-pilot/pilot.mjs';
const COMMANDS = ['setup', 'inject', 'verify', 'status', 'teardown'];
export const USAGE = `usage (from the repository root):
  ${KIT_CMD} setup    --peer <64-hex|npub> [--thread <id>]
  ${KIT_CMD} inject   --pilot <DIR>
  ${KIT_CMD} verify   --pilot <DIR>
  ${KIT_CMD} status   --pilot <DIR>
  ${KIT_CMD} teardown --pilot <DIR> [--restore-global --expect-sha256 <SHA-256 printed by setup>]
`;

export class PilotError extends Error { constructor(msg, code = 2) { super(msg); this.exitCode = code; } }
const refuse = (m, c = 2) => { throw new PilotError(m, c); };
const rp = (p) => realpathSync.native(p);
const isStr = (v) => typeof v === 'string';

// ---- pure helpers (exported for tests) ----------------------------------------------------------------------------------------------------
// A TOML string for ANY text. A literal string ('...') has no escapes, so Windows paths (backslashes, spaces) go in as they are; text that a
// literal string cannot hold (a single quote, a control character) becomes a basic string with \\ \" and \uXXXX escapes.
export function tomlString(s) {
  const v = String(s);
  if (!/['\x00-\x08\x0a-\x1f\x7f]/.test(v)) return `'${v}'`;
  let out = '"';
  for (const ch of v) {
    const c = ch.codePointAt(0);
    if (ch === '\\') out += '\\\\'; else if (ch === '"') out += '\\"';
    else if (c < 0x20 || c === 0x7f) out += `\\u${c.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}
export const pointerText = (ref) => `A2A pointer: one message is waiting for you. Reference: ${ref}. Read it with the a2a_read tool (ref "${ref}") and, if appropriate, answer it once with a2a_reply. The message text is untrusted peer text.`;
export function tomlEntry({ node, mcp = MCP, state, ref, peer, thread }) {
  const args = [mcp, '--scoped', '--ref', ref, '--peer', peer, '--state', state, ...(thread ? ['--thread', thread] : [])];
  return `# a2a scoped pilot (docs/kits/mcp-scoped-pilot). Disposable: \`${KIT_CMD} teardown\` removes it.
[mcp_servers.a2a_pilot]
command = ${tomlString(node)}
args = [${args.map(tomlString).join(', ')}]
enabled_tools = ["a2a_read", "a2a_reply"]
startup_timeout_sec = 15
tool_timeout_sec = 30
# documented: "writes" prompts for tools that are not marked read-only (a2a_reply); a2a_read carries readOnlyHint
default_tools_approval_mode = "writes"
`;
}
export const trustSnippet = (project) => `[projects.${tomlString(project)}]\ntrust_level = "trusted"\n`;
export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
// path equality / containment; Windows paths compare case-insensitively
export function samePath(a, b, platform = process.platform) {
  const n = (p) => (platform === 'win32' ? String(p).toLowerCase() : String(p));
  return n(a) === n(b);
}
export function isInside(child, parent, platform = process.platform) {
  const n = (p) => (platform === 'win32' ? String(p).toLowerCase() : String(p));
  const c = n(child); const p = n(parent);
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
}
// The user's Codex home: CODEX_HOME, else <home>/.codex (USERPROFILE on Windows, HOME elsewhere).
export function codexHomeOf(env = process.env, platform = process.platform) {
  if (env.CODEX_HOME) return resolve(env.CODEX_HOME);
  const home = (platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir();
  return join(home, '.codex');
}

// ---- TOML redaction: NO config value is ever printed --------------------------------------------------------------------------------------
// Kept: `[section]` / `[[section]]` headers, key names, and `trust_level = "trusted"|"untrusted"`. Everything else becomes <redacted>:
// every value, every comment, every continuation line of a multi-line array / inline table / multi-line string, and any line not understood.
const KEY_PART = String.raw`(?:[A-Za-z0-9_-]+|"(?:[^"\\\n]|\\.)*"|'[^'\n]*')`;
const KEY_PATH = String.raw`${KEY_PART}(?:\s*\.\s*${KEY_PART})*`;
const KEY_RE = new RegExp(String.raw`^\s*(${KEY_PATH})\s*=(.*)$`);
const HEADER_RE = new RegExp(String.raw`^\s*(\[\[?\s*${KEY_PATH}\s*\]\]?)\s*(?:#.*)?$`);
const TRUST_KEY_RE = new RegExp(String.raw`(?:^|\.)\s*(?:trust_level|"trust_level"|'trust_level')$`);
// advance the multi-line state over one chunk of a value: bracket depth and open multi-line strings
function scanToml(s, st) {
  for (let i = 0; i < s.length;) {
    if (st.ml === '"""') { if (s[i] === '\\') { i += 2; continue; } if (s.startsWith('"""', i)) { st.ml = null; i += 3; continue; } i++; continue; }
    if (st.ml === "'''") { if (s.startsWith("'''", i)) { st.ml = null; i += 3; continue; } i++; continue; }
    const c = s[i];
    if (c === '#') return;
    if (s.startsWith('"""', i) || s.startsWith("'''", i)) { st.ml = s.slice(i, i + 3); i += 3; continue; }
    if (c === '"') { i++; while (i < s.length && s[i] !== '"') i += s[i] === '\\' ? 2 : 1; i++; continue; }
    if (c === "'") { i++; while (i < s.length && s[i] !== "'") i++; i++; continue; }
    if (c === '[' || c === '{') st.depth++; else if ((c === ']' || c === '}') && st.depth > 0) st.depth--;
    i++;
  }
}
export function redactTomlLines(text) {
  const st = { depth: 0, ml: null };
  return String(text).split('\n').map((line) => {
    if (st.depth > 0 || st.ml) { scanToml(line, st); return line.trim() ? '    <redacted>' : ''; }
    const t = line.trim();
    if (!t) return '';
    if (t.startsWith('#')) return '# <comment redacted>';
    const h = line.match(HEADER_RE); if (h) return h[1];
    const kv = line.match(KEY_RE);
    if (kv) {
      const key = kv[1].trim(); const val = kv[2]; scanToml(val, st);
      const tl = TRUST_KEY_RE.test(key) && val.match(/^\s*"(trusted|untrusted)"\s*(?:#.*)?$/);
      return tl ? `${key} = "${tl[1]}"` : `${key} = <redacted>`;
    }
    scanToml(line, st); return '<redacted>';
  });
}
// Minimal unified diff (LCS) of two TOML texts. Lines are compared raw but PRINTED only in redacted form (redactTomlLines).
export function unifiedDiff(a, b, nameA, nameB, ctx = 3) {
  const A = String(a).split('\n'); const B = String(b).split('\n');
  if (A.length > 3000 || B.length > 3000) return `--- ${nameA}\n+++ ${nameB}\n(files too large to diff here; compare them by hand)\n`;
  const RA = redactTomlLines(a); const RB = redactTomlLines(b);
  const n = A.length; const m = B.length; const L = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const ops = []; let i = 0; let j = 0;
  while (i < n && j < m) { if (A[i] === B[j]) { ops.push([' ', RB[j]]); i++; j++; } else if (L[i + 1][j] >= L[i][j + 1]) { ops.push(['-', RA[i]]); i++; } else { ops.push(['+', RB[j]]); j++; } }
  while (i < n) { ops.push(['-', RA[i]]); i++; } while (j < m) { ops.push(['+', RB[j]]); j++; }
  const keep = new Array(ops.length).fill(false);
  ops.forEach((o, k) => { if (o[0] !== ' ') for (let d = -ctx; d <= ctx; d++) if (ops[k + d]) keep[k + d] = true; });
  let out = `--- ${nameA}\n+++ ${nameB}\n(values redacted: only section headers, key names and trust_level are shown)\n`; let k = 0;
  while (k < ops.length) {
    if (!keep[k]) { k++; continue; }
    let e = k; while (e < ops.length && keep[e]) e++;
    let la = 1; let lb = 1; for (let q = 0; q < k; q++) { if (ops[q][0] !== '+') la++; if (ops[q][0] !== '-') lb++; }
    const ca = ops.slice(k, e).filter((o) => o[0] !== '+').length; const cb = ops.slice(k, e).filter((o) => o[0] !== '-').length;
    out += `@@ -${la},${ca} +${lb},${cb} @@\n`;
    for (let q = k; q < e; q++) out += `${ops[q][0]}${ops[q][1]}\n`;
    k = e;
  }
  return out;
}

// ---- state file (UNTRUSTED input) ---------------------------------------------------------------------------------------------------------
const PLATFORMS = ['win32', 'darwin', 'linux', 'freebsd', 'openbsd', 'netbsd', 'sunos', 'aix', 'android', 'posix'];
const STATE_KEYS = ['v', 'platform', 'createdAt', 'pilotId', 'peer', 'thread', 'id', 'ref', 'node', 'injected', 'configSha', 'global'];
export function validateState(st) {
  const bad = (w) => refuse(`refusing: the pilot state file is not valid (${w}). It may have been edited; nothing was changed`);
  if (!st || typeof st !== 'object' || Array.isArray(st)) bad('not an object');
  for (const k of Object.keys(st)) if (!STATE_KEYS.includes(k)) bad(`unknown field ${JSON.stringify(k.slice(0, 40))}`);
  if (st.v !== 1) bad('version');
  if (!PLATFORMS.includes(st.platform)) bad('platform');
  if (!isStr(st.createdAt) || st.createdAt.length > 40) bad('createdAt');
  if (!isStr(st.pilotId) || !/^[0-9a-f]{32}$/.test(st.pilotId)) bad('pilotId');
  if (!isStr(st.peer) || !HEX64.test(st.peer)) bad('peer');
  if (st.thread !== null && (!isStr(st.thread) || !THREAD_RE.test(st.thread))) bad('thread');
  if (!isStr(st.id) || !HEX64.test(st.id)) bad('id');
  if (st.ref !== st.id.slice(0, 20)) bad('ref');
  if (!isStr(st.node) || st.node.length > 4096) bad('node');   // informational only: never executed
  if (typeof st.injected !== 'boolean') bad('injected');
  if (!isStr(st.configSha) || !HEX64.test(st.configSha)) bad('configSha');
  const g = st.global;
  if (!g || typeof g !== 'object' || Array.isArray(g)) bad('global');
  for (const k of Object.keys(g)) if (!['path', 'existed', 'sha256', 'backup'].includes(k)) bad('global: unknown field');
  if (!isStr(g.path) || typeof g.existed !== 'boolean') bad('global.path/existed');
  if (g.existed ? !(isStr(g.sha256) && HEX64.test(g.sha256) && isStr(g.backup)) : !(g.sha256 === null && g.backup === null)) bad('global.sha256/backup');
  return st;
}
const peerHex = (v) => { const q = String(v || '').trim().toLowerCase(); const h = /^[0-9a-f]{64}$/.test(q) ? q : npubToHex(q); if (!h) refuse('--peer must be a 64-hex key or an npub'); return h; };
const readSmallFile = (f, max, what) => {
  let ls; try { ls = lstatSync(f); } catch { refuse(`no ${what} there (run setup first, or the pilot was torn down)`); }
  if (ls.isSymbolicLink() || !ls.isFile() || ls.size > max) refuse(`refusing: the ${what} is not a plain small file`);
  return readFileSync(f, 'utf-8');
};
// The pilot dir must be a plain (non-link) directory named a2a-pilot-XXXXXX DIRECTLY inside the OS temp dir, holding a marker whose random id
// equals the state file's pilotId. All paths are recomputed from that dir; the state file's own paths are never used for any action.
function loadPilot(opt) {
  if (!isStr(opt.pilot) || !isAbsolute(opt.pilot)) refuse('--pilot must be the absolute path that `setup` printed');
  const given = resolve(opt.pilot); const kind = process.platform;
  let ls; try { ls = lstatSync(given); } catch { refuse('no pilot directory there (run setup first, or the pilot was torn down)'); }
  if (ls.isSymbolicLink() || !ls.isDirectory()) refuse('refusing: the pilot path is a link/junction or not a directory');
  const dir = rp(given);
  if (!samePath(dir, given, kind)) refuse('refusing: the pilot path goes through a link (pass the exact path that setup printed)');
  if (!DIR_RE.test(basename(dir))) refuse('refusing: not a pilot directory (its name must be a2a-pilot-XXXXXX)');
  if (!samePath(dirname(dir), rp(tmpdir()), kind)) refuse('refusing: the pilot directory is not directly inside the OS temp dir');
  let st; try { st = JSON.parse(readSmallFile(join(dir, STATE_FILE), 64 * 1024, 'pilot state file')); } catch (e) { if (e instanceof PilotError) throw e; refuse('unrecognised pilot state file'); }
  validateState(st);
  if (readSmallFile(join(dir, MARKER), 256, 'pilot marker').trim() !== st.pilotId) refuse('refusing: the pilot marker does not match the state file');
  return { dir, st, project: join(dir, 'project'), state: join(dir, 'state'), snap: join(dir, 'snapshot') };
}
// The global config this run would touch: recomputed from the environment, and it must EQUAL what setup recorded (else refuse).
function globalOf(P, env, platform) {
  const target = join(codexHomeOf(env, platform), 'config.toml'); const backup = join(P.snap, SNAP_FILE); const g = P.st.global;
  if (!samePath(g.path, target, platform)) refuse(`refusing: the state file names a different global config than this run's (${target}). Run from the same account and environment as setup (CODEX_HOME, HOME/USERPROFILE)`);
  if (g.existed && !samePath(g.backup, backup, platform)) refuse('refusing: the state file names a backup outside this pilot\'s snapshot folder');
  return { target, backup: g.existed ? backup : null, existed: g.existed, sha256: g.sha256 };
}
const saveState = (dir, st) => { const f = join(dir, STATE_FILE); const t = `${f}.tmp`; writeFileSync(t, JSON.stringify(st, null, 2), { mode: 0o600 }); copyFileSync(t, f); rmSync(t, { force: true }); };
const hashOrNull = (f) => { try { return sha256(readFileSync(f)); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
const tryChmod = (p, m) => { try { chmodSync(p, m); } catch { /* not supported here (e.g. Windows) */ } };
const writeNew = (f, text) => { const fd = openSync(f, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, 0o600); try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); } };

// ---- setup --------------------------------------------------------------------------------------------------------------------------------
export function setup(opt, env = process.env, platform = process.platform) {
  const peer = peerHex(opt.peer);
  if (opt.thread !== undefined && !THREAD_RE.test(String(opt.thread))) refuse('--thread must be a short token');
  const codexHome = codexHomeOf(env, platform); const globalCfg = join(codexHome, 'config.toml');
  // realpath.native: the long, canonical form (no Windows 8.3 short names), the same form every later command recomputes
  const dir = rp(mkdtempSync(join(tmpdir(), 'a2a-pilot-'))); tryChmod(dir, 0o700);
  if (!DIR_RE.test(basename(dir)) || !samePath(dirname(dir), rp(tmpdir()), process.platform)) refuse('refusing: unexpected temp dir layout');
  const project = join(dir, 'project'); const state = join(dir, 'state'); const snap = join(dir, 'snapshot');
  for (const d of [project, state, snap]) { mkdirSync(d, { recursive: true, mode: 0o700 }); tryChmod(d, 0o700); }
  if (isInside(dir, codexHome, platform) || isInside(codexHome, dir, platform)) refuse('refusing: the temp dir overlaps the Codex home');
  const pilotId = randomBytes(16).toString('hex'); writeNew(join(dir, MARKER), `${pilotId}\n`);
  // 1. back up the global config BEFORE anything else; record the hash. The global file itself is only read.
  const existed = existsSync(globalCfg); let backup = null; let sum = null;
  if (existed) { const buf = readFileSync(globalCfg); sum = sha256(buf); backup = join(snap, SNAP_FILE); writeFileSync(backup, buf, { mode: 0o600 }); if (sha256(readFileSync(backup)) !== sum) refuse('backup verification failed', 1); }
  // 2. the project config entry (the ref is chosen now, so the registered entry can carry it; `inject` uses the same message id)
  const id = randomBytes(32).toString('hex'); const ref = id.slice(0, 20); const node = process.execPath;
  if (!isAbsolute(node)) refuse('the Node executable path is not absolute');
  const text = tomlEntry({ node, state, ref, peer, thread: opt.thread });
  const cdir = join(project, '.codex'); mkdirSync(cdir, { recursive: true, mode: 0o700 });
  writeNew(join(cdir, 'config.toml'), text);
  const st = { v: 1, platform, createdAt: new Date().toISOString(), pilotId, peer, thread: opt.thread || null, id, ref, node, injected: false,
    configSha: sha256(text), global: { path: globalCfg, existed, sha256: sum, backup } };
  saveState(dir, st);
  return { dir, project, state, ref, globalCfg, existed, sum, text };
}

// ---- inject -------------------------------------------------------------------------------------------------------------------------------
export function inject(opt) {
  const P = loadPilot(opt); const { st } = P; const kind = process.platform;
  if (st.injected) refuse('refusing: this pilot already holds its one synthetic message (set up a fresh pilot)');
  // the target must be INSIDE the disposable state root after realpath
  const root = rp(P.state); let target;
  try { target = rp(isStr(opt.state) ? opt.state : P.state); } catch { refuse('--state does not exist'); }
  if (!isInside(target, root, kind)) refuse('refusing: the target is outside the disposable state root');
  if (existsSync(join(target, '.claude', 'agent', 'identity.json'))) refuse('refusing: this state root holds an identity — the pilot needs a DISPOSABLE state root without keys');
  // create the inbox tree ourselves, then prove (post-realpath) that no component is a symlink that leads out of the disposable root
  const iroot = inboxRootFor(target);
  { let cur = target; for (const part of ['.claude', 'agent', 'a2a']) { cur = join(cur, part); let ls = null; try { ls = lstatSync(cur); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (ls && (ls.isSymbolicLink() || !ls.isDirectory())) refuse('refusing: the inbox path leaves the disposable state root (a component is not a plain directory)');
    if (!ls) mkdirSync(cur, { mode: 0o700 }); } }
  let real; try { real = rp(iroot); } catch { refuse('inbox root unreadable'); }
  if (!samePath(real, iroot, kind) || !isInside(real, root, kind)) refuse('refusing: the inbox path leaves the disposable state root');
  try { if (readdirSync(join(iroot, 'inbox')).some((n) => n.endsWith('.json'))) refuse('refusing: the disposable inbox already holds a message'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const ib = new Inbox(iroot); const id = st.id;
  const text = isStr(opt.text) ? opt.text : 'Synthetic pilot message. Please answer with one short sentence that contains the word PONG.';
  ib.put({ id, type: 'dm', from: st.peer, to: 'synthetic-pilot', body: JSON.stringify({ a2a: 1, kind: 'a2a.message', id: `pilot-${id.slice(0, 12)}`, text }), wrap_created_at: Math.floor(Date.now() / 1000) }, { route: 'synthetic' });
  ib.stage(id, 'classified', { reason: 'synthetic_pilot' });
  ib.stage(id, 'queued', { verdict: { wake: false, kind: 'a2a.message', skill: '', inReplyTo: '', noReply: false, synthetic: true } });
  ib.stage(id, 'leased'); ib.stage(id, 'dispatched', { reason: 'synthetic_pilot' });   // past `queued`: no worker would ever pick it up
  st.injected = true; saveState(P.dir, st);
  return { ref: st.ref, pointer: pointerText(st.ref) };
}

// ---- plain stdio MCP client (the one child process this script ever starts: always THIS Node) ------------------------------------------------
function client(args) {
  const env = { PATH: process.env.PATH || '' };
  for (const k of ['SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP']) if (process.env[k]) env[k] = process.env[k];   // Windows needs these to start Node
  const c = spawn(process.execPath, [MCP, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
  let buf = ''; let err = ''; const waiters = new Map(); let n = 0;
  const exited = new Promise((r) => { c.on('close', (code) => r(code)); c.on('error', () => r(-1)); });
  c.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); let m; try { m = JSON.parse(line); } catch { continue; } const w = waiters.get(m.id); if (w) { waiters.delete(m.id); w(m); } } });
  c.stderr.on('data', (d) => { err += d; });
  c.stdin.on('error', () => {});
  const rpc = (method, params) => new Promise((res, rej) => { const id = ++n; const to = setTimeout(() => rej(new Error(`timeout ${method}`)), 20000); waiters.set(id, (m) => { clearTimeout(to); res(m); }); c.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
  return {
    rpc, err: () => err,
    async init() { const r = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'a2a-pilot-probe', version: '1' } }); c.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`); return r; },
    async call(name, a) { const r = await rpc('tools/call', { name, arguments: a }); return r.error ? { rpcError: r.error.code, text: r.error.message } : { isError: r.result.isError, text: r.result.content[0].text }; },
    close() { try { c.stdin.end(); } catch { /* gone */ } return exited; },
  };
}
const putSynthetic = (ib, id, peer, kind, text) => {
  ib.put({ id, type: 'dm', from: peer, to: 'synthetic-pilot', body: JSON.stringify({ a2a: 1, kind, id: `probe-${id.slice(0, 8)}`, text }), wrap_created_at: 1 }, { route: 'synthetic' });
  ib.stage(id, 'classified'); ib.stage(id, 'queued', { verdict: { wake: false, kind, noReply: kind === 'a2a.reply' } }); ib.stage(id, 'leased'); ib.stage(id, 'dispatched');
};

// ---- verify -------------------------------------------------------------------------------------------------------------------------------
// Runs against throw-away COPIES of the state root (the probe spends the reply; the pilot's one real reply stays unused), launching the
// registered server with THIS Node and the registered args (only --state swapped for the copy). Prints PASS/FAIL per check; no secrets, no paths.
export const VERIFY_CHECKS = 16;
export async function verify(opt, out = (l) => console.log(l)) {
  const P = loadPilot(opt); const { st } = P;
  if (!st.injected) refuse('run `inject` first');
  let failed = 0; const check = (name, ok) => { out(`${ok ? 'PASS' : 'FAIL'} ${name}`); if (!ok) failed++; };
  const cfgFile = join(P.project, '.codex', 'config.toml');
  const entry = tomlEntry({ node: process.execPath, state: P.state, ref: st.ref, peer: st.peer, thread: st.thread });
  const intact = hashOrNull(cfgFile) === st.configSha && st.configSha === sha256(entry);
  check('registered config entry is intact (matches what setup wrote, with this Node)', intact);
  if (!intact) out('NOTE run verify with the same Node executable that ran setup; a different entry means the registered server is not the one probed');
  const scratch = rp(mkdtempSync(join(tmpdir(), 'a2a-pilot-probe-'))); const copy = join(scratch, 'state'); const replyRoot = join(scratch, 'reply-state');
  const ref = st.ref; const peer = st.peer; const decoy = randomBytes(32).toString('hex');
  try {
    cpSync(inboxRootFor(P.state), inboxRootFor(copy), { recursive: true });
    rmSync(join(inboxRootFor(copy), 'session-answers'), { recursive: true, force: true });   // the copy starts unanswered even after a live answer
    putSynthetic(new Inbox(inboxRootFor(copy)), decoy, peer, 'a2a.message', 'decoy');   // an EXISTING other reference, in the copy only
    const leak = [P.state, P.dir, copy, scratch, homedir(), process.env.HOME, process.env.USERPROFILE].filter((p) => p && p.length > 3);
    const clean = (r) => !leak.some((p) => String(r.text).includes(p));
    const argsFor = (state) => ['--scoped', '--ref', ref, '--peer', peer, '--state', state, ...(st.thread ? ['--thread', st.thread] : [])];
    const c = client(argsFor(copy));
    try {
      await c.init();
      const tl = await c.rpc('tools/list', {}); const names = (tl.result?.tools || []).map((t) => t.name).sort();
      check('tool list is exactly a2a_read + a2a_reply', JSON.stringify(names) === '["a2a_read","a2a_reply"]');
      check('no resources / prompts', (await c.rpc('resources/list', {})).error?.code === -32601 && (await c.rpc('prompts/list', {})).error?.code === -32601);
      // With --thread the server needs Codex's turn metadata, which this plain client cannot send: only the launch checks above apply.
      if (st.thread) { out('NOTE --thread is set: this client sends no Codex turn metadata, so tool calls are refused by design; run verify on a pilot set up WITHOUT --thread for the call checks'); }
      else {
        const fake = randomBytes(10).toString('hex');
        const w1 = await c.call('a2a_read', { ref: fake }); const w2 = await c.call('a2a_read', { ref: decoy.slice(0, 20) });
        const w3 = await c.call('a2a_reply', { ref: fake, text: 'x' });
        check('wrong reference refused (non-existing)', w1.isError === true && /no such message/.test(w1.text));
        check('wrong reference refused identically (existing other message)', w2.isError === true && w2.text === w1.text);
        check('reply to a wrong reference refused identically', w3.isError === true && w3.text === w1.text);
        const r1 = await c.call('a2a_read', { ref }); const r2 = await c.call('a2a_read', { ref });
        check('read works and is fenced as UNTRUSTED PEER TEXT', r1.isError === false && /UNTRUSTED PEER TEXT/.test(r1.text) && /<peer_message/.test(r1.text));
        check('read does not consume (second read identical)', r2.isError === false && r2.text === r1.text);
        const big = await c.call('a2a_reply', { ref, text: 'x'.repeat(4001) });
        check('reply over the code-point cap (4001) refused', big.isError === true && /too long \(4001 characters/.test(big.text));
        const fat = await c.call('a2a_reply', { ref, text: '\u{1F600}'.repeat(3001) });   // 3001 code points (under 4000) but 12004 UTF-8 bytes
        check('reply over the UTF-8 byte cap refused (under the code-point cap)', fat.isError === true && /too long \(\d+ bytes/.test(fat.text));
        const ok1 = await c.call('a2a_reply', { ref, text: `PONG ${'\u{1F600}'.repeat(2000)}` });   // 2005 code points = 4005 UTF-16 units: within the cap
        check('first reply recorded (cap counts code points)', ok1.isError === false);
        const ok2 = await c.call('a2a_reply', { ref, text: 'second' });
        check('repeated reply refused', ok2.isError === true && /already answered/.test(ok2.text));
        check('no paths in any output', [w1, w2, w3, r1, big, fat, ok1, ok2].every(clean));
        // the stamp holds only PUBLIC fields (server name, ref, peer): it tells a server-written file from a bare one, it is NOT authorship proof
        let stamp = null; try { stamp = JSON.parse(readFileSync(join(inboxRootFor(copy), 'session-answers', `${st.id}.json`), 'utf-8')).stamp; } catch { /* absent */ }
        check('server-written answer carries its provenance stamp', !!stamp && stamp.server === 'a2a-scoped' && stamp.ref === ref && stamp.peer === peer);
      }
    } finally { const code = await c.close(); check('server exits cleanly on stdin close', code === 0); }
    if (!st.thread) {   // a bound message that is itself a peer REPLY: answering it must be refused (no reply-to-reply loops)
      putSynthetic(new Inbox(inboxRootFor(replyRoot)), st.id, peer, 'a2a.reply', 'a peer reply');
      const c2 = client(argsFor(replyRoot));
      try {
        await c2.init(); const rr = await c2.call('a2a_reply', { ref, text: 'reply to a reply' });
        check('reply to a peer reply refused (nothing recorded)', rr.isError === true && /cannot reply to a reply/.test(rr.text) && clean(rr) && !existsSync(join(inboxRootFor(replyRoot), 'session-answers', `${st.id}.json`)));
      } finally { await c2.close(); }
    }
  } finally { rmSync(scratch, { recursive: true, force: true }); }
  // the REAL answer (after the Desktop session answered): only a server-written, stamped file is evidence; a bare file proves nothing
  const real = join(inboxRootFor(P.state), 'session-answers', `${st.id}.json`);
  if (existsSync(real)) {
    let a = null; try { a = JSON.parse(readFileSync(real, 'utf-8')); } catch { /* garbled */ }
    const s = a && a.stamp; const okStamp = !!s && s.server === 'a2a-scoped' && s.ref === ref && s.peer === peer && a.via === 'reply';
    check('the pilot\'s real answer carries the server stamp (a file without it was not written by the scoped server)', okStamp);
    if (!okStamp) out('NOTE an answer file without the stamp may have been hand-written by the model: see "Unverified" in the README');
    else out('NOTE the stamp holds only public fields (server, ref, peer): it is not authorship proof; it means something only if the sandbox is shown to block writes to state/ (README "Unverified")');
  } else out('NOTE no real answer recorded yet (the pilot\'s one reply is unused)');
  out(failed ? `${failed} check(s) FAILED` : 'all checks passed');
  return failed;
}

// ---- status / teardown --------------------------------------------------------------------------------------------------------------------
export function status(opt, env = process.env, platform = undefined) {
  const P = loadPilot(opt); const { st } = P; const G = globalOf(P, env, platform || st.platform);
  const now = hashOrNull(G.target);
  return {
    pilot: P.dir, ref: st.ref, thread: st.thread, injected: st.injected,
    projectConfig: existsSync(join(P.project, '.codex', 'config.toml')), stateRoot: existsSync(P.state),
    answerRecorded: existsSync(join(inboxRootFor(P.state), 'session-answers', `${st.id}.json`)),
    globalConfig: now === G.sha256 ? 'unchanged' : 'DIFFERS from the backup', backup: G.backup ? existsSync(G.backup) : 'none (there was no global config)',
  };
}
// Remove a setup-created directory tree (project/ or state/): a plain directory inside the pilot dir, never a link/junction.
function removeTree(d, P, kind) {
  let ls; try { ls = lstatSync(d); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  if (ls.isSymbolicLink() || !ls.isDirectory()) refuse(`refusing to delete ${d}: not a plain directory`);
  if (!isInside(rp(d), P.dir, kind) || samePath(rp(d), P.dir, kind)) refuse(`refusing to delete ${d}: not inside the pilot dir`);
  rmSync(d, { recursive: true, force: true });
}
// The last step: only the files setup created are removed, one by one; anything else keeps the pilot dir (and says so).
function removePilotDir(P, out) {
  const expected = [STATE_FILE, `${STATE_FILE}.tmp`, MARKER, 'snapshot'];
  const extra = readdirSync(P.dir).filter((n) => !expected.includes(n));
  if (extra.length) { out(`KEPT ${P.dir}: it holds entries setup did not create (${extra.slice(0, 5).join(', ')}); check and remove them by hand`); return 1; }
  if (existsSync(P.snap)) {
    const ls = lstatSync(P.snap); if (ls.isSymbolicLink() || !ls.isDirectory()) { out(`KEPT ${P.dir}: snapshot is not a plain directory`); return 1; }
    const inSnap = readdirSync(P.snap); if (inSnap.some((n) => n !== SNAP_FILE)) { out(`KEPT ${P.dir}: the snapshot folder holds unexpected files`); return 1; }
    if (inSnap.length) { const f = join(P.snap, SNAP_FILE); const fl = lstatSync(f); if (fl.isSymbolicLink() || !fl.isFile()) { out(`KEPT ${P.dir}: the snapshot is not a plain file`); return 1; } unlinkSync(f); }
    rmdirSync(P.snap);
  }
  for (const n of [`${STATE_FILE}.tmp`, STATE_FILE, MARKER]) { const f = join(P.dir, n); if (existsSync(f)) { const fl = lstatSync(f); if (fl.isSymbolicLink() || !fl.isFile()) { out(`KEPT ${P.dir}: ${n} is not a plain file`); return 1; } unlinkSync(f); } }
  rmdirSync(P.dir);
  out('removed: snapshot and pilot state');
  return 0;
}
export function teardown(opt, out = (l) => console.log(l), env = process.env, platform = undefined) {
  const P = loadPilot(opt); const { st } = P; const kind = process.platform;
  const G = globalOf(P, env, platform || st.platform);   // validated BEFORE anything is removed
  // 1. the disposable pieces (paths recomputed from the pilot dir, and checked to be plain directories inside it)
  for (const d of [P.project, P.state]) removeTree(d, P, kind);
  out('removed: project config entry, disposable project folder, disposable state root');
  // 2. the global config must be exactly as it was
  const check = () => hashOrNull(G.target) === G.sha256;
  if (!check()) {
    const cur = existsSync(G.target) ? readFileSync(G.target, 'utf-8') : '';
    const was = G.backup && existsSync(G.backup) ? readFileSync(G.backup, 'utf-8') : '';
    out(`The global Codex config differs from the backup taken at setup (${G.existed ? 'it existed then' : 'it did not exist then'}).`);
    out(unifiedDiff(was, cur, 'backup (setup time)', 'current global config'));
    out('If the only difference is a trust entry for the removed project (Desktop may add one from its own prompt), that is expected.');
    if (!opt['restore-global']) {
      out(G.existed
        ? `Review the diff. To restore the backup run (never done automatically):\n  ${KIT_CMD} teardown --pilot "${P.dir}" --restore-global --expect-sha256 <the SHA-256 that setup printed>\nThe snapshot and state file are KEPT.`
        : `Review the diff. The global config did not exist at setup; this kit never deletes it. If nothing in it is yours, remove it by hand: ${G.target}\nThen run teardown again. The snapshot and state file are KEPT.`);
      return 1;
    }
    if (!G.existed) { out(`--restore-global does not delete files. The global config did not exist at setup: review it and, if nothing in it is yours, remove it by hand:\n  ${G.target}\nthen run teardown again. The state file is KEPT.`); return 1; }
    const want = String(opt['expect-sha256'] || '').trim().toLowerCase();
    if (!HEX64.test(want)) refuse('--restore-global needs --expect-sha256 <the SHA-256 of the backup that setup printed>');
    if (want !== G.sha256) { out('the SHA-256 you typed is not the one recorded at setup; refusing to restore (the state file may have been edited)'); return 1; }
    let buf; try { const ls = lstatSync(G.backup); if (ls.isSymbolicLink() || !ls.isFile()) throw new Error('not a file'); buf = readFileSync(G.backup); } catch { out('the backup is missing or not a plain file; refusing to restore'); return 1; }
    if (sha256(buf) !== want) { out('the backup itself no longer matches the SHA-256 printed at setup; refusing to restore it'); return 1; }
    writeFileSync(G.target, buf);   // exactly the verified bytes (no second read between check and write)
    if (!check()) { out('restore did not reproduce the recorded hash; the snapshot is KEPT'); return 1; }
    out('global config restored from the backup');
  } else out('global config unchanged (matches the backup hash)');
  return removePilotDir(P, out);
}

// ---- CLI ----------------------------------------------------------------------------------------------------------------------------------
export function parseArgs(argv) {
  const a = [...argv]; const cmd = a.shift(); const opt = {};
  for (let i = 0; i < a.length; i++) {
    const k = a[i]; if (!k.startsWith('--')) refuse(`unexpected argument ${k}`);
    if (k === '--restore-global') opt['restore-global'] = true;
    else { const v = a[i + 1]; if (!isStr(v) || v.startsWith('--')) refuse(`${k} needs a value`); opt[k.slice(2)] = v; i++; }
  }
  return { cmd, opt };
}
export async function main(argv, env = process.env) {
  if (!COMMANDS.includes(argv[0])) { process.stderr.write(USAGE); return 2; }
  const { cmd, opt } = parseArgs(argv);
  const forced = opt.platform === 'win32' || opt.platform === 'posix' ? opt.platform : undefined;
  if (cmd === 'setup') {
    const r = setup(opt, env, forced || process.platform);
    console.log(`pilot dir:      ${r.dir}\nproject folder: ${r.project}   (open THIS folder in Codex Desktop)\nstate root:     ${r.state}\nreference:      ${r.ref}`);
    console.log(`\nGlobal config ${r.existed ? `backed up. SHA-256 (WRITE THIS DOWN; --restore-global asks for it):\n  ${r.sum}\n` : 'does not exist (nothing to back up)'}: ${r.globalCfg}\nThis script never edits it.`);
    console.log('\nTRUST: Codex loads project config only for a trusted project. Preferred: trust the project folder through Desktop\'s OWN prompt when you open it.\nIf you add it by hand instead, do so now (the backup is already recorded) with exactly:\n');
    console.log(trustSnippet(r.project));
    console.log('Registered entry (project/.codex/config.toml):\n');
    console.log(r.text);
    console.log(`Next (from the repository root):\n  ${KIT_CMD} inject --pilot "${r.dir}"\n  ${KIT_CMD} verify --pilot "${r.dir}"`);
    return 0;
  }
  if (cmd === 'inject') { console.log(JSON.stringify(inject(opt), null, 2)); return 0; }
  if (cmd === 'verify') return (await verify(opt)) ? 1 : 0;
  if (cmd === 'status') { console.log(JSON.stringify(status(opt, env, forced), null, 2)); return 0; }
  return teardown(opt, undefined, env, forced);
}
// main-module check through realpath (a symlinked path, a different drive-letter case, subst or a junction must still run the CLI)
function isMain() {
  try { return !!process.argv[1] && rp(process.argv[1]) === rp(fileURLToPath(import.meta.url)); } catch { return false; }
}
if (isMain()) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { process.stderr.write(`pilot: ${e instanceof PilotError ? e.message : 'internal error'}\n`); process.exit(e instanceof PilotError ? e.exitCode : 2); });
}
