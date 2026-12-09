// a2a-share-upload-race.test.mjs — uploadFile's body accounting. (1) A store may answer on the last byte, or abort the request body right after
// answering, before the source stream's end/flush is observed: the taps' running digests of all bytes that passed must be used (a null sha256
// made the share e2e suites flaky: "composed manifest is invalid: files[0].sha256"). (2) A store that answers without TAKING the body (answers
// after a delay, or after reading part of it) must not get a manifest: bytes taken = last tap size minus what is still unread in its buffer.
// Hermetic: fake backends in this process, no network.   Run: node test/a2a-share-upload-race.test.mjs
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
// A backend that answers WITHOUT taking the body, as a real network call does (it answers after a delay, the source having been read into the
// taps' buffers meanwhile), or after taking only part of it, must never yield a manifest. The answer must come LATER than the first reads: an
// instant answer is refused by the zero byte counts and proves nothing about the readableLength check.
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const lazy = { name: 'lazy', policies: ['public', 'encrypted'], upload: async () => { await wait(50); return { url: 'http://127.0.0.1:1/x' }; } };
const partial = { name: 'partial', policies: ['public', 'encrypted'], upload: (stream) => new Promise((resolve, reject) => {
  stream.on('error', () => {}); stream.once('readable', () => { stream.read(50); setTimeout(() => resolve({ url: 'http://127.0.0.1:1/x' }), 50); }); stream.on('close', () => {});
  setTimeout(() => reject(new Error('no data')), 5000).unref();
}) };
const small = join(dir, 'small.bin'); writeFileSync(small, randomBytes(40 * 1024));
const tiny = join(dir, 'tiny.bin'); writeFileSync(tiny, randomBytes(100));
let refused = 0;
for (const backend of [lazy, partial]) {
  for (const [f, policy] of [[file, 'public'], [small, 'public'], [tiny, 'public'], [file, 'encrypted'], [small, 'encrypted'], [tiny, 'encrypted']]) {
    await assert.rejects(uploadFile({ file: f, backend, policy, maxBytes: 1 << 30 }), /store answered before receiving the body/, `${backend.name} ${f} ${policy}`); refused++;
  }
}
console.log(`a2a-share-upload-race: ${n} uploads ok, ${refused} unread/partly-read-body uploads refused`);
