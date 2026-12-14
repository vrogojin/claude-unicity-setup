// tools/scrub-check.mjs: the tree is clean (only allowlisted vectors), the vector files are reproducible from their generators,
// and the check really detects every shape without echoing a value.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { genKey } from './lib/gen-nostr-key.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const TOOL = join(REPO, 'tools/scrub-check.mjs');
const run = (args) => spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8' });
let fails = 0;
const t = (name, fn) => { try { fn(); console.log(`  PASS ${name}`); } catch (e) { fails++; console.log(`  FAIL ${name}\n${e.stack}`); } };
const skip = (name, why) => console.log(`  SKIP ${name} (${why})`);
const tree = (files) => {
  const root = mkdtempSync(join(tmpdir(), 'scrub-')); mkdirSync(join(root, 'test'), { recursive: true });
  for (const [f, c] of Object.entries(files)) writeFileSync(join(root, f), c);
  return root;
};
const sha = (x) => createHash('sha256').update(x).digest('hex');
const scanRoot = (root, extra = []) => run(['--root', root, '--paths', 'test', '--allowlist', join(root, 'none.json'), ...extra]);
const rules = (r) => new Set([...r.stdout.matchAll(/:\d+: ([\w:-]+)/g)].map((m) => m[1]));

t('the repository passes the scrub (allowlisted vectors only)', () => {
  const r = run(['--root', REPO]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /scrub-check: clean/);
});

// The two vector files are exempt from the hex rules only while they hash to the pinned value; here the pin is backed by a
// deterministic regeneration, so the exemption never hides material the generators did not produce.
t('the committed vector files equal what their generators produce', () => {
  const fx = join(REPO, 'test/fixtures');
  const work = mkdtempSync(join(REPO, 'test/.regen-'));
  try {
    copyFileSync(join(fx, 'gen-a2a-thread-crypto-vectors.mjs'), join(work, 'gen-a2a-thread-crypto-vectors.mjs'));
    const r = spawnSync(process.execPath, [join(work, 'gen-a2a-thread-crypto-vectors.mjs')], { encoding: 'utf8' });
    if (r.status !== 0 && /Cannot find (package|module)/.test(r.stderr)) { skip('crypto vectors regen', '@noble/curves not installed'); }
    else { assert.equal(r.status, 0, r.stderr); assert.equal(readFileSync(join(work, 'a2a-thread-crypto-vectors.json'), 'utf8'), readFileSync(join(fx, 'a2a-thread-crypto-vectors.json'), 'utf8')); }
    copyFileSync(join(fx, 'gen-a2a-thread-vectors.py'), join(work, 'gen-a2a-thread-vectors.py'));
    const p = spawnSync('python3', [join(work, 'gen-a2a-thread-vectors.py')], { encoding: 'utf8' });
    if (p.error) skip('protocol vectors regen', 'python3 unavailable');
    else { assert.equal(p.status, 0, p.stderr); assert.equal(readFileSync(join(work, 'a2a-thread-vectors.json'), 'utf8'), readFileSync(join(fx, 'a2a-thread-vectors.json'), 'utf8')); }
  } finally { rmSync(work, { recursive: true, force: true }); }
});

