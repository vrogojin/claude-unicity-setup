// a2a-private-state.mjs - "is this path private to the current user?": the ONE implementation of the private-state check (docs/a2a-proactive-send.md, "Windows").
// POSIX: the owner is the current uid and group/others cannot write (mode & 0o022). win32: the ACL is read (never changed) and refused unless every principal that holds write, modify, full, delete or
// change-permissions rights (inherited ACEs included) is the current user, SYSTEM (S-1-5-18) or Administrators (S-1-5-32-544), and the owner is one of those too.
// The ACL is read as SDDL through PowerShell Get-Acl (SIDs and rights flags only: nothing localized), with `icacls <path>` as the fallback (right flags are not localized, principal NAMES are: a name is
// trusted only when it is the whoami name, SYSTEM, or a known "Administrators" spelling; the fallback cannot see the owner). Every query error is a problem (unknown = refused).
// We NEVER change an ACL: `aclRemediation` only PRINTS the command the operator runs. Pure and injectable (`platform`, `run`, `stat`, `uid`) so Linux tests cover the Windows branch.
import { lstatSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const SYSTEM_SID = 'S-1-5-18'; const ADMINS_SID = 'S-1-5-32-544';
const ALIAS = { SY: SYSTEM_SID, BA: ADMINS_SID };   // SDDL aliases of the two always-trusted principals; every other alias (WD Everyone, BU, AU, IU, ...) is a foreign principal
// A right is dangerous when it lets the holder change the object, its contents or its ACL.
const MASK = { FA: 0x1f01ff, FR: 0x120089, FW: 0x120116, FX: 0x1200a0, GA: 0x10000000, GR: 0x80000000, GW: 0x40000000, GX: 0x20000000, RC: 0x20000, SD: 0x10000, WD: 0x40000, WO: 0x80000 };
const WRITE_BITS = 0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000 | 0x40000000 | 0x10000000;   // write/append data, EA, delete child, attributes, DELETE, WRITE_DAC, WRITE_OWNER, generic write/all
const ICACLS_WRITE = new Set(['F', 'M', 'W', 'D', 'DC', 'WDAC', 'WO', 'GA', 'GW', 'WD', 'AD', 'WEA', 'WA']);
const ICACLS_SAFE = new Set(['R', 'RX', 'RC', 'S', 'AS', 'MA', 'GR', 'GE', 'RD', 'REA', 'X', 'RA', 'N', 'I', 'OI', 'CI', 'IO', 'NP']);
const ADMIN_NAMES = ['administrators', 'administratoren', 'administrateurs', 'administradores', 'amministratori', 'beheerders', 'järjestelmänvalvojat', 'administratörer'];

const sidOf = (t) => ALIAS[t] || t;
const maskOf = (rights) => { if (/^0x[0-9a-f]+$/i.test(rights)) return Number(rights); let m = 0; for (let i = 0; i < rights.length; i += 2) { const v = MASK[rights.slice(i, i + 2)]; if (v === undefined) return null; m |= v; } return m; };

// SDDL "O:..G:..D:flags(ace)(ace)" -> { owner, dacl: [{ type, rights, trustee }] | null (no DACL = everyone full access), unsupported: [text] }
export function parseSddl(sddl) {
  const s = String(sddl).trim(); const out = { owner: null, dacl: null, unsupported: [] }; let p = 0;
  while (p < s.length) {
    const tag = s.slice(p, p + 2); p += 2;
    if (tag === 'O:' || tag === 'G:') { const m = /^(S-[0-9-]+|[A-Z]{2})/.exec(s.slice(p)); if (!m) { out.unsupported.push(`bad ${tag}`); return out; } if (tag === 'O:') out.owner = sidOf(m[1]); p += m[1].length; continue; }
    if (tag === 'D:' || tag === 'S:') {
      p += /^[A-Z]*/.exec(s.slice(p))[0].length; const aces = [];
      while (s[p] === '(') { let d = 0; const a = p; do { if (s[p] === '(') d++; else if (s[p] === ')') d--; p++; } while (d > 0 && p < s.length); if (d > 0) { out.unsupported.push('unbalanced ACE'); return out; } aces.push(s.slice(a + 1, p - 1)); }
      if (tag === 'D:') out.dacl = aces.map((a) => { const f = a.split(';'); return { type: f[0], rights: f[2] || '', trustee: sidOf(f[5] || '') }; });
      continue;
    }
    out.unsupported.push(`unexpected ${JSON.stringify(s.slice(p - 2, p + 8))}`); return out;
  }
  return out;
}
// `icacls <path>` -> [{ who, rights: [tokens], inherited, deny }]. Lines: "<path> who:(I)(F)" then "    who:(I)(F)"; the trailer ("Successfully processed ...", localized) has no ACE and is skipped.
export function parseIcacls(text, path) {
  const aces = []; let first = true;
  for (let line of String(text).split(/\r?\n/)) {
    if (first && line.trim()) { first = false; if (path && line.toLowerCase().startsWith(String(path).toLowerCase())) line = line.slice(String(path).length); }
    const m = /^\s*(.+?):((?:\([^()]*\))+)\s*$/.exec(line); if (!m) continue;
    const toks = [...m[2].matchAll(/\(([^()]*)\)/g)].flatMap((x) => x[1].split(',').map((t) => t.trim().toUpperCase()));
    aces.push({ who: m[1].trim(), rights: toks, inherited: toks.includes('I'), deny: toks.includes('DENY') });
  }
  return aces;
}
const adminName = (n) => { const leaf = n.toLowerCase().split('\\').pop(); return ADMIN_NAMES.includes(leaf); };

function defaultRun(cmd, args, env) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 20000, windowsHide: true, env: { ...process.env, ...env } });
  if (r.error) throw r.error; return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}
