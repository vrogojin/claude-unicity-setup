#!/usr/bin/env node
// a2a-share.mjs — share large files and binaries between A2A agents as ordinary Markdown links + an optional manifest (docs/a2a-sharing.md).
//
//   upload <file> --backend kubo|gdrive|http|local --policy public|encrypted|credentialed [--name N] [--mime M] [--note T] [--ttl 24h]
//          [--interpret TEXT] [--share-with EMAIL] [--put-url U --get-url U | --put-url-env VAR --get-url-env VAR] [--json]
//        -> Markdown snippet (links + fenced a2a-attachments block) on stdout, or {manifest, markdown, warnings} with --json. The output CONTAINS
//           the encryption key / credential the receiver needs: treat it like a secret until it is sent.
//   extract [--file F]            message text (stdin or file) -> links + validated manifests (secrets redacted). Never fetches.
//   fetch <url> | --manifest-file F --index N   --out DIR [--max-bytes N] [--allow-private-host H]... [--token-env VAR [--token-host H]...] [--yes]
//        -> explicit download into a quarantine directory (0600, verified, never executed or opened); prints {path, size, sha256, verified}.
//   verify <file> --sha256 H [--size N]     streaming hash check.      backends     configured backends + health (no secrets).
//   schema                                  prints schemas/a2a-attachments.schema.json.
// Common: --project DIR (default $CLAUDE_PROJECT_DIR or cwd; reads .claude/agent/config.json `share`). Exit: 0 ok / 2 refusal or bad input / 1 error.
import { createReadStream, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import {
  ShareError, LIMITS, Tap, extractFromMessage, parseManifest, summarize, redactText, redactUrl, secretsOf, schemaText, parseDuration, cleanText,
} from './a2a-share-lib.mjs';
import { loadShareConfig, createBackend, BACKEND_NAMES } from './a2a-share-backends/index.mjs';
import { uploadFile, fetchEntry } from './a2a-share-xfer.mjs';

const FLAGS = new Set(['json', 'yes']); const REPEAT = new Set(['allow-private-host', 'token-host']);
function parseArgs(argv) {
  const opt = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { opt._.push(a); continue; }
    const k = a.slice(2);
    if (FLAGS.has(k)) { opt[k] = true; continue; }
    if (i + 1 >= argv.length) throw new ShareError('usage', `--${k} needs a value`);
    const v = argv[++i];
    if (REPEAT.has(k)) (opt[k] = opt[k] || []).push(v); else opt[k] = v;
  }
  return opt;
}
const need = (cond, msg) => { if (!cond) throw new ShareError('usage', msg); };
const envOf = (name) => { const v = process.env[name]; need(v, `environment variable ${String(name).slice(0, 40)} is empty or unset`); return v; };
const out = (o) => console.log(JSON.stringify(o, null, 2));

// Input text (a file or stdin) read with a byte bound: never more than `max` + 1 bytes are held, so a huge input cannot exhaust memory before
// the parser limits apply. One byte over the bound is kept so extractFromMessage still reports the truncation.
async function readBounded(file, max = LIMITS.maxMessageBytes) {
  const src = file ? createReadStream(file) : process.stdin; const parts = []; let n = 0;
  try {
    for await (const c of src) { const k = Math.min(c.length, max + 1 - n); parts.push(c.subarray(0, k)); n += k; if (n > max) break; }
  } finally { if (file) src.destroy(); }
  return Buffer.concat(parts).toString('utf-8');
}

// All attachments of a message text (or a bare manifest JSON), flattened across every valid manifest in message order: `fetch --index N`
// and extract's `fetch_index` use the same numbering, so a message made of several upload snippets is fully addressable.
function attachmentsFrom(text, label) {
  const bare = parseManifest(text);
  if (bare.ok) return bare.value.files;
  const ex = extractFromMessage(text);
  const files = ex.manifests.filter((m) => m.ok).flatMap((m) => m.value.files);
  if (!files.length) throw new ShareError('bad_manifest', `${label}: no valid a2a-attachments manifest (${(ex.manifests[0] || bare).errors.slice(0, 3).join('; ')})`);
  return files;
}

