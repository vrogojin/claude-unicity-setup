// a2a-pilot-kit.test.mjs — hermetic tests for docs/kits/mcp-scoped-pilot/pilot.mjs (the one cross-platform operator script).
// Everything runs in temp dirs with a temp HOME / USERPROFILE / CODEX_HOME / TMPDIR; the real ~/.codex is never touched. Windows behaviour is
// exercised through pure functions and the test-only A2A_PILOT_TEST_PLATFORM=win32 environment override (this test runs on Linux/macOS CI).
// Run with a SHORT private TMPDIR (e.g. TMPDIR=/tmp/x, mode 0700): the MCP server's lock paths must stay short.
//
//   node test/a2a-pilot-kit.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { statSync, lstatSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, symlinkSync, linkSync, realpathSync, chmodSync, cpSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runner } from './lib/share-fakes.mjs';
import { tomlString, tomlEntry, trustSnippet, isInside, codexHomeOf, unifiedDiff, sha256, redactTomlLines } from '../docs/kits/mcp-scoped-pilot/pilot.mjs';

const { t, done, tmp } = runner('a2a-pilot-kit');
const HERE = dirname(fileURLToPath(import.meta.url));
const KIT = join(HERE, '..', 'docs', 'kits', 'mcp-scoped-pilot', 'pilot.mjs');
const ROOT = realpathSync(tmp('pilot-kit-'));
const HOME = join(ROOT, 'home'); const TMPD = join(ROOT, 'tmp'); const CH = join(HOME, '.codex');
mkdirSync(CH, { recursive: true }); mkdirSync(TMPD, { recursive: true });
const GLOBAL = join(CH, 'config.toml'); const GLOBAL_TEXT = 'model = "x"\n[projects."/some/other"]\ntrust_level = "trusted"\napi_token = "SHOULD-NOT-PRINT"\n';
writeFileSync(GLOBAL, GLOBAL_TEXT);
const PEER = 'c'.repeat(64);
const env = { PATH: process.env.PATH, HOME, USERPROFILE: HOME, CODEX_HOME: CH, TMPDIR: TMPD, TEMP: TMPD, TMP: TMPD };
const kit = (...a) => spawnSync(process.execPath, [KIT, ...a], { env, encoding: 'utf-8', timeout: 120000 });
const pilotDirOf = (out) => out.match(/^pilot dir:\s+(.+)$/m)[1].trim();
const globalHash = () => sha256(readFileSync(GLOBAL));
const GHASH = sha256(Buffer.from(GLOBAL_TEXT));
// teardown / status as the operator runs them: with the SHA-256 setup printed (their own notes) and the Desktop-closed acknowledgement
const td = (dir, hash = GHASH, ...extra) => kit('teardown', '--pilot', dir, '--expect-sha256', hash, '--desktop-closed', ...extra);
const stat = (dir, hash = GHASH) => kit('status', '--pilot', dir, '--expect-sha256', hash);
const keyOf = (out) => out.match(/^  --expect-sha256 (\S+)$/m)[1];
const M = await import('../docs/kits/mcp-scoped-pilot/pilot.mjs');   // new exports are read through M so a missing one fails ONE test, not the file
const treeOf = (d) => { const o = {}; const w = (p, r) => { for (const n of readdirSync(p).sort()) { const f = join(p, n); const l = lstatSync(f); if (l.isDirectory()) w(f, `${r}${n}/`); else o[`${r}${n}`] = readFileSync(f, 'utf-8'); } }; w(d, ''); return o; };

