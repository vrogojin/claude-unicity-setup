// a2a-pilot-kit.test.mjs — hermetic tests for docs/kits/mcp-scoped-pilot/pilot.mjs (the one cross-platform operator script).
// Everything runs in temp dirs with a temp HOME / USERPROFILE / CODEX_HOME / TMPDIR; the real ~/.codex is never touched. Windows behaviour is
// exercised through pure functions and the injectable `--platform win32` flag (this test runs on Linux/macOS CI).
//
//   node test/a2a-pilot-kit.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { statSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, symlinkSync, realpathSync, chmodSync, cpSync } from 'node:fs';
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

await t('setup: disposable dirs + project config + backup copy with hash; global config untouched; no secrets printed', () => {
  const before = globalHash();
  const r = kit('setup', '--peer', PEER); assert.equal(r.status, 0, r.stderr);
  const dir = pilotDirOf(r.stdout); assert.ok(dir.startsWith(TMPD), 'created in the OS temp dir');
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
  const k = kit('teardown', '--pilot', dir); assert.equal(k.status, 0, k.stdout + k.stderr);
});

await t('setup with --platform win32 reads USERPROFILE for the codex home when CODEX_HOME is unset', () => {
  const UP = join(ROOT, 'userprofile'); mkdirSync(join(UP, '.codex'), { recursive: true }); writeFileSync(join(UP, '.codex', 'config.toml'), 'from = "userprofile"\n');
  const e = { PATH: process.env.PATH, HOME: join(ROOT, 'wrong-home'), USERPROFILE: UP, TMPDIR: TMPD };
  const r = spawnSync(process.execPath, [KIT, 'setup', '--peer', PEER, '--platform', 'win32'], { env: e, encoding: 'utf-8' }); assert.equal(r.status, 0, r.stderr);
  const dir = pilotDirOf(r.stdout); const st = JSON.parse(readFileSync(join(dir, 'pilot-state.json'), 'utf-8'));
  assert.equal(st.global.path, join(UP, '.codex', 'config.toml')); assert.equal(readFileSync(st.global.backup, 'utf-8'), 'from = "userprofile"\n');
  assert.equal(spawnSync(process.execPath, [KIT, 'teardown', '--pilot', dir], { env: e, encoding: 'utf-8' }).status, 0);
});
await t('setup when no global config exists: records "absent"; teardown with the file still absent is clean', () => {
  const e2 = { ...env, CODEX_HOME: join(ROOT, 'no-codex-home') };
  const r = spawnSync(process.execPath, [KIT, 'setup', '--peer', PEER], { env: e2, encoding: 'utf-8' }); assert.equal(r.status, 0, r.stderr);
  const dir = pilotDirOf(r.stdout); assert.equal(JSON.parse(readFileSync(join(dir, 'pilot-state.json'), 'utf-8')).global.existed, false);
  assert.ok(!existsSync(join(ROOT, 'no-codex-home')), 'setup does not create the codex home');
  const k = spawnSync(process.execPath, [KIT, 'teardown', '--pilot', dir], { env: e2, encoding: 'utf-8' }); assert.equal(k.status, 0); assert.ok(!existsSync(dir));
});

