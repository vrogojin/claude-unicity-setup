// kubo backend: Kubo (IPFS) HTTP API. `POST {api}/api/v0/add?cid-version=1&pin=true`; the share URL is {gateway}/ipfs/{cid} (+ ipfs://cid).
// IPFS content is public and effectively permanent (anyone with the CID can fetch it; unpinning does not recall copies): use policy
// `encrypted` for anything private. The API is unauthenticated by design; keep it on loopback (the default).
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { ShareError } from '../a2a-share-lib.mjs';
import { request, readBody, jsonRequest } from '../a2a-share-net.mjs';

const trim = (s) => String(s).replace(/\/+$/, '');
const CID = /^[A-Za-z0-9]{10,128}$/;

// Factory for the Kubo (IPFS) backend: adds the object through the node HTTP API and shares a gateway/ipfs:// URL.
export default function create() {
  let c = null;
  const need = () => { if (!c) throw new ShareError('not_configured', 'kubo backend not configured'); return c; };
  return {
    name: 'kubo',
    policies: ['public', 'encrypted'],
    configure(cfg = {}) {
      c = { api: trim(cfg.api || 'http://127.0.0.1:5001'), gateway: trim(cfg.gateway || 'https://ipfs.unicity.network') };
      for (const u of [c.api, c.gateway]) { try { new URL(u); } catch { c = null; throw new ShareError('bad_config', 'share.kubo.api / share.kubo.gateway must be URLs'); } }
    },
    async upload(stream, meta) {
      const { api, gateway } = need(); const b = `----a2a${randomBytes(12).toString('hex')}`;
      const head = Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="blob"\r\nContent-Type: application/octet-stream\r\n\r\n`);
      const tail = Buffer.from(`\r\n--${b}--\r\n`);
      const body = Readable.from((async function* () { yield head; for await (const ch of stream) yield ch; yield tail; })());
      const res = await request({ url: `${api}/api/v0/add?cid-version=1&pin=true`, method: 'POST', body, bodySize: head.length + meta.size + tail.length,
        headers: { 'content-type': `multipart/form-data; boundary=${b}` } });
      const buf = await readBody(res);
      if (res.status !== 200) throw new ShareError('http_status', `kubo add answered ${res.status}`);
      const last = buf.toString('utf-8').split('\n').filter(Boolean).pop(); let cid;
      try { cid = JSON.parse(last).Hash; } catch { /* no CID: reported below */ }
      if (typeof cid !== 'string' || !CID.test(cid)) throw new ShareError('bad_response', 'kubo add returned no CID');
      return { url: `${gateway}/ipfs/${cid}`, alt_urls: [`ipfs://${cid}`] };
    },
    async health() {
      try { const { json } = await jsonRequest({ url: `${need().api}/api/v0/version`, method: 'POST', timeoutMs: 5000 }); return { ok: true, detail: `kubo ${json && json.Version ? String(json.Version).slice(0, 20) : 'reachable'}` }; }
      catch (e) { return { ok: false, detail: e.code || 'unreachable' }; }
    },
  };
}
