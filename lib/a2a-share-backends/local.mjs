// local backend: copy into a configured share directory on THIS host (an agent on the same host with the same directory configured can fetch
// it through file://). Owner-only (dir 0700, files 0600); nothing outside the directory is ever written.
import { mkdirSync, statSync, accessSync, constants, createWriteStream, linkSync, unlinkSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { ShareError, Tap, sanitizeFilename, encryptedSize, LIMITS } from '../a2a-share-lib.mjs';

// Factory for the local backend: copies the object into an owner-only share directory on this host, shared as a file:// URL.
export default function create() {
  let dir = null; let max = Infinity;
  const need = () => { if (!dir) throw new ShareError('not_configured', 'local backend not configured (share.local.dir / SHARE_LOCAL_DIR)'); return dir; };
  return {
    name: 'local',
    policies: ['public', 'encrypted'],
    configure(cfg = {}, share = {}) {
      dir = cfg.dir ? resolve(String(cfg.dir)) : null; max = share.max_bytes || Infinity;
    },
    async upload(stream, meta) {
      const d = need();
      // meta.size is the exact length of THIS stream (ciphertext for `encrypted`, so allow the AEAD overhead over max_bytes).
      if (!(Number.isInteger(meta.size) && meta.size <= encryptedSize(max === Infinity ? meta.size : max, LIMITS.chunkMin))) throw new ShareError('too_large', `object exceeds the ${max} byte limit`);
      mkdirSync(d, { recursive: true, mode: 0o700 });
      const st = statSync(d);
      if (!st.isDirectory() || (st.mode & 0o022)) throw new ShareError('bad_config', 'share.local.dir must be a directory that is not group/world writable');
      const real = realpathSync(d); const name = `${randomBytes(6).toString('hex')}-${sanitizeFilename(meta.name)}`;
      const tmp = join(real, `.part-${randomBytes(6).toString('hex')}`); const final = join(real, name);
      try {
        const tap = new Tap({ max: meta.size });
        await pipeline(stream, tap, createWriteStream(tmp, { flags: 'wx', mode: 0o600 }));
        if (tap.size !== meta.size) throw new ShareError('size_mismatch', `body was ${tap.size} bytes, declared ${meta.size}`);
        linkSync(tmp, final);
      } finally { try { unlinkSync(tmp); } catch { /* the temp name is gone already (or was never created) */ } }
      return { url: pathToFileURL(final).href, same_host: true };
    },
    async health() {
      try { accessSync(need(), constants.W_OK); return { ok: true, detail: 'writable' }; } catch (e) { return { ok: false, detail: e.code || 'not writable' }; }
    },
  };
}
