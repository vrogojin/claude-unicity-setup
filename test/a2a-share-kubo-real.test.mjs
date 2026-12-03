// a2a-share-kubo-real.test.mjs — the kubo backend against a REAL Kubo node, when one answers on the API address (SHARE_KUBO_API, default
// http://127.0.0.1:5001). SKIPS (exit 0, clear message) when none is reachable, which is the case in CI. It adds two tiny random objects
// (unlikely to collide with anything), reads them back through the API, and unpins them again.   Run: node test/a2a-share-kubo-real.test.mjs
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { createBackend } from '../lib/a2a-share-backends/index.mjs';
import { uploadFile } from '../lib/a2a-share-xfer.mjs';
import { DecryptStream, parseKey } from '../lib/a2a-share-lib.mjs';
import { request, readBody } from '../lib/a2a-share-net.mjs';
import { runner } from './lib/share-fakes.mjs';

const { t, done, tmp } = runner('a2a-share-kubo-real');
const api = (process.env.SHARE_KUBO_API || 'http://127.0.0.1:5001').replace(/\/+$/, '');
const share = { max_bytes: 1 << 26, allow_hosts: [], kubo: { api, gateway: 'https://ipfs.example.invalid' }, gdrive: {}, http: {}, local: {} };
const backend = createBackend('kubo', share);
const health = await backend.health();
if (!health.ok) { console.log(`SKIP a2a-share-kubo-real: no Kubo API answers at ${api} (${health.detail}); nothing was tested.`); process.exit(0); }

const post = async (path) => { const r = await request({ url: `${api}${path}`, method: 'POST', timeoutMs: 20000 }); return { status: r.status, body: await readBody(r, 64 << 20) }; };
const cidOf = (url) => url.split('/ipfs/')[1];
const added = [];

await t('public: add to the real node, read back through the API, identical bytes', async () => {
  const dir = tmp(); const bytes = randomBytes(100000); const p = join(dir, 'real.bin'); writeFileSync(p, bytes);
  const r = await uploadFile({ file: p, backend, policy: 'public', maxBytes: 1 << 26 }); const cid = cidOf(r.manifest.files[0].url); added.push(cid);
  assert.equal(r.manifest.files[0].alt_urls[0], `ipfs://${cid}`); const got = await post(`/api/v0/cat?arg=${cid}`); assert.equal(got.status, 200); assert.ok(got.body.equals(bytes));
});
await t('encrypted: the node holds only ciphertext that decrypts with the manifest key', async () => {
  const dir = tmp(); const bytes = randomBytes(70000); const p = join(dir, 'real-enc.bin'); writeFileSync(p, bytes);
  const r = await uploadFile({ file: p, backend, policy: 'encrypted', maxBytes: 1 << 26 }); const f = r.manifest.files[0]; const cid = cidOf(f.url); added.push(cid);
  const got = await post(`/api/v0/cat?arg=${cid}`); assert.equal(createHash('sha256').update(got.body).digest('hex'), f.enc.ciphertext_sha256); assert.ok(!got.body.includes(bytes.subarray(0, 64)));
  const out = []; for await (const c of Readable.from([got.body]).pipe(new DecryptStream(parseKey(f.enc.key), f.enc.chunk))) out.push(c); assert.ok(Buffer.concat(out).equals(bytes));
});
for (const cid of added) await post(`/api/v0/pin/rm?arg=${cid}`).catch(() => null);   // best effort cleanup

done();