await t('full cycle: setup -> inject -> verify (16 PASS) -> status -> teardown removes everything and the global config is unchanged', () => {
  const before = globalHash();
  const dir = pilotDirOf(kit('setup', '--peer', PEER).stdout);
  const inj = kit('inject', '--pilot', dir); assert.equal(inj.status, 0, inj.stderr);
  const { ref, pointer } = JSON.parse(inj.stdout); assert.match(ref, /^[0-9a-f]{20}$/); assert.ok(pointer.includes(ref) && !pointer.includes('/') && !pointer.includes('\\'));
  assert.equal(kit('inject', '--pilot', dir).status, 2, 'one synthetic message per pilot');
  const v = kit('verify', '--pilot', dir); assert.equal(v.status, 0, v.stdout + v.stderr);
  assert.match(v.stdout, /all checks passed/); assert.equal((v.stdout.match(/^PASS /gm) || []).length, 16, v.stdout);
  for (const name of ['reply over the code-point cap (4001) refused', 'reply over the UTF-8 byte cap refused', 'reply to a peer reply refused', 'repeated reply refused', 'server-written answer carries its provenance stamp']) assert.ok(v.stdout.includes(`PASS ${name}`), name); assert.ok(!/^FAIL/m.test(v.stdout));
  assert.ok(!v.stdout.includes(dir) && !v.stdout.includes(HOME), 'no paths in verify output');
  assert.ok(!existsSync(join(dir, 'state', '.claude', 'agent', 'a2a', 'session-answers')) || readdirSync(join(dir, 'state', '.claude', 'agent', 'a2a', 'session-answers')).length === 0, 'verify ran on a copy: the real reply is unused');
  const s = JSON.parse(kit('status', '--pilot', dir).stdout); assert.equal(s.injected, true); assert.equal(s.globalConfig, 'unchanged'); assert.equal(s.answerRecorded, false);
  const k = kit('teardown', '--pilot', dir); assert.equal(k.status, 0, k.stdout + k.stderr); assert.match(k.stdout, /global config unchanged/);
  assert.ok(!existsSync(dir), 'pilot dir (project, state, snapshot, state file) all gone');
  assert.equal(globalHash(), before);
});
await t('verify: tampered registered config is a FAIL; a hand-written (unstamped) real answer is flagged, a stamped one passes', () => {
  const dir = pilotDirOf(kit('setup', '--peer', PEER).stdout); kit('inject', '--pilot', dir);
  const st = JSON.parse(readFileSync(join(dir, 'pilot-state.json'), 'utf-8'));
  const ans = join(dir, 'state', '.claude', 'agent', 'a2a', 'session-answers'); mkdirSync(ans, { recursive: true });
  writeFileSync(join(ans, `${st.id}.json`), JSON.stringify({ text: 'forged', via: 'reply' }));
  let v = kit('verify', '--pilot', dir); assert.equal(v.status, 1); assert.match(v.stdout, /FAIL the pilot's real answer carries the server stamp/); assert.match(v.stdout, /hand-written/);
  writeFileSync(join(ans, `${st.id}.json`), JSON.stringify({ text: 'ok', via: 'reply', stamp: { v: 1, server: 'a2a-scoped', ref: st.ref, peer: st.peer } }));
  v = kit('verify', '--pilot', dir); assert.equal(v.status, 0, v.stdout); assert.match(v.stdout, /PASS the pilot's real answer carries the server stamp/);
  writeFileSync(join(dir, 'project', '.codex', 'config.toml'), '# edited\n');
  v = kit('verify', '--pilot', dir); assert.equal(v.status, 1); assert.match(v.stdout, /FAIL registered config entry is intact/);
  kit('teardown', '--pilot', dir);
});

await t('inject: refuses a target outside the disposable state root (path, symlink) and a keyed root; writes nothing there', () => {
  const dir = pilotDirOf(kit('setup', '--peer', PEER).stdout);
  const outside = join(ROOT, 'outside'); mkdirSync(outside, { recursive: true });
  let r = kit('inject', '--pilot', dir, '--state', outside); assert.equal(r.status, 2); assert.match(r.stderr, /outside the disposable state root/); assert.deepEqual(readdirSync(outside), []);
  symlinkSync(outside, join(dir, 'state', 'link'));
  r = kit('inject', '--pilot', dir, '--state', join(dir, 'state', 'link')); assert.equal(r.status, 2); assert.deepEqual(readdirSync(outside), [], 'a symlink out of the root is refused');
  mkdirSync(join(dir, 'state', '.claude'), { recursive: true }); symlinkSync(outside, join(dir, 'state', '.claude', 'agent'));
  r = kit('inject', '--pilot', dir); assert.equal(r.status, 2); assert.match(r.stderr, /leaves the disposable state root|outside/); assert.deepEqual(readdirSync(outside), [], 'symlinked .claude/agent refused');
  assert.equal(kit('inject', '--pilot', '/nonexistent/pilot').status, 2); assert.equal(kit('inject', '--pilot', 'relative').status, 2);
  assert.equal(kit('teardown', '--pilot', dir).status, 0);
  const d2 = pilotDirOf(kit('setup', '--peer', PEER).stdout); mkdirSync(join(d2, 'state', '.claude', 'agent'), { recursive: true }); writeFileSync(join(d2, 'state', '.claude', 'agent', 'identity.json'), '{}');
  assert.equal(kit('inject', '--pilot', d2).status, 2, 'keyed root refused'); kit('teardown', '--pilot', d2);
});

await t('teardown: global config changed -> unified diff of ONLY that file, snapshot KEPT, exit 1; second run is the same; nothing global rewritten', () => {
  const dir = pilotDirOf(kit('setup', '--peer', PEER).stdout); const st = JSON.parse(readFileSync(join(dir, 'pilot-state.json'), 'utf-8'));
  const changed = `${GLOBAL_TEXT}[projects."${join(dir, 'project')}"]\ntrust_level = "trusted"\n`; writeFileSync(GLOBAL, changed);   // what a Desktop trust prompt might add
  const k = kit('teardown', '--pilot', dir); assert.equal(k.status, 1, k.stdout);
  assert.match(k.stdout, /differs from the backup/); assert.match(k.stdout, /^\+trust_level = "trusted"$/m); assert.match(k.stdout, /--restore-global/);
  assert.ok(!k.stdout.includes('SHOULD-NOT-PRINT'), 'secret-looking lines never printed');
  assert.ok(existsSync(st.global.backup) && existsSync(join(dir, 'pilot-state.json')), 'snapshot and state file kept');
  assert.ok(!existsSync(join(dir, 'project')) && !existsSync(join(dir, 'state')), 'disposable pieces are removed regardless');
  assert.equal(readFileSync(GLOBAL, 'utf-8'), changed, 'global config NOT restored automatically');
  assert.equal(kit('teardown', '--pilot', dir).status, 1, 'still refuses to delete the snapshot');
  // --restore-global puts the backup back, verifies the hash, then cleans up
  assert.equal(kit('teardown', '--pilot', dir, '--restore-global').status, 2, '--restore-global without --expect-sha256 is refused');
  assert.equal(kit('teardown', '--pilot', dir, '--restore-global', '--expect-sha256', 'f'.repeat(64)).status, 1, 'a wrong typed hash is refused');
  assert.equal(readFileSync(GLOBAL, 'utf-8'), changed);
  const k2 = kit('teardown', '--pilot', dir, '--restore-global', '--expect-sha256', sha256(Buffer.from(GLOBAL_TEXT)).toUpperCase()); assert.equal(k2.status, 0, k2.stdout + k2.stderr); assert.match(k2.stdout, /restored/);
  assert.equal(readFileSync(GLOBAL, 'utf-8'), GLOBAL_TEXT); assert.ok(!existsSync(dir));
});
await t('teardown --restore-global refuses a corrupted backup and keeps the snapshot', () => {
  const dir = pilotDirOf(kit('setup', '--peer', PEER).stdout); const st = JSON.parse(readFileSync(join(dir, 'pilot-state.json'), 'utf-8'));
  writeFileSync(GLOBAL, 'x = 1\n'); writeFileSync(st.global.backup, 'tampered\n');
  const k = kit('teardown', '--pilot', dir, '--restore-global', '--expect-sha256', st.global.sha256); assert.equal(k.status, 1); assert.match(k.stdout, /backup itself no longer matches/);
  assert.equal(readFileSync(GLOBAL, 'utf-8'), 'x = 1\n'); assert.ok(existsSync(st.global.backup));
  writeFileSync(GLOBAL, GLOBAL_TEXT); assert.equal(kit('teardown', '--pilot', dir).status, 0);   // hash matches again: clean
});
await t('teardown: file absent at setup but present later -> NEVER deleted (not even with --restore-global); whole-file diff prints no values', () => {
  const e2 = { ...env, CODEX_HOME: join(ROOT, 'late-codex') }; const run = (...a) => spawnSync(process.execPath, [KIT, ...a], { env: e2, encoding: 'utf-8' });
  const dir = pilotDirOf(run('setup', '--peer', PEER).stdout); mkdirSync(e2.CODEX_HOME, { recursive: true }); const late = join(e2.CODEX_HOME, 'config.toml'); writeFileSync(late, LEAKY);
  let k = run('teardown', '--pilot', dir); assert.equal(k.status, 1); assert.ok(existsSync(late)); assert.ok(k.stdout.includes(late), 'prints the path to remove by hand');
  for (const s of LEAKS) assert.ok(!k.stdout.includes(s) && !k.stderr.includes(s), `${s} leaked in the whole-file diff`);
  k = run('teardown', '--pilot', dir, '--restore-global'); assert.equal(k.status, 1); assert.match(k.stdout, /does not delete/); assert.equal(readFileSync(late, 'utf-8'), LEAKY, 'never deleted');
  rmSync(late);   // the operator removes it by hand
  assert.equal(run('teardown', '--pilot', dir).status, 0); assert.ok(!existsSync(dir));
});

await t('CLI hygiene: unknown subcommand/arguments refused; no shell or PowerShell anywhere in the kit', () => {
  for (const r of [kit('bogus'), kit(), kit('--help')]) { assert.equal(r.status, 2); assert.match(r.stderr, /usage/); } assert.equal(kit('setup', '--peer').status, 2); assert.equal(kit('setup', '--peer', 'zz').status, 2); assert.equal(kit('setup', '--peer', PEER, '--thread', 'a b').status, 2);
  const src = readFileSync(KIT, 'utf-8'); const readme = readFileSync(join(dirname(KIT), 'README.md'), 'utf-8');
  assert.ok(!/execSync|exec\(|shell:\s*true|powershell/i.test(src.replace(/no PowerShell/g, '')));
  assert.match(readme, /do NOT use `codex exec --trust`\. It writes the user config/, 'loud warning kept');
  assert.ok(!/mktemp|shasum|ps -ax|chmod |rm -rf|launchctl|exec --trust/.test(readme.replace(/`codex exec --trust`/g, '')), 'README has no bash-tool steps');
});
const editState = (dir, fn) => { const f = join(dir, 'pilot-state.json'); const st = JSON.parse(readFileSync(f, 'utf-8')); fn(st); writeFileSync(f, JSON.stringify(st)); return st; };
await t('BLOCKER 1: a tampered state file can never delete a file, write attacker bytes into the global config, or pick the binary verify runs', () => {
  // (a) existed:false + path of a victim file: --restore-global must not delete anything
  const victim = join(ROOT, 'victim.txt'); writeFileSync(victim, 'keep me\n');
  let dir = pilotDirOf(kit('setup', '--peer', PEER).stdout);
  editState(dir, (st) => { st.global = { path: victim, existed: false, sha256: null, backup: null }; });
  let k = kit('teardown', '--pilot', dir, '--restore-global'); assert.equal(k.status, 2, k.stdout + k.stderr); assert.match(k.stderr, /different global config/);
  assert.equal(readFileSync(victim, 'utf-8'), 'keep me\n'); assert.equal(readFileSync(GLOBAL, 'utf-8'), GLOBAL_TEXT);
  // (b) same, but naming the REAL global config as "absent at setup": still never deleted
  editState(dir, (st) => { st.global = { path: GLOBAL, existed: false, sha256: null, backup: null }; });
  k = kit('teardown', '--pilot', dir, '--restore-global'); assert.equal(k.status, 1); assert.match(k.stdout, /does not delete/); assert.equal(readFileSync(GLOBAL, 'utf-8'), GLOBAL_TEXT);
  // (c) swapped backup path + hash: refused before anything is written
  const evil = join(ROOT, 'evil.toml'); writeFileSync(evil, 'evil = "cmd"\n');
  editState(dir, (st) => { st.global = { path: GLOBAL, existed: true, sha256: sha256(readFileSync(evil)), backup: evil }; });
  writeFileSync(GLOBAL, `${GLOBAL_TEXT}x = 1\n`);
  k = kit('teardown', '--pilot', dir, '--restore-global', '--expect-sha256', sha256(readFileSync(evil))); assert.equal(k.status, 2, k.stdout + k.stderr);
  assert.ok(!readFileSync(GLOBAL, 'utf-8').includes('evil'), 'attacker bytes never reach the global config');
  // (d) correct backup path, but the snapshot content AND recorded hash swapped: the operator's typed (setup-printed) hash does not match
  editState(dir, (st) => { st.global = { path: GLOBAL, existed: true, sha256: sha256(readFileSync(evil)), backup: join(dir, 'snapshot', 'global-config.toml') }; });
  writeFileSync(join(dir, 'snapshot', 'global-config.toml'), readFileSync(evil));
  k = kit('teardown', '--pilot', dir, '--restore-global', '--expect-sha256', sha256(Buffer.from(GLOBAL_TEXT))); assert.equal(k.status, 1); assert.match(k.stdout, /not the one recorded/);
  assert.ok(!readFileSync(GLOBAL, 'utf-8').includes('evil'));
  k = kit('teardown', '--pilot', dir, '--restore-global'); assert.equal(k.status, 2, 'no --expect-sha256: refused'); assert.ok(!readFileSync(GLOBAL, 'utf-8').includes('evil'));
  writeFileSync(GLOBAL, GLOBAL_TEXT);
  // (e) schema: unknown field, bad id, wrong types -> refused, nothing removed
  for (const mut of [(st) => { st.extra = 1; }, (st) => { st.id = '../x'; }, (st) => { st.v = 2; }, (st) => { st.global.existed = 'yes'; }, (st) => { st.thread = 'a b'; }]) {
    const d = pilotDirOf(kit('setup', '--peer', PEER).stdout); editState(d, mut);
    assert.equal(kit('teardown', '--pilot', d).status, 2); assert.ok(existsSync(join(d, 'project')), 'refused before removing anything');
  }
  // (f) st.node names another executable: verify never runs it (it always uses this Node)
  const d2 = pilotDirOf(kit('setup', '--peer', PEER).stdout); kit('inject', '--pilot', d2);
  const ran = join(ROOT, 'node-was-run'); const fakeNode = join(ROOT, 'fake-node.sh'); writeFileSync(fakeNode, `#!/bin/sh\necho ran > '${ran}'\n`); chmodSync(fakeNode, 0o755);
  editState(d2, (st) => { st.node = fakeNode; });
  const v = kit('verify', '--pilot', d2); assert.ok(!existsSync(ran), 'the state file\'s node path is never executed'); assert.equal(v.status, 0, v.stdout + v.stderr);
  assert.equal(kit('teardown', '--pilot', d2).status, 0);
});
await t('BLOCKER 2: teardown prints NO config values (same-line, multi-line args, quoted header key, context lines)', () => {
  const e3 = { ...env, CODEX_HOME: join(ROOT, 'leaky-codex') }; mkdirSync(e3.CODEX_HOME, { recursive: true }); const g3 = join(e3.CODEX_HOME, 'config.toml'); writeFileSync(g3, LEAKY);
  const run = (...a) => spawnSync(process.execPath, [KIT, ...a], { env: e3, encoding: 'utf-8' });
  const s = run('setup', '--peer', PEER); const dir = pilotDirOf(s.stdout);
  for (const x of LEAKS) assert.ok(!s.stdout.includes(x) && !s.stderr.includes(x), `${x} leaked by setup`);
  // change lines next to every secret so they show up as changed AND as context
  writeFileSync(g3, LEAKY.replace('ghp_LEAK1abcdefghijklmnop', 'ghp_LEAK1zzz').replace('"-y",', '"-y", "--new",').replace('eyJLEAK5.payload.sig', 'eyJLEAK5.other').replace('model = "gpt-x"', 'model = "gpt-x2"'));
  const k = run('teardown', '--pilot', dir); assert.equal(k.status, 1);
  for (const x of LEAKS) assert.ok(!k.stdout.includes(x) && !k.stderr.includes(x), `${x} leaked by teardown:\n${k.stdout}`);
  assert.match(k.stdout, /^-GITHUB_PAT = <redacted>$/m); assert.match(k.stdout, /^\+GITHUB_PAT = <redacted>$/m); assert.match(k.stdout, /^[-+]"Authorization" = <redacted>$/m);
  const sum = sha256(Buffer.from(LEAKY)); assert.ok(s.stdout.includes(sum), 'setup printed the backup SHA-256 for --restore-global');
  assert.equal(run('teardown', '--pilot', dir, '--restore-global', '--expect-sha256', sum).status, 0); assert.equal(readFileSync(g3, 'utf-8'), LEAKY);
});
await t('BLOCKER 3: run through a symlinked path the CLI still works; unknown/absent subcommand prints usage and exits 2', () => {
  const link = join(ROOT, 'linked-pilot.mjs'); symlinkSync(KIT, link);
  const viaLink = (...a) => spawnSync(process.execPath, [link, ...a], { env, encoding: 'utf-8' });
  for (const r of [viaLink('bogus'), viaLink()]) { assert.equal(r.status, 2, 'not a silent exit 0'); assert.match(r.stderr, /usage/); }
  const r = viaLink('setup', '--peer', PEER); assert.equal(r.status, 0, r.stderr); const dir = pilotDirOf(r.stdout);
  assert.equal(viaLink('teardown', '--pilot', dir).status, 0); assert.ok(!existsSync(dir));
});
await t('SHOULD 4: teardown deletes only a marked a2a-pilot-* dir directly in the OS temp dir, never via a link, and only files setup made', () => {
  const real = pilotDirOf(kit('setup', '--peer', PEER).stdout);
  // a lookalike outside the temp dir with a valid state file + marker
  const away = join(ROOT, 'a2a-pilot-AWAYxx'); cpSync(real, away, { recursive: true }); writeFileSync(join(away, 'precious.txt'), 'x');
  assert.equal(kit('teardown', '--pilot', away).status, 2); assert.ok(existsSync(join(away, 'precious.txt')));
  // wrong name inside the temp dir
  const badName = join(TMPD, 'not-a-pilot'); cpSync(real, badName, { recursive: true }); assert.equal(kit('teardown', '--pilot', badName).status, 2); assert.ok(existsSync(join(badName, 'project')));
  // no / wrong marker
  const noMark = join(TMPD, 'a2a-pilot-NOMARK'); cpSync(real, noMark, { recursive: true }); rmSync(join(noMark, '.a2a-pilot-id'));
  assert.equal(kit('teardown', '--pilot', noMark).status, 2); assert.ok(existsSync(join(noMark, 'project')));
  writeFileSync(join(noMark, '.a2a-pilot-id'), 'f'.repeat(32)); assert.equal(kit('teardown', '--pilot', noMark).status, 2); assert.ok(existsSync(join(noMark, 'project')));
  // a symlinked pilot root
  const linkRoot = join(TMPD, 'a2a-pilot-LINKxx'); symlinkSync(real, linkRoot); assert.equal(kit('teardown', '--pilot', linkRoot).status, 2); assert.ok(existsSync(join(real, 'project')));
  // unexpected entries keep the dir (and say so)
  writeFileSync(join(real, 'keepme.txt'), 'mine'); const k = kit('teardown', '--pilot', real); assert.equal(k.status, 1); assert.match(k.stdout, /KEPT/);
  assert.ok(existsSync(join(real, 'keepme.txt'))); assert.ok(!existsSync(join(real, 'project')) && !existsSync(join(real, 'state')));
});
await t('SHOULD 6/7: trust snippet uses the realpath.native form; Next: hints print the README command (from the repo root)', () => {
  const r = kit('setup', '--peer', PEER); const dir = pilotDirOf(r.stdout);
  assert.ok(r.stdout.includes(trustSnippet(realpathSync.native(join(dir, 'project')))));
  assert.ok(r.stdout.includes(`node docs/kits/mcp-scoped-pilot/pilot.mjs inject --pilot "${dir}"`)); assert.ok(r.stdout.includes(`node docs/kits/mcp-scoped-pilot/pilot.mjs verify --pilot "${dir}"`));
  assert.equal(kit('teardown', '--pilot', dir).status, 0);
});
assert.equal(globalHash(), sha256(Buffer.from(GLOBAL_TEXT)), 'the temp global config is left as the tests found it');
done();
