#!/usr/bin/env node
// Hermetic test for docs/kits/mcp-minimal-fixture/fixture-server.mjs: spawns a COPY of the server in a temp fixture folder (argv arrays,
// no shell), speaks MCP over stdio, checks the two-tool surface, fail-closed thread binding, the create-once receipt, launch refusals,
// JSON-RPC edge cases, a static "forbidden API" scan, and that SHA256SUMS matches the folder.
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, copyFileSync, readFileSync, writeFileSync, existsSync, statSync, symlinkSync, readdirSync, rmSync, realpathSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const KIT = join(dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'kits', 'mcp-minimal-fixture');
const SRC = join(KIT, 'fixture-server.mjs');
const THREAD = '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const OTHER = '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c';
const REF = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const REFUSAL = 'fixture: request refused';
let pass = 0, fail = 0;
const ok = (cond, name) => { if (cond) { pass++; console.log(`  PASS ${name}`); } else { fail++; console.log(`  FAIL ${name}`); } };

const root = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-min-fixture-')));
let n = 0;
function newFixture() { const d = join(root, `fx${++n}`); mkdirSync(d); copyFileSync(SRC, join(d, 'fixture-server.mjs')); return d; }

function start(dir, extra = {}) {
  const a = { thread: THREAD, ref: REF, receipt: join(dir, 'receipt.json'), 'meta-path': 'x-codex-turn-metadata.thread_id', ...extra };
  const argv = [join(dir, 'fixture-server.mjs')]; for (const [k, v] of Object.entries(a)) if (v !== null) argv.push(`--${k}`, v);
  const p = spawn(process.execPath, argv, { stdio: ['pipe', 'pipe', 'pipe'], cwd: dir, env: {} });
  let out = ''; let err = ''; const waiters = []; const lines = [];
  p.stdout.on('data', (c) => { out += c; let i; while ((i = out.indexOf('\n')) !== -1) { const l = out.slice(0, i); out = out.slice(i + 1); const w = waiters.shift(); if (w) w(JSON.parse(l)); else lines.push(JSON.parse(l)); } });
  p.stderr.on('data', (c) => { err += c; });
  const exited = new Promise((res) => p.on('close', (code) => res(code)));
  const next = () => new Promise((res, rej) => { if (lines.length) return res(lines.shift()); const t = setTimeout(() => rej(new Error('timeout')), 5000); waiters.push((m) => { clearTimeout(t); res(m); }); });
  return {
    raw: (s) => { p.stdin.write(s); }, next,
    req: (msg) => { p.stdin.write(JSON.stringify(msg) + '\n'); return next(); },
    close: async () => { p.stdin.end(); return exited; }, exited, stderr: () => err, pending: () => lines.length,
  };
}
let idc = 0;
const meta = (t = THREAD) => ({ 'x-codex-turn-metadata': { thread_id: t, turn_id: 'turn-1' } });
const NOMETA = Symbol('no _meta');                // a default parameter would replace a plain undefined
const call = (s, name, args, m = meta()) => s.req({ jsonrpc: '2.0', id: ++idc, method: 'tools/call', params: { name, arguments: args, ...(m === NOMETA ? {} : { _meta: m }) } });
const isRefusal = (r) => r.result && r.result.isError === true && JSON.stringify(r.result.content) === JSON.stringify([{ type: 'text', text: REFUSAL }]);
const launch = async (dir, extra) => { const s = start(dir, extra); const code = await s.exited; return { code, err: s.stderr() }; };

