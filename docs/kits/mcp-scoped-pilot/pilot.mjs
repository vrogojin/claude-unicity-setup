#!/usr/bin/env node
// pilot.mjs — the ONE operator script of the scoped A2A MCP pilot (README.md next to this file). Plain Node, same on Windows, macOS and Linux:
// no shell scripts, no PowerShell, no encoded commands, and no child process except the MCP server that `verify` probes (always started with
// THIS Node, process.execPath).
//
// Run from the repository root:
//   node docs/kits/mcp-scoped-pilot/pilot.mjs setup    --peer P [--thread T]   create the disposable project + state root in the OS temp dir,
//                                                     write the PROJECT .codex/config.toml entry, back up the user's global Codex config
//                                                     (copy + SHA-256; the hash is PRINTED: the operator keeps it in their OWN notes)
//   node docs/kits/mcp-scoped-pilot/pilot.mjs inject   --pilot DIR             write ONE synthetic inbound message into the disposable state root
//   node docs/kits/mcp-scoped-pilot/pilot.mjs verify   --pilot DIR             run the probe client against the registered server (PASS/FAIL)
//   node docs/kits/mcp-scoped-pilot/pilot.mjs status   --pilot DIR --expect-sha256 HEX|none
//   node docs/kits/mcp-scoped-pilot/pilot.mjs teardown --pilot DIR --expect-sha256 HEX|none --desktop-closed [--restore-global]
//
// THREAT MODEL. The model (the Codex session) may be able to write anywhere inside the pilot dir and probably the OS temp dir. It must not be
// able to make the OPERATOR's commands write or delete outside the pilot dir, or fake a clean teardown. Hence:
//  * pilot-state.json is UNTRUSTED: schema-validated; no path, hash, platform or executable it names is used for any action or verdict.
//  * the trust anchor for the global config is the SHA-256 the OPERATOR saw printed by `setup` (--expect-sha256): status/teardown compare the
//    current global config AND the backup against it; the copy written under snapshot/ is a convenience and is never read.
//  * before reading or copying anything under state/ or project/, the tree is walked with lstat (read only): only plain files (one link) and
//    plain directories, every realpath inside the pilot dir. Copies are made by an explicit walker, files are opened with O_NOFOLLOW where the
//    OS has it, and every write is O_CREAT|O_EXCL (+O_NOFOLLOW) on a random name, then renamed.
//  * NOTHING IS EVER DELETED BY WALKING A TREE. The script deletes only the entries it created itself, each recorded at creation time by
//    relative name AND (dev, ino), together with the (dev, ino) of its parent folder. Immediately before each unlink/rmdir it re-walks the
//    path component by component (lstat: no link or junction anywhere, the parent's (dev, ino) as recorded) and lstats the entry (a plain
//    single-link file or a plain folder with the recorded (dev, ino)). A link, junction, hard link or replaced folder ABORTS with no further
//    deletion; a replaced plain file is not ours any more and is left in place. Folders are removed only while empty (rmdir). Everything else (whatever Desktop, the MCP server or the model wrote) is left in place, and teardown prints the exact
//    commands for the operator to remove the pilot directory by hand once Desktop is quit.
//  * residual (documented in the README): Node has no unlinkat, so a microsecond window between the last check and each unlink remains, and a
//    process that can write the pilot dir can still tamper with files before teardown.
// It NEVER edits the global Codex config on its own (only `teardown --restore-global`, explicitly, with the operator's hash) and never deletes it.
//
// Exit: 0 ok · 1 a check failed / global config differs · 2 usage, refused or unexpected error · 3 operator input needed (nothing was done).
import { spawn } from 'node:child_process';
import {
  lstatSync, mkdirSync, readdirSync, mkdtempSync, rmdirSync, unlinkSync, renameSync, realpathSync, readFileSync,
  chmodSync, openSync, readSync, writeSync, closeSync, fsyncSync, fstatSync, constants as FS,
} from 'node:fs';
import { join, isAbsolute, resolve, sep, basename, dirname, relative } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { randomBytes, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Inbox, inboxRootFor, npubToHex } from '../../../lib/a2a-inbox.mjs';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const MCP = join(REPO, 'lib', 'a2a-mcp.mjs');
const STATE_FILE = 'pilot-state.json';
const MARKER = '.a2a-pilot-id';
const SNAP_FILE = 'global-config.toml';
const SNAP_SHA = 'global-config.sha256';   // convenience copy of the printed hash: NEVER read by this script
const THREAD_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const DIR_RE = /^a2a-pilot-[A-Za-z0-9]{6}$/;   // mkdtemp('a2a-pilot-') -> 6 random alphanumerics
const KIT_CMD = 'node docs/kits/mcp-scoped-pilot/pilot.mjs';
const COMMANDS = ['setup', 'inject', 'verify', 'status', 'teardown'];
const O_NOFOLLOW = FS.O_NOFOLLOW || 0;   // undefined on Windows: O_EXCL plus the lstat checks remain
const MAX_ENTRIES = 20000;
const MAX_RECORDS = 2000;   // entries the kit itself creates: a few dozen in practice
export const USAGE = `usage (from the repository root):
  ${KIT_CMD} setup    --peer <64-hex|npub> [--thread <id>]
  ${KIT_CMD} inject   --pilot <DIR>
  ${KIT_CMD} verify   --pilot <DIR>
  ${KIT_CMD} status   --pilot <DIR> --expect-sha256 <SHA-256 printed by setup | none>
  ${KIT_CMD} teardown --pilot <DIR> --expect-sha256 <SHA-256 printed by setup | none> --desktop-closed [--restore-global]
`;
const OPTIONS = { setup: ['peer', 'thread'], inject: ['pilot', 'state'], verify: ['pilot'], status: ['pilot', 'expect-sha256'], teardown: ['pilot', 'expect-sha256', 'restore-global', 'desktop-closed'] };
const FLAGS = ['restore-global', 'desktop-closed'];
const DESKTOP_ACK = 'Before teardown: QUIT Codex Desktop completely (not just the window) and end any codex process that uses the pilot project, then pass --desktop-closed.';

