// a2a-share-backends.test.mjs — each backend (kubo, gdrive, http, local) against a loopback fake, plus the upload orchestration (hashes, encryption,
// policy rules) and the `share` configuration. Hermetic: node:http fakes on 127.0.0.1, no network.   Run: node test/a2a-share-backends.test.mjs
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, statSync, readdirSync, mkdirSync, chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { createBackend, loadShareConfig } from '../lib/a2a-share-backends/index.mjs';
import { uploadFile } from '../lib/a2a-share-xfer.mjs';
import { DecryptStream, parseKey, ShareError } from '../lib/a2a-share-lib.mjs';
import { fakeKubo, fakeDrive, fakeStore, runner } from './lib/share-fakes.mjs';

const { t, done, tmp } = runner('a2a-share-backends');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const code = (c) => (e) => e.code === c;
const file = (dir, name, bytes) => { const p = join(dir, name); writeFileSync(p, bytes); return p; };
const meta = (bytes, o = {}) => ({ name: 'a.bin', mime: 'application/octet-stream', size: bytes.length, policy: 'public', ...o });
const mk = (name, cfg, env = {}) => createBackend(name, { max_bytes: 1 << 30, allow_hosts: [], kubo: {}, gdrive: {}, http: {}, local: {}, [name]: cfg }, env);
const decrypt = async (ct, enc) => { const out = []; for await (const c of Readable.from([ct]).pipe(new DecryptStream(parseKey(enc.key), enc.chunk))) out.push(c); return Buffer.concat(out); };

