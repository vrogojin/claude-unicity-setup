#!/usr/bin/env node
// Pattern-based scrub check: finds material that must not live in a tree that may become public
// (Nostr secret keys, npubs, 64-hex ids/keys, token shapes, personal paths, and any names in an EXTERNAL denylist).
//
//   node tools/scrub-check.mjs [--root DIR] [--paths p1,p2,...] [--allowlist FILE] [--denylist FILE] [--report] [--list-categories]
//
// * Scans tracked files (git ls-files) under --paths (default: test,lib,tools). Outside a git checkout it walks the directory.
// * Output NEVER contains a matched value: only `file:line  category`. Counts per category at the end.
// * Exit 0 = clean, 1 = findings (blocking). --report always exits 0.
// * Allowlist (default tools/scrub-allowlist.json): [{ "file": "<path or prefix/>", "category": "<cat>", "reason": "<why>" }].
//   Every entry needs a reason (vetted public vectors, deliberately synthetic values).
// * Denylist (default: $A2A_SCRUB_DENYLIST): a file KEPT OUTSIDE THE REPO, one case-insensitive extended regex per line
//   (`#` comments), category "denylist". It holds the names the check hunts, so it must never be committed.
// Low-entropy hex (at most 4 distinct digits, e.g. 'aa..aa', '00..01') is a synthetic placeholder, not a finding.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve, relative, sep } from 'node:path';

const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d; };
const flag = (n) => argv.includes(n);

const SYNTH_NAMES = 'user|users|x|y|z|u|me|you|test|tester|foo|bar|baz|real|runner|agent|alice|bob|carol|dave|someone|name|username|home|host|example|project|proj|a|b|c|o|root|vagrant|ubuntu|node|ci';
const RULES = [
  { cat: 'nsec', re: /nsec1[02-9ac-hj-np-z]{20,}/g },
  { cat: 'npub', re: /npub1[02-9ac-hj-np-z]{20,}/g },
  { cat: 'token', re: /(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[bp]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/g },
  { cat: 'hex64', re: /\b[0-9a-f]{64}\b/g, ignore: (m) => new Set(m).size <= 4 },
  { cat: 'path', re: /(?:\/home\/|\/Users\/|[A-Za-z]:[\\/]+Users[\\/]+)([A-Za-z][A-Za-z0-9._-]*)/g,
    ignore: (m, g1) => new RegExp(`^(?:${SYNTH_NAMES})$`, 'i').test(g1) },
];

function listFiles(root, paths) {
  try {
    const out = execFileSync('git', ['-C', root, 'ls-files', '-z', '--', ...paths], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const l = out.split('\0').filter(Boolean); if (l.length) return l;
  } catch { /* not a git checkout: walk */ }
  const acc = [];
  const walk = (rel) => {
    const abs = join(root, rel); let st; try { st = statSync(abs); } catch { return; }
    if (st.isDirectory()) { if (/(^|\/)(node_modules|\.git)$/.test(rel)) return; for (const e of readdirSync(abs)) walk(rel ? `${rel}/${e}` : e); } else acc.push(rel.split(sep).join('/'));
  };
  for (const p of paths) walk(p);
  return acc;
}

const root = resolve(opt('--root', '.'));
const paths = opt('--paths', 'test,lib,tools').split(',').filter(Boolean);
const allowFile = opt('--allowlist', join(root, 'tools/scrub-allowlist.json'));
const denyFile = opt('--denylist', process.env.A2A_SCRUB_DENYLIST || '');
if (flag('--list-categories')) { console.log([...RULES.map((r) => r.cat), 'denylist'].join('\n')); process.exit(0); }

let allow = [];
if (existsSync(allowFile)) {
  allow = JSON.parse(readFileSync(allowFile, 'utf8'));
  for (const a of allow) if (!a.file || !a.category || !a.reason) { console.error(`scrub-check: allowlist entry needs file, category, reason: ${JSON.stringify(a)}`); process.exit(2); }
}
const allowed = (file, cat) => allow.some((a) => a.category === cat && (a.file === file || (a.file.endsWith('/') && file.startsWith(a.file))));

const deny = [];
if (denyFile) {
  if (!existsSync(denyFile)) { console.error('scrub-check: denylist file not found'); process.exit(2); }
  for (const l of readFileSync(denyFile, 'utf8').split('\n')) { const t = l.trim(); if (t && !t.startsWith('#')) deny.push(new RegExp(t, 'i')); }
}
const rules = RULES.concat(deny.map((re) => ({ cat: 'denylist', re: new RegExp(re.source, 'gi') })));

const counts = {}; let total = 0;
for (const f of listFiles(root, paths)) {
  let text; try { text = readFileSync(join(root, f), 'utf8'); } catch { continue; }
  if (text.includes('\0')) continue;
  const lines = text.split('\n');
  for (const r of rules) {
    if (r.cat !== 'denylist' && allowed(f, r.cat)) continue;
    if (r.cat === 'denylist' && allowed(f, 'denylist')) continue;
    for (let i = 0; i < lines.length; i++) {
      r.re.lastIndex = 0; let m; let hit = false;
      while ((m = r.re.exec(lines[i])) !== null) {
        if (m[0] === '') { r.re.lastIndex++; continue; }
        if (r.ignore && r.ignore(m[0], m[1])) continue;
        hit = true; break;
      }
      if (hit) { console.log(`${relative(root, join(root, f))}:${i + 1}  ${r.cat}`); counts[r.cat] = (counts[r.cat] || 0) + 1; total++; }
    }
  }
}
const summary = Object.keys(counts).sort().map((k) => `${k}=${counts[k]}`).join(' ');
console.log(total ? `scrub-check: ${total} finding(s): ${summary}` : 'scrub-check: clean');
process.exit(total && !flag('--report') ? 1 : 0);
