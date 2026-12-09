// a2a-share-net.mjs — HTTP(S) client for A2A file sharing: `request` (streaming, pinned address) and the SSRF-guarded `guardedGet`
// used for every URL that came from a peer. Backends call `request` directly (their endpoints are operator configuration, not peer data).
//
// SSRF rule (docs/a2a-sharing.md "Threat model"): a peer URL may only reach a PUBLIC address unless its host is on the operator's
// allowlist. The host is resolved here, every resolved address is classified, and the connection is pinned to the vetted address (a second
// resolution by the socket layer would let DNS rebind between check and use). Redirects are followed manually (max 3), re-vetted at every
// hop, never downgraded from https to http, and credentials are sent only to the origin of the original URL.
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import { Readable, Transform, pipeline } from 'node:stream';
import { ShareError } from './a2a-share-lib.mjs';

// Maximum redirect hops guardedGet follows, each re-vetted against the SSRF rules.
export const MAX_REDIRECTS = 3;
const DEFAULT_TIMEOUT_MS = 30000;

// ---------------------------------------------------------------------------------------------------------------- address classes
const V4_BLOCKS = [   // [network, prefix, why]
  ['0.0.0.0', 8, 'unspecified'], ['10.0.0.0', 8, 'private'], ['100.64.0.0', 10, 'shared address space'], ['127.0.0.0', 8, 'loopback'], ['169.254.0.0', 16, 'link-local / cloud metadata'],
  ['172.16.0.0', 12, 'private'], ['192.0.0.0', 24, 'IETF protocol assignments'], ['192.0.2.0', 24, 'documentation'], ['192.88.99.0', 24, 'reserved'], ['192.168.0.0', 16, 'private'],
  ['198.18.0.0', 15, 'benchmarking'], ['198.51.100.0', 24, 'documentation'], ['203.0.113.0', 24, 'documentation'], ['224.0.0.0', 4, 'multicast'], ['240.0.0.0', 4, 'reserved / broadcast'],
];
const v4num = (s) => s.split('.').reduce((a, o) => a * 256 + Number(o), 0);
function classifyV4(ip) {
  const n = v4num(ip);
  for (const [net_, bits, why] of V4_BLOCKS) { const size = 2 ** (32 - bits); const base = v4num(net_); if (n >= base && n < base + size) return why; }
  return null;
}
function v6groups(addr) {
  let s = addr.split('%')[0];
  const m = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (m) { const o = m[2].split('.').map(Number); s = `${m[1]}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`; }
  const [h, t] = s.split('::'); const a = h ? h.split(':') : []; const b = t === undefined ? null : (t ? t.split(':') : []);
  const g = b === null ? a : [...a, ...Array(8 - a.length - b.length).fill('0'), ...b];
  return g.map((x) => parseInt(x, 16));
}
const embeddedV4 = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
/** Classifies an IP literal against the blocked ranges (private, loopback, link-local and cloud metadata, multicast, reserved and mapped forms) and returns the reason it must not be reached, or null when it is public. */
export function classifyAddress(ip) {
  const v = net.isIP(ip);
  if (v === 4) return classifyV4(ip);
  if (v !== 6) return 'not an IP address';
  if (ip.includes('%')) return 'scoped (link-local) address';
  const g = v6groups(ip);
  const zeros = (from, to) => g.slice(from, to).every((x) => x === 0);
  if (zeros(0, 8)) return 'unspecified';
  if (zeros(0, 7) && g[7] === 1) return 'loopback';
  if (zeros(0, 5) && g[5] === 0xffff) return classifyV4(embeddedV4(g[6], g[7])) && `IPv4-mapped ${classifyV4(embeddedV4(g[6], g[7]))}`;
  if (zeros(0, 6)) return `IPv4-compatible ${classifyV4(embeddedV4(g[6], g[7])) || 'address'}`;   // ::a.b.c.d is deprecated: refuse outright
  if (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6)) return classifyV4(embeddedV4(g[6], g[7])) && `NAT64 ${classifyV4(embeddedV4(g[6], g[7]))}`;
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return 'local-use NAT64 (RFC 8215)';   // 64:ff9b:1::/48 maps to operator-local IPv4
  if (g[0] === 0x2002) return classifyV4(embeddedV4(g[1], g[2])) && `6to4 ${classifyV4(embeddedV4(g[1], g[2]))}`;
  if ((g[0] & 0xfe00) === 0xfc00) return 'unique-local (private)';
  if ((g[0] & 0xffc0) === 0xfe80) return 'link-local';
  if ((g[0] & 0xffc0) === 0xfec0) return 'site-local';
  if ((g[0] >> 8) === 0xff) return 'multicast';
  if (g[0] === 0x2001 && g[1] === 0xdb8) return 'documentation';
  if (g[0] === 0x2001 && g[1] === 0) return 'teredo';
  if (g[0] === 0x100 && zeros(1, 4)) return 'discard-only';
  return null;
}

