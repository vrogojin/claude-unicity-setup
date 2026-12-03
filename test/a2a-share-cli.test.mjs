// a2a-share-cli.test.mjs — end to end through the real CLI (lib/a2a-share.mjs): upload -> extract -> fetch -> verify for every backend and policy
// against loopback fakes, plus refusals and secret hygiene (no key or token on stderr, none in extract/fetch/backends output).
// Hermetic.   Run: node test/a2a-share-cli.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync, readFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { fakeKubo, fakeDrive, fakeStore, runner } from './lib/share-fakes.mjs';

const { t, done, tmp } = runner('a2a-share-cli');
const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'a2a-share.mjs');
const sha = (b) => createHash('sha256').update(b).digest('hex');

const kubo = await fakeKubo(); const drive = await fakeDrive(); const store = await fakeStore({ getBearer: 'GET-TOKEN' }); const open = await fakeStore();
const root = tmp('cli-');
const shareDir = join(root, 'shared'); const bytes = randomBytes(2_500_000); const src = join(root, 'payload.bin'); writeFileSync(src, bytes);
function project(name, share) { const p = join(root, name); mkdirSync(join(p, '.claude', 'agent'), { recursive: true }); writeFileSync(join(p, '.claude', 'agent', 'config.json'), JSON.stringify({ share })); return p; }
const base = { allow_hosts: ['127.0.0.1'], kubo: { api: kubo.url, gateway: kubo.url }, gdrive: { api_base: drive.url, download_base: drive.url }, local: { dir: shareDir } };
const P1 = project('p-open', { ...base, http: { put_url_template: `${open.url}/put/{id}.bin?sig=SIG123`, get_url_template: `${open.url}/get/{id}.bin?sig=SIG123` } });
const P2 = project('p-auth', { ...base, http: { put_url_template: `${store.url}/put/{id}.bin?sig=SIG123`, get_url_template: `${store.url}/get/{id}.bin?sig=SIG123`, get_auth: { type: 'bearer' } } });
const ENV = { GDRIVE_ACCESS_TOKEN: drive.token, SHARE_HTTP_GET_TOKEN: 'GET-TOKEN', DRIVE_USER: drive.userToken };

// Async on purpose: the fakes live in THIS process, so a blocking spawn would starve them.
const run = (args, { env = {}, input } = {}) => new Promise((resolve) => {
  const c = spawn(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH, HOME: root, ...env } }); let out = ''; let err = '';
  c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; }); c.on('close', (code) => resolve({ code, out, err }));
  c.stdin.on('error', () => {}); c.stdin.end(input);
});
const secretsIn = (manifest) => manifest.files.flatMap((f) => [f.enc && f.enc.key, f.auth && f.auth.token].filter(Boolean));