export class PilotError extends Error { constructor(msg, code = 2) { super(msg); this.exitCode = code; } }
const refuse = (m, c = 2) => { throw new PilotError(m, c); };
const rp = (p) => realpathSync.native(p);
const isStr = (v) => typeof v === 'string';
// The platform: always the real one. A test-only override (for the Windows code-home rule on Linux CI) comes from the OPERATOR's environment,
// never from the state file.
export const hostPlatform = (env = process.env) => (env.A2A_PILOT_TEST_PLATFORM === 'win32' ? 'win32' : process.platform);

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
  return String(text).split('\n').map((raw) => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;   // CRLF (Windows) files: the regexes below must see the line without \r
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

// ---- terminal-safe names: a hostile file name must not move the cursor, erase lines or fake output -----------------------------------------
export function esc(s, max = 160) {
  let o = '';
  for (const ch of String(s)) {
    const c = ch.codePointAt(0);
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) o += `\\x${c.toString(16).padStart(2, '0')}`;   // ESC, CR, LF, BEL, C1 controls ...
    else if ((c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069) || c === 0x200e || c === 0x200f || c === 0x2028 || c === 0x2029 || c === 0xfeff) o += `\\u${c.toString(16).padStart(4, '0')}`;
    else o += ch;
    if (o.length > max) return `${o.slice(0, max)}...`;
  }
  return o;
}
// ---- link-refusing filesystem primitives (everything under the pilot dir goes through these) ---------------------------------------------
const nameIn = (dir, p) => esc(relative(dir, p) || '.');   // messages only ever name paths RELATIVE to the pilot dir, escaped
// p must resolve to itself (no link in any component) and lie inside dir
function assertReal(dir, p) {
  let r; try { r = rp(p); } catch (e) { if (e.code === 'ENOENT') refuse(`refusing: ${nameIn(dir, p)} vanished while being checked (is something still using the pilot?)`); throw e; }
  if (!samePath(r, p) || !isInside(r, dir)) refuse(`refusing: ${nameIn(dir, p)} resolves outside the pilot dir or through a link/junction. Nothing was changed`);
}
// Walk a tree with lstat: only plain directories and plain single-link files, each resolving inside dir. Absent root: fine.
export function validateTree(dir, root, what) {
  let ls; try { ls = lstatSync(root); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  let count = 0;
  const walk = (p, l) => {
    if (++count > MAX_ENTRIES) refuse(`refusing: the ${what} holds too many entries`);
    const n = nameIn(dir, p);
    if (l.isSymbolicLink()) refuse(`refusing: ${n} is a link or junction (the ${what} may hold only plain files and folders). Nothing was changed; inspect it and remove it by hand`);
    if (l.isDirectory()) { assertReal(dir, p); for (const c of readdirSync(p)) { const cp = join(p, c); walk(cp, lstatSync(cp)); } return; }
    if (!l.isFile()) refuse(`refusing: ${n} is not a plain file (the ${what} may hold only plain files and folders). Nothing was changed`);
    if (l.nlink > 1) refuse(`refusing: ${n} is a hard link (it has ${l.nlink} names). Nothing was changed; inspect it and remove it by hand`);
    assertReal(dir, p);
  };
  walk(root, ls);
}
// Read a plain single-link file inside dir, opened without following a final link; the opened file must be the one lstat saw.
export function readPlain(dir, f, max, what = 'file') {
  const l = lstatSync(f);
  if (l.isSymbolicLink() || !l.isFile() || l.nlink > 1) refuse(`refusing: the ${what} (${nameIn(dir, f)}) is a link or not a plain file`);
  if (l.size > max) refuse(`refusing: the ${what} (${nameIn(dir, f)}) is too large`);
  assertReal(dir, f);
  const fd = openSync(f, FS.O_RDONLY | O_NOFOLLOW);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.nlink > 1 || s.size > max || (l.ino && s.ino && (s.ino !== l.ino || s.dev !== l.dev))) refuse(`refusing: the ${what} (${nameIn(dir, f)}) changed while being read`);
    const buf = Buffer.alloc(s.size); let off = 0;
    while (off < s.size) { const r = readSync(fd, buf, off, s.size - off, off); if (!r) break; off += r; }
    return buf.subarray(0, off);
  } finally { closeSync(fd); }
}
const readPlainOrNull = (dir, f, max, what) => { try { return readPlain(dir, f, max, what); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
// Write all of data (writeSync may write less than asked: its return value is checked).
function writeAll(fd, data) {
  const b = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
  let off = 0;
  while (off < b.length) { const n = writeSync(fd, b, off, b.length - off); if (!(n > 0)) throw Object.assign(new Error('short write'), { code: 'EIO', syscall: 'write' }); off += n; }
}
// Create a NEW file (never through an existing name or link). Returns the (dev, ino) of the file actually written (from the open fd).
export function writeNew(f, data) {
  const fd = openSync(f, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | O_NOFOLLOW, 0o600);
  try { writeAll(fd, data); fsyncSync(fd); return idOf(fstatSync(fd, { bigint: true })); } finally { closeSync(fd); }
}
// Replace dir/name atomically: a random new temp name (O_EXCL|O_NOFOLLOW), fsync, rename. Refuses if the target is a link or not a plain file.
export function writeAtomic(dir, name, data) {
  const f = join(dir, name); const t = join(dir, `.${name}.${randomBytes(8).toString('hex')}.tmp`);
  writeNew(t, data);
  let l = null; try { l = lstatSync(f); } catch (e) { if (e.code !== 'ENOENT') { unlinkSync(t); throw e; } }
  if (l && (l.isSymbolicLink() || !l.isFile())) { unlinkSync(t); refuse(`refusing: ${name} is a link or not a plain file; nothing was written`); }
  renameSync(t, f);
}
// ---- the creation record: the ONLY thing deletion is driven by ------------------------------------------------------------------------------
// An entry is { rel, type: 'f'|'d', dev, ino, pdev, pino }: its path RELATIVE to the pilot dir ('/'-separated, plain name components only),
// its own (dev, ino) and its parent folder's (dev, ino), all taken when the kit created it. The record is kept in pilot-state.json, which the
// model may edit: that is harmless, because a rel can only name a path inside the pilot dir, every component is re-checked (no link, plain
// folder, inside the pilot dir after realpath) and the pilot dir itself must still have the (dev, ino) recorded at setup; a forged entry can
// at most make the kit delete a plain file INSIDE the pilot dir, which that writer could delete itself.
export class Tampered extends PilotError { constructor(msg) { super(msg, 2); } }
const bst = (p) => lstatSync(p, { bigint: true });
const idOf = (l) => ({ dev: String(l.dev), ino: String(l.ino) });
const sameId = (l, r) => !!r && r.ino !== '0' && String(l.dev) === r.dev && String(l.ino) === r.ino;   // ino 0: no usable identity -> never equal
const NAME_RE = /^[A-Za-z0-9._@+-]{1,255}$/;
const DIGITS = /^[0-9]{1,40}$/;
export const relOk = (rel) => isStr(rel) && rel.length <= 1024 && rel.split('/').length <= 16 && rel.split('/').every((c) => NAME_RE.test(c) && c !== '.' && c !== '..');
const relOf = (dir, p) => relative(dir, p).split(sep).join('/');
// Walk dir -> rel component by component with lstat; returns the parent folder's path and (dev, ino) and the target path. Throws Tampered.
function walkTo(dir, rootId, rel, what) {
  if (!relOk(rel)) throw new Tampered(`${what} ABORTED: the record names an unexpected path (${esc(rel)}). Nothing further was deleted`);
  const parts = rel.split('/'); let cur = dir; let l = bst(cur);
  if (l.isSymbolicLink() || !l.isDirectory() || !sameId(l, rootId)) throw new Tampered(`${what} ABORTED: the pilot directory is not the one setup created (moved, replaced or a link). Nothing further was deleted`);
  for (const c of parts.slice(0, -1)) {
    cur = join(cur, c);
    try { l = bst(cur); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    if (l.isSymbolicLink() || !l.isDirectory()) throw new Tampered(`${what} ABORTED: ${nameIn(dir, cur)} is now a link, a junction or not a folder. Nothing further was deleted`);
  }
  try { assertReal(dir, cur); } catch (e) { if (e instanceof PilotError) throw new Tampered(`${what} ABORTED: ${e.message}`); throw e; }
  return { parent: cur, parentId: idOf(l), target: join(cur, parts[parts.length - 1]) };
}
// Record an entry the kit has JUST created (its parent's identity is taken now, by walking the path; the file's own identity can be passed
// from the fd it was written through).
export function recordEntry(dir, rootId, p, fileId = null) {
  const rel = relOf(dir, p); const w = walkTo(dir, rootId, rel, 'recording');
  if (!w) refuse(`refusing: ${esc(rel)} vanished right after it was created`);
  const l = bst(w.target);
  if (l.isSymbolicLink() || !(l.isDirectory() || (l.isFile() && l.nlink === 1n))) refuse(`refusing: ${esc(rel)} is not a plain file or folder right after it was created`);
  const id = idOf(l);
  if (fileId && (fileId.dev !== id.dev || fileId.ino !== id.ino)) refuse(`refusing: ${esc(rel)} was replaced right after it was created`);
  return { rel, type: l.isDirectory() ? 'd' : 'f', ...id, pdev: w.parentId.dev, pino: w.parentId.ino };
}
// Delete exactly the recorded entries: files first, then folders deepest first and only while empty. Before EACH unlink/rmdir: the path is
// re-walked (no link anywhere, every component inside the pilot dir), the parent's (dev, ino) must be the recorded one, and the entry must be a
// plain single-link file / plain folder with the recorded (dev, ino). A link, junction, hard link or replaced folder anywhere: Tampered, no
// further deletion. A different plain single-link file under a recorded name is not ours any more: left in place. An entry already gone is
// skipped. hooks.afterUnlink(n, rel) runs after the n-th removal (tests use it to race the deletion).
export function removeRecorded(dir, rootId, entries, what, hooks = {}) {
  const files = entries.filter((e) => e.type === 'f');
  const dirs = entries.filter((e) => e.type === 'd').sort((a, b) => b.rel.split('/').length - a.rel.split('/').length);
  const kept = []; let n = 0;
  for (const e of [...files, ...dirs]) {
    const w = walkTo(dir, rootId, e.rel, what);
    if (!w) continue;   // a parent folder is already gone, so is the entry
    if (w.parentId.dev !== e.pdev || w.parentId.ino !== e.pino || e.pino === '0') throw new Tampered(`${what} ABORTED: the folder holding ${esc(e.rel)} is not the one the kit created (it was replaced). Nothing further was deleted`);
    let l; try { l = bst(w.target); } catch (err) { if (err.code === 'ENOENT') continue; throw err; }
    if (e.type === 'f') {
      if (l.isSymbolicLink() || !l.isFile() || l.nlink !== 1n) throw new Tampered(`${what} ABORTED: ${esc(e.rel)} is no longer the file the kit created (now a link, a junction, a hard link or not a plain file). Nothing further was deleted`);
      // a DIFFERENT plain file under the same name (the MCP server rewrites some of its files by rename): not ours any more, left in place
      if (!sameId(l, e)) { kept.push(e.rel); continue; }
      unlinkSync(w.target);
    } else {
      if (l.isSymbolicLink() || !l.isDirectory() || !sameId(l, e)) throw new Tampered(`${what} ABORTED: ${esc(e.rel)} is no longer the folder the kit created (a link, a junction, or a replaced folder). Nothing further was deleted`);
      try { rmdirSync(w.target); } catch (err) { if (err.code === 'ENOTEMPTY' || err.code === 'EEXIST') { kept.push(e.rel); continue; } throw err; }
    }
    n++; if (hooks.afterUnlink) hooks.afterUnlink(n, e.rel);
  }
  return { removed: n, kept };
}
// Copy a tree with an explicit walker: every entry is lstat-checked, links refused, files read with readPlain and written with writeNew.
// Every folder and file it creates is recorded into `made` (see recordEntry), so the copy can later be deleted entry by entry.
export function copyTree(dir, src, dst, skip = [], made = null, rootId = null) {
  assertReal(dir, src);
  mkdirSync(dst, { mode: 0o700 });   // the destination must be new
  if (made) made.push(recordEntry(dir, rootId, dst));
  for (const n of readdirSync(src)) {
    if (skip.includes(n)) continue;
    if (!NAME_RE.test(n)) refuse(`refusing: ${nameIn(dir, join(src, n))} has an unexpected name; nothing was copied past it`);
    const s = join(src, n); const d = join(dst, n); const l = lstatSync(s);
    if (l.isSymbolicLink()) refuse(`refusing: ${nameIn(dir, s)} is a link or junction; nothing was copied past it`);
    if (l.isDirectory()) { copyTree(dir, s, d, [], made, rootId); continue; }
    if (!l.isFile()) refuse(`refusing: ${nameIn(dir, s)} is not a plain file`);
    const id = writeNew(d, readPlain(dir, s, 16 * 1024 * 1024, 'state file'));
    if (made) made.push(recordEntry(dir, rootId, d, id));
  }
}
// Read-only listing (lstat, never follows a link) of the relative paths under root, for messages and for recording; bounded.
function listRel(dir, root, max = MAX_ENTRIES) {
  const out = [];
  const walk = (p) => {
    let l; try { l = lstatSync(p); } catch { return; }
    if (out.length >= max) return;
    out.push(relOf(dir, p));
    if (l.isDirectory() && !l.isSymbolicLink()) { let ns = []; try { ns = readdirSync(p); } catch { return; } for (const c of ns) walk(join(p, c)); }
  };
  walk(root);
  return out;
}

// ---- state file (UNTRUSTED input) ---------------------------------------------------------------------------------------------------------
const PLATFORMS = ['win32', 'darwin', 'linux', 'freebsd', 'openbsd', 'netbsd', 'sunos', 'aix', 'android', 'posix'];
const STATE_KEYS = ['v', 'platform', 'createdAt', 'pilotId', 'peer', 'thread', 'id', 'ref', 'node', 'injected', 'configSha', 'global', 'root', 'files'];
const ENTRY_KEYS = ['rel', 'type', 'dev', 'ino', 'pdev', 'pino'];
export function validateState(st) {
  const bad = (w) => refuse(`refusing: the pilot state file is not valid (${w}). It may have been edited; nothing was changed`);
  if (!st || typeof st !== 'object' || Array.isArray(st)) bad('not an object');
  for (const k of Object.keys(st)) if (!STATE_KEYS.includes(k)) bad(`unknown field ${JSON.stringify(k.slice(0, 40))}`);
  if (st.v !== 1) bad('version');
  if (!PLATFORMS.includes(st.platform)) bad('platform');   // informational only: never used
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
  const r = st.root;
  if (!r || typeof r !== 'object' || Array.isArray(r) || Object.keys(r).sort().join() !== 'dev,ino' || !DIGITS.test(r.dev) || !DIGITS.test(r.ino)) bad('root');
  if (!Array.isArray(st.files) || st.files.length > MAX_RECORDS) bad('files');
  const seen = new Set();
  for (const e of st.files) {
    if (!e || typeof e !== 'object' || Array.isArray(e) || Object.keys(e).length !== ENTRY_KEYS.length || !ENTRY_KEYS.every((k) => k in e)) bad('files: entry');
    if (!relOk(e.rel) || seen.has(e.rel) || !['f', 'd'].includes(e.type) || !['dev', 'ino', 'pdev', 'pino'].every((k) => DIGITS.test(e[k]))) bad('files: entry');
    seen.add(e.rel);
  }
  return st;
}
const peerHex = (v) => { const q = String(v || '').trim().toLowerCase(); const h = /^[0-9a-f]{64}$/.test(q) ? q : npubToHex(q); if (!h) refuse('--peer must be a 64-hex key or an npub'); return h; };
// The pilot dir must be a plain (non-link) directory named a2a-pilot-XXXXXX DIRECTLY inside the OS temp dir, holding a marker whose random id
// equals the state file's pilotId. All paths are recomputed from that dir; the state file's own paths are never used for any action.
function loadPilot(opt) {
  if (!isStr(opt.pilot) || !isAbsolute(opt.pilot)) refuse('--pilot must be the absolute path that `setup` printed');
  const given = resolve(opt.pilot);
  let ls; try { ls = lstatSync(given); } catch { refuse('no pilot directory there (run setup first, or the pilot was torn down)'); }
  if (ls.isSymbolicLink() || !ls.isDirectory()) refuse('refusing: the pilot path is a link/junction or not a directory');
  const dir = rp(given);
  if (!samePath(dir, given)) refuse('refusing: the pilot path goes through a link (pass the exact path that setup printed)');
  if (!DIR_RE.test(basename(dir))) refuse('refusing: not a pilot directory (its name must be a2a-pilot-XXXXXX)');
  if (!samePath(dirname(dir), rp(tmpdir()))) refuse('refusing: the pilot directory is not directly inside the OS temp dir');
  const rd = (f, max, what) => { try { return readPlain(dir, join(dir, f), max, what).toString('utf-8'); } catch (e) { if (e.code === 'ENOENT') refuse(`no ${what} there (run setup first, or the pilot was torn down)`); throw e; } };
  let st; const raw = rd(STATE_FILE, 64 * 1024, 'pilot state file'); try { st = JSON.parse(raw); } catch { refuse('unrecognised pilot state file'); }
  validateState(st);
  if (rd(MARKER, 256, 'pilot marker').trim() !== st.pilotId) refuse('refusing: the pilot marker does not match the state file');
  return { dir, st, project: join(dir, 'project'), state: join(dir, 'state'), snap: join(dir, 'snapshot') };
}
// The global config this run would touch: recomputed from the environment; it must EQUAL what setup recorded (else refuse).
function globalOf(P, env) {
  const platform = hostPlatform(env);
  const target = join(codexHomeOf(env, platform), 'config.toml'); const g = P.st.global;
  if (!samePath(g.path, target, platform)) refuse(`refusing: the state file names a different global config than this run's (${target}). Run from the same account and environment as setup (CODEX_HOME, HOME/USERPROFILE)`);
  return { target, backup: join(P.snap, SNAP_FILE) };
}
const saveState = (dir, st) => writeAtomic(dir, STATE_FILE, JSON.stringify(st, null, 2));
const hashOfGlobal = (f) => { try { return sha256(readFileSync(f)); } catch (e) { if (e.code === 'ENOENT') return 'none'; throw e; } };
const tryChmod = (p, m) => { try { chmodSync(p, m); } catch { /* not supported here (e.g. Windows) */ } };
// The operator's typed anchor: 64 hex (any case) or `none` (there was no global config at setup).
function expectOf(opt) {
  if (opt['expect-sha256'] === undefined) return null;
  const v = String(opt['expect-sha256']).trim().toLowerCase();
  if (v !== 'none' && !HEX64.test(v)) refuse('--expect-sha256 must be the 64-hex SHA-256 that setup printed, or `none` if setup said there was no global config');
  return v;
}
// Nothing hash-like is printed here: a hash of the CURRENT config (or of anything in the pilot dir) could be typed back and fake a verdict.
const needHash = (P, cmd, out) => {
  out(`--expect-sha256 is required: no verdict was made and nothing was changed.\nRun with the key printed by setup (from your own notes):\n  ${KIT_CMD} ${cmd} --pilot "${P.dir}" --expect-sha256 <the key printed by setup>${cmd === 'teardown' ? ' --desktop-closed' : ''}`);
  return 3;
};
// Compare the current global config AND the backup against the operator's anchor.
function globalVerdict(P, G, want) {
  const now = hashOfGlobal(G.target);
  const bk = readPlainOrNull(P.dir, G.backup, 64 * 1024 * 1024, 'backup');
  const bkHash = bk ? sha256(bk) : 'none';
  return { now, bk, bkHash, ok: now === want && bkHash === want };
}

// ---- setup --------------------------------------------------------------------------------------------------------------------------------
export function setup(opt, env = process.env) {
  const platform = hostPlatform(env);
  const peer = peerHex(opt.peer);
  if (opt.thread !== undefined && !THREAD_RE.test(String(opt.thread))) refuse('--thread must be a short token');
  const codexHome = codexHomeOf(env, platform); const globalCfg = join(codexHome, 'config.toml');
  // realpath.native: the long, canonical form (no Windows 8.3 short names), the same form every later command recomputes
  const dir = rp(mkdtempSync(join(tmpdir(), 'a2a-pilot-'))); tryChmod(dir, 0o700);
  if (!DIR_RE.test(basename(dir)) || !samePath(dirname(dir), rp(tmpdir()))) refuse('refusing: unexpected temp dir layout');
  const root = idOf(bst(dir)); const files = [];   // the creation record: everything below is recorded as it is made
  const mkd = (d) => { mkdirSync(d, { mode: 0o700 }); tryChmod(d, 0o700); files.push(recordEntry(dir, root, d)); };
  const mkf = (f, data) => files.push(recordEntry(dir, root, f, writeNew(f, data)));
  const project = join(dir, 'project'); const state = join(dir, 'state'); const snap = join(dir, 'snapshot');
  for (const d of [project, state, snap]) mkd(d);
  if (isInside(dir, codexHome, platform) || isInside(codexHome, dir, platform)) refuse('refusing: the temp dir overlaps the Codex home');
  const pilotId = randomBytes(16).toString('hex'); mkf(join(dir, MARKER), `${pilotId}\n`);
  // 1. back up the global config BEFORE anything else. The global file itself is only read.
  let buf = null; try { buf = readFileSync(globalCfg); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const existed = buf !== null; const sum = existed ? sha256(buf) : null; const backup = existed ? join(snap, SNAP_FILE) : null;
  if (existed) { mkf(backup, buf); if (sha256(readPlain(dir, backup, 64 * 1024 * 1024, 'backup')) !== sum) refuse('backup verification failed', 1); }
  mkf(join(snap, SNAP_SHA), `${sum || 'none'}\n`);   // convenience copy only: never read back
  // 2. the project config entry (the ref is chosen now, so the registered entry can carry it; `inject` uses the same message id)
  const id = randomBytes(32).toString('hex'); const ref = id.slice(0, 20); const node = process.execPath;
  if (!isAbsolute(node)) refuse('the Node executable path is not absolute');
  const text = tomlEntry({ node, state, ref, peer, thread: opt.thread });
  const cdir = join(project, '.codex'); mkd(cdir);
  mkf(join(cdir, 'config.toml'), text);
  const st = { v: 1, platform, createdAt: new Date().toISOString(), pilotId, peer, thread: opt.thread || null, id, ref, node, injected: false,
    configSha: sha256(text), global: { path: globalCfg, existed, sha256: sum, backup }, root, files };
  saveState(dir, st);
  return { dir, project, state, ref, globalCfg, existed, sum, text };
}

// ---- inject -------------------------------------------------------------------------------------------------------------------------------
export function inject(opt) {
  const P = loadPilot(opt); const { st } = P;
  if (st.injected) refuse('refusing: this pilot already holds its one synthetic message (set up a fresh pilot)');
  validateTree(P.dir, P.state, 'state root');
  // the target must be INSIDE the disposable state root after realpath
  const root = rp(P.state); let target;
  try { target = rp(isStr(opt.state) ? opt.state : P.state); } catch { refuse('--state does not exist'); }
  if (!isInside(target, root)) refuse('refusing: the target is outside the disposable state root');
  if (readPlainOrNull(P.dir, join(target, '.claude', 'agent', 'identity.json'), 1 << 20, 'identity') !== null) refuse('refusing: this state root holds an identity — the pilot needs a DISPOSABLE state root without keys');
  const before = new Set([...listRel(P.dir, P.state), ...st.files.map((e) => e.rel)]);   // entries NOT made by this inject are never recorded
  // create the inbox tree ourselves; every component must be a plain directory inside the disposable root
  const iroot = inboxRootFor(target);
  { let cur = target; for (const part of ['.claude', 'agent', 'a2a']) { cur = join(cur, part); let ls = null; try { ls = lstatSync(cur); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (ls && (ls.isSymbolicLink() || !ls.isDirectory())) refuse('refusing: the inbox path leaves the disposable state root (a component is not a plain directory)');
    if (!ls) mkdirSync(cur, { mode: 0o700 }); assertReal(P.dir, cur); } }
  if (!isInside(rp(iroot), root)) refuse('refusing: the inbox path leaves the disposable state root');
  try { if (readdirSync(join(iroot, 'inbox')).some((n) => n.endsWith('.json'))) refuse('refusing: the disposable inbox already holds a message'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const ib = new Inbox(iroot); const id = st.id;
  const text = 'Synthetic pilot message. Please answer with one short sentence that contains the word PONG.';
  ib.put({ id, type: 'dm', from: st.peer, to: 'synthetic-pilot', body: JSON.stringify({ a2a: 1, kind: 'a2a.message', id: `pilot-${id.slice(0, 12)}`, text }), wrap_created_at: Math.floor(Date.now() / 1000) }, { route: 'synthetic' });
  ib.stage(id, 'classified', { reason: 'synthetic_pilot' });
  ib.stage(id, 'queued', { verdict: { wake: false, kind: 'a2a.message', skill: '', inReplyTo: '', noReply: false, synthetic: true } });
  ib.stage(id, 'leased'); ib.stage(id, 'dispatched', { reason: 'synthetic_pilot' });   // past `queued`: no worker would ever pick it up
  // record what this inject created, right now (an entry that is not a plain file/folder inside the pilot dir is simply not recorded, so
  // it is never deleted by the kit)
  for (const rel of listRel(P.dir, P.state)) {
    if (before.has(rel) || st.files.length >= MAX_RECORDS) continue;
    try { st.files.push(recordEntry(P.dir, st.root, join(P.dir, ...rel.split('/')))); } catch (e) { if (!(e instanceof PilotError)) throw e; }
  }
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
const canon = (o) => JSON.stringify(o, o && typeof o === 'object' ? Object.keys(o).sort() : undefined);
const parseJson = (b) => { try { return JSON.parse(b.toString('utf-8')); } catch { return null; } };

// ---- verify -------------------------------------------------------------------------------------------------------------------------------
// Validates state/ and project/ (no links), copies the inbox with a link-refusing walker into a fresh random dir (mkdtemp, mode 0700) INSIDE
// the pilot dir, and runs the probe there (the probe spends the reply; the pilot's one real reply stays unused). Afterwards exactly the files
// and folders the copier created are deleted (removeRecorded: identity-checked, folders only while empty); whatever the probe server wrote is
// left in place, named, and goes with the pilot dir.
export const VERIFY_CHECKS = 16;   // +1 once the Desktop session has answered (the real-answer check)
export async function verify(opt, out = (l) => console.log(l), hooks = {}) {
  const P = loadPilot(opt); const { st } = P;
  if (!st.injected) refuse('run `inject` first');
  validateTree(P.dir, P.state, 'state root'); validateTree(P.dir, P.project, 'project folder');
  const srcInbox = inboxRootFor(P.state); assertReal(P.dir, srcInbox);
  let failed = 0; const check = (name, ok) => { out(`${ok ? 'PASS' : 'FAIL'} ${name}`); if (!ok) failed++; };
  const cfg = readPlainOrNull(P.dir, join(P.project, '.codex', 'config.toml'), 1 << 20, 'project config');
  const entry = tomlEntry({ node: process.execPath, state: P.state, ref: st.ref, peer: st.peer, thread: st.thread });
  const intact = !!cfg && sha256(cfg) === st.configSha && st.configSha === sha256(entry);
  check('registered config entry is intact (matches what setup wrote, with this Node)', intact);
  if (!intact) out('NOTE run verify with the same Node executable that ran setup; a different entry means the registered server is not the one probed');
  const made = [];   // every folder and file the copier creates, with its identity: the ONLY things verify deletes
  const scratch = mkdtempSync(join(P.dir, '.probe-')); tryChmod(scratch, 0o700); assertReal(P.dir, scratch);
  made.push(recordEntry(P.dir, st.root, scratch));
  const copy = join(scratch, 'state'); const replyRoot = join(scratch, 'reply-state');
  const ref = st.ref; const peer = st.peer; const decoy = randomBytes(32).toString('hex');
  let probeStamp = null; let probeText = null;
  try {
    { let cur = copy; mkdirSync(cur, { mode: 0o700 }); made.push(recordEntry(P.dir, st.root, cur));
      for (const part of ['.claude', 'agent']) { cur = join(cur, part); mkdirSync(cur, { mode: 0o700 }); made.push(recordEntry(P.dir, st.root, cur)); } }
    copyTree(P.dir, srcInbox, inboxRootFor(copy), ['session-answers'], made, st.root);   // the copy starts unanswered even after a live answer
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
        probeText = `PONG ${randomBytes(8).toString('hex')} ${'\u{1F600}'.repeat(2000)}`;   // 2022 code points: within the cap; unique per run
        const ok1 = await c.call('a2a_reply', { ref, text: probeText });
        check('first reply recorded (cap counts code points)', ok1.isError === false);
        const ok2 = await c.call('a2a_reply', { ref, text: 'second' });
        check('repeated reply refused', ok2.isError === true && /already answered/.test(ok2.text));
        check('no paths in any output', [w1, w2, w3, r1, big, fat, ok1, ok2].every(clean));
        // the stamp the server wrote IN THE COPY, read back without following links; it becomes the expected stamp for the real answer
        validateTree(P.dir, scratch, 'probe copy');
        const pa = parseJson(readPlainOrNull(P.dir, join(inboxRootFor(copy), 'session-answers', `${st.id}.json`), 1 << 20, 'probe answer') || Buffer.from('null'));
        const s = pa && pa.stamp;
        const okProbe = !!s && s.server === 'a2a-scoped' && s.ref === ref && s.peer === peer && pa.text === probeText && pa.via === 'reply';
        if (okProbe) probeStamp = s;
        check('server-written answer carries its provenance stamp', okProbe);
      }
    } finally { const code = await c.close(); check('server exits cleanly on stdin close', code === 0); }
    if (!st.thread) {   // a bound message that is itself a peer REPLY: answering it must be refused (no reply-to-reply loops)
      putSynthetic(new Inbox(inboxRootFor(replyRoot)), st.id, peer, 'a2a.reply', 'a peer reply');
      const c2 = client(argsFor(replyRoot));
      try {
        await c2.init(); const rr = await c2.call('a2a_reply', { ref, text: 'reply to a reply' });
        let none = false; try { lstatSync(join(inboxRootFor(replyRoot), 'session-answers', `${st.id}.json`)); } catch (e) { none = e.code === 'ENOENT'; }
        check('reply to a peer reply refused (nothing recorded)', rr.isError === true && /cannot reply to a reply/.test(rr.text) && clean(rr) && none);
      } finally { await c2.close(); }
    }
  } finally {
    const r = removeRecorded(P.dir, st.root, made, 'verify cleanup', hooks);   // throws Tampered (no further deletion) on any mismatch
    if (r.kept.length) {
      const left = listRel(P.dir, scratch, 400);
      out(`NOTE left in place inside the pilot dir (${left.length} entries written by the probe server or not created by verify's copier; they are removed with the pilot dir by hand after teardown): ${left.slice(0, 8).map((x) => esc(x, 120)).join(', ')}${left.length > 8 ? ', ...' : ''}`);
    }
  }
  // the REAL answer (after the Desktop session answered): its stamp must EQUAL the one the probe's own server run produced, and it must not be
  // the probe's answer. A bare file proves nothing; even a matching stamp is public data (README "Unverified").
  validateTree(P.dir, P.state, 'state root');
  const realBuf = readPlainOrNull(P.dir, join(srcInbox, 'session-answers', `${st.id}.json`), 1 << 20, 'real answer');
  if (realBuf) {
    const a = parseJson(realBuf);
    if (!probeStamp) out('NOTE the real answer cannot be checked: the probe produced no stamp to compare with (a --thread pilot, or a failed probe)');
    const okStamp = !!probeStamp && !!a && !!a.stamp && canon(a.stamp) === canon(probeStamp) && a.via === 'reply' && isStr(a.text) && a.text !== probeText;
    check('the pilot\'s real answer carries the server stamp (a file without it was not written by the scoped server)', okStamp);
    if (!okStamp) out('NOTE an answer file without the expected stamp may have been hand-written by the model: see "Unverified" in the README');
    else out('NOTE the stamp holds only public fields (server, ref, peer): it is not authorship proof; it means something only if the sandbox is shown to block writes to state/ (README "Unverified")');
  } else out('NOTE no real answer recorded yet (the pilot\'s one reply is unused)');
  out(failed ? `${failed} check(s) FAILED` : 'all checks passed');
  return failed;
}

// ---- status / teardown --------------------------------------------------------------------------------------------------------------------
// Returns { code, report } (code 3 = --expect-sha256 missing: no verdict). The verdict compares against the OPERATOR's hash only.
export function status(opt, env = process.env, out = (l) => console.log(l)) {
  const P = loadPilot(opt); const { st } = P; const G = globalOf(P, env);
  const want = expectOf(opt);
  if (!want) return { code: needHash(P, 'status', out), report: null };
  validateTree(P.dir, P.state, 'state root'); validateTree(P.dir, P.project, 'project folder'); validateTree(P.dir, P.snap, 'snapshot folder');
  const exists = (f) => { try { lstatSync(f); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; } };
  const v = globalVerdict(P, G, want);
  const report = {
    pilot: P.dir, ref: st.ref, thread: st.thread, injected: st.injected,
    projectConfig: exists(join(P.project, '.codex', 'config.toml')), stateRoot: exists(P.state),
    answerRecorded: exists(join(inboxRootFor(P.state), 'session-answers', `${st.id}.json`)),
    globalConfig: v.now === want ? 'unchanged (matches the SHA-256 you typed)' : 'DIFFERS from the SHA-256 you typed',
    backup: v.bkHash === want ? 'matches the SHA-256 you typed' : 'DIFFERS from the SHA-256 you typed',
  };
  out(JSON.stringify(report, null, 2));
  return { code: v.ok ? 0 : 1, report };
}
// One manual step for everything the kit did not create (written by Desktop, the MCP server, verify's probe server, or the model).
// Quoting: PowerShell and POSIX get SINGLE-quoted literals (no `$...` / backtick expansion; an embedded ' is doubled / closed-escaped-reopened);
// PowerShell uses -LiteralPath (no wildcard expansion). cmd keeps double quotes (cmd has no single-quote literal).
export const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;
export const shQuote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
export function manualRemoval(dir) {
  const ps = psQuote(dir); const sh = shQuote(dir); const cq = `"${dir}"`;
  return `ONE MANUAL STEP LEFT: the pilot directory still holds files the kit did not create (written by Codex Desktop, the MCP server, verify's
probe server, or something else). The kit does not delete them. AFTER confirming Codex Desktop is fully quit and no codex process runs:
1. check that it contains no junction or symlink (no output = none; if one is listed, delete THAT link on its own first, never its target):
     PowerShell: Get-ChildItem -LiteralPath ${ps} -Recurse -Force -Attributes ReparsePoint
     cmd:        dir /s /b /a:l ${cq}
     POSIX:      find ${sh} -type l
2. then remove the pilot directory. Windows: use cmd FIRST (rmdir /s does not follow junctions); PowerShell 5.1's Remove-Item -Recurse
   only if cmd is unavailable and step 1 printed nothing:
     cmd:        rmdir /s /q ${cq}
     POSIX:      rm -rf -- ${sh}
     PowerShell: Remove-Item -LiteralPath ${ps} -Recurse -Force`;
}
const inProjectOrState = (rel) => /^(project|state)(\/|$)/.test(rel);
// Teardown deletions: on an abort, print the manual step too (nothing further is deleted by the kit).
function tdGuard(P, out, fn) {
  try { return fn(); } catch (e) { if (e instanceof Tampered) out(manualRemoval(P.dir)); throw e; }
}
// The last step: the kit's own remaining files (snapshot, marker, state file), identity-checked one by one; the pilot dir only while empty.
function finishPilot(P, out, hooks) {
  return tdGuard(P, out, () => {
    removeRecorded(P.dir, P.st.root, P.st.files.filter((e) => !inProjectOrState(e.rel)), 'teardown', hooks);
    // the state file is replaced (renamed) on every save, so it has no fixed identity: a plain single-link file directly in the
    // identity-checked pilot dir
    const w = walkTo(P.dir, P.st.root, STATE_FILE, 'teardown');
    let l = null; try { l = bst(w.target); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (l) { if (l.isSymbolicLink() || !l.isFile() || l.nlink !== 1n) throw new Tampered(`teardown ABORTED: ${STATE_FILE} is not a plain single-link file. Nothing further was deleted`); unlinkSync(w.target); }
    out('removed: snapshot, marker and pilot state (only the files the kit created)');
    const d = bst(P.dir);
    if (!d.isSymbolicLink() && d.isDirectory() && sameId(d, P.st.root)) {
      try { rmdirSync(P.dir); out('removed: the pilot directory (it was empty)'); return 0; } catch (e) { if (e.code !== 'ENOTEMPTY' && e.code !== 'EEXIST') throw e; }
    }
    let left = []; try { left = readdirSync(P.dir); } catch { /* gone */ }
    out(`KEPT ${P.dir}: it still holds ${left.length} entr${left.length === 1 ? 'y' : 'ies'} the kit did not create (${left.slice(0, 5).map((n) => esc(n, 60)).join(', ')}${left.length > 5 ? ', ...' : ''}).`);
    out(manualRemoval(P.dir));
    return 0;
  });
}
// Restore the verified backup bytes: a NEW random temp file in the global config's own folder (O_EXCL|O_NOFOLLOW, every write checked,
// fsync), its hash checked against the operator's key, then renamed over the config (atomic). If the rename fails (Windows: the file is in
// use or rename-over-existing is refused), the current file is first kept as <name>.pre-restore and the bytes are copied in place, then
// checked. Any failure leaves the temp copy and says exactly how to restore by hand. ops: test hooks (rename, copyIn).
const codeOf = (e) => (e && /^[A-Z0-9_]{1,32}$/.test(String(e.code)) ? e.code : 'UNKNOWN');
export function restoreGlobal(target, buf, want, ops = {}) {
  const o = { rename: renameSync, copyIn: null, ...ops };
  let l = null; try { l = lstatSync(target); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (l && (l.isSymbolicLink() || !l.isFile())) refuse('refusing to restore: the global config is a link or not a plain file. Restore it by hand from snapshot/global-config.toml in the pilot dir', 1);
  const tmpf = join(dirname(target), `.${basename(target)}.${randomBytes(8).toString('hex')}.restore`);
  writeNew(tmpf, buf);
  if (sha256(readFileSync(tmpf)) !== want) { try { unlinkSync(tmpf); } catch { /* best effort */ } refuse('restore aborted: the temporary copy does not hash to your key; the global config was not changed', 1); }
  try { o.rename(tmpf, target); } catch (e) {
    const pre = `${target}.pre-restore`;
    try {
      if (l) writeNew(pre, readFileSync(target));   // the current file is preserved first (O_EXCL: an older .pre-restore is never overwritten)
      if (o.copyIn) o.copyIn(target, buf);
      else { const fd = openSync(target, l ? (FS.O_WRONLY | FS.O_TRUNC | O_NOFOLLOW) : (FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | O_NOFOLLOW), 0o600); try { writeAll(fd, buf); fsyncSync(fd); } finally { closeSync(fd); } }
      if (hashOfGlobal(target) !== want) throw Object.assign(new Error('hash mismatch'), { code: 'EHASH' });
    } catch (e2) {
      refuse(`restore FAILED (${codeOf(e2)}; the atomic rename had failed with ${codeOf(e)}). Restore by hand: copy\n  ${tmpf}\nover\n  ${target}${l ? `\nYour config as it was before the restore attempt is saved as ${pre} (if that file exists).` : ''}`, 1);
    }
    try { unlinkSync(tmpf); } catch { /* best effort */ }
    return { fallback: true, pre: l ? pre : null };
  }
  if (hashOfGlobal(target) !== want) refuse('restore did not reproduce the SHA-256 you typed; check the global config by hand. The snapshot is KEPT', 1);
  return { fallback: false, pre: null };
}
export const NONE_MSG = 'setup recorded that no global config existed: if one exists now it was created during the run: inspect it yourself; this script will not delete it.';
export function teardown(opt, out = (l) => console.log(l), env = process.env, hooks = {}) {
  const P = loadPilot(opt); const G = globalOf(P, env);   // validated BEFORE anything is removed
  const want = expectOf(opt);
  if (!want) return needHash(P, 'teardown', out);
  if (!opt['desktop-closed']) { out(`${DESKTOP_ACK}\nNothing was changed. Run again with --desktop-closed once Codex Desktop is fully quit:\n  ${KIT_CMD} teardown --pilot "${P.dir}" --expect-sha256 ${want} --desktop-closed`); return 3; }
  // 1. read-only check: the trees hold only plain files and folders (a link anywhere: refused before anything is removed)
  validateTree(P.dir, P.project, 'project folder'); validateTree(P.dir, P.state, 'state root'); validateTree(P.dir, P.snap, 'snapshot folder');
  // 2. ONLY the entries the kit recorded in project/ and state/; everything else stays
  const r = tdGuard(P, out, () => removeRecorded(P.dir, P.st.root, P.st.files.filter((e) => inProjectOrState(e.rel)), 'teardown', hooks));
  out(`removed: the project config entry and the ${r.removed} files/folders the kit created in project/ and state/${r.kept.length ? ` (${r.kept.length} left in place: replaced since the kit made them, or folders that are not empty)` : ''}`);
  // 3. the global config AND the backup must equal the hash the operator typed
  let v = globalVerdict(P, G, want);
  if (v.ok) { out('global config unchanged (matches the SHA-256 you typed, and so does the backup)'); return finishPilot(P, out, hooks); }
  if (v.bkHash !== want) out(want === 'none' ? 'A backup exists although you typed `none`.' : 'The BACKUP does not match the SHA-256 you typed (it may have been edited): it will not be restored.');
  if (v.now === want) { out('The global config itself matches the SHA-256 you typed; only the snapshot does not. The snapshot and state file are KEPT: check the key in your notes, inspect the pilot folder, and remove it by hand.'); return 1; }
  const cur = v.now === 'none' ? '' : readFileSync(G.target, 'utf-8');
  out(`The global Codex config differs from the SHA-256 you typed (${want === 'none' ? 'there was no global config at setup' : 'it existed at setup'}).`);
  out(unifiedDiff(v.bk && v.bkHash === want ? v.bk.toString('utf-8') : '', cur, v.bkHash === want ? 'backup (setup time)' : '(no trusted backup)', 'current global config'));
  out('If the only difference is a trust entry for the removed project (Desktop may add one from its own prompt), that is expected.');
  if (want === 'none') { out(`${NONE_MSG}\n  ${G.target}\nThe snapshot and state file are KEPT (teardown finishes once no global config exists again, or remove the pilot directory by hand).`); return 1; }
  if (!opt['restore-global']) {
    out(`Review the diff. To restore the backup run (never done automatically):\n  ${KIT_CMD} teardown --pilot "${P.dir}" --expect-sha256 ${want} --desktop-closed --restore-global\nThe snapshot and state file are KEPT.`);
    return 1;
  }
  if (v.bkHash !== want) { out('refusing to restore: the backup does not match the SHA-256 you typed. The snapshot is KEPT'); return 1; }
  const res = restoreGlobal(G.target, v.bk, want, hooks.restoreOps);   // exactly the verified bytes (no second read between check and write)
  v = globalVerdict(P, G, want);
  if (!v.ok) { out('restore did not reproduce the SHA-256 you typed; the snapshot is KEPT'); return 1; }
  out(res.fallback ? `global config restored from the backup (copied in place; your previous file is kept as ${res.pre || '(none)'}: delete it when you no longer need it)` : 'global config restored from the backup');
  return finishPilot(P, out, hooks);
}

// ---- CLI ----------------------------------------------------------------------------------------------------------------------------------
export function parseArgs(argv) {
  const a = [...argv]; const cmd = a.shift(); const opt = {}; const allowed = OPTIONS[cmd] || [];
  for (let i = 0; i < a.length; i++) {
    const k = a[i]; if (!k.startsWith('--')) refuse(`unexpected argument ${esc(k, 40)}`);
    const name = k.slice(2); if (!allowed.includes(name)) refuse(`unknown option --${esc(name, 40)} for ${esc(cmd, 20)}\n${USAGE}`);
    if (FLAGS.includes(name)) opt[name] = true;
    else { const v = a[i + 1]; if (!isStr(v) || v.startsWith('--')) refuse(`${k} needs a value`); opt[name] = v; i++; }
  }
  return { cmd, opt };
}
const HINTS = {
  EBUSY: 'a file is in use: quit Codex Desktop (and any codex/node process using the pilot), wait a few seconds, then run the same command again',
  EPERM: 'the OS refused the operation (a file may be in use, read-only, or being scanned by antivirus): quit Codex Desktop, wait, then retry',
  EACCES: 'permission denied: run as the same user that ran setup, and check that nothing changed the permissions inside the pilot folder',
  ENOENT: 'something the command expected is missing (it may have been removed meanwhile): run status, then retry',
  E_LOCK_CLUTTERED: 'a lock folder inside the pilot\'s inbox holds files the kit did not make (planted or left by another process). It was left untouched and NOTHING was deleted; stop here, run teardown, then remove the pilot dir by hand (README "Manual removal")',
  E_LOCK_TIMEOUT: 'a lock inside the pilot\'s inbox is held by another process (quit Codex Desktop and any other pilot command); nothing was deleted; retry, or run teardown',
};
export function describeError(e) {
  const code = e && /^[A-Z0-9_]{1,32}$/.test(String(e.code)) ? e.code : 'UNKNOWN';
  const hint = HINTS[code] || 'nothing more is known; run status to see what exists, and report the error code';
  if (!(e && typeof e.syscall === 'string' && /^[a-z_]{1,24}$/.test(e.syscall))) return `pilot: error ${code}: ${hint}`;
  return `pilot: unexpected error ${code} during ${e.syscall}. ${hint}`;
}
export async function main(argv, env = process.env) {
  if (!COMMANDS.includes(argv[0])) { process.stderr.write(USAGE); return 2; }
  const { cmd, opt } = parseArgs(argv);
  if (cmd === 'setup') {
    const r = setup(opt, env);
    console.log(`pilot dir:      ${r.dir}\nproject folder: ${r.project}   (open THIS folder in Codex Desktop)\nstate root:     ${r.state}\nreference:      ${r.ref}`);
    console.log(`\nGlobal config: ${r.globalCfg}\n${r.existed ? 'backed up.' : 'does not exist (nothing to back up).'} This script never edits it.`);
    console.log(`\nYOUR TEARDOWN KEY (copy it into your OWN notes now, outside the pilot folder; status and teardown ask you to type it):\n  --expect-sha256 ${r.sum || 'none'}`);
    console.log(`\n${DESKTOP_ACK}`);
    console.log('\nTRUST: Codex loads project config only for a trusted project. Preferred: trust the project folder through Desktop\'s OWN prompt when you open it.\nIf you add it by hand instead, do so now (the backup is already recorded) with exactly:\n');
    console.log(trustSnippet(r.project));
    console.log('Registered entry (project/.codex/config.toml):\n');
    console.log(r.text);
    console.log(`Next (from the repository root):\n  ${KIT_CMD} inject --pilot "${r.dir}"\n  ${KIT_CMD} verify --pilot "${r.dir}"\nLater:\n  ${KIT_CMD} status --pilot "${r.dir}" --expect-sha256 ${r.sum || 'none'}\n  ${KIT_CMD} teardown --pilot "${r.dir}" --expect-sha256 ${r.sum || 'none'} --desktop-closed`);
    return 0;
  }
  if (cmd === 'inject') { console.log(JSON.stringify(inject(opt), null, 2)); return 0; }
  if (cmd === 'verify') return (await verify(opt)) ? 1 : 0;
  if (cmd === 'status') return status(opt, env).code;
  return teardown(opt, undefined, env);
}
// main-module check through realpath (a symlinked path, a different drive-letter case, subst or a junction must still run the CLI)
function isMain() {
  try { return !!process.argv[1] && rp(process.argv[1]) === rp(fileURLToPath(import.meta.url)); } catch { return false; }
}
if (isMain()) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { process.stderr.write(`${e instanceof PilotError ? `pilot: ${e.message}` : describeError(e)}\n`); process.exit(e instanceof PilotError ? e.exitCode : 2); });
}