// ---------------------------------------------------------------------------------------------------------------- URL + DNS vetting
const bare = (h) => h.replace(/^\[|\]$/g, '').toLowerCase();
// True when a host (brackets and case ignored) is on the operator allowlist that waives the private-address block.
export const hostAllowed = (host, allowHosts) => allowHosts.some((h) => bare(h) === bare(host));

// Scheme/userinfo/literal-IP check of one URL (the WHATWG parser has already normalised decimal, octal, hex and shortened IPv4 forms and
// bracketed IPv6). Returns the URL object.
/** Syntactic URL check only (http/https, no embedded credentials, plain http only for allowlisted hosts, literal-IP hosts classified): it performs no DNS lookup, so a hostname that resolves to a private address still needs resolveVetted or guardedGet. */
export function checkUrl(input, { allowHosts = [] } = {}) {
  let u; try { u = new URL(String(input)); } catch { throw new ShareError('bad_url', 'unparseable URL'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new ShareError('bad_scheme', `scheme ${u.protocol} is not fetchable here`);
  if (u.username || u.password) throw new ShareError('bad_url', 'URLs with embedded credentials are refused');
  const host = bare(u.hostname); const allowed = hostAllowed(host, allowHosts);
  if (u.protocol === 'http:' && !allowed) throw new ShareError('bad_scheme', `plain http is only allowed for allowlisted hosts (${host})`);
  if (net.isIP(host) && !allowed) { const why = classifyAddress(host); if (why) throw new ShareError('host_blocked', `address ${host} refused (${why})`); }
  return u;
}
/** Resolves a host and rejects it when ANY resolved address is non-public (unless the host is allowlisted), returning the first address and family to pin the connection to. */
export async function resolveVetted(host, allowHosts, lookup = dns.promises.lookup) {
  const h = bare(host); const allowed = hostAllowed(h, allowHosts);
  if (net.isIP(h)) {
    const why = allowed ? null : classifyAddress(h);
    if (why) throw new ShareError('host_blocked', `address ${h} refused (${why})`);
    return { address: h, family: net.isIP(h) };
  }
  let list; try { list = await lookup(h, { all: true, verbatim: true }); } catch { throw new ShareError('dns_failed', `cannot resolve ${h}`); }
  if (!Array.isArray(list) || !list.length) throw new ShareError('dns_failed', `no address for ${h}`);
  if (!allowed) for (const a of list) { const why = classifyAddress(a.address); if (why) throw new ShareError('host_blocked', `${h} resolves to ${a.address} (${why})`); }
  return { address: list[0].address, family: list[0].family };
}

// ---------------------------------------------------------------------------------------------------------------- request
// Streaming body with an exact declared length; the response is returned unconsumed.
/** Issues one HTTP(S) request with a streamed body of exact declared length and a timeout, returning the response unconsumed; it pins the connection to `address` only when one is passed (backends call it without, so it is NOT SSRF-vetted and peer URLs must go through guardedGet). */
export function request({ url, method = 'GET', headers = {}, body, bodySize, address, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const u = url instanceof URL ? url : new URL(url);
  const mod = u.protocol === 'https:' ? https : http;
  const h = { ...headers, connection: 'close' };
  if (bodySize !== undefined) h['content-length'] = String(bodySize);
  else if (typeof body === 'string' || Buffer.isBuffer(body)) h['content-length'] = String(Buffer.byteLength(body));
  const opts = { method, headers: h, hostname: bare(u.hostname), port: u.port || (u.protocol === 'https:' ? 443 : 80), path: `${u.pathname}${u.search}`, agent: false };
  if (address) opts.lookup = (_host, o, cb) => (o && o.all ? cb(null, [{ address: address.address, family: address.family }]) : cb(null, address.address, address.family));
  return new Promise((resolve, reject) => {
    const req = mod.request(opts, (res) => resolve({ status: res.statusCode, headers: res.headers, stream: res }));
    req.setTimeout(timeoutMs, () => req.destroy(new ShareError('timeout', `no response from ${bare(u.hostname)} within ${timeoutMs} ms`)));
    req.on('error', (e) => reject(e instanceof ShareError ? e : new ShareError('network', `request to ${bare(u.hostname)} failed (${e.code || 'error'})`)));
    if (body === undefined) req.end();
    else if (typeof body === 'string' || Buffer.isBuffer(body)) req.end(body);
    else {
      let n = 0;
      const exact = new Transform({ transform(d, _e, cb) { n += d.length; cb(null, d); }, flush(cb) { cb(n === bodySize ? null : new ShareError('size_mismatch', `body was ${n} bytes, declared ${bodySize}`)); } });
      pipeline(body instanceof Readable ? body : Readable.from(body), exact, req, (e) => { if (e) req.destroy(e); });
    }
  });
}

// Read a response stream fully into a Buffer, destroying the stream and throwing too_large past the byte cap.
export async function readBody(res, max = 1 << 20) {
  const parts = []; let n = 0;
  for await (const c of res.stream) { n += c.length; if (n > max) { res.stream.destroy(); throw new ShareError('too_large', 'response body too large'); } parts.push(c); }
  return Buffer.concat(parts);
}
// Issue a request, require a 2xx status and return the parsed JSON body with headers and raw text; used by backends for their API calls.
export async function jsonRequest(opts) {
  const res = await request(opts); const buf = await readBody(res);
  if (res.status < 200 || res.status > 299) throw new ShareError('http_status', `${opts.method || 'GET'} ${new URL(opts.url).host} answered ${res.status}`);
  try { return { json: buf.length ? JSON.parse(buf.toString('utf-8')) : null, headers: res.headers, text: buf.toString('utf-8') }; } catch { throw new ShareError('bad_response', 'response was not JSON'); }
}

// ---------------------------------------------------------------------------------------------------------------- guarded GET
// The next hop of a redirect, vetted. Exported so the downgrade rule is testable without TLS.
/** Vets a redirect target against the same URL rules and the no-downgrade rule, returning the next URL; exported so the downgrade rule is testable without TLS. */
export function nextHop(current, location, { allowHosts = [] } = {}) {
  let next; try { next = new URL(String(location), current); } catch { throw new ShareError('bad_url', 'redirect to an unparseable URL'); }
  if (current.protocol === 'https:' && next.protocol === 'http:') throw new ShareError('downgrade', 'redirect from https to http refused');
  return checkUrl(next.href, { allowHosts });
}
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const BAD_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'upgrade', 'te', 'trailer']);

/** Fetches a peer-supplied URL under the SSRF rules: resolves and vets the host at every hop and pins the socket to the vetted address (no second DNS lookup), follows at most 3 redirects manually without https-to-http downgrade, and sends credentials only to the original origin; returns { status, headers, stream, finalUrl } for any non-redirect status. */
export async function guardedGet(input, { allowHosts = [], headers = {}, auth = null, timeoutMs = DEFAULT_TIMEOUT_MS, lookup = dns.promises.lookup } = {}) {
  let cur = checkUrl(input, { allowHosts }); const origin = cur.origin;
  for (let hop = 0; ; hop++) {
    const addr = await resolveVetted(cur.hostname, allowHosts, lookup);
    const h = { ...headers, 'accept-encoding': 'identity' }; const reqUrl = new URL(cur.href);
    if (auth && cur.origin === origin) {   // credentials never leave the original origin
      if (auth.type === 'bearer' && auth.token) h.authorization = `Bearer ${auth.token}`;
      else if (auth.type === 'header' && auth.token) { if (BAD_HEADERS.has(String(auth.header).toLowerCase())) throw new ShareError('bad_auth', 'forbidden auth header name'); h[auth.header] = auth.token; }
      else if (auth.type === 'query' && auth.token) reqUrl.searchParams.set(auth.param || 'token', auth.token);
    }
    const res = await request({ url: reqUrl, method: 'GET', headers: h, address: addr, timeoutMs });
    if (!REDIRECTS.has(res.status)) return { ...res, finalUrl: cur };
    res.stream.destroy();   // never drain a redirect body: it is unbounded and would keep consuming bandwidth outside every cap
    if (hop >= MAX_REDIRECTS) throw new ShareError('too_many_redirects', `more than ${MAX_REDIRECTS} redirects`);
    if (!res.headers.location) throw new ShareError('bad_response', 'redirect without a Location');
    cur = nextHop(cur, res.headers.location, { allowHosts });
  }
}
