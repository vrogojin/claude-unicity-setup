// a2a-share-upload-race.test.mjs — uploadFile must not read the plaintext/ciphertext digests (or destroy the body pipeline) before the
// pipeline has flushed. A fast store answers as soon as it has received the last byte, which can be BEFORE the source stream ends; reading
// the Tap digests then gave sha256 null ("composed manifest is invalid: files[0].sha256") and made the share e2e suites flaky under load.
// Hermetic: a fake backend in this process, no network.   Run: node test/a2a-share-upload-race.test.mjs
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { uploadFile } from '../lib/a2a-share-xfer.mjs';

const dir = mkdtempSync(join(tmpdir(), 'share-race-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const bytes = randomBytes(300000); const file = join(dir, 'payload.bin'); writeFileSync(file, bytes);
const sha = createHash('sha256').update(bytes).digest('hex');
// answers the moment `meta.size` bytes arrived, before the stream's 'end' is observed
const eagerBackend = (policies) => ({
  name: 'eager', policies,
  upload: (stream, meta) => new Promise((resolve, reject) => {
    let got = 0; stream.on('error', reject);
    stream.on('data', (d) => { got += d.length; if (got >= meta.size) resolve({ url: 'http://127.0.0.1:1/x', auth: policies.includes('credentialed') ? { type: 'bearer' } : undefined }); });
  }),
});
// an HTTP client that aborts the request body right after the server answered: the stream is destroyed before the Tap's flush ever runs
const abortingBackend = (policies) => ({
  name: 'aborting', policies,
  upload: (stream, meta) => new Promise((resolve, reject) => {
    let got = 0; stream.on('error', () => {});
    stream.on('data', (d) => { got += d.length; if (got >= meta.size) { stream.destroy(); resolve({ url: 'http://127.0.0.1:1/x' }); } });
    stream.on('close', () => setTimeout(() => reject(new Error('closed before the size was reached')), 50).unref());
  }),
});
let n = 0;
for (const policy of ['public']) {
  for (let i = 0; i < 20; i++) {
    const r = await uploadFile({ file, backend: abortingBackend(['public']), policy, maxBytes: 1 << 30 });
    assert.equal(r.manifest.files[0].sha256, sha, `aborted body #${i}: the digest of all bytes that passed is used`); n++;
  }
}
for (const policy of ['public', 'encrypted']) {
  for (let i = 0; i < 20; i++) {
    const r = await uploadFile({ file, backend: eagerBackend(['public', 'encrypted']), policy, maxBytes: 1 << 30 });
    const f = r.manifest.files[0];
    assert.equal(f.sha256, sha, `${policy} #${i}: plaintext digest must be complete`);
    if (policy === 'encrypted') assert.match(f.enc.ciphertext_sha256, /^[0-9a-f]{64}$/);
    n++;
  }
}
// a backend that answers without reading the body must never get a manifest, for small files (the taps buffer them whole) and encrypted ones
const lazy = { name: 'lazy', policies: ['public', 'encrypted'], upload: async () => ({ url: 'http://127.0.0.1:1/x' }) };
const small = join(dir, 'small.bin'); writeFileSync(small, randomBytes(40 * 1024));
const tiny = join(dir, 'tiny.bin'); writeFileSync(tiny, randomBytes(100));
for (const [f, policy] of [[file, 'public'], [small, 'public'], [tiny, 'public'], [file, 'encrypted'], [small, 'encrypted'], [tiny, 'encrypted']]) {
  await assert.rejects(uploadFile({ file: f, backend: lazy, policy, maxBytes: 1 << 30 }), /store answered before receiving the body/, `${f} ${policy}`);
}
console.log(`a2a-share-upload-race: ${n} uploads ok, 6 unread-body uploads refused`);