await t('tomlString: Windows paths with backslashes, spaces and quotes round-trip safely', () => {
  assert.equal(tomlString('C:\\Program Files\\nodejs\\node.exe'), "'C:\\Program Files\\nodejs\\node.exe'");   // literal: no escapes needed
  assert.equal(tomlString("C:\\Users\\O'Brien\\a b\\x"), '"C:\\\\Users\\\\O\'Brien\\\\a b\\\\x"');           // single quote forces a basic string: backslashes doubled
  assert.equal(tomlString('say "hi"\\'), `'say "hi"\\'`);   // no single quote: still a literal string
  assert.equal(tomlString('it\'s "x"\\'), '"it\'s \\"x\\"\\\\"');
  assert.equal(tomlString('line\nbreak\u0007'), '"line\\u000abreak\\u0007"');
  // decode what we emit with a tiny TOML-basic/literal reader and compare
  const dec = (s) => (s[0] === "'" ? s.slice(1, -1) : s.slice(1, -1).replace(/\\u([0-9a-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\(["\\])/g, '$1'));
  for (const v of ['C:\\a b\\c', "C:\\O'B\\x", 'a"b\\', 'D:\\tmp\\new\\table', '\\\\server\\share\\x y']) assert.equal(dec(tomlString(v)), v);
});
await t('tomlEntry on Windows-style inputs: absolute node path, args, tools, quoting', () => {
  const e = tomlEntry({ node: 'C:\\Program Files\\nodejs\\node.exe', mcp: 'C:\\repo dir\\lib\\a2a-mcp.mjs', state: "C:\\Users\\O'Brien\\AppData\\Local\\Temp\\a2a-pilot-x\\state", ref: 'a'.repeat(20), peer: PEER, thread: 'th-1' });
  assert.match(e, /^command = 'C:\\Program Files\\nodejs\\node\.exe'$/m);
  assert.match(e, /"C:\\\\Users\\\\O'Brien\\\\AppData\\\\Local\\\\Temp\\\\a2a-pilot-x\\\\state"/);
  assert.match(e, /'C:\\repo dir\\lib\\a2a-mcp\.mjs', '--scoped', '--ref'/); assert.match(e, /'--thread', 'th-1'\]$/m);
  assert.match(e, /enabled_tools = \["a2a_read", "a2a_reply"\]/);
  assert.equal(trustSnippet('C:\\Users\\x y\\proj'), "[projects.'C:\\Users\\x y\\proj']\ntrust_level = \"trusted\"\n");
});
await t('isInside / codexHomeOf are platform aware', () => {
  assert.ok(isInside('C:\\Users\\Me\\.CODEX\\x'.replace(/\\/g, '/'), 'c:/users/me/.codex', 'win32'));
  assert.ok(!isInside('/a/bc', '/a/b', 'linux')); assert.ok(isInside('/a/b/c', '/a/b', 'linux')); assert.ok(!isInside('/A/b/c', '/a/b', 'linux'));
  assert.equal(codexHomeOf({ USERPROFILE: 'C:\\Users\\Me', HOME: '/h' }, 'win32'), join('C:\\Users\\Me', '.codex'));
  assert.equal(codexHomeOf({ HOME: '/h' }, 'linux'), join('/h', '.codex')); assert.equal(codexHomeOf({ CODEX_HOME: '/z/c' }, 'linux'), '/z/c');
});
await t('unifiedDiff shows only changed hunks and prints NO values (key names, headers, trust_level only)', () => {
  const d = unifiedDiff('[a]\nk = "v1"\napi_token = "S1"\nd = 1\n', '[a]\nk = "v2"\napi_token = "S2"\nd = 1\n', 'old', 'new');
  assert.match(d, /^--- old\n\+\+\+ new\n/); assert.match(d, /^-k = <redacted>$/m); assert.match(d, /^\+k = <redacted>$/m); assert.match(d, /^ \[a\]$/m);
  assert.ok(!/S1|S2|v1|v2|"1"|= 1/.test(d), d);
});
const LEAKY = `model = "gpt-x"
GITHUB_PAT = "ghp_LEAK1abcdefghijklmnop"
# old key: sk-live-LEAK2-in-comment
[mcp_servers.tool]
command = "npx"
args = [
  "-y",
  "--key",
  "sk-live-LEAK3abcdef",
]
note = """
multi line LEAK4 secret
"""
[mcp_servers.tool.http_headers]
"Authorization" = "Bearer eyJLEAK5.payload.sig"
inline = { token = "LEAK6" , other = [ "LEAK7",
  "LEAK8" ] }
[projects.'/x/y']
trust_level = "trusted"
`;
const LEAKS = ['LEAK1', 'LEAK2', 'LEAK3', 'LEAK4', 'LEAK5', 'LEAK6', 'LEAK7', 'LEAK8', 'ghp_', 'sk-live', 'Bearer', 'eyJ', 'gpt-x', 'npx'];
await t('redactTomlLines: no value of any shape survives (same-line, multi-line array, quoted key, inline table, ml string, comment)', () => {
  const r = redactTomlLines(LEAKY).join('\n');
  for (const s of LEAKS) assert.ok(!r.includes(s), `${s} leaked:\n${r}`);
  assert.match(r, /^GITHUB_PAT = <redacted>$/m); assert.match(r, /^"Authorization" = <redacted>$/m); assert.match(r, /^\[mcp_servers\.tool\.http_headers\]$/m);
  assert.match(r, /^trust_level = "trusted"$/m); assert.match(r, /^\[projects\.'\/x\/y'\]$/m); assert.match(r, /^args = <redacted>$/m);
  assert.equal(redactTomlLines('trust_level = "trusted-but-LEAK"')[0], 'trust_level = <redacted>');
  assert.ok(!redactTomlLines('a = [\n["LEAK9"],\n]').join('\n').includes('LEAK9'), 'a header-shaped line inside a multi-line array is a value');
});

await t('setup: disposable dirs + project config + backup copy with hash; global config untouched; no secrets printed; key printed', () => {
  const before = globalHash();
  const r = kit('setup', '--peer', PEER); assert.equal(r.status, 0, r.stderr);
  const dir = pilotDirOf(r.stdout); assert.ok(dir.startsWith(TMPD), 'created in the OS temp dir');
  assert.equal(keyOf(r.stdout), before, 'setup prints the operator\'s teardown key (the backup SHA-256)');
  assert.match(r.stdout, /--desktop-closed/);
  const st = JSON.parse(readFileSync(join(dir, 'pilot-state.json'), 'utf-8'));
  assert.equal(st.global.sha256, before); assert.equal(sha256(readFileSync(st.global.backup)), before); assert.equal(readFileSync(st.global.backup, 'utf-8'), GLOBAL_TEXT, 'a COPY, not just a hash');
  const cfg = readFileSync(join(dir, 'project', '.codex', 'config.toml'), 'utf-8');
  assert.match(cfg, /^\[mcp_servers\.a2a_pilot\]$/m); assert.ok(cfg.includes(tomlString(process.execPath)), 'absolute node path');
  assert.ok(cfg.includes(join(dir, 'state')));
  assert.match(r.stdout, /\[projects\./); assert.match(r.stdout, /trust_level = "trusted"/); assert.match(r.stdout, /never edits it|never edits/i);
  assert.ok(!r.stdout.includes('SHOULD-NOT-PRINT') && !r.stderr.includes('SHOULD-NOT-PRINT'));
  assert.equal(globalHash(), before, 'setup never modifies the global config');
  assert.deepEqual(readdirSync(CH), ['config.toml'], 'nothing else written under the codex home');
  if (process.platform !== 'win32') assert.equal((statSync(join(dir, 'snapshot')).mode & 0o777), 0o700);
  const k = td(dir); assert.equal(k.status, 0, k.stdout + k.stderr);
});

await t('setup with A2A_PILOT_TEST_PLATFORM=win32 reads USERPROFILE for the codex home when CODEX_HOME is unset; --platform is no CLI option', () => {
  const UP = join(ROOT, 'userprofile'); mkdirSync(join(UP, '.codex'), { recursive: true }); writeFileSync(join(UP, '.codex', 'config.toml'), 'from = "userprofile"\n');
  const e = { PATH: process.env.PATH, HOME: join(ROOT, 'wrong-home'), USERPROFILE: UP, TMPDIR: TMPD, A2A_PILOT_TEST_PLATFORM: 'win32' };
  assert.equal(spawnSync(process.execPath, [KIT, 'setup', '--peer', PEER, '--platform', 'win32'], { env: e, encoding: 'utf-8' }).status, 2, 'no --platform flag');
  const r = spawnSync(process.execPath, [KIT, 'setup', '--peer', PEER], { env: e, encoding: 'utf-8' }); assert.equal(r.status, 0, r.stderr);
  const dir = pilotDirOf(r.stdout); const st = JSON.parse(readFileSync(join(dir, 'pilot-state.json'), 'utf-8'));
  assert.equal(st.global.path, join(UP, '.codex', 'config.toml')); assert.equal(readFileSync(st.global.backup, 'utf-8'), 'from = "userprofile"\n');
  const k = spawnSync(process.execPath, [KIT, 'teardown', '--pilot', dir, '--expect-sha256', keyOf(r.stdout), '--desktop-closed'], { env: e, encoding: 'utf-8' });
  assert.equal(k.status, 0, k.stdout + k.stderr);
});
await t('setup when no global config exists: prints key `none`; teardown with the file still absent is clean', () => {
  const e2 = { ...env, CODEX_HOME: join(ROOT, 'no-codex-home') };
  const r = spawnSync(process.execPath, [KIT, 'setup', '--peer', PEER], { env: e2, encoding: 'utf-8' }); assert.equal(r.status, 0, r.stderr);
  assert.equal(keyOf(r.stdout), 'none');
  const dir = pilotDirOf(r.stdout); assert.equal(JSON.parse(readFileSync(join(dir, 'pilot-state.json'), 'utf-8')).global.existed, false);
  assert.ok(!existsSync(join(ROOT, 'no-codex-home')), 'setup does not create the codex home');
  const k = spawnSync(process.execPath, [KIT, 'teardown', '--pilot', dir, '--expect-sha256', 'none', '--desktop-closed'], { env: e2, encoding: 'utf-8' }); assert.equal(k.status, 0, k.stdout); assert.ok(!existsSync(dir));
});

await t('full cycle: setup -> inject -> verify (16 PASS) -> status -> teardown removes everything; the probe ran in a copy INSIDE the pilot dir', () => {
  const before = globalHash();
  const dir = pilotDirOf(kit('setup', '--peer', PEER).stdout);
  const inj = kit('inject', '--pilot', dir); assert.equal(inj.status, 0, inj.stderr);
  const { ref, pointer } = JSON.parse(inj.stdout); assert.match(ref, /^[0-9a-f]{20}$/); assert.ok(pointer.includes(ref) && !pointer.includes('/') && !pointer.includes('\\'));
  assert.equal(kit('inject', '--pilot', dir).status, 2, 'one synthetic message per pilot');
  const tmpBefore = readdirSync(TMPD).sort();
  const v = kit('verify', '--pilot', dir); assert.equal(v.status, 0, v.stdout + v.stderr);
  assert.match(v.stdout, /all checks passed/); assert.equal((v.stdout.match(/^PASS /gm) || []).length, 16, v.stdout);
  for (const name of ['reply over the code-point cap (4001) refused', 'reply over the UTF-8 byte cap refused', 'reply to a peer reply refused', 'repeated reply refused', 'server-written answer carries its provenance stamp']) assert.ok(v.stdout.includes(`PASS ${name}`), name); assert.ok(!/^FAIL/m.test(v.stdout));
  assert.ok(!v.stdout.includes(dir) && !v.stdout.includes(HOME), 'no paths in verify output');
  assert.deepEqual(readdirSync(TMPD).sort(), tmpBefore, 'verify creates nothing in the OS temp dir');
  assert.deepEqual(readdirSync(dir).sort(), ['.a2a-pilot-id', 'pilot-state.json', 'project', 'snapshot', 'state'], 'the probe scratch dir is gone');
  assert.ok(!existsSync(join(dir, 'state', '.claude', 'agent', 'a2a', 'session-answers')) || readdirSync(join(dir, 'state', '.claude', 'agent', 'a2a', 'session-answers')).length === 0, 'verify ran on a copy: the real reply is unused');
  const s = stat(dir); assert.equal(s.status, 0, s.stdout + s.stderr); const sj = JSON.parse(s.stdout);
  assert.equal(sj.injected, true); assert.match(sj.globalConfig, /^unchanged/); assert.equal(sj.answerRecorded, false);
  const k = td(dir); assert.equal(k.status, 0, k.stdout + k.stderr); assert.match(k.stdout, /global config unchanged/);
  assert.ok(!existsSync(dir), 'pilot dir (project, state, snapshot, state file) all gone');
  assert.equal(globalHash(), before);
});
await t('verify: tampered registered config is a FAIL; an unstamped real answer is flagged; a stamped one passes (17 PASS); a stamp unlike the probe\'s FAILS', () => {
  const dir = pilotDirOf(kit('setup', '--peer', PEER).stdout); kit('inject', '--pilot', dir);
  const st = JSON.parse(readFileSync(join(dir, 'pilot-state.json'), 'utf-8'));
  const ans = join(dir, 'state', '.claude', 'agent', 'a2a', 'session-answers'); mkdirSync(ans, { recursive: true }); const af = join(ans, `${st.id}.json`);
  writeFileSync(af, JSON.stringify({ text: 'forged', via: 'reply' }));
  let v = kit('verify', '--pilot', dir); assert.equal(v.status, 1); assert.match(v.stdout, /FAIL the pilot's real answer carries the server stamp/); assert.match(v.stdout, /hand-written/);
  rmSync(af); writeFileSync(af, JSON.stringify({ text: 'ok', via: 'reply', stamp: { v: 1, server: 'a2a-scoped', ref: st.ref, peer: st.peer } }));
  v = kit('verify', '--pilot', dir); assert.equal(v.status, 0, v.stdout); assert.match(v.stdout, /PASS the pilot's real answer carries the server stamp/);
  assert.equal((v.stdout.match(/^PASS /gm) || []).length, 17, 'a real answer adds the 17th check');
  rmSync(af); writeFileSync(af, JSON.stringify({ text: 'ok', via: 'reply', stamp: { v: 1, server: 'a2a-scoped', ref: st.ref, peer: st.peer, by: 'model' } }));
  v = kit('verify', '--pilot', dir); assert.equal(v.status, 1, 'the real stamp must EQUAL the stamp the probe\'s own server run wrote'); assert.match(v.stdout, /FAIL the pilot's real answer/);
  rmSync(af);
  rmSync(join(dir, 'project', '.codex', 'config.toml')); writeFileSync(join(dir, 'project', '.codex', 'config.toml'), '# edited\n');
  v = kit('verify', '--pilot', dir); assert.equal(v.status, 1); assert.match(v.stdout, /FAIL registered config entry is intact/);
  assert.equal(td(dir).status, 0);
});

await t('inject: refuses a target outside the disposable state root (path, symlink) and a keyed root; writes nothing there', () => {
  const dir = pilotDirOf(kit('setup', '--peer', PEER).stdout);
  const outside = join(ROOT, 'outside'); mkdirSync(outside, { recursive: true });
  let r = kit('inject', '--pilot', dir, '--state', outside); assert.equal(r.status, 2); assert.match(r.stderr, /outside the disposable state root/); assert.deepEqual(readdirSync(outside), []);
  symlinkSync(outside, join(dir, 'state', 'link'));
  r = kit('inject', '--pilot', dir, '--state', join(dir, 'state', 'link')); assert.equal(r.status, 2); assert.deepEqual(readdirSync(outside), [], 'a symlink out of the root is refused');
  rmSync(join(dir, 'state', 'link'));
  mkdirSync(join(dir, 'state', '.claude'), { recursive: true }); symlinkSync(outside, join(dir, 'state', '.claude', 'agent'));
  r = kit('inject', '--pilot', dir); assert.equal(r.status, 2); assert.match(r.stderr, /link or junction|leaves the disposable state root|outside/); assert.deepEqual(readdirSync(outside), [], 'symlinked .claude/agent refused');
  assert.equal(kit('inject', '--pilot', '/nonexistent/pilot').status, 2); assert.equal(kit('inject', '--pilot', 'relative').status, 2);
  const k = td(dir); assert.equal(k.status, 2, 'teardown refuses while state/ holds a link'); assert.match(k.stderr, /link or junction/); assert.ok(existsSync(join(dir, 'project')), 'nothing removed');
  rmSync(join(dir, 'state', '.claude', 'agent')); assert.equal(td(dir).status, 0);
  const d2 = pilotDirOf(kit('setup', '--peer', PEER).stdout); mkdirSync(join(d2, 'state', '.claude', 'agent'), { recursive: true }); writeFileSync(join(d2, 'state', '.claude', 'agent', 'identity.json'), '{}');
  assert.equal(kit('inject', '--pilot', d2).status, 2, 'keyed root refused'); assert.equal(td(d2).status, 0);
});

await t('teardown: global config changed -> unified diff of ONLY that file, snapshot KEPT, exit 1; second run is the same; nothing global rewritten', () => {
  const dir = pilotDirOf(kit('setup', '--peer', PEER).stdout); const st = JSON.parse(readFileSync(join(dir, 'pilot-state.json'), 'utf-8'));
  const changed = `${GLOBAL_TEXT}[projects."${join(dir, 'project')}"]\ntrust_level = "trusted"\n`; writeFileSync(GLOBAL, changed);   // what a Desktop trust prompt might add
  const k = td(dir); assert.equal(k.status, 1, k.stdout);
  assert.match(k.stdout, /differs from the SHA-256 you typed/); assert.match(k.stdout, /^\+trust_level = "trusted"$/m); assert.match(k.stdout, /--restore-global/);
  assert.ok(!k.stdout.includes('SHOULD-NOT-PRINT'), 'secret-looking lines never printed');
  assert.ok(existsSync(st.global.backup) && existsSync(join(dir, 'pilot-state.json')), 'snapshot and state file kept');
  assert.ok(!existsSync(join(dir, 'project')) && !existsSync(join(dir, 'state')), 'disposable pieces are removed regardless');
  assert.equal(readFileSync(GLOBAL, 'utf-8'), changed, 'global config NOT restored automatically');
  assert.equal(td(dir).status, 1, 'still refuses to delete the snapshot');
  assert.equal(kit('teardown', '--pilot', dir, '--desktop-closed', '--restore-global').status, 3, '--restore-global without --expect-sha256: no action');
  assert.equal(td(dir, 'f'.repeat(64), '--restore-global').status, 1, 'a wrong typed hash is refused');
  assert.equal(readFileSync(GLOBAL, 'utf-8'), changed);
  const k2 = td(dir, GHASH.toUpperCase(), '--restore-global'); assert.equal(k2.status, 0, k2.stdout + k2.stderr); assert.match(k2.stdout, /restored/);
  assert.equal(readFileSync(GLOBAL, 'utf-8'), GLOBAL_TEXT); assert.ok(!existsSync(dir));
});
await t('teardown --restore-global refuses a corrupted backup and keeps the snapshot (also when the global config itself matches)', () => {
  const dir = pilotDirOf(kit('setup', '--peer', PEER).stdout); const bk = join(dir, 'snapshot', 'global-config.toml');
  writeFileSync(GLOBAL, 'x = 1\n'); rmSync(bk); writeFileSync(bk, 'tampered\n');
  let k = td(dir, GHASH, '--restore-global'); assert.equal(k.status, 1); assert.match(k.stdout, /BACKUP does not match/);
  assert.equal(readFileSync(GLOBAL, 'utf-8'), 'x = 1\n'); assert.ok(existsSync(bk));
  writeFileSync(GLOBAL, GLOBAL_TEXT); k = td(dir); assert.equal(k.status, 1, 'global matches but the backup does not: snapshot KEPT'); assert.match(k.stdout, /only the snapshot does not/); assert.ok(existsSync(bk));
  rmSync(bk); writeFileSync(bk, GLOBAL_TEXT); assert.equal(td(dir).status, 0);
});
await t('teardown: file absent at setup but present later -> NEVER deleted (not even with --restore-global); whole-file diff prints no values', () => {
  const e2 = { ...env, CODEX_HOME: join(ROOT, 'late-codex') }; const run = (...a) => spawnSync(process.execPath, [KIT, ...a], { env: e2, encoding: 'utf-8' });
  const dir = pilotDirOf(run('setup', '--peer', PEER).stdout); mkdirSync(e2.CODEX_HOME, { recursive: true }); const late = join(e2.CODEX_HOME, 'config.toml'); writeFileSync(late, LEAKY);
  let k = run('teardown', '--pilot', dir, '--expect-sha256', 'none', '--desktop-closed'); assert.equal(k.status, 1); assert.ok(existsSync(late)); assert.ok(k.stdout.includes(late), 'prints the path to remove by hand');
  for (const s of LEAKS) assert.ok(!k.stdout.includes(s) && !k.stderr.includes(s), `${s} leaked in the whole-file diff`);
  k = run('teardown', '--pilot', dir, '--expect-sha256', 'none', '--desktop-closed', '--restore-global'); assert.equal(k.status, 1); assert.match(k.stdout, /does not delete/); assert.equal(readFileSync(late, 'utf-8'), LEAKY, 'never deleted');
  rmSync(late);   // the operator removes it by hand
  assert.equal(run('teardown', '--pilot', dir, '--expect-sha256', 'none', '--desktop-closed').status, 0); assert.ok(!existsSync(dir));
});

await t('CLI hygiene: unknown subcommand/arguments refused; no shell or PowerShell anywhere in the kit', () => {
  for (const r of [kit('bogus'), kit(), kit('--help')]) { assert.equal(r.status, 2); assert.match(r.stderr, /usage/); } assert.equal(kit('setup', '--peer').status, 2); assert.equal(kit('setup', '--peer', 'zz').status, 2); assert.equal(kit('setup', '--peer', PEER, '--thread', 'a b').status, 2);
  assert.equal(kit('setup', '--peer', PEER, '--bogus', 'x').status, 2, 'unknown options refused');
  const src = readFileSync(KIT, 'utf-8'); const readme = readFileSync(join(dirname(KIT), 'README.md'), 'utf-8');
  assert.ok(!/execSync|exec\(|shell:\s*true|cpSync|rmSync|writeFileSync|copyFileSync/.test(src), 'no shell, no link-following copy/remove/write helpers');
  assert.match(readme, /do NOT use `codex exec --trust`\. It writes the user config/, 'loud warning kept');
  assert.ok(!/mktemp|shasum|ps -ax|chmod |rm -rf|launchctl|exec --trust/.test(readme.replace(/`codex exec --trust`/g, '')), 'README has no bash-tool steps');
});
const editState = (dir, fn) => { const f = join(dir, 'pilot-state.json'); const st = JSON.parse(readFileSync(f, 'utf-8')); fn(st); rmSync(f); writeFileSync(f, JSON.stringify(st)); return st; };
await t('state-file tampering can never delete a file, write attacker bytes into the global config, or pick the binary verify runs', () => {
  // (a) a different global config path: refused before anything
  const victim = join(ROOT, 'victim.txt'); writeFileSync(victim, 'keep me\n');
  const dir = pilotDirOf(kit('setup', '--peer', PEER).stdout);
  editState(dir, (st) => { st.global = { path: victim, existed: false, sha256: null, backup: null }; });
  let k = td(dir, GHASH, '--restore-global'); assert.equal(k.status, 2, k.stdout + k.stderr); assert.match(k.stderr, /different global config/);
  assert.equal(readFileSync(victim, 'utf-8'), 'keep me\n'); assert.equal(readFileSync(GLOBAL, 'utf-8'), GLOBAL_TEXT); assert.ok(existsSync(join(dir, 'project')));
  // (b) the operator typed `none` while a global config exists: never deleted
  editState(dir, (st) => { st.global = { path: GLOBAL, existed: false, sha256: null, backup: null }; });
  k = td(dir, 'none', '--restore-global'); assert.equal(k.status, 1); assert.match(k.stdout, /does not delete/); assert.equal(readFileSync(GLOBAL, 'utf-8'), GLOBAL_TEXT);
  // (c) snapshot content AND recorded hash swapped to attacker bytes: the operator's typed hash does not match the backup -> no restore
  const evil = 'evil = "cmd"\n';
  editState(dir, (st) => { st.global = { path: GLOBAL, existed: true, sha256: sha256(Buffer.from(evil)), backup: join(ROOT, 'evil.toml') }; });
  const bk = join(dir, 'snapshot', 'global-config.toml'); rmSync(bk); writeFileSync(bk, evil); writeFileSync(GLOBAL, `${GLOBAL_TEXT}x = 1\n`);
  k = td(dir, GHASH, '--restore-global'); assert.equal(k.status, 1, k.stdout + k.stderr); assert.match(k.stdout, /BACKUP does not match/);
  assert.ok(!readFileSync(GLOBAL, 'utf-8').includes('evil'), 'attacker bytes never reach the global config');
  writeFileSync(GLOBAL, GLOBAL_TEXT);
  // (d) schema: unknown field, bad id, wrong types -> refused, nothing removed
  for (const mut of [(st) => { st.extra = 1; }, (st) => { st.id = '../x'; }, (st) => { st.v = 2; }, (st) => { st.global.existed = 'yes'; }, (st) => { st.thread = 'a b'; }]) {
    const d = pilotDirOf(kit('setup', '--peer', PEER).stdout); editState(d, mut);
    assert.equal(td(d).status, 2); assert.ok(existsSync(join(d, 'project')), 'refused before removing anything');
  }
  // (e) st.node names another executable: verify never runs it (it always uses this Node)
  const d2 = pilotDirOf(kit('setup', '--peer', PEER).stdout); kit('inject', '--pilot', d2);
  const ran = join(ROOT, 'node-was-run'); const fakeNode = join(ROOT, 'fake-node.sh'); writeFileSync(fakeNode, `#!/bin/sh\necho ran > '${ran}'\n`); chmodSync(fakeNode, 0o755);
  editState(d2, (st) => { st.node = fakeNode; });
  const v = kit('verify', '--pilot', d2); assert.ok(!existsSync(ran), 'the state file\'s node path is never executed'); assert.equal(v.status, 0, v.stdout + v.stderr);
  assert.equal(td(d2).status, 0);
});
await t('teardown prints NO config values (same-line, multi-line args, quoted header key, context lines)', () => {
  const e3 = { ...env, CODEX_HOME: join(ROOT, 'leaky-codex') }; mkdirSync(e3.CODEX_HOME, { recursive: true }); const g3 = join(e3.CODEX_HOME, 'config.toml'); writeFileSync(g3, LEAKY);
  const run = (...a) => spawnSync(process.execPath, [KIT, ...a], { env: e3, encoding: 'utf-8' });
  const s = run('setup', '--peer', PEER); const dir = pilotDirOf(s.stdout);
  for (const x of LEAKS) assert.ok(!s.stdout.includes(x) && !s.stderr.includes(x), `${x} leaked by setup`);
  writeFileSync(g3, LEAKY.replace('ghp_LEAK1abcdefghijklmnop', 'ghp_LEAK1zzz').replace('"-y",', '"-y", "--new",').replace('eyJLEAK5.payload.sig', 'eyJLEAK5.other').replace('model = "gpt-x"', 'model = "gpt-x2"'));
  const sum = sha256(Buffer.from(LEAKY)); assert.ok(s.stdout.includes(sum), 'setup printed the backup SHA-256');
  const k = run('teardown', '--pilot', dir, '--expect-sha256', sum, '--desktop-closed'); assert.equal(k.status, 1);
  for (const x of LEAKS) assert.ok(!k.stdout.includes(x) && !k.stderr.includes(x), `${x} leaked by teardown:\n${k.stdout}`);
  assert.match(k.stdout, /^-GITHUB_PAT = <redacted>$/m); assert.match(k.stdout, /^\+GITHUB_PAT = <redacted>$/m); assert.match(k.stdout, /^[-+]"Authorization" = <redacted>$/m);
  assert.equal(run('teardown', '--pilot', dir, '--expect-sha256', sum, '--desktop-closed', '--restore-global').status, 0); assert.equal(readFileSync(g3, 'utf-8'), LEAKY);
});
await t('run through a symlinked path the CLI still works; unknown/absent subcommand prints usage and exits 2', () => {
  const link = join(ROOT, 'linked-pilot.mjs'); symlinkSync(KIT, link);
  const viaLink = (...a) => spawnSync(process.execPath, [link, ...a], { env, encoding: 'utf-8' });
  for (const r of [viaLink('bogus'), viaLink()]) { assert.equal(r.status, 2, 'not a silent exit 0'); assert.match(r.stderr, /usage/); }
  const r = viaLink('setup', '--peer', PEER); assert.equal(r.status, 0, r.stderr); const dir = pilotDirOf(r.stdout);
  assert.equal(viaLink('teardown', '--pilot', dir, '--expect-sha256', GHASH, '--desktop-closed').status, 0); assert.ok(!existsSync(dir));
});
await t('teardown deletes only a marked a2a-pilot-* dir directly in the OS temp dir, never via a link, and only files setup made', () => {
  const real = pilotDirOf(kit('setup', '--peer', PEER).stdout);
  const away = join(ROOT, 'a2a-pilot-AWAYxx'); cpSync(real, away, { recursive: true }); writeFileSync(join(away, 'precious.txt'), 'x');
  assert.equal(td(away).status, 2); assert.ok(existsSync(join(away, 'precious.txt')));
  const badName = join(TMPD, 'not-a-pilot'); cpSync(real, badName, { recursive: true }); assert.equal(td(badName).status, 2); assert.ok(existsSync(join(badName, 'project')));
  const noMark = join(TMPD, 'a2a-pilot-NOMARK'); cpSync(real, noMark, { recursive: true }); rmSync(join(noMark, '.a2a-pilot-id'));
  assert.equal(td(noMark).status, 2); assert.ok(existsSync(join(noMark, 'project')));
  writeFileSync(join(noMark, '.a2a-pilot-id'), 'f'.repeat(32)); assert.equal(td(noMark).status, 2); assert.ok(existsSync(join(noMark, 'project')));
  const linkRoot = join(TMPD, 'a2a-pilot-LINKxx'); symlinkSync(real, linkRoot); assert.equal(td(linkRoot).status, 2); assert.ok(existsSync(join(real, 'project')));
  writeFileSync(join(real, 'keepme.txt'), 'mine'); const k = td(real); assert.equal(k.status, 1); assert.match(k.stdout, /KEPT/);
  assert.ok(existsSync(join(real, 'keepme.txt'))); assert.ok(!existsSync(join(real, 'project')) && !existsSync(join(real, 'state')));
  for (const d of [badName, noMark, linkRoot]) rmSync(d, { recursive: true, force: true });
});
await t('trust snippet uses the realpath.native form; Next: hints print the README commands, including the teardown key', () => {
  const r = kit('setup', '--peer', PEER); const dir = pilotDirOf(r.stdout);
  assert.ok(r.stdout.includes(trustSnippet(realpathSync.native(join(dir, 'project')))));
  assert.ok(r.stdout.includes(`node docs/kits/mcp-scoped-pilot/pilot.mjs inject --pilot "${dir}"`)); assert.ok(r.stdout.includes(`node docs/kits/mcp-scoped-pilot/pilot.mjs verify --pilot "${dir}"`));
  assert.ok(r.stdout.includes(`node docs/kits/mcp-scoped-pilot/pilot.mjs teardown --pilot "${dir}" --expect-sha256 ${GHASH} --desktop-closed`));
  assert.equal(td(dir).status, 0);
});

// ---- round 3 hostile tests (each FAILS on f6f7868) ----------------------------------------------------------------------------------------
await t('B1: verify/status/teardown refuse a state/ inbox that is a symlink to another inbox root; that root is untouched (no delete, no decoy, no stamp pass)', () => {
  const dir = pilotDirOf(kit('setup', '--peer', PEER).stdout); assert.equal(kit('inject', '--pilot', dir).status, 0);
  const a2a = join(dir, 'state', '.claude', 'agent', 'a2a'); const other = join(ROOT, 'other-inbox-root'); renameSync(a2a, other);
  mkdirSync(join(other, 'session-answers'), { recursive: true }); writeFileSync(join(other, 'session-answers', 'keep.json'), '{"mine":1}');
  symlinkSync(other, a2a); const before = treeOf(other);
  const v = kit('verify', '--pilot', dir); assert.equal(v.status, 2, v.stdout + v.stderr); assert.match(v.stderr, /link or junction/);
  assert.deepEqual(treeOf(other), before, 'the other root: nothing deleted, no decoy message, no aliases/quota/answer files');
  assert.ok(!/PASS the pilot's real answer/.test(v.stdout));
  assert.equal(stat(dir).status, 2, 'status refuses too'); assert.deepEqual(treeOf(other), before);
  const k = td(dir); assert.equal(k.status, 2); assert.deepEqual(treeOf(other), before); assert.ok(existsSync(join(dir, 'project')), 'teardown removed nothing');
  rmSync(a2a); assert.equal(td(dir).status, 0);
});
await t('B1: hard links and file symlinks inside the inbox are refused before any copy; the probe never runs', () => {
  for (const kind of ['hardlink', 'filelink']) {
    const dir = pilotDirOf(kit('setup', '--peer', PEER).stdout); assert.equal(kit('inject', '--pilot', dir).status, 0);
    const secret = join(ROOT, `secret-${kind}.txt`); writeFileSync(secret, 'outside secret\n');
    const planted = join(dir, 'state', '.claude', 'agent', 'a2a', 'planted.json');
    if (kind === 'hardlink') linkSync(secret, planted); else symlinkSync(secret, planted);
    const v = kit('verify', '--pilot', dir); assert.equal(v.status, 2, `${kind}: ${v.stdout}${v.stderr}`); assert.match(v.stderr, kind === 'hardlink' ? /hard link/ : /link or junction/);
    assert.ok(!/^PASS tool list/m.test(v.stdout), 'refused before the probe ran');
    assert.deepEqual(readdirSync(dir).sort(), ['.a2a-pilot-id', 'pilot-state.json', 'project', 'snapshot', 'state'], 'no probe copy left behind');
    assert.equal(readFileSync(secret, 'utf-8'), 'outside secret\n');
    rmSync(planted); assert.equal(td(dir).status, 0); assert.equal(readFileSync(secret, 'utf-8'), 'outside secret\n');
  }
});
await t('B1: the explicit copy walker refuses links (unit)', () => {
  const dir = realpathSync(tmp('pilot-copy-')); const src = join(dir, 'src'); mkdirSync(join(src, 'd'), { recursive: true }); writeFileSync(join(src, 'd', 'f'), 'x');
  M.copyTree(dir, src, join(dir, 'dst')); assert.equal(readFileSync(join(dir, 'dst', 'd', 'f'), 'utf-8'), 'x');
  symlinkSync(join(ROOT, 'victim.txt'), join(src, 'd', 'l'));
  assert.throws(() => M.copyTree(dir, src, join(dir, 'dst2')), /link or junction/);
  assert.throws(() => M.validateTree(dir, src, 'x'), /link or junction/);
});
await t('B2: a forged state hash cannot produce "unchanged": status/teardown need the OPERATOR\'s hash, compare current config AND backup, and keep the snapshot', () => {
  const dir = pilotDirOf(kit('setup', '--peer', PEER).stdout);
  const hostile = `${GLOBAL_TEXT}sandbox_mode = "danger-full-access"\n`; writeFileSync(GLOBAL, hostile);
  editState(dir, (st) => { st.global.sha256 = sha256(Buffer.from(hostile)); });
  let s = kit('status', '--pilot', dir); assert.equal(s.status, 3, 'no --expect-sha256: no verdict'); assert.ok(!/unchanged/.test(s.stdout)); assert.match(s.stdout, /--expect-sha256 is required/);
  s = stat(dir); assert.equal(s.status, 1, s.stdout); assert.match(JSON.parse(s.stdout).globalConfig, /^DIFFERS/);
  let k = kit('teardown', '--pilot', dir, '--desktop-closed'); assert.equal(k.status, 3); assert.ok(existsSync(join(dir, 'project')), 'no deletion without the operator hash');
  k = td(dir); assert.equal(k.status, 1, k.stdout); assert.match(k.stdout, /^\+sandbox_mode = <redacted>$/m); assert.ok(existsSync(join(dir, 'snapshot', 'global-config.toml')), 'snapshot KEPT');
  // the backup forged to the hostile bytes too: still refused, still kept
  const bk = join(dir, 'snapshot', 'global-config.toml'); rmSync(bk); writeFileSync(bk, hostile);
  s = stat(dir); assert.equal(s.status, 1); assert.match(JSON.parse(s.stdout).backup, /^DIFFERS/);
  k = td(dir, GHASH, '--restore-global'); assert.equal(k.status, 1); assert.equal(readFileSync(GLOBAL, 'utf-8'), hostile, 'hostile bytes are never "restored"'); assert.ok(existsSync(bk));
  writeFileSync(GLOBAL, GLOBAL_TEXT); rmSync(bk); writeFileSync(bk, GLOBAL_TEXT); assert.equal(td(dir).status, 0);
});
await t('B3: saveState never writes through a planted pilot-state.json.tmp symlink (or any fixed temp name); writeAtomic refuses a non-regular target', () => {
  const dir = pilotDirOf(kit('setup', '--peer', PEER).stdout);
  const victim = join(ROOT, 'b3-victim.txt'); writeFileSync(victim, 'untouched\n'); symlinkSync(victim, join(dir, 'pilot-state.json.tmp'));
  const r = kit('inject', '--pilot', dir); assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(victim, 'utf-8'), 'untouched\n', 'nothing written through the planted link');
  assert.ok(lstatSync(join(dir, 'pilot-state.json')).isFile() && !lstatSync(join(dir, 'pilot-state.json')).isSymbolicLink());
  rmSync(join(dir, 'pilot-state.json.tmp')); assert.equal(td(dir).status, 0);
  const d = realpathSync(tmp('pilot-atomic-')); symlinkSync(victim, join(d, 'target')); mkdirSync(join(d, 'adir'));
  assert.throws(() => M.writeAtomic(d, 'target', 'x'), /link or not a plain file/); assert.throws(() => M.writeAtomic(d, 'adir', 'x'), /link or not a plain file/);
  assert.equal(readFileSync(victim, 'utf-8'), 'untouched\n'); assert.deepEqual(readdirSync(d).sort(), ['adir', 'target'], 'no temp file left behind');
  symlinkSync(victim, join(d, 'new')); assert.throws(() => M.writeNew(join(d, 'new'), 'x'), { code: 'EEXIST' });
});
await t('(4) teardown without --desktop-closed changes nothing and prints the acknowledgement', () => {
  const dir = pilotDirOf(kit('setup', '--peer', PEER).stdout);
  const k = kit('teardown', '--pilot', dir, '--expect-sha256', GHASH); assert.equal(k.status, 3); assert.match(k.stdout, /QUIT Codex Desktop/);
  assert.ok(existsSync(join(dir, 'project')) && existsSync(join(dir, 'state')) && existsSync(join(dir, 'snapshot')));
  assert.equal(td(dir).status, 0);
});
await t('(5) the state file\'s platform is never trusted (win32 in the state file does not switch the codex home to USERPROFILE)', () => {
  const UP = join(ROOT, 'up5'); mkdirSync(join(UP, '.codex'), { recursive: true }); const upCfg = join(UP, '.codex', 'config.toml'); writeFileSync(upCfg, 'other = 1\n');
  const e = { PATH: process.env.PATH, HOME, USERPROFILE: UP, TMPDIR: TMPD };
  const run = (...a) => spawnSync(process.execPath, [KIT, ...a], { env: e, encoding: 'utf-8' });
  const dir = pilotDirOf(run('setup', '--peer', PEER).stdout);
  editState(dir, (st) => { st.platform = 'win32'; st.global.path = upCfg; st.global.sha256 = sha256(readFileSync(upCfg)); });
  const s = run('status', '--pilot', dir, '--expect-sha256', sha256(readFileSync(upCfg))); assert.equal(s.status, 2, s.stdout + s.stderr); assert.match(s.stderr, /different global config/);
  editState(dir, (st) => { st.global.path = GLOBAL; st.global.sha256 = GHASH; });
  assert.equal(run('teardown', '--pilot', dir, '--expect-sha256', GHASH, '--desktop-closed').status, 0);
});
await t('(6) CRLF files: redaction still shows key names and headers; the teardown diff is useful', () => {
  assert.deepEqual(redactTomlLines('k = "v"\r\n[a]\r\ntrust_level = "trusted"\r\n'), ['k = <redacted>', '[a]', 'trust_level = "trusted"', '']);
  const d = unifiedDiff('[a]\r\nk = "1"\r\n', '[a]\r\nk = "2"\r\n', 'old', 'new'); assert.match(d, /^-k = <redacted>$/m); assert.match(d, /^\+k = <redacted>$/m); assert.ok(!d.includes('\r'));
});
await t('(7) unexpected errors print the code and a hint, no path and no file contents', () => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return;   // root ignores permissions
  const dir = pilotDirOf(kit('setup', '--peer', PEER).stdout); assert.equal(kit('inject', '--pilot', dir).status, 0);
  const locked = join(dir, 'state', '.claude'); chmodSync(locked, 0o000);
  try {
    const v = kit('verify', '--pilot', dir); assert.equal(v.status, 2);
    assert.match(v.stderr, /unexpected error EACCES/); assert.match(v.stderr, /same user that ran setup/);
    assert.ok(!v.stderr.includes(ROOT) && !v.stderr.includes(dir), 'no paths in the error');
  } finally { chmodSync(locked, 0o700); }
  assert.equal(td(dir).status, 0);
});
assert.equal(globalHash(), sha256(Buffer.from(GLOBAL_TEXT)), 'the temp global config is left as the tests found it');
done();
