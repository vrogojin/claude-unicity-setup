// a2a-identity-link.test.mjs — the profile's `.claude/hooks` link: POSIX symlink unchanged, Windows directory junction (no elevation / Developer Mode), fail closed
// when the junction cannot be made, and removal of a link never touches the target. Platform and symlink function are injected, so this runs everywhere.
//   node test/a2a-identity-link.test.mjs
import { mkdirSync, writeFileSync, existsSync, rmSync, mkdtempSync, lstatSync, readFileSync, symlinkSync, unlinkSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { linkHooksDir, removeStaging, IdentityStore, IdentityError } from '../lib/a2a-identity.mjs';

const TMP = mkdtempSync(join(tmpdir(), 'a2a-ident-link-'));
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
let failed = 0, passed = 0;
function t(name, a, b) { const fn = b || a; if (b && a.posix && process.platform === 'win32') return; run(name, fn); }
function run(name, fn) { try { fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e).split('\n').slice(0, 4).join('\n        ')}`); } }
const HOOKS = join(TMP, 'hooks'); mkdirSync(HOOKS); writeFileSync(join(HOOKS, 'on-dm.sh'), '#!/bin/bash\n');
const fresh = (n) => { const d = join(TMP, n); mkdirSync(join(d, '.claude'), { recursive: true }); return join(d, '.claude', 'hooks'); };

t('win32 asks for a junction with an absolute target', () => {
  const calls = []; const link = fresh('w1');
  assert.equal(linkHooksDir(HOOKS, link, { platform: 'win32', symlink: (a, b, c) => calls.push([a, b, c]) }), 'junction');
  assert.deepEqual(calls, [[resolve(HOOKS), link, 'junction']]);
});
t('win32: a failing junction fails closed with a clear message (no copy, nothing created)', () => {
  const link = fresh('w2');
  let err; try { linkHooksDir(HOOKS, link, { platform: 'win32', symlink: () => { throw Object.assign(new Error('x'), { code: 'EPERM' }); } }); } catch (e) { err = e; }
  assert.ok(err instanceof IdentityError && err.code === 3);
  assert.match(err.message, /junction/); assert.match(err.message, /EPERM/); assert.match(err.message, /NTFS/);
  assert.equal(existsSync(link), false);
});
t('POSIX: a plain directory symlink, no third argument (unchanged)', () => {
  for (const platform of ['linux', 'darwin']) {
    const calls = []; assert.equal(linkHooksDir(HOOKS, fresh(`p-${platform}`), { platform, symlink: (...a) => calls.push(a) }), 'symlink');
    assert.equal(calls.length, 1); assert.equal(calls[0].length, 2); assert.equal(calls[0][0], HOOKS);
  }
});
t('real link: lstat reports a link (what every validator tests), the target resolves, removing the link keeps the target contents', () => {
  const link = fresh('real');
  linkHooksDir(HOOKS, link, process.platform === 'win32' ? {} : { platform: 'linux' });
  assert.ok(lstatSync(link).isSymbolicLink()); assert.ok(existsSync(join(link, 'on-dm.sh')));
  unlinkSync(link);   // what dropLink does before any recursive removal
  assert.equal(existsSync(link), false); assert.ok(existsSync(join(HOOKS, 'on-dm.sh'))); assert.equal(readFileSync(join(HOOKS, 'on-dm.sh'), 'utf-8'), '#!/bin/bash\n');
});
const mkStage = (n) => { const d = join(TMP, n); mkdirSync(join(d, '.claude'), { recursive: true }); writeFileSync(join(d, '.claude', 'x'), '1'); symlinkSync(HOOKS, join(d, '.claude', 'hooks'), process.platform === 'win32' ? 'junction' : 'dir'); return d; };
const intact = () => assert.equal(readFileSync(join(HOOKS, 'on-dm.sh'), 'utf-8'), '#!/bin/bash\n');
const spy = () => { const c = { rm: 0 }; return { c, io: { rm: () => { c.rm++; } } }; };
t('removeStaging: happy path unlinks the link then removes the tree; hooks target intact', () => {
  const d = mkStage('rs1'); assert.equal(removeStaging(d), true); assert.equal(existsSync(d), false); intact();
});
t('P1: unlink fails EPERM -> NO recursive rm is attempted, staging kept, target intact', () => {
  const d = mkStage('rs2'); const { c, io } = spy();
  assert.equal(removeStaging(d, { ...io, unlink: () => { throw Object.assign(new Error('x'), { code: 'EPERM' }); } }), false);
  assert.equal(c.rm, 0); assert.ok(existsSync(d)); intact();
});
t('P1: unlink "succeeds" but the entry is still there -> kept, no recursive rm (verify via lstat)', () => {
  const d = mkStage('rs3'); const { c, io } = spy();
  assert.equal(removeStaging(d, { ...io, unlink: () => {} }), false); assert.equal(c.rm, 0); intact();
});
t('P1 mutant: an implementation that ignores the unlink error WOULD call rm (the spy detects it)', () => {
  const { c, io } = spy(); io.rm('x'); assert.equal(c.rm, 1);
});
t('P2: an aliased .claude (symlink to another profile) loses only the alias; the other profile hooks link survives', () => {
  const other = join(TMP, 'other'); mkdirSync(join(other, '.claude'), { recursive: true }); symlinkSync(HOOKS, join(other, '.claude', 'hooks'), process.platform === 'win32' ? 'junction' : 'dir');
  const st = join(TMP, 'rs4'); mkdirSync(st); symlinkSync(join(other, '.claude'), join(st, '.claude'), process.platform === 'win32' ? 'junction' : 'dir');
  const { c, io } = spy(); removeStaging(st, io);
  assert.ok(lstatSync(join(other, '.claude', 'hooks')).isSymbolicLink()); assert.equal(existsSync(join(st, '.claude')), false); intact();
});
t('P2: an aliased staging dir (symlink) loses only the alias entry, never its target', () => {
  const real = mkStage('rs5-real'); const alias = join(TMP, 'rs5-alias'); symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const { c, io } = spy(); assert.equal(removeStaging(alias, io), true);
  assert.equal(c.rm, 0); assert.equal(existsSync(alias), false); assert.ok(lstatSync(join(real, '.claude', 'hooks')).isSymbolicLink()); intact();
});
t('removeStaging: absent dir is fine', () => assert.equal(removeStaging(join(TMP, 'nope')), true));

// ---- through the REAL IdentityStore (real key generation, throwaway root): create, fork, the real staging catch and the real cleanStaging ----
const baseEnv = { ...process.env, CLAUDE_PROJECT_DIR: '', A2A_BRIDGE_DIR: join(TMP, 'bridge'), NODE_PATH: join(process.cwd(), 'node_modules') }; delete baseEnv.CLAUDE_CODE_MESSAGING_SOCKET;
const WS = join(TMP, 'ws'); mkdirSync(WS, { recursive: true });
let nref = 0; const O = (extra = {}) => ({ adapter: 'claude-headless', 'native-ref': `link-${++nref}`, workspace: WS, hooks: HOOKS, ...extra });
const LNK = process.platform === 'win32' ? 'junction' : 'dir';
const mkRoot = (n) => { const r = join(TMP, n); mkdirSync(r, { recursive: true }); return r; };
const stagingOf = (r) => readdirSync(r).filter((x) => x.startsWith('.new-'));
const profilesOf = (r) => readdirSync(r).filter((x) => /^[0-9a-f]{8}$/.test(x));
const EPERM = () => { throw Object.assign(new Error('x'), { code: 'EPERM' }); };

t('create: a win32 junction failure => exit 3, no profile and no staging left (through the real create)', () => {
  const r = mkRoot('c1'); const st = new IdentityStore(r, { io: { platform: 'win32', symlink: EPERM } });
  let err; try { st.create(O(), baseEnv); } catch (e) { err = e; }
  assert.ok(err instanceof IdentityError && err.code === 3); assert.match(err.message, /junction/);
  assert.deepEqual(profilesOf(r), []); assert.deepEqual(stagingOf(r), []); intact();
});
t('fork: a win32 junction failure => exit 3, nothing created (through the real fork)', () => {
  const r = mkRoot('c2'); const st = new IdentityStore(r, { io: { platform: 'win32', symlink: EPERM } });
  let err; try { st.fork(O(), baseEnv); } catch (e) { err = e; }
  assert.ok(err instanceof IdentityError && err.code === 3); assert.deepEqual(profilesOf(r), []); assert.deepEqual(stagingOf(r), []);
});
t('create on win32 passes the junction type and an absolute (realpath) target to symlink; the profile gets the link', () => {
  const r = mkRoot('c3'); const calls = []; const st = new IdentityStore(r, { io: { platform: 'win32', symlink: (a, b, c) => { calls.push([a, b, c]); symlinkSync(a, b, 'dir'); } } });
  const alias = join(TMP, 'hooks-alias'); symlinkSync(HOOKS, alias, LNK);   // reached through an alias: the target must be the REALPATH, not the alias
  const o = O({ hooks: relative(process.cwd(), alias) });   // and a RELATIVE input path
  const b = st.create(o, baseEnv).binding;
  assert.equal(calls.length, 1); assert.equal(calls[0][2], 'junction'); assert.equal(calls[0][0], realpathSync(HOOKS)); assert.notEqual(calls[0][0], alias); assert.ok(isAbsolute(calls[0][0]));
  assert.ok(lstatSync(join(b.state_root, '.claude', 'hooks')).isSymbolicLink());
});
t('linkHooksDir resolves a relative target before handing it to symlink (win32)', () => {
  const calls = []; linkHooksDir(relative(process.cwd(), HOOKS), fresh('rel'), { platform: 'win32', symlink: (a, b, c) => calls.push([a, c]) });
  assert.deepEqual(calls[0], [resolve(HOOKS), 'junction']);
});
t('the real staging catch: an injected unlink EPERM => NO recursive rm, staging kept, hooks target intact', () => {
  const r = mkRoot('c4'); const c = { rm: 0 };
  const st = new IdentityStore(r, { io: { unlink: EPERM, rm: () => { c.rm++; } } }); st._seam = (n) => { if (n === 'mint:before-lock') throw new Error('boom'); };
  assert.throws(() => st.create(O(), baseEnv), /boom/);
  assert.equal(c.rm, 0); assert.equal(stagingOf(r).length, 1); intact();
});
t('the real staging catch: unlink of the hooks link happens BEFORE the recursive rm', () => {
  const r = mkRoot('c5'); const log = [];
  const st = new IdentityStore(r, { io: { unlink: (f) => { log.push(['unlink', f]); unlinkSync(f); }, rm: (f, o) => { log.push(['rm', f]); rmSync(f, o); } } }); st._seam = (n) => { if (n === 'mint:before-lock') throw new Error('boom'); };
  assert.throws(() => st.create(O(), baseEnv), /boom/);
  assert.equal(log[0][0], 'unlink'); assert.match(log[0][1], /\.claude[\\/]hooks$/); assert.equal(log[1][0], 'rm'); assert.deepEqual(stagingOf(r), []); intact();
});
const DEADPID = 2147483000;   // far above any pid_max: not alive
t('the real cleanStaging: a symlinked `.new-*` entry loses only the alias; the victim hooks link survives', { posix: true }, () => {
  const r = mkRoot('c6'); const victim = join(TMP, 'victim'); mkdirSync(join(victim, '.claude'), { recursive: true }); symlinkSync(HOOKS, join(victim, '.claude', 'hooks'), LNK);
  symlinkSync(victim, join(r, `.new-${DEADPID}-abcd`), LNK);
  new IdentityStore(r).cleanStaging();
  assert.ok(lstatSync(join(victim, '.claude', 'hooks')).isSymbolicLink()); assert.equal(existsSync(join(r, `.new-${DEADPID}-abcd`)), false); intact();
});
t('the real cleanStaging: unlink EPERM => no recursive rm, the stale staging dir is kept', () => {
  const r = mkRoot('c7'); const d = join(r, `.new-${DEADPID}-beef`); mkdirSync(join(d, '.claude'), { recursive: true }); symlinkSync(HOOKS, join(d, '.claude', 'hooks'), LNK);
  const c = { rm: 0 }; const n = new IdentityStore(r, { io: { unlink: EPERM, rm: () => { c.rm++; } } }).cleanStaging();
  assert.equal(n, 0); assert.equal(c.rm, 0); assert.ok(existsSync(d)); intact();
});
t('the real cleanStaging removes an ordinary stale staging dir (link unlinked first, target intact)', () => {
  const r = mkRoot('c8'); const d = join(r, `.new-${DEADPID}-cafe`); mkdirSync(join(d, '.claude'), { recursive: true }); symlinkSync(HOOKS, join(d, '.claude', 'hooks'), LNK);
  assert.equal(new IdentityStore(r).cleanStaging(), 1); assert.equal(existsSync(d), false); intact();
});
console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