const PS_SCRIPT = '$u=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $a=Get-Acl -LiteralPath $env:A2A_ACL_PATH; $u; $a.Sddl';
function viaPowerShell(path, run) {
  const r = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_SCRIPT], { A2A_ACL_PATH: path });
  const lines = String(r.stdout).split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  if (r.status !== 0 || lines.length < 2 || !/^S-1-/.test(lines[0])) throw new Error(`Get-Acl failed (status ${r.status})`);
  const acl = parseSddl(lines[1]); const me = lines[0]; const trusted = new Set([me, SYSTEM_SID, ADMINS_SID]); const bad = [];
  if (acl.unsupported.length) return [`ACL not understood (${acl.unsupported.join('; ')})`];
  if (!acl.owner) bad.push('owner unknown'); else if (!trusted.has(acl.owner)) bad.push(`owned by ${acl.owner}`);
  if (acl.dacl === null) bad.push('no DACL: everyone has full access');
  for (const a of acl.dacl || []) {
    if (a.type === 'D') continue;   // a deny ACE never widens access
    if (a.type !== 'A') { bad.push(`unsupported ACE type ${a.type}`); continue; }
    if (trusted.has(a.trustee) || a.trustee === 'CO' || a.trustee === 'OW') continue;   // creator-owner / owner-rights hold only the owner's rights, and the owner is checked above
    const m = maskOf(a.rights); if (m === null) bad.push(`${a.trustee}: unknown rights ${a.rights}`); else if (m & WRITE_BITS) bad.push(`${a.trustee || '?'} holds write/modify/delete/change-permission rights (${a.rights})`);
  }
  return bad;
}
function viaIcacls(path, run) {
  const w = run('whoami', ['/user', '/fo', 'csv', '/nh'], {}); const m = /^"([^"]+)","(S-1-[0-9-]+)"/.exec(String(w.stdout).trim());
  if (w.status !== 0 || !m) throw new Error('whoami failed');
  const r = run('icacls', [path], {}); const aces = parseIcacls(r.stdout, path);
  if (r.status !== 0 || !aces.length) throw new Error(`icacls failed or printed no ACE (status ${r.status})`);
  const trustedSid = new Set([m[2], SYSTEM_SID, ADMINS_SID]); const bad = [];
  for (const a of aces) {
    if (a.deny) continue;
    const sid = /^\*(S-1-[0-9-]+)$/.exec(a.who);
    const trusted = sid ? trustedSid.has(sid[1]) : a.who.toLowerCase() === m[1].toLowerCase() || /(^|\\)SYSTEM$/i.test(a.who) || adminName(a.who);
    if (trusted) continue;
    const unknown = a.rights.filter((t) => !ICACLS_WRITE.has(t) && !ICACLS_SAFE.has(t));
    if (a.rights.some((t) => ICACLS_WRITE.has(t))) bad.push(`${a.who} holds write/modify/delete/change-permission rights (${a.rights.join(',')})`);
    else if (unknown.length) bad.push(`${a.who}: unknown rights ${unknown.join(',')}`);
  }
  return bad;   // the owner is not shown by icacls: the fallback cannot check it
}
const cache = new Map(); const CACHE_MS = 15000;   // only for the real OS query (an injected `run` is never cached): readPolicyFile runs on every send, and starting PowerShell costs ~1 s

// -> [] when `path` is private to the current user, else the reasons it is not (a query error is a reason: unknown = refused). Never changes anything.
export function privateStateProblem(path, { platform = process.platform, run = null, stat = null, uid = null, now = Date.now() } = {}) {
  if (platform !== 'win32') {
    let st = stat; if (!st) { try { st = lstatSync(path); } catch (e) { return [`unreadable (${e && e.code})`]; } }
    const me = uid !== null ? uid : typeof process.getuid === 'function' ? process.getuid() : null;
    return (st.mode & 0o022) !== 0 || (me !== null && st.uid !== me) ? ['file mode or owner is not private to this user'] : [];
  }
  const key = String(path); const hit = !run && cache.get(key); if (hit && hit.until > now) return hit.problems;
  const r = run || defaultRun; let problems;
  try { problems = viaPowerShell(path, r); } catch (e1) {
    try { problems = viaIcacls(path, r); } catch (e2) { problems = [`cannot read the ACL (${e1.message}; ${e2.message}): unknown is refused`]; }
  }
  if (!run) cache.set(key, { until: now + CACHE_MS, problems }); return problems;
}
// The problems of several paths: -> [{ path, problems }] (empty = all private).
export function privateStateReport(paths, opts = {}) {
  const out = []; for (const p of paths) { const pr = privateStateProblem(p, opts); if (pr.length) out.push({ path: p, problems: pr }); } return out;
}
// The command the OPERATOR runs themselves on Windows (SIDs, so it does not depend on the language of the system); null elsewhere. `userSid` defaults to the current user's.
export function aclRemediation(dir, { platform = process.platform, userSid = null } = {}) {
  if (platform !== 'win32') return null;
  const me = userSid ? `*${userSid}` : '<DOMAIN\\USER>';   // placeholder only when the SID could not be read: the operator fills in their own account
  return `icacls "${dir}" /inheritance:r /grant:r "${me}:(OI)(CI)F" "*${SYSTEM_SID}:(OI)(CI)F" "*${ADMINS_SID}:(OI)(CI)F"`;
}
// The current user's SID through the OS (win32 only), or null when it cannot be told (the remediation then names the `whoami /user` step).
export function currentUserSid(run = defaultRun) {
  try { const r = run('whoami', ['/user', '/fo', 'csv', '/nh'], {}); const m = /^"[^"]+","(S-1-[0-9-]+)"/.exec(String(r.stdout).trim()); return r.status === 0 && m ? m[1] : null; } catch { return null; }
}
