// a2a-identity-link.test.mjs — the profile's `.claude/hooks` link: POSIX symlink unchanged, Windows directory junction (no elevation / Developer Mode), fail closed
// when the junction cannot be made, and removal of a link never touches the target. Platform and symlink function are injected, so this runs everywhere.
//   node test/a2a-identity-link.test.mjs
import { mkdirSync, writeFileSync, existsSync, rmSync, mkdtempSync, lstatSync, readFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { linkHooksDir, IdentityError } from '../lib/a2a-identity.mjs';

const TMP = mkdtempSync(join(tmpdir(), 'a2a-ident-link-'));
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
let failed = 0, passed = 0;
function t(name, fn) { try { fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e).split('\n').slice(0, 4).join('\n        ')}`); } }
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
t('rm of a staging dir after the link is dropped never reaches the hooks directory', () => {
  const link = fresh('stage'); symlinkSync(HOOKS, link, process.platform === 'win32' ? 'junction' : 'dir');
  unlinkSync(link); rmSync(join(TMP, 'stage'), { recursive: true, force: true });
  assert.ok(existsSync(join(HOOKS, 'on-dm.sh')));
});
console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
