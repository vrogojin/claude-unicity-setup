// http backend: generic PUT/POST of the object to a URL, then a get URL (presigned S3/GCS/Azure URLs, WebDAV, any object store).
//   per upload:  --put-url / --get-url (env SHARE_PUT_URL / SHARE_GET_URL, or *-env flags) = presigned passthrough; the get URL is the credential
//                (manifest auth.type "presigned", expiry = --ttl as DECLARED by the sender; the real expiry is whatever the signer encoded).
//   config:      share.http.put_url_template / get_url_template ({id} = random id, {name} = URL-encoded safe name), method PUT|POST, headers,
//                headers_file (0600 JSON for secret headers), get_auth {type, header?, param?} with the token from SHARE_HTTP_GET_TOKEN or
//                get_token_file (0600) = a credential the receiver needs (policy `credentialed`).
import { randomBytes } from 'node:crypto';
import { ShareError, readSecretFile, sanitizeFilename, AUTH_TYPES } from '../a2a-share-lib.mjs';
import { request, readBody } from '../a2a-share-net.mjs';

const fill = (tpl, id, name) => String(tpl).split('{id}').join(id).split('{name}').join(encodeURIComponent(name));

// Factory for the generic HTTP backend: PUT/POST the object to a configured or presigned URL and publish a get URL.
export default function create() {
  let c = { headers: {} };
  return {
    name: 'http',
    policies: ['public', 'encrypted', 'credentialed'],
    configure(cfg = {}, _share = {}, env = process.env) {
      let secretHeaders = {};
      if (cfg.headers_file) {
        try { secretHeaders = JSON.parse(readSecretFile(cfg.headers_file)); } catch (e) { throw e instanceof ShareError ? e : new ShareError('bad_config', 'share.http.headers_file must be a 0600 JSON object'); }
      }
      const ga = cfg.get_auth; let getAuth = null;
      if (ga) {
        if (!AUTH_TYPES.includes(ga.type) || ga.type === 'presigned') throw new ShareError('bad_config', 'share.http.get_auth.type must be bearer, header or query');
        const token = env.SHARE_HTTP_GET_TOKEN || (cfg.get_token_file ? readSecretFile(cfg.get_token_file) : '');
        if (!token) throw new ShareError('bad_config', 'get_auth needs SHARE_HTTP_GET_TOKEN or share.http.get_token_file');
        getAuth = { type: ga.type, token, ...(ga.header ? { header: ga.header } : {}), ...(ga.param ? { param: ga.param } : {}) };
      }
      c = { put: cfg.put_url_template || null, get: cfg.get_url_template || null, method: String(cfg.method || 'PUT').toUpperCase(), headers: { ...(cfg.headers || {}) }, secretHeaders, getAuth };
      if (c.method !== 'PUT' && c.method !== 'POST') throw new ShareError('bad_config', 'share.http.method must be PUT or POST');
    },
    async upload(stream, meta) {
      const id = randomBytes(8).toString('hex'); const name = sanitizeFilename(meta.name);
      const putUrl = meta.putUrl || (c.put && fill(c.put, id, name)); const presigned = Boolean(meta.getUrl);
      const getUrl = meta.getUrl || (c.get && fill(c.get, id, name));
      if (!putUrl || !getUrl) throw new ShareError('not_configured', 'http backend needs --put-url and --get-url (or put_url_template and get_url_template)');
      // headers_file holds secrets for the CONFIGURED store: a per-upload --put-url (possibly handed over by a peer) gets them only on the same origin.
      const sameOrigin = (a, b) => { try { return new URL(a).origin === new URL(b).origin; } catch { return false; } };
      const secret = !meta.putUrl || (c.put && sameOrigin(meta.putUrl, fill(c.put, id, name))) ? c.secretHeaders : {};
      const res = await request({ url: putUrl, method: c.method, body: stream, bodySize: meta.size, headers: { 'content-type': meta.mime, ...c.headers, ...secret } });
      await readBody(res);
      if (res.status < 200 || res.status > 299) throw new ShareError('http_status', `upload answered ${res.status}`);
      const out = { url: getUrl };
      if (presigned) out.auth = { type: 'presigned' };
      else if (c.getAuth) out.auth = { ...c.getAuth };
      return out;
    },
    async health() { return c.put || c.get ? { ok: true, detail: 'configured (not probed: an upload is the only real test)' } : { ok: false, detail: 'no URL templates configured (per-upload --put-url/--get-url still work)' }; },
  };
}