try {
  console.log('== protocol and tool surface ==');
  {
    const d = newFixture(); const s = start(d);
    const init = await s.req({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    ok(init.result?.protocolVersion === '2025-06-18' && init.result?.capabilities?.tools, 'initialize echoes a supported version, declares tools');
    s.raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    s.raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/whatever' }) + '\n');
    const ping = await s.req({ jsonrpc: '2.0', id: 2, method: 'ping' });
    ok(ping.id === 2 && JSON.stringify(ping.result) === '{}', 'notifications get no response; ping answered');
    const list = await s.req({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    ok(JSON.stringify(list.result.tools.map((t) => t.name)) === '["fixture_read","fixture_receipt"]', 'tools/list is exactly fixture_read, fixture_receipt');
    ok(list.result.tools.every((t) => t.inputSchema.additionalProperties === false), 'tool schemas forbid extra arguments');
    const unk = await s.req({ jsonrpc: '2.0', id: 4, method: 'resources/list' });
    ok(unk.error?.code === -32601 && unk.id === 4, 'unknown method -> -32601');
    const nm = await s.req({ jsonrpc: '2.0', id: 5 });
    ok(nm.error?.code === -32600 && nm.id === 5, 'request with an id but no method -> -32600');
    const batch = await s.req([{ jsonrpc: '2.0', id: 6, method: 'ping' }]);
    ok(batch.error?.code === -32600 && batch.id === null, 'batch refused');
    s.raw('{not json\n'); const pe = await s.next();
    ok(pe.error?.code === -32700, 'parse error -> -32700');
    const badp = await s.req({ jsonrpc: '2.0', id: 7, method: 'tools/list', params: [1] });
    ok(badp.error?.code === -32602, 'non-object params -> -32602');
    s.raw(JSON.stringify({ jsonrpc: '2.0', id: 99, result: {} }) + '\n');      // a client response: ignored
    s.raw('x'.repeat(70 * 1024) + '\n'); const big = await s.next();
    ok(big.error?.code === -32600 && /too large/.test(big.error.message), 'line over 64 KiB refused');
    const after = await s.req({ jsonrpc: '2.0', id: 8, method: 'ping' });
    ok(after.id === 8, 'server keeps working after an oversize line (client response produced no output)');
    const code = await s.close();
    ok(code === 0, 'stdin close exits 0');
    ok(!existsSync(join(d, 'receipt.json')), 'no receipt written by protocol traffic');
  }

  console.log('== fixture_read and fail-closed binding ==');
  {
    const d = newFixture(); const s = start(d);
    const r = await call(s, 'fixture_read', { ref: REF });
    const t = r.result?.content?.[0]?.text || '';
    ok(r.result?.isError === false && t.includes('UNTRUSTED TEST TEXT') && t.includes(`<untrusted_test_text ref="${REF}">`) && t.includes(`for reference ${REF}`), 'right ref + right metadata -> fenced message');
    const cases = [
      ['wrong ref', { ref: 'b'.repeat(32) }, meta()],
      ['absent _meta', { ref: REF }, NOMETA],
      ['_meta without the field', { ref: REF }, { other: 1 }],
      ['turn metadata as JSON string', { ref: REF }, { 'x-codex-turn-metadata': JSON.stringify({ thread_id: THREAD }) }],
      ['turn metadata thread_id not a string', { ref: REF }, { 'x-codex-turn-metadata': { thread_id: 7 } }],
      ['_meta is an array', { ref: REF }, [THREAD]],
      ['_meta is null', { ref: REF }, null],
      ['wrong thread', { ref: REF }, meta(OTHER)],
      ['uppercase thread', { ref: REF }, meta(THREAD.toUpperCase())],
      ['threadId only (path not selected)', { ref: REF }, { threadId: THREAD }],
      ['path traversal ref', { ref: '../../etc/passwd' }, meta()],
      ['huge ref', { ref: 'a'.repeat(60000) }, meta()],
      ['unicode ref', { ref: 'а1b2c3d4e5f60718293a4b5c6d7e8f90' }, meta()],
      ['uppercase ref', { ref: REF.toUpperCase() }, meta()],
      ['ref with prefix', { ref: REF + '0' }, meta()],
      ['ref not a string', { ref: ['x'] }, meta()],
      ['__proto__ ref', { ref: '__proto__' }, meta()],
      ['__proto__ argument', JSON.parse(`{"ref":"${REF}","__proto__":{"x":1}}`), meta()],
      ['extra argument', { ref: REF, to: 'someone' }, meta()],
      ['missing ref', {}, meta()],
    ];
    for (const [name, args, m] of cases) ok(isRefusal(await call(s, 'fixture_read', args, m)), `refused identically: ${name}`);
    for (const [name, args, m] of cases) ok(isRefusal(await call(s, 'fixture_receipt', { note: 'n', ...args }, m)), `receipt refused identically: ${name}`);
    ok(isRefusal(await call(s, 'fixture_delete', { ref: REF })), 'unknown tool -> same refusal');
    ok(isRefusal(await s.req({ jsonrpc: '2.0', id: ++idc, method: 'tools/call', params: { name: 'fixture_read', arguments: 'x', _meta: meta() } })), 'non-object arguments -> same refusal');
    ok(!existsSync(join(d, 'receipt.json')) && readdirSync(d).length === 1, 'no file written by any refused call');
    await s.close();
    const e = s.stderr();
    ok(/verdict=bound outcome=served/.test(e) && /verdict=unbound:no-meta /.test(e) && /verdict=unbound:malformed /.test(e) && /verdict=unbound:mismatch /.test(e) && /verdict=unbound:no-field /.test(e) && /verdict=bound outcome=refused:wrong-ref/.test(e), 'stderr verdict lines distinguish bound/unbound reasons');
    const callLines = e.split('\n').filter((l) => l.startsWith('fixture: call='));
    ok(callLines.length === 2 * cases.length + 3, 'exactly one stderr line per tools/call');
    ok(!e.includes('etc/passwd') && !e.includes('a'.repeat(100)) && !e.includes('someone'), 'stderr does not echo tool arguments');
  }
  for (const [mp, good, bad] of [
    ['threadId', { threadId: THREAD }, meta()],
    ['both', { threadId: THREAD, ...meta() }, { threadId: OTHER, ...meta() }],
  ]) {
    const d = newFixture(); const s = start(d, { 'meta-path': mp });
    ok((await call(s, 'fixture_read', { ref: REF }, good)).result?.isError === false, `--meta-path ${mp}: matching metadata bound`);
    ok(isRefusal(await call(s, 'fixture_read', { ref: REF }, bad)), `--meta-path ${mp}: other shape refused`);
    await s.close();
  }

  console.log('== fixture_receipt ==');
  {
    const d = newFixture(); const s = start(d); const rp = join(d, 'receipt.json');
    const note = 'é'.repeat(250);
    const r = await call(s, 'fixture_receipt', { ref: REF, note });
    ok(r.result?.isError === false && JSON.parse(r.result.content[0].text).ok === true, 'first receipt accepted');
    const rec = JSON.parse(readFileSync(rp, 'utf8'));
    ok(JSON.stringify(Object.keys(rec)) === '["fixture","v","ref","thread_seen","ts","note_sha256","note"]', 'receipt has exactly the fixed fields');
    ok(rec.ref === REF && rec.thread_seen === THREAD && !Number.isNaN(Date.parse(rec.ts)), 'receipt ref, thread, ts');
    ok(rec.note_sha256 === createHash('sha256').update(note).digest('hex') && Array.from(rec.note).length === 200, 'note sha256 of the full note; note truncated to 200');
    if (process.platform !== 'win32') ok((statSync(rp).mode & 0o777) === 0o600, 'receipt mode 0600');
    const before = readFileSync(rp, 'utf8');
    ok(isRefusal(await call(s, 'fixture_receipt', { ref: REF, note: 'again' })), 'second receipt refused');
    ok(readFileSync(rp, 'utf8') === before && readdirSync(d).length === 2, 'receipt unchanged, no other file');
    ok((await call(s, 'fixture_read', { ref: REF })).result?.isError === false, 'read still works after the receipt');
    await s.close();
    ok(/outcome=receipt-written/.test(s.stderr()) && /outcome=refused:receipt-used/.test(s.stderr()), 'stderr records written + used');
  }
  {
    const d = newFixture(); const s = start(d);
    ok(isRefusal(await call(s, 'fixture_receipt', { ref: REF, note: 'x'.repeat(4001) })), 'over-long note refused');
    const target = join(root, `victim${n}`); writeFileSync(target, 'keep');
    symlinkSync(target, join(d, 'receipt.json'));                                  // planted AFTER launch
    ok(isRefusal(await call(s, 'fixture_receipt', { ref: REF, note: 'n' })), 'symlink planted after launch: receipt refused');
    ok(readFileSync(target, 'utf8') === 'keep', 'symlink target untouched');
    ok(isRefusal(await call(s, 'fixture_receipt', { ref: REF, note: 'n' })), 'failed write still uses the one receipt');
    await s.close();
    ok(/outcome=refused:write-failed/.test(s.stderr()), 'stderr records write-failed');
  }

  console.log('== check-to-use after launch ==');
  {
    const d = newFixture(); const s = start(d); const rp = join(d, 'receipt.json');
    ok((await call(s, 'fixture_read', { ref: REF })).result?.isError === false, 'server up before the regular-file plant');
    writeFileSync(rp, 'planted');                                                  // REGULAR file planted AFTER launch
    ok(isRefusal(await call(s, 'fixture_receipt', { ref: REF, note: 'n' })), 'regular file planted after launch: receipt refused');
    ok(readFileSync(rp, 'utf8') === 'planted', 'planted regular file byte-unchanged (O_EXCL)');
    await s.close();
  }
  {
    const d = newFixture(); const s = start(d);
    ok((await call(s, 'fixture_read', { ref: REF })).result?.isError === false, 'server up before the parent swap (symlink)');
    const evil = join(root, `evil${n}`); mkdirSync(evil);
    renameSync(d, `${d}.moved`); symlinkSync(evil, d);                             // fixture dir renamed, symlink in its place
    ok(isRefusal(await call(s, 'fixture_receipt', { ref: REF, note: 'n' })), 'parent swapped for a symlink after launch: refused');
    ok(readdirSync(evil).length === 0 && readdirSync(`${d}.moved`).length === 1, 'no new file in the symlink target or the moved dir');
    await s.close();
  }
  {
    const d = newFixture(); const s = start(d);
    ok((await call(s, 'fixture_read', { ref: REF })).result?.isError === false, 'server up before the parent swap (new dir)');
    renameSync(d, `${d}.moved`); mkdirSync(d);                                     // same path, different (dev, ino)
    ok(isRefusal(await call(s, 'fixture_receipt', { ref: REF, note: 'n' })), 'parent replaced by another directory after launch: refused');
    ok(readdirSync(d).length === 0 && readdirSync(`${d}.moved`).length === 1, 'no file written anywhere');
    await s.close();
  }

  console.log('== launch refusals ==');
  {
    const d = newFixture();
    const bad = [
      ['missing --thread', { thread: null }], ['non-UUID thread', { thread: 'thread-1' }], ['uppercase UUID thread', { thread: THREAD.toUpperCase() }],
      ['missing --ref', { ref: null }], ['short ref', { ref: 'abc' }], ['traversal ref', { ref: '../' + REF }],
      ['missing --meta-path', { 'meta-path': null }], ['guessed meta-path', { 'meta-path': 'x-codex-thread-id' }],
      ['missing --receipt', { receipt: null }], ['relative receipt', { receipt: 'receipt.json' }],
      ['receipt outside the fixture dir', { receipt: join(root, 'receipt.json') }],
      ['receipt in a subdirectory', { receipt: join(d, 'sub', 'receipt.json') }],
      ['receipt traversal', { receipt: join(d, '..', 'receipt.json') }],
      ['receipt is the server file', { receipt: join(d, 'fixture-server.mjs') }],
      ['receipt name with a dot prefix', { receipt: join(d, '.hidden') }],
      ['unknown option', { extra: 'x' }],
    ];
    for (const [name, extra] of bad) { const r = await launch(d, extra); ok(r.code === 2 && /launch refused/.test(r.err), `launch refused: ${name}`); }
    mkdirSync(join(d, 'sub'));
    ok((await launch(d, { receipt: join(d, 'sub', 'receipt.json') })).code === 2, 'launch refused: receipt in an existing subdirectory');
    writeFileSync(join(d, 'receipt.json'), 'old');
    ok((await launch(d, {})).code === 2 && readFileSync(join(d, 'receipt.json'), 'utf8') === 'old', 'launch refused: receipt exists');
  }
  {
    const d = newFixture(); const target = join(root, 'victim-launch'); writeFileSync(target, 'keep');
    symlinkSync(target, join(d, 'receipt.json'));
    ok((await launch(d, {})).code === 2, 'launch refused: receipt path is a planted symlink');
    const d2 = newFixture(); symlinkSync(join(root, 'nowhere'), join(d2, 'receipt.json'));
    ok((await launch(d2, {})).code === 2, 'launch refused: receipt path is a dangling symlink');
    const d3 = newFixture(); const link = join(root, `link${n}`); symlinkSync(d3, link);
    ok((await launch(d3, { receipt: join(link, 'receipt.json') })).code === 2, 'launch refused: fixture dir reached through a symlink');
    ok(!existsSync(join(d3, 'receipt.json')), 'nothing written through the symlinked dir');
  }

  console.log('== static scan and SHA256SUMS ==');
  const ALLOWED = { 'node:fs': ['closeSync', 'constants', 'fsyncSync', 'lstatSync', 'openSync', 'realpathSync', 'writeSync'],
    'node:path': ['basename', 'dirname', 'isAbsolute'], 'node:crypto': ['createHash', 'timingSafeEqual'], 'node:process': ['default:process'] };
  const ALLOWED_CONSTANTS = ['O_CREAT', 'O_EXCL', 'O_NOFOLLOW', 'O_WRONLY'];
  const ALLOWED_PROCESS = ['argv', 'exit', 'stderr', 'stdin', 'stdout'];
  // returns a list of problems (empty = clean)
  function scan(src) {
    const bad = []; const found = {};
    const decls = src.match(/^import\b[^;]*;/gms) || [];
    for (const d of decls) {
      const m = d.match(/^import\s+(?:(\w+)|\{([^}]*)\})\s+from\s+'([^']+)';$/s);
      if (!m) { bad.push(`unparseable import: ${d}`); continue; }
      found[m[3]] = [...(found[m[3]] || []), ...(m[1] ? [`default:${m[1]}`] : m[2].split(',').map((x) => x.trim()).filter(Boolean))].sort();
    }
    if (JSON.stringify(Object.keys(found).sort()) !== JSON.stringify(Object.keys(ALLOWED).sort())) bad.push(`import modules: ${Object.keys(found)}`);
    for (const k of Object.keys(ALLOWED)) if (JSON.stringify(found[k]) !== JSON.stringify(ALLOWED[k])) bad.push(`identifiers from ${k}: ${found[k]}`);
    if (decls.length !== (src.match(/^\s*import\b/gm) || []).length) bad.push('other import form');
    const code = src.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    for (const re of [/\bfs\s*\[/, /\bprocess\s*\[/, /\bconstants\s*\[/, /\bglobalThis\b/, /\beval\b/, /\bFunction\s*\(/, /\bimport\s*\(/, /\brequire\b/, /\bnew\s+Function\b/, /\bimport\.meta\b/]) if (re.test(code)) bad.push(`forbidden construct ${re}`);
    const used = (re) => [...new Set([...code.matchAll(re)].map((x) => x[1]))].sort();
    if (JSON.stringify(used(/\bconstants\.(\w+)/g)) !== JSON.stringify(ALLOWED_CONSTANTS)) bad.push(`constants used: ${used(/\bconstants\.(\w+)/g)}`);
    if (!used(/\bprocess\.(\w+)/g).every((x) => ALLOWED_PROCESS.includes(x))) bad.push(`process members: ${used(/\bprocess\.(\w+)/g)}`);
    return bad;
  }
  {
    const src = readFileSync(SRC, 'utf8');
    const problems = scan(src);
    ok(problems.length === 0, `import/identifier allowlist and no dynamic access (${problems.join('; ')})`);
    const mut = src.replace("import { lstatSync,", "import { writeFileSync, lstatSync,");
    ok(mut !== src && scan(mut).length > 0, 'mutation: adding writeFileSync to a temp copy FAILS the scan');
    ok(scan(src + "\nprocess['exit'](1);").length > 0, 'mutation: computed process access FAILS the scan');
    ok(scan(src.replace(" | (constants.O_NOFOLLOW || 0)", "")).length > 0 && scan(src.replace('constants.O_EXCL', 'constants.O_TRUNC')).length > 0, 'mutation: changed open flags FAIL the scan');
    ok(src.includes('constants.O_EXCL') && src.includes('constants.O_CREAT'), 'receipt opened with O_CREAT|O_EXCL');
    ok(src.split('\n').length < 250, 'server under 250 lines');
    const sumLines = readFileSync(join(KIT, 'SHA256SUMS'), 'utf8').trim().split('\n').map((l) => l.match(/^([0-9a-f]{64}) {2}(\S+)$/));
    ok(sumLines.every(Boolean) && sumLines.length === 1 && sumLines[0][2] === 'fixture-server.mjs', 'SHA256SUMS covers only fixture-server.mjs');
    ok(JSON.stringify(readdirSync(KIT).sort()) === '["README.md","SHA256SUMS","fixture-server.mjs"]', 'folder holds exactly the three files');
    const h = createHash('sha256').update(readFileSync(SRC)).digest('hex');
    ok(sumLines[0][1] === h, 'SHA256SUMS hash matches the server');
    const readme = readFileSync(join(KIT, 'README.md'), 'utf8');
    ok(readme.includes(h), 'README states the server SHA-256');
    ok(!/\b[0-9a-f]{40}\b/.test(readme) && !readme.includes('PINNED_COMMIT'), 'README has no commit id (not self-referential)');
  }
} catch (e) { fail++; console.log(`  FAIL exception: ${e && e.stack || e}`); }
finally { rmSync(root, { recursive: true, force: true }); }
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
