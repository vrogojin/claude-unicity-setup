// tools/scrub-check.mjs: the tree is clean (only allowlisted vectors) and the check really detects each category without echoing a value.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { genKey } from './lib/gen-nostr-key.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const TOOL = join(REPO, 'tools/scrub-check.mjs');
const run = (args) => spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8' });
let fails = 0;
const t = (name, fn) => { try { fn(); console.log(`  PASS ${name}`); } catch (e) { fails++; console.log(`  FAIL ${name}\n${e.stack}`); } };

t('the repository passes the scrub (allowlisted vectors only)', () => {
  const r = run(['--root', REPO]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /scrub-check: clean/);
});

t('every category is detected, nothing is echoed, --report never fails', () => {
  const root = mkdtempSync(join(tmpdir(), 'scrub-'));
  try {
    const k = genKey(); const hex = k.pubHex; const name = 'zq' + 'wxv' + Math.floor(Math.random() * 1e6);
    mkdirSync(join(root, 'test'), { recursive: true });
    const tok = 'gh' + 'p_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4';
    writeFileSync(join(root, 'test/planted.txt'), [k.npub, k.nsec, hex, `/home/${name}/x`, tok, `host ${name}-box`, ''].join('\n'));
    const deny = join(root, 'deny.txt'); writeFileSync(deny, `# names\n${name}-box\n`);
    const r = run(['--root', root, '--paths', 'test', '--denylist', deny]);
    assert.equal(r.status, 1);
    for (const c of ['npub', 'nsec', 'hex64', 'path', 'token', 'denylist']) assert.match(r.stdout, new RegExp(`:\\d+  ${c}\\b`), `category ${c}`);
    for (const secret of [k.npub, k.nsec, hex, name, tok]) assert.ok(!r.stdout.includes(secret) && !r.stderr.includes(secret), 'a value leaked into the output');
    assert.equal(run(['--root', root, '--paths', 'test', '--denylist', deny, '--report']).status, 0);
    writeFileSync(join(root, 'allow.json'), JSON.stringify([...['npub', 'nsec', 'hex64', 'path', 'token', 'denylist'].map((category) => ({ file: 'test/planted.txt', category, reason: 'planted' }))]));
    assert.equal(run(['--root', root, '--paths', 'test', '--denylist', deny, '--allowlist', join(root, 'allow.json')]).status, 0, 'allowlist honoured');
    writeFileSync(join(root, 'bad.json'), JSON.stringify([{ file: 'test/planted.txt', category: 'npub' }]));
    assert.equal(run(['--root', root, '--paths', 'test', '--allowlist', join(root, 'bad.json')]).status, 2, 'an allowlist entry without a reason is rejected');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

t('synthetic placeholders are not findings (low-entropy hex, user/x path names)', () => {
  const root = mkdtempSync(join(tmpdir(), 'scrub-'));
  try {
    mkdirSync(join(root, 'test'), { recursive: true });
    writeFileSync(join(root, 'test/ok.txt'), `${'a'.repeat(64)}\n${'0'.repeat(63)}1\n/home/user/project\nC:\\Users\\x\\y\n`);
    assert.equal(run(['--root', root, '--paths', 'test']).status, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

console.log(fails ? `${fails} failed` : 'all passed');
process.exit(fails ? 1 : 0);
