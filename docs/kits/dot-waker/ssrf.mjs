// ssrf.mjs — callback-address policy for the Dot waker gateway (Node >= 18, no dependencies).
// MCP Events requires: resolve and validate the destination at connection time, block private/local/non-public
// addresses, do not follow redirects, and apply the same checks to verification requests.
import net from 'node:net';
import dns from 'node:dns';

const v4 = (s) => s.split('.').map(Number);
export function isPublicIPv4(ip) {
  const p = v4(ip); if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b, c] = p;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;           // this-net, private, loopback, multicast/reserved/broadcast
  if (a === 100 && b >= 64 && b <= 127) return false;                        // CGNAT
  if (a === 169 && b === 254) return false;                                  // link-local incl. cloud metadata 169.254.169.254
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;           // IETF protocol / TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false;                       // 6to4 relay anycast
  if (a === 198 && (b === 18 || b === 19)) return false;                     // benchmarking
  if (a === 198 && b === 51 && c === 100) return false;                      // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false;                       // TEST-NET-3
  return true;
}
function groups6(ip) {
  let s = ip.split('%')[0].toLowerCase();
  const m = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);                          // trailing dotted quad
  if (m) { const q = v4(m[2]); if (q.length !== 4 || q.some((n) => !(n >= 0 && n <= 255))) return null; s = m[1] + (q[0] * 256 + q[1]).toString(16) + ':' + (q[2] * 256 + q[3]).toString(16); }
  const halves = s.split('::'); if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : []; const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0; if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const g = [...head, ...Array(fill).fill('0'), ...tail].map((x) => parseInt(x, 16)); return g.length === 8 && g.every((n) => n >= 0 && n <= 0xffff) ? g : null;
}
const embedded4 = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
export function isPublicIPv6(ip) {
  const g = groups6(ip); if (!g) return false;
  if (g.every((x) => x === 0)) return false;                                  // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return false;       // ::1
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return isPublicIPv4(embedded4(g[6], g[7])); // ::ffff:a.b.c.d (IPv4-mapped)
  if (g.slice(0, 6).every((x) => x === 0)) return false;                      // ::a.b.c.d (deprecated IPv4-compatible)
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return isPublicIPv4(embedded4(g[6], g[7])); // NAT64
  if (g[0] === 0x2002) return isPublicIPv4(embedded4(g[1], g[2]));            // 6to4
  if (g[0] === 0x2001 && g[1] < 0x200) return false;                         // 2001::/23 IETF special-purpose (Teredo, benchmarking, ORCHID, ...)
  if (g[0] === 0x2001 && g[1] === 0xdb8) return false;                        // documentation
  return (g[0] & 0xe000) === 0x2000;                                          // only global unicast 2000::/3 is allowed
}
export function isPublicIp(ip) { const f = net.isIP(ip); return f === 4 ? isPublicIPv4(ip) : f === 6 ? isPublicIPv6(ip) : false; }

// Resolve the callback host and require EVERY address to be public. Returns the address to connect to (no re-resolve).
export async function resolvePublic(hostname, lookup = dns.promises.lookup) {
  const h = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(h)) { if (!isPublicIp(h)) throw new Error('non_public_address'); return { address: h, family: net.isIP(h) }; }
  let list; try { list = await lookup(h, { all: true, verbatim: true }); } catch { throw new Error('dns_failed'); }
  if (!list.length || list.some((a) => !isPublicIp(a.address))) throw new Error('non_public_address');
  return { address: list[0].address, family: list[0].family };
}