t('every secret shape is detected (case, 0x, 02/03, 128-hex, glued, tokens, PEM/PGP) and no value is echoed', () => {
  const k = genKey(); const h = k.pubHex; const sig = randomBytes(64).toString('hex');
  const planted = {
    npub: k.npub, NPUB: k.npub.toUpperCase(), nsec: k.nsec, NSEC: k.nsec.toUpperCase(),
    hexU: h.toUpperCase(), x0: '0x' + h, c02: '02' + h, c03: '03' + h.toUpperCase(), hex128: sig, glued: 'id_' + h, key: 'key_' + h,
    gh: 'gh' + 'o_' + randomBytes(15).toString('hex'), ant: 'sk-' + 'ant-' + randomBytes(14).toString('hex'), proj: 'sk-' + 'proj-' + randomBytes(14).toString('hex'),
    gl: 'glpat-' + randomBytes(12).toString('hex'), aiza: 'AI' + 'za' + randomBytes(20).toString('hex'),
    pem: '-----BEGIN OPENSSH ' + 'PRIVATE KEY-----', pgp: '-----BEGIN PGP ' + 'PRIVATE KEY BLOCK-----',
    path: '/ho' + 'me/zq' + randomBytes(3).toString('hex') + '/x', win: 'C:\\Us' + 'ers\\zq' + randomBytes(3).toString('hex') + '\\x',
  };
  const root = tree({ 'test/planted.txt': Object.values(planted).map((v, i) => `L${i} ${v} end`).join('\n') + '\n' });
  try {
    const r = scanRoot(root);
    assert.equal(r.status, 1);
    const got = r.stdout.split('\n').filter((l) => /planted\.txt:\d+:/.test(l)).map((l) => Number(l.match(/:(\d+):/)[1]));
    assert.equal(new Set(got).size, Object.keys(planted).length, `every planted line is flagged (got ${[...new Set(got)].length}/${Object.keys(planted).length})`);
    for (const v of Object.values(planted)) assert.ok(!r.stdout.includes(v) && !r.stderr.includes(v), 'a value leaked into the output');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

t('file NAMES are scanned and shown by index; NUL/UTF-16 content is scanned; symlinks are listed, not followed', () => {
  const k = genKey(); const name = 'zq' + randomBytes(3).toString('hex') + 'box';
  const root = tree({ [`test/${k.pubHex}.txt`]: 'x\n', 'test/wide.bin': Buffer.from(`\0${k.npub}\0`, 'utf16le'), 'test/clean.txt': 'ok\n' });
  const outside = mkdtempSync(join(tmpdir(), 'scrub-out-')); writeFileSync(join(outside, 'o.txt'), k.nsec);
  symlinkSync(join(outside, 'o.txt'), join(root, 'test/link.txt'));
  const deny = join(root, 'deny.txt'); writeFileSync(deny, `# names\n${name}\n`); writeFileSync(join(root, `test/${name}.txt`), 'x\n');
  try {
    const r = scanRoot(root, ['--denylist', deny]);
    assert.equal(r.status, 1); const rs = rules(r);
    assert.ok(rs.has('name:hex64') && rs.has('name:denylist') && rs.has('npub') && rs.has('skipped:symlink'), [...rs].join(','));
    assert.ok(!r.stdout.includes(name) && !r.stdout.includes(k.pubHex) && !r.stdout.includes('link.txt') === false, 'names by index; symlink listed');
    assert.ok(!/test\/o\.txt|nsec/.test(r.stdout.replace(/skipped:symlink/g, '')), 'the symlink target was not read');
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

t('bad inputs exit 2 and never echo a denylist pattern or a value', () => {
  const secret = 'zq' + randomBytes(4).toString('hex');
  const root = tree({ 'test/a.txt': 'ok\n' });
  try {
    writeFileSync(join(root, 'deny.txt'), `${secret}(\n`);
    const d = scanRoot(root, ['--denylist', join(root, 'deny.txt')]);
    assert.equal(d.status, 2); assert.match(d.stderr, /denylist line 1: invalid regex/); assert.ok(!d.stdout.includes(secret) && !d.stderr.includes(secret));
    writeFileSync(join(root, 'bad.json'), '{ not json');
    assert.equal(run(['--root', root, '--paths', 'test', '--allowlist', join(root, 'bad.json')]).status, 2, 'malformed allowlist');
    const entry = { path: 'test/a.txt', rule: 'npub', match: 'npub1' + 'q'.repeat(30), reason: 'x' };
    for (const bad of [{ ...entry, path: 'test/' }, { ...entry, path: 'test/*.txt' }, { ...entry, reason: '' }, { ...entry, match: 'short' }, { path: 'test/a.txt', rule: 'npub', reason: 'r' }, { ...entry, match: undefined, match_sha256: 'zz', reason: 'r' }]) {
      writeFileSync(join(root, 'bad.json'), JSON.stringify({ allow: [bad] }));
      assert.equal(run(['--root', root, '--paths', 'test', '--allowlist', join(root, 'bad.json')]).status, 2, JSON.stringify(Object.keys(bad)));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

t('allowlist is token-, file-, line- and hash-specific (never file-wide)', () => {
  const k1 = genKey(); const k2 = genKey();
  const root = tree({ 'test/a.txt': `${k1.npub}\n${k2.npub}\n${k1.npub}\n`, 'test/b.txt': `${k1.npub}\n`, 'test/v.json': `{"k":"${k1.pubHex}"}\n` });
  const al = (allow) => { writeFileSync(join(root, 'al.json'), JSON.stringify({ allow })); return run(['--root', root, '--paths', 'test', '--allowlist', join(root, 'al.json')]); };
  const flagged = (r) => r.stdout.split('\n').filter((l) => /^test\//.test(l)).sort();
  try {
    let r = al([{ path: 'test/a.txt', rule: 'npub', match_sha256: sha(k1.npub), reason: 'r' }]);
    assert.deepEqual(flagged(r), ['test/a.txt:2: npub', 'test/b.txt:1: npub', 'test/v.json:1: hex64'], 'other token, other file and other rule stay flagged');
    r = al([{ path: 'test/a.txt', rule: 'npub', match_sha256: sha(k1.npub), line: 1, reason: 'r' }]);
    assert.ok(flagged(r).includes('test/a.txt:3: npub') && !flagged(r).includes('test/a.txt:1: npub'), 'line-specific entry');
    const vf = sha(readFileSync(join(root, 'test/v.json')));
    r = al([{ path: 'test/v.json', rule: 'hex64', file_sha256: vf, reason: 'r' }]);
    assert.ok(!flagged(r).includes('test/v.json:1: hex64'), 'file hash pinned');
    writeFileSync(join(root, 'test/v.json'), `{"k":"${k1.pubHex}","extra":"${k2.pubHex}"}\n`);
    r = al([{ path: 'test/v.json', rule: 'hex64', file_sha256: vf, reason: 'r' }]);
    assert.ok(flagged(r).includes('test/v.json:1: hex64'), 'editing a pinned file re-enables the rule');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

t('synthetic placeholders are not findings; --report never fails', () => {
  const root = tree({ 'test/ok.txt': `${'a'.repeat(64)}\n${'0'.repeat(63)}1\n02${'1'.repeat(64)}\n/home/user/project\nC:\\Users\\x\\y\n/c/Users/...\n11111111-1111-4111-8111-111111111111\n` });
  try {
    assert.equal(scanRoot(root).status, 0);
    writeFileSync(join(root, 'test/bad.txt'), genKey().nsec + '\n');
    assert.equal(scanRoot(root).status, 1); assert.equal(scanRoot(root, ['--report']).status, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

t('gen-nostr-key refuses bad input instead of printing a random key', () => {
  const g = join(REPO, 'test/lib/gen-nostr-key.mjs');
  for (const a of [['npub', 'ABC'], ['npub', 'A'.repeat(64)], ['nsec', 'ab'], ['bogus']]) assert.equal(spawnSync(process.execPath, [g, ...a], { encoding: 'utf8' }).status, 2, a.join(' '));
  assert.equal(spawnSync(process.execPath, [g, 'npub', 'b'.repeat(64)], { encoding: 'utf8' }).status, 0);
});

console.log(fails ? `${fails} failed` : 'all passed');
process.exit(fails ? 1 : 0);