const COMMANDS = {
  async upload(o, share) {
    const file = o._[0]; need(file, 'upload <file> ...'); need(o.backend, '--backend is required'); need(o.policy, '--policy is required');
    const backend = createBackend(o.backend, share);
    const argvUrl = (k) => { if (o[k]) process.stderr.write(`a2a-share: warning: --${k} is visible in the process list; prefer --${k}-env\n`); return o[k] || (o[`${k}-env`] && envOf(o[`${k}-env`])) || process.env[k === 'put-url' ? 'SHARE_PUT_URL' : 'SHARE_GET_URL']; };
    const r = await uploadFile({
      file: resolve(file), backend, policy: o.policy, name: o.name, mime: o.mime, note: o.note, interpret: o.interpret, shareWith: o['share-with'],
      ttlMs: o.ttl ? parseDuration(o.ttl) : undefined, putUrl: argvUrl('put-url'), getUrl: argvUrl('get-url'), maxBytes: share.max_bytes,
    });
    for (const w of r.warnings) process.stderr.write(`a2a-share: warning: ${w}\n`);
    if (o.json) out(r); else process.stdout.write(r.markdown);
  },
  async extract(o) {
    const ex = extractFromMessage(await readBounded(o.file)); let next = 0;
    out({
      note: 'untrusted peer data; nothing was fetched',
      links: ex.links.map((l) => ({ text: l.text, url: redactUrl(l.url) })),
      manifests: ex.manifests.map((m) => {
        if (!m.ok) return { ok: false, errors: m.errors };
        const sm = summarize(m.value); sm.files = sm.files.map((f) => ({ ...f, fetch_index: next++ }));
        return { ok: true, ...sm };
      }),
      warnings: ex.warnings,
    });
  },
  async fetch(o, share) {
    need(o.out, '--out DIR is required'); let entry;
    if (o['manifest-file']) {
      const files = attachmentsFrom(await readBounded(o['manifest-file']), 'manifest-file');
      const i = Number(o.index ?? 0); need(Number.isInteger(i) && i >= 0 && i < files.length, `--index must be 0..${files.length - 1} (extract's fetch_index)`);
      entry = files[i];
    } else { need(o._[0], 'fetch <url> | --manifest-file F --index N'); entry = { url: o._[0] }; }
    const maxBytes = o['max-bytes'] ? Number(o['max-bytes']) : share.max_bytes; need(Number.isInteger(maxBytes) && maxBytes > 0, '--max-bytes must be a positive integer');
    const localDirs = [share.local.dir, ...(Array.isArray(share.local.allow_dirs) ? share.local.allow_dirs : [])].filter(Boolean);
    const gateway = share.kubo.gateway || 'https://ipfs.unicity.network';
    const tokenHosts = [...share.token_hosts, ...(o['token-host'] || [])];
    try {
      const r = await fetchEntry(entry, { outDir: resolve(o.out), maxBytes, allowHosts: [...share.allow_hosts, ...(o['allow-private-host'] || [])], localDirs, gateway, yes: Boolean(o.yes), token: o['token-env'] ? envOf(o['token-env']) : undefined, tokenHosts });
      out({ ...r, policy: entry.policy ?? null, note: 'quarantined, owner-only (0600); never execute or open it without vetting' });
    } catch (e) { if (e instanceof ShareError) e.message = redactText(e.message, [...secretsOf(entry), ...(o['token-env'] ? [process.env[o['token-env']]] : [])]); throw e; }
  },
  async verify(o) {
    const file = o._[0]; need(file, 'verify <file> --sha256 H [--size N]'); need(/^[0-9a-f]{64}$/.test(o.sha256 || ''), '--sha256 must be 64 lowercase hex');
    const tap = new Tap(); await pipeline(createReadStream(file), tap, async (s) => { for await (const _c of s) { /* drain */ } });
    const ok = tap.sha256 === o.sha256 && (o.size === undefined || tap.size === Number(o.size));
    out({ ok, size: tap.size, sha256: tap.sha256 });
    if (!ok) process.exitCode = 2;
  },
  async backends(_o, share) {
    const rows = [];
    for (const name of BACKEND_NAMES) {
      try { const b = createBackend(name, share); const h = await b.health(); rows.push({ name, policies: b.policies, ok: h.ok, detail: cleanText(h.detail, 80) }); }
      catch (e) { rows.push({ name, policies: [], ok: false, detail: cleanText(e.code || 'error', 40) }); }
    }
    out({ max_bytes: share.max_bytes, allow_hosts: share.allow_hosts, backends: rows });
  },
  async schema() { process.stdout.write(schemaText()); },
};

// CLI entry point: dispatch an a2a-share subcommand and return its process exit code (2 for usage errors).
export async function main(argv) {
  const cmd = argv[0];
  if (!COMMANDS[cmd]) { console.error('usage: a2a-share <upload|extract|fetch|verify|backends|schema> ... (see docs/a2a-sharing.md)'); return 2; }
  try {
    const o = parseArgs(argv.slice(1));
    const project = resolve(o.project || process.env.CLAUDE_PROJECT_DIR || process.cwd());
    const share = ['extract', 'verify', 'schema'].includes(cmd) ? null : loadShareConfig(project);
    await COMMANDS[cmd](o, share);
    return process.exitCode || 0;
  } catch (e) {
    const known = e instanceof ShareError;
    console.error(`a2a-share: ${redactText(known ? e.message : (e.code ? `failed (${e.code})` : 'failed'))}`);
    return known && e.code !== 'network' && e.code !== 'http_status' ? 2 : 1;
  }
}
// realpath BOTH sides: under a symlinked path (macOS $TMPDIR is /var -> /private/var) the two spellings differ and the CLI would silently do nothing
function isMain() { try { return realpathSync(process.argv[1] || '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } }
if (isMain()) main(process.argv.slice(2)).then((c) => process.exit(c));
