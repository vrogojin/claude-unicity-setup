// gdrive backend: Google Drive REST v3.
//   API mode:     resumable upload in ONE request (POST uploadType=resumable -> session URI -> a single streamed PUT; no retry/resume in v1), then
//                 permissions.create and the download URL.
//                   public / encrypted -> permission {type:anyone, role:reader}; url = files.get webContentLink (…/uc?id=…&export=download).
//                   credentialed       -> permission {type:user, role:reader, emailAddress: --share-with}; url = …/drive/v3/files/{id}?alt=media with
//                                         manifest auth {type:bearer} and NO token: the receiver supplies its OWN Google token (fetch --token-env).
//                 Token: GDRIVE_ACCESS_TOKEN or share.gdrive.token_file (mode 0600). It is sent only to api_base, never put in a manifest.
//                 Limits: webContentLink of a large file may answer an HTML virus-scan interstitial instead of the bytes (fetch then fails the hash
//                 check with an "html" hint; use `encrypted`, whose ciphertext is not scanned, or a different backend for big files); Drive quotas apply.
//   command mode: share.gdrive.command = ["rclone","rcat","remote:dir/{name}", ...] (argv, no shell, never from a peer or the CLI): the object is
//                 streamed on stdin and the FIRST stdout line must be the https share URL. {name} = a safe file name.
import { spawn } from 'node:child_process';
import { ShareError, readSecretFile, sanitizeFilename } from '../a2a-share-lib.mjs';
import { request, readBody, jsonRequest } from '../a2a-share-net.mjs';

const ID = /^[A-Za-z0-9_-]{5,128}$/;
const trim = (s) => String(s).replace(/\/+$/, '');
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;

function runCommand(argv, stream, name, timeoutMs) {
  return new Promise((resolve, reject) => {
    const args = argv.slice(1).map((a) => String(a).split('{name}').join(name));
    const p = spawn(argv[0], args, { stdio: ['pipe', 'pipe', 'ignore'], shell: false });
    let out = ''; let done = false;
    const end = (e, v) => { if (done) return; done = true; clearTimeout(timer); if (e) { p.kill('SIGKILL'); reject(e); } else resolve(v); };
    const timer = setTimeout(() => end(new ShareError('timeout', 'uploader command timed out')), timeoutMs);
    p.stdout.on('data', (d) => { if (out.length < 65536) out += d.toString('utf-8'); });
    p.on('error', () => end(new ShareError('command_failed', 'cannot run the uploader command')));
    p.on('close', (code) => end(code === 0 ? null : new ShareError('command_failed', `uploader command exited ${code}`), out));
    p.stdin.on('error', () => { /* the exit code reports a failed upload */ });
    stream.on('error', (e) => end(e));
    stream.pipe(p.stdin);
  });
}

// Factory for the Google Drive backend: resumable single-request upload, then permissions.create and a download URL.
export default function create() {
  let c = null;
  const need = () => { if (!c) throw new ShareError('not_configured', 'gdrive backend not configured (share.gdrive.token_file / GDRIVE_ACCESS_TOKEN or share.gdrive.command)'); return c; };
  const authz = () => ({ authorization: `Bearer ${need().token()}` });
  const api = (path, extra = {}) => jsonRequest({ url: `${c.api}${path}`, ...extra });
  const self = {
    name: 'gdrive',
    policies: ['public', 'encrypted'],
    configure(cfg = {}, _share = {}, env = process.env) {
      const command = Array.isArray(cfg.command) && cfg.command.length && cfg.command.every((x) => typeof x === 'string') ? cfg.command : null;
      const tokenFile = env.SHARE_GDRIVE_TOKEN_FILE || cfg.token_file;
      const token = () => { const t = env.GDRIVE_ACCESS_TOKEN || (tokenFile ? readSecretFile(tokenFile) : ''); if (!t) throw new ShareError('not_configured', 'gdrive needs GDRIVE_ACCESS_TOKEN or share.gdrive.token_file'); return t; };
      c = (command || tokenFile || env.GDRIVE_ACCESS_TOKEN)
        ? { command, token, api: trim(cfg.api_base || 'https://www.googleapis.com'), download: trim(cfg.download_base || 'https://drive.google.com'), timeoutMs: (Number(cfg.command_timeout_sec) || 3600) * 1000 } : null;
      if (c) for (const u of [c.api, c.download]) { try { new URL(u); } catch { c = null; throw new ShareError('bad_config', 'share.gdrive.api_base / download_base must be URLs'); } }
      self.policies = c && !c.command ? ['public', 'encrypted', 'credentialed'] : ['public', 'encrypted'];
    },
    async upload(stream, meta) {
      const cf = need();
      if (cf.command) {
        const out = await runCommand(cf.command, stream, sanitizeFilename(meta.name), cf.timeoutMs);
        const url = out.split('\n')[0].trim();
        try { if (new URL(url).protocol !== 'https:') throw new Error('scheme'); } catch { throw new ShareError('bad_response', 'uploader command did not print an https URL on its first line'); }
        return { url };
      }
      if (meta.policy === 'credentialed' && !EMAIL.test(meta.shareWith || '')) throw new ShareError('usage', 'policy credentialed on gdrive needs --share-with <email>');
      const session = await request({ url: `${cf.api}/upload/drive/v3/files?uploadType=resumable&fields=id`, method: 'POST', body: JSON.stringify({ name: sanitizeFilename(meta.name), mimeType: meta.mime }),
        headers: { ...authz(), 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-type': meta.mime, 'x-upload-content-length': String(meta.size) } });
      await readBody(session);
      const loc = session.headers.location;
      if (session.status !== 200 || !loc) throw new ShareError('http_status', `drive upload session answered ${session.status}`);
      if (new URL(loc, cf.api).origin !== new URL(cf.api).origin) throw new ShareError('bad_response', 'drive upload session points to another origin');
      const put = await request({ url: new URL(loc, cf.api), method: 'PUT', body: stream, bodySize: meta.size, headers: { 'content-type': meta.mime } });
      const done = await readBody(put); let id;
      try { id = JSON.parse(done.toString('utf-8')).id; } catch { /* checked below */ }
      if (put.status < 200 || put.status > 299 || !ID.test(id || '')) throw new ShareError('http_status', `drive upload answered ${put.status}`);
      const credentialed = meta.policy === 'credentialed';
      await api(`/drive/v3/files/${id}/permissions`, { method: 'POST', headers: { ...authz(), 'content-type': 'application/json' },
        body: JSON.stringify(credentialed ? { type: 'user', role: 'reader', emailAddress: meta.shareWith } : { type: 'anyone', role: 'reader' }) });
      if (credentialed) return { url: `${cf.api}/drive/v3/files/${id}?alt=media`, auth: { type: 'bearer' } };
      const { json } = await api(`/drive/v3/files/${id}?fields=webContentLink`, { headers: authz() });
      return { url: json && typeof json.webContentLink === 'string' ? json.webContentLink : `${cf.download}/uc?id=${id}&export=download` };
    },
    async health() {
      try {
        const cf = need();
        if (cf.command) return { ok: true, detail: `command mode (${String(cf.command[0]).split('/').pop()})` };
        await api('/drive/v3/about?fields=user', { headers: authz(), timeoutMs: 5000 });
        return { ok: true, detail: 'token accepted' };
      } catch (e) { return { ok: false, detail: e.code || 'unavailable' }; }
    },
  };
  return self;
}