const MATRIX = [
  ['kubo', 'public', P1, []], ['kubo', 'encrypted', P1, []],
  ['gdrive', 'public', P1, []], ['gdrive', 'encrypted', P1, []], ['gdrive', 'credentialed', P1, ['--share-with', 'peer@example.com'], { fetchEnv: ['--token-env', 'DRIVE_USER'] }],
  ['http', 'public', P1, []], ['http', 'encrypted', P1, []], ['http', 'credentialed', P2, []],
  ['http', 'credentialed', P1, ['--put-url-env', 'PUT_U', '--get-url-env', 'GET_U'], { presigned: true }],
  ['local', 'public', P1, []], ['local', 'encrypted', P1, []],
];
for (const [backend, policy, proj, extra, o = {}] of MATRIX) {
  await t(`e2e ${backend} / ${policy}${o.presigned ? ' (presigned passthrough)' : ''}${proj === P2 ? ' (configured get_auth)' : ''}`, async () => {
    const env = { ...ENV, ...(o.presigned ? { PUT_U: `${open.url}/put/pre.bin?sig=SIG123`, GET_U: `${open.url}/get/pre.bin?sig=SIG123` } : {}) };
    const up = (await run(['upload', src, '--backend', backend, '--policy', policy, '--project', proj, '--note', 'e2e', '--ttl', '1h', ...extra], { env }));
    assert.equal(up.code, 0, up.err); const msg = join(root, `msg-${backend}-${policy}-${proj === P2 ? 2 : 1}.md`); writeFileSync(msg, `Here you go:\n\n${up.out}\nThanks.`);
    const manifest = JSON.parse(/```a2a-attachments\n([\s\S]*?)\n```/.exec(up.out)[1]); const f = manifest.files[0]; const secrets = secretsIn(manifest);
    assert.equal(f.policy, policy); assert.equal(f.sha256, sha(bytes)); assert.equal(f.size, bytes.length); assert.equal(Boolean(f.enc), policy === 'encrypted'); assert.equal(Boolean(f.auth), policy === 'credentialed');
    assert.ok(up.out.includes(`[payload.bin](`)); for (const s of secrets) assert.ok(!up.err.includes(s), 'secrets are not on stderr');
    if (policy === 'encrypted') assert.ok(secrets.length === 1);
    const ex = (await run(['extract', '--file', msg])); assert.equal(ex.code, 0, ex.err); const exj = JSON.parse(ex.out); assert.ok(exj.manifests[0].ok); assert.equal(exj.manifests[0].files[0].sha256, sha(bytes));
    for (const s of secrets) assert.ok(!ex.out.includes(s), 'extract redacts keys and tokens'); assert.ok(!ex.out.includes('SIG123'), 'extract redacts URL queries');
    const out = join(root, `q-${backend}-${policy}-${proj === P2 ? 2 : 1}`);
    const fe = (await run(['fetch', '--manifest-file', msg, '--index', '0', '--out', out, '--project', proj, ...(o.fetchEnv || [])], { env })); assert.equal(fe.code, 0, fe.err); const res = JSON.parse(fe.out);
    assert.ok(readFileSync(res.path).equals(bytes)); assert.equal(res.verified, true); assert.equal(statSync(res.path).mode & 0o777, 0o600); assert.deepEqual(readdirSync(out), ['payload.bin']);
    for (const s of secrets) assert.ok(!fe.out.includes(s) && !fe.err.includes(s), 'fetch prints no secret');
    const v = (await run(['verify', res.path, '--sha256', sha(bytes), '--size', String(bytes.length)])); assert.equal(v.code, 0); assert.equal(JSON.parse(v.out).ok, true);
  });
}
await t('stdin extract, schema, backends (no secrets), verify mismatch exit code', async () => {
  const up = (await run(['upload', src, '--backend', 'http', '--policy', 'credentialed', '--project', P2, '--json'], { env: ENV })); assert.equal(up.code, 0, up.err); const j = JSON.parse(up.out); assert.ok(j.markdown.includes('a2a-attachments'));
  const ex = (await run(['extract'], { input: j.markdown })); assert.equal(JSON.parse(ex.out).manifests[0].files[0].auth.has_token, true); assert.ok(!ex.out.includes('GET-TOKEN'));
  const sc = (await run(['schema'])); assert.equal(JSON.parse(sc.out).title, 'a2a-attachments/1');
  const bk = (await run(['backends', '--project', P1], { env: ENV })); assert.equal(bk.code, 0); const bj = JSON.parse(bk.out); assert.deepEqual(bj.backends.map((b) => b.name), ['kubo', 'gdrive', 'http', 'local']); assert.ok(bj.backends.find((b) => b.name === 'kubo').ok); assert.ok(bj.backends.find((b) => b.name === 'local').ok);
  for (const s of [drive.token, 'GET-TOKEN', 'SIG123']) assert.ok(!bk.out.includes(s) && !bk.err.includes(s));
  const bad = (await run(['verify', src, '--sha256', 'f'.repeat(64)])); assert.equal(bad.code, 2); assert.equal(JSON.parse(bad.out).ok, false); assert.equal((await run(['verify', src, '--sha256', sha(bytes), '--size', '5'])).code, 2);
});
await t('refusals exit 2 with a clear message: bad usage, unsupported policy, tampered manifest, bad max-bytes, missing file', async () => {
  assert.equal((await run([])).code, 2); assert.equal((await run(['nonsense'])).code, 2); assert.equal((await run(['upload'])).code, 2); assert.equal((await run(['upload', src, '--backend', 'kubo'])).code, 2);
  const cred = (await run(['upload', src, '--backend', 'kubo', '--policy', 'credentialed', '--project', P1])); assert.equal(cred.code, 2); assert.match(cred.err, /cannot honour policy credentialed/);
  assert.equal((await run(['upload', src, '--backend', 'ftp', '--policy', 'public', '--project', P1])).code, 2); assert.equal((await run(['upload', src, '--backend', 'kubo', '--policy', 'public', '--ttl', 'soon', '--project', P1])).code, 2);
  assert.equal((await run(['upload', join(root, 'missing'), '--backend', 'local', '--policy', 'public', '--project', P1])).code, 1);
  const up = (await run(['upload', src, '--backend', 'kubo', '--policy', 'encrypted', '--project', P1])); const msg = join(root, 'tampered.md');
  const key = JSON.parse(/```a2a-attachments\n([\s\S]*?)\n```/.exec(up.out)[1]).files[0].enc.key;
  writeFileSync(msg, up.out.replace(/"sha256": "[0-9a-f]{64}"/, `"sha256": "${'0'.repeat(64)}"`));
  const fe = (await run(['fetch', '--manifest-file', msg, '--out', join(root, 'q-tamper'), '--project', P1])); assert.equal(fe.code, 2); assert.match(fe.err, /sha256 does not match/); assert.ok(!fe.err.includes(key) && !fe.out.includes(key)); assert.deepEqual(readdirSync(join(root, 'q-tamper')), []);
  const ok = join(root, 'ok.md'); writeFileSync(ok, up.out);
  assert.equal((await run(['fetch', '--manifest-file', ok, '--index', '7', '--out', join(root, 'q-x'), '--project', P1])).code, 2); assert.equal((await run(['fetch', '--manifest-file', ok, '--out', join(root, 'q-x'), '--max-bytes', '10', '--project', P1])).code, 2);
  assert.equal((await run(['fetch', '--manifest-file', ok, '--project', P1])).code, 2); writeFileSync(join(root, 'none.md'), 'no manifest here, just https://x.example/a'); assert.equal((await run(['fetch', '--manifest-file', join(root, 'none.md'), '--out', join(root, 'q-x')])).code, 2);
});
await t('fetch of a bare URL: refused without --yes, accepted with it and reported unverified; SSRF refusal exits 2 and hides the query', async () => {
  const url = `${kubo.url}/ipfs/${[...kubo.store.keys()][0]}`; const out = join(root, 'q-bare');
  const no = (await run(['fetch', url, '--out', out, '--project', P1])); assert.equal(no.code, 2); assert.match(no.err, /--yes/);
  const yes = (await run(['fetch', url, '--out', out, '--project', P1, '--yes'])); assert.equal(yes.code, 0, yes.err); assert.equal(JSON.parse(yes.out).verified, false);
  const ssrf = (await run(['fetch', 'https://169.254.169.254/latest?token=SECRETQUERY', '--out', out, '--project', P1, '--yes'])); assert.equal(ssrf.code, 2); assert.ok(!ssrf.err.includes('SECRETQUERY'));
  const lan = (await run(['fetch', `${kubo.url}/ipfs/x`, '--out', out, '--project', project('p-none', {}), '--yes'])); assert.equal(lan.code, 2, '127.0.0.1 is not reachable unless allowlisted');
  const allow = (await run(['fetch', url, '--out', join(root, 'q-allow'), '--project', project('p-none2', {}), '--yes', '--allow-private-host', '127.0.0.1'])); assert.equal(allow.code, 0, allow.err);
});
await t('a message made of several upload snippets: extract numbers every attachment (fetch_index) and fetch --index reaches each one', async () => {
  const a = randomBytes(3000); const b = randomBytes(4000); const fa = join(root, 'a.bin'); const fb = join(root, 'b.bin'); writeFileSync(fa, a); writeFileSync(fb, b);
  const ua = await run(['upload', fa, '--backend', 'local', '--policy', 'public', '--project', P1]); const ub = await run(['upload', fb, '--backend', 'local', '--policy', 'encrypted', '--project', P1]);
  assert.equal(ua.code, 0, ua.err); assert.equal(ub.code, 0, ub.err); const msg = join(root, 'multi.md'); writeFileSync(msg, `Two files:\n\n${ua.out}\nand\n\n${ub.out}`);
  const ex = JSON.parse((await run(['extract', '--file', msg])).out); assert.deepEqual(ex.manifests.map((m) => m.files.map((f) => f.fetch_index)), [[0], [1]]);
  for (const [i, want] of [[0, a], [1, b]]) {
    const out = join(root, `q-multi-${i}`); const r = await run(['fetch', '--manifest-file', msg, '--index', String(i), '--out', out, '--project', P1]); assert.equal(r.code, 0, r.err); assert.ok(readFileSync(JSON.parse(r.out).path).equals(want));
  }
  assert.equal((await run(['fetch', '--manifest-file', msg, '--index', '2', '--out', join(root, 'q-multi-x'), '--project', P1])).code, 2);
});
await t('extract: URLs with brackets/parentheses are redacted whole; huge input is read with a bound and reported truncated', async () => {
  const msg = 'see <https://[2606:4700:4700::1111]/object?token=DUMMY_SECRET> and [x](<https://store.example/object?label=)&signature=DUMMY_SECRET>)';
  const ex = await run(['extract'], { input: msg }); assert.equal(ex.code, 0, ex.err); assert.ok(!ex.out.includes('DUMMY_SECRET'), ex.out); assert.equal(JSON.parse(ex.out).links.length, 2);
  const big = await run(['extract'], { input: `[a](https://h.example/a)\n${'x'.repeat(8 * 1024 * 1024)}` }); assert.equal(big.code, 0, big.err); const bj = JSON.parse(big.out);
  assert.ok(bj.warnings.some((w) => w.includes('truncated'))); assert.equal(bj.links.length, 1);
});

await Promise.all([kubo.close(), drive.close(), store.close(), open.close()]);
done();