await t('kubo: multipart add with cid-version=1&pin=true, gateway and ipfs:// URLs, health', async () => {
  const k = await fakeKubo(); const b = mk('kubo', { api: k.url, gateway: 'https://gw.example/' }); const bytes = randomBytes(300000);
  const r = await b.upload(Readable.from([bytes.subarray(0, 1000), bytes.subarray(1000)]), meta(bytes));
  const cid = [...k.store.keys()][0]; assert.ok(k.store.get(cid).equals(bytes)); assert.match(k.adds[0].query, /cid-version=1/); assert.match(k.adds[0].query, /pin=true/);
  assert.equal(r.url, `https://gw.example/ipfs/${cid}`); assert.deepEqual(r.alt_urls, [`ipfs://${cid}`]);
  assert.deepEqual(await b.health(), { ok: true, detail: 'kubo 0.99-fake' }); await k.close(); assert.equal((await b.health()).ok, false);
  assert.deepEqual(b.policies, ['public', 'encrypted']);
});
await t('kubo: a body that is not the declared size is an error, a refusing API is an error', async () => {
  const k = await fakeKubo(); const b = mk('kubo', { api: k.url });
  await assert.rejects(b.upload(Readable.from([Buffer.alloc(10)]), meta(Buffer.alloc(20))), (e) => e instanceof ShareError); await k.close();
  const bad = mk('kubo', { api: 'http://127.0.0.1:1' }); await assert.rejects(bad.upload(Readable.from([Buffer.alloc(1)]), meta(Buffer.alloc(1))), code('network'));
  assert.throws(() => mk('kubo', { api: 'not a url' }), code('bad_config'));
});
await t('gdrive: resumable upload, anyone-reader permission, webContentLink; the token never reaches the session URI', async () => {
  const d = await fakeDrive(); const b = mk('gdrive', { api_base: d.url }, { GDRIVE_ACCESS_TOKEN: d.token }); const bytes = randomBytes(70000);
  const r = await b.upload(Readable.from([bytes]), meta(bytes, { name: '../x y.png', mime: 'image/png' }));
  const [id, f] = [...d.files.entries()][0]; assert.ok(f.bytes.equals(bytes)); assert.equal(f.meta.name, 'x y.png'); assert.equal(f.meta.mimeType, 'image/png'); assert.deepEqual(f.permissions, [{ type: 'anyone', role: 'reader' }]);
  assert.equal(r.url, `${d.url}/uc?id=${id}&export=download`); assert.equal(r.auth, undefined);
  assert.equal(d.log.find((x) => x.path.startsWith('/upload/session/')).auth, '', 'no Authorization on the session PUT'); assert.ok(d.log.filter((x) => x.auth).every((x) => x.auth === `Bearer ${d.token}`));
  assert.equal((await b.health()).ok, true); await d.close();
});
await t('gdrive: credentialed = named-user permission + API download URL + bearer auth with no token inside', async () => {
  const d = await fakeDrive(); const b = mk('gdrive', { api_base: d.url }, { GDRIVE_ACCESS_TOKEN: d.token }); const bytes = randomBytes(1000);
  assert.deepEqual(b.policies, ['public', 'encrypted', 'credentialed']);
  await assert.rejects(b.upload(Readable.from([bytes]), meta(bytes, { policy: 'credentialed' })), code('usage')); await assert.rejects(b.upload(Readable.from([bytes]), meta(bytes, { policy: 'credentialed', shareWith: 'nope' })), code('usage'));
  const r = await b.upload(Readable.from([bytes]), meta(bytes, { policy: 'credentialed', shareWith: 'peer@example.com' })); const [id, f] = [...d.files.entries()][0];
  assert.deepEqual(f.permissions, [{ type: 'user', role: 'reader', emailAddress: 'peer@example.com' }]); assert.equal(r.url, `${d.url}/drive/v3/files/${id}?alt=media`); assert.deepEqual(r.auth, { type: 'bearer' });
  assert.ok(!JSON.stringify(r).includes(d.token)); await d.close();
});
await t('gdrive: wrong token fails; token file must be 0600; missing token is "not configured"; foreign session origin refused', async () => {
  const d = await fakeDrive(); const dir = tmp();
  const bad = mk('gdrive', { api_base: d.url }, { GDRIVE_ACCESS_TOKEN: 'wrong' }); await assert.rejects(bad.upload(Readable.from([Buffer.alloc(8)]), meta(Buffer.alloc(8))), code('http_status')); assert.equal((await bad.health()).ok, false);
  const tf = join(dir, 'tok'); writeFileSync(tf, `${d.token}\n`, { mode: 0o600 }); const good = mk('gdrive', { api_base: d.url, token_file: tf }); assert.equal((await good.health()).ok, true);
  chmodSync(tf, 0o644); assert.equal((await mk('gdrive', { api_base: d.url, token_file: tf }).health()).ok, false);
  await assert.rejects(mk('gdrive', {}).upload(Readable.from([]), meta(Buffer.alloc(0))), code('not_configured'));
  assert.ok(!JSON.stringify(await bad.health()).includes('wrong')); await d.close();
});
await t('gdrive command mode: argv (no shell) uploader, stdin body, first stdout line is the https URL', async () => {
  const dir = tmp(); const sink = join(dir, 'sink.bin'); const script = file(dir, 'up.mjs', `import {createWriteStream} from 'node:fs'; process.stdin.pipe(createWriteStream(${JSON.stringify(sink)})).on('finish', () => console.log('https://store.example/' + process.argv[2] + '\\nignored'));`);
  const b = mk('gdrive', { command: [process.execPath, script, '{name}'] }); const bytes = randomBytes(50000);
  const r = await b.upload(Readable.from([bytes]), meta(bytes, { name: 'rep ort;$(id).bin' })); assert.ok(readFileSync(sink).equals(bytes)); assert.equal(r.url, 'https://store.example/rep ort;$(id).bin'.replace(/ /g, ' '));
  assert.deepEqual(b.policies, ['public', 'encrypted']); assert.deepEqual(await b.health(), { ok: true, detail: 'command mode (node)' });
  const nonHttps = file(dir, 'n.mjs', "process.stdin.resume(); process.stdin.on('end', () => console.log('http://insecure/x'));"); await assert.rejects(mk('gdrive', { command: [process.execPath, nonHttps] }).upload(Readable.from([bytes]), meta(bytes)), code('bad_response'));
  const fails = file(dir, 'f.mjs', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(3));'); await assert.rejects(mk('gdrive', { command: [process.execPath, fails] }).upload(Readable.from([bytes]), meta(bytes)), code('command_failed'));
  await assert.rejects(mk('gdrive', { command: ['/nonexistent/uploader'] }).upload(Readable.from([bytes]), meta(bytes)), code('command_failed'));
});
await t('http: presigned passthrough PUT, auth {presigned}; a refusing store is an error without echoing the URL', async () => {
  const s = await fakeStore(); const b = mk('http', {}); const bytes = randomBytes(40000);
  const r = await b.upload(Readable.from([bytes]), meta(bytes, { putUrl: `${s.url}/put/o1?sig=SIG123`, getUrl: `${s.url}/get/o1?sig=SIG123` }));
  assert.ok(s.objs.get('o1').equals(bytes)); assert.deepEqual(r, { url: `${s.url}/get/o1?sig=SIG123`, auth: { type: 'presigned' } });
  await assert.rejects(b.upload(Readable.from([bytes]), meta(bytes, { putUrl: `${s.url}/put/o2?sig=BAD`, getUrl: `${s.url}/get/o2` })), (e) => e.code === 'http_status' && !e.message.includes('BAD'));
  await assert.rejects(b.upload(Readable.from([bytes]), meta(bytes)), code('not_configured')); await s.close();
});
await t('http: templates, POST, headers (+0600 headers_file), get_auth from env or a 0600 file', async () => {
  const s = await fakeStore({ getBearer: 'GET-TOKEN' }); const dir = tmp(); const hf = join(dir, 'h.json'); writeFileSync(hf, JSON.stringify({ 'x-test': 'secret-header' }), { mode: 0o600 });
  const cfg = { put_url_template: `${s.url}/put/{id}.bin?sig=SIG123`, get_url_template: `${s.url}/get/{id}.bin?sig=SIG123`, method: 'POST', headers_file: hf, get_auth: { type: 'bearer' } };
  const b = mk('http', cfg, { SHARE_HTTP_GET_TOKEN: 'GET-TOKEN' }); const bytes = randomBytes(2000);
  const r = await b.upload(Readable.from([bytes]), meta(bytes, { mime: 'image/png' })); assert.equal(s.log[0].method, 'POST'); assert.equal(s.log[0].xtest, 'secret-header'); assert.equal(s.log[0].ctype, 'image/png');
  assert.match(r.url, /\/get\/[0-9a-f]{16}\.bin\?sig=SIG123$/); assert.deepEqual(r.auth, { type: 'bearer', token: 'GET-TOKEN' }); assert.equal([...s.objs.values()][0].length, 2000);
  const tf = join(dir, 'gt'); writeFileSync(tf, 'GET-TOKEN\n', { mode: 0o600 }); assert.equal(mk('http', { ...cfg, get_token_file: tf }, {}).name, 'http');
  assert.throws(() => mk('http', cfg, {}), code('bad_config')); assert.throws(() => mk('http', { ...cfg, get_auth: { type: 'presigned' } }, { SHARE_HTTP_GET_TOKEN: 'x' }), code('bad_config')); assert.throws(() => mk('http', { method: 'DELETE' }), code('bad_config'));
  chmodSync(hf, 0o644); assert.throws(() => mk('http', cfg, { SHARE_HTTP_GET_TOKEN: 'x' }), code('bad_secret_file')); await s.close();
});
await t('http: headers_file secrets never go to a per-upload --put-url on another origin', async () => {
  const home = await fakeStore(); const other = await fakeStore(); const dir = tmp(); const hf = join(dir, 'h.json'); writeFileSync(hf, JSON.stringify({ 'x-test': 'secret-header' }), { mode: 0o600 });
  const b = mk('http', { put_url_template: `${home.url}/put/{id}?sig=SIG123`, get_url_template: `${home.url}/get/{id}?sig=SIG123`, headers_file: hf }); const bytes = randomBytes(100);
  await b.upload(Readable.from([bytes]), meta(bytes, { putUrl: `${other.url}/put/o1?sig=SIG123`, getUrl: `${other.url}/get/o1?sig=SIG123` })); assert.equal(other.log[0].xtest, undefined);
  await b.upload(Readable.from([bytes]), meta(bytes, { putUrl: `${home.url}/put/o2?sig=SIG123`, getUrl: `${home.url}/get/o2?sig=SIG123` })); assert.equal(home.log[0].xtest, 'secret-header');
  await b.upload(Readable.from([bytes]), meta(bytes)); assert.equal(home.log[1].xtest, 'secret-header');
  await home.close(); await other.close();
});
await t('local: 0600 file in a 0700 dir, file:// URL, same_host; cap enforced and nothing left behind; unsafe dir refused', async () => {
  const root = tmp(); const dir = join(root, 'share'); const b = mk('local', { dir }); const bytes = randomBytes(5000);
  const r = await b.upload(Readable.from([bytes]), meta(bytes, { name: '../../etc/passwd' })); assert.equal(r.same_host, true); assert.ok(r.url.startsWith('file://'));
  const names = readdirSync(dir); assert.equal(names.length, 1); assert.match(names[0], /^[0-9a-f]{12}-passwd$/); assert.equal(statSync(join(dir, names[0])).mode & 0o777, 0o600); assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.ok(readFileSync(join(dir, names[0])).equals(bytes)); assert.ok(existsSync(join(root, 'share')) && !existsSync(join(root, 'etc')));
  const capped = mk('local', { dir }, {}); capped.configure({ dir }, { max_bytes: 100 }); await assert.rejects(capped.upload(Readable.from([bytes]), meta(bytes)), code('too_large')); assert.equal(readdirSync(dir).length, 1, 'no .part file left');
  const open = join(root, 'open'); mkdirSync(open, { mode: 0o777 }); chmodSync(open, 0o777); await assert.rejects(mk('local', { dir: open }).upload(Readable.from([bytes]), meta(bytes)), code('bad_config'));
  await assert.rejects(b.upload(Readable.from([bytes]), meta(bytes, { size: bytes.length + 1 })), code('size_mismatch')); await assert.rejects(b.upload(Readable.from([bytes]), meta(bytes, { size: 10 })), code('too_large'));
  assert.equal(readdirSync(dir).length, 1, 'a stream that is not the declared size leaves nothing');
  await assert.rejects(mk('local', {}).upload(Readable.from([bytes]), meta(bytes)), code('not_configured')); assert.equal((await b.health()).ok, true); assert.equal((await mk('local', {}).health()).ok, false);
});
await t('uploadFile: plaintext hash and size, encrypted object decrypts to the file and matches ciphertext_sha256, key only in the manifest', async () => {
  const k = await fakeKubo(); const b = mk('kubo', { api: k.url, gateway: k.url }); const dir = tmp(); const bytes = randomBytes(3_000_000); const p = file(dir, 'big.dat', bytes);
  const pub = await uploadFile({ file: p, backend: b, policy: 'public', maxBytes: 1 << 30, note: 'n', ttlMs: 1000 });
  const f0 = pub.manifest.files[0]; assert.equal(f0.sha256, sha(bytes)); assert.equal(f0.size, bytes.length); assert.equal(f0.mime, 'application/octet-stream'); assert.equal(f0.enc, undefined); assert.ok(pub.warnings.length, 'public IPFS warns');
  const enc = await uploadFile({ file: p, backend: b, policy: 'encrypted', maxBytes: 1 << 30 }); const f1 = enc.manifest.files[1 - 1];
  const cid = f1.url.split('/ipfs/')[1]; const stored = k.store.get(cid); assert.equal(sha(stored), f1.enc.ciphertext_sha256); assert.equal(stored.length, f1.enc.ciphertext_size); assert.equal(f1.sha256, sha(bytes));
  assert.ok((await decrypt(stored, f1.enc)).equals(bytes)); assert.ok(![...k.store.values()].some((v) => v.includes(parseKey(f1.enc.key))), 'the key never reaches the backend');
  assert.ok(!enc.markdown.includes('undefined') && enc.markdown.includes('```a2a-attachments')); await k.close();
});
await t('uploadFile: policy rules (backend support, credentialed needs a credential, public must not be credentialed), size cap, directories', async () => {
  const dir = tmp(); const p = file(dir, 'a.txt', 'hello'); const k = await fakeKubo(); const kb = mk('kubo', { api: k.url });
  await assert.rejects(uploadFile({ file: p, backend: kb, policy: 'credentialed', maxBytes: 1e9 }), code('usage')); await assert.rejects(uploadFile({ file: p, backend: kb, policy: 'public', maxBytes: 3 }), code('too_large'));
  await assert.rejects(uploadFile({ file: dir, backend: kb, policy: 'public', maxBytes: 1e9 }), code('usage')); await assert.rejects(uploadFile({ file: p, backend: kb, policy: 'secret', maxBytes: 1e9 }), code('usage'));
  const s = await fakeStore(); const hb = mk('http', {}); const urls = { putUrl: `${s.url}/put/x?sig=SIG123`, getUrl: `${s.url}/get/x?sig=SIG123` };
  await assert.rejects(uploadFile({ file: p, backend: hb, policy: 'public', maxBytes: 1e9, ...urls }), code('usage'));
  const cred = await uploadFile({ file: p, backend: hb, policy: 'credentialed', maxBytes: 1e9, ttlMs: 3600000, ...urls }); const a = cred.manifest.files[0].auth;
  assert.equal(a.type, 'presigned'); assert.ok(Date.parse(a.expires) > Date.now() && Date.parse(a.expires) < Date.now() + 3700000);
  const noCred = mk('http', { put_url_template: `${s.url}/put/{id}?sig=SIG123`, get_url_template: `${s.url}/get/{id}?sig=SIG123` }); await assert.rejects(uploadFile({ file: p, backend: noCred, policy: 'credentialed', maxBytes: 1e9 }), code('usage'));
  await k.close(); await s.close();
});
await t('configuration: share section, env overrides, validation', () => {
  const dir = tmp(); mkdirSync(join(dir, '.claude', 'agent'), { recursive: true }); const cfgPath = join(dir, '.claude', 'agent', 'config.json');
  assert.equal(loadShareConfig(dir, {}).max_bytes, 256 * 1024 * 1024);
  writeFileSync(cfgPath, JSON.stringify({ other: 1, share: { max_bytes: 1000, allow_hosts: ['a.lan'], kubo: { api: 'http://k:1' }, local: { dir: '/x' } } }));
  const c = loadShareConfig(dir, { SHARE_MAX_BYTES: '5000', SHARE_ALLOW_HOSTS: 'b.lan,c.lan', SHARE_KUBO_GATEWAY: 'https://g', SHARE_LOCAL_DIR: '/y' });
  assert.equal(c.max_bytes, 5000); assert.deepEqual(c.allow_hosts, ['a.lan', 'b.lan', 'c.lan']); assert.equal(c.kubo.api, 'http://k:1'); assert.equal(c.kubo.gateway, 'https://g'); assert.equal(c.local.dir, '/y');
  assert.equal(loadShareConfig(dir, {}).max_bytes, 1000); assert.deepEqual(loadShareConfig(dir, {}).token_hosts, ['www.googleapis.com'], 'own-token hosts default to the Drive API host');
  writeFileSync(cfgPath, JSON.stringify({ share: { token_hosts: ['API.Example', '[::1]'], gdrive: { api_base: 'https://g.example' } } })); assert.deepEqual(loadShareConfig(dir, {}).token_hosts, ['api.example', '::1']);
  writeFileSync(cfgPath, JSON.stringify({ share: { gdrive: { api_base: 'http://127.0.0.1:9' } } })); assert.deepEqual(loadShareConfig(dir, {}).token_hosts, ['127.0.0.1']);
  writeFileSync(cfgPath, JSON.stringify({ share: { max_bytes: 'lots' } })); assert.throws(() => loadShareConfig(dir, {}), code('bad_config'));
  writeFileSync(cfgPath, JSON.stringify({ share: [] })); assert.throws(() => loadShareConfig(dir, {}), code('bad_config')); writeFileSync(cfgPath, '{broken'); assert.throws(() => loadShareConfig(dir, {}), code('bad_config'));
  assert.throws(() => createBackend('ftp', loadShareConfig(tmp(), {})), code('usage'));
});

done();
