// Backend registry + the `share` configuration (docs/a2a-sharing.md "Configuration").
//
// Contract (every backend module default-exports a factory returning this object):
//   { name, policies: [...],                     policies this backend can honour
//     configure(cfg, share, env),                 cfg = share.<name>; throws ShareError('bad_config') on nonsense, tolerates "not configured"
//     upload(stream, meta) -> { url, auth?, alt_urls?, same_host? }     meta = { name, mime, size (bytes of THIS stream), policy, putUrl?, getUrl?, shareWith? }
//                                                 upload() must consume the WHOLE stream before it resolves: the caller refuses a manifest when
//                                                 bytes are still unread in the stream's last buffer ("the store answered before receiving the body")
//     health() -> { ok, detail } }                no secrets in `detail`
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ShareError, LIMITS } from '../a2a-share-lib.mjs';
import kubo from './kubo.mjs';
import gdrive from './gdrive.mjs';
import http from './http.mjs';
import local from './local.mjs';

const FACTORIES = { kubo, gdrive, http, local };
export const BACKEND_NAMES = Object.keys(FACTORIES);

// <project>/.claude/agent/config.json `.share`, with environment overrides. Secrets are NOT read here (backends read them from env or a 0600 file).
export function loadShareConfig(project, env = process.env) {
  let share = {};
  try { share = JSON.parse(readFileSync(join(project, '.claude', 'agent', 'config.json'), 'utf-8')).share || {}; } catch (e) { if (e.code !== 'ENOENT') throw new ShareError('bad_config', 'cannot read .claude/agent/config.json'); }
  if (share === null || typeof share !== 'object' || Array.isArray(share)) throw new ShareError('bad_config', 'config.share must be an object');
  const sub = (k) => (share[k] && typeof share[k] === 'object' ? { ...share[k] } : {});
  const out = { ...share, kubo: sub('kubo'), gdrive: sub('gdrive'), http: sub('http'), local: sub('local') };
  const maxBytes = Number(env.SHARE_MAX_BYTES || share.max_bytes || LIMITS.defaultMaxBytes);
  if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new ShareError('bad_config', 'share.max_bytes must be a positive integer');
  out.max_bytes = maxBytes;
  out.allow_hosts = [...(Array.isArray(share.allow_hosts) ? share.allow_hosts : []), ...String(env.SHARE_ALLOW_HOSTS || '').split(',').filter(Boolean)].map(String);
  // Hosts that may receive the receiver's OWN token (fetch --token-env): explicit config, else the Drive API host.
  let gapi = 'www.googleapis.com'; try { gapi = new URL(out.gdrive.api_base || 'https://www.googleapis.com').hostname; } catch { /* gdrive.configure reports a bad api_base */ }
  out.token_hosts = (Array.isArray(share.token_hosts) ? share.token_hosts.map(String) : [gapi]).map((h) => h.replace(/^\[|\]$/g, '').toLowerCase());
  if (env.SHARE_KUBO_API) out.kubo.api = env.SHARE_KUBO_API;
  if (env.SHARE_KUBO_GATEWAY) out.kubo.gateway = env.SHARE_KUBO_GATEWAY;
  if (env.SHARE_LOCAL_DIR) out.local.dir = env.SHARE_LOCAL_DIR;
  return out;
}

export function createBackend(name, share, env = process.env) {
  if (!FACTORIES[name]) throw new ShareError('usage', `unknown backend "${String(name).slice(0, 20)}" (${BACKEND_NAMES.join('|')})`);
  const b = FACTORIES[name](); b.configure(share[name] || {}, share, env); return b;
}
