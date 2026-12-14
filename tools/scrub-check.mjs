#!/usr/bin/env node
// Scrub check: scans tracked file CONTENTS and FILE NAMES for things that must never be public.
// Derived from unicity-a2a tools/scrub-check.mjs (same rules and allowlist format; keep the two in step).
//
//   node tools/scrub-check.mjs [--root DIR] [--paths a,b,...] [--allowlist FILE] [--denylist FILE] [--report] [--strict]
//
// * Default exit 1 on any finding (--report: always 0). Exit 2 = bad allowlist/denylist/usage.
// * Names to hunt come from --denylist FILE or $A2A_SCRUB_DENYLIST (one case-insensitive regex per line, '#' comments);
//   keep that file OUTSIDE the repo, it holds the names.
// * Output never contains matched text, a denylist pattern, or the name of a file whose name is itself a finding.
// * Every byte is scanned (latin1 view; files with a NUL are also decoded as UTF-16LE). Symlinks are not followed and
//   unreadable files are reported (`skipped:...`), never hidden. An unreadable file is blocking; a symlink is listed only.
// * Allowlist (default tools/scrub-allowlist.json):
//     {"allow":[{"path":"test/x.mjs","rule":"hex64","match":"<exact token>","reason":"..."},
//               {"path":"test/y.mjs","rule":"npub","match_sha256":"<sha256 of the token>","line":42,"reason":"..."},
//               {"path":"test/fixtures/v.json","rule":"hex64","file_sha256":"<sha256 of the file>","reason":"..."}]}
//   An entry silences ONLY that rule, ONLY in that exact file, ONLY that token (>= 8 chars; optionally only on that line number). A `file_sha256` entry silences the rule for a whole file only while its bytes still hash to that
//   value (used for generated vector files; test/scrub-check.test.mjs also regenerates them and compares). No prefix,
//   directory or glob entries; every entry needs a reason; the allowlist is scanned like any other file.
// Low-entropy placeholders (hex with <= 4 distinct digits, UUIDs with <= 10, synthetic user names) are not findings.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const B32 = '[02-9ac-hj-np-z]';
const NH = '(?<![0-9a-f])'; // not preceded / followed by a hex digit
const NT = '(?![0-9a-f])';
const SYNTH = /^(?:user|users|x|y|z|u|me|you|test|tester|foo|bar|baz|real|runner|agent|alice|bob|carol|dave|someone|name|username|home|host|example|project|proj|a|b|c|o|root|vagrant|ubuntu|node|ci|runneradmin|administrator)$/i;
const lowEntropy = (hex, n) => new Set(hex.toLowerCase().replace(/[^0-9a-f]/g, '')).size <= n;
const hexCore = (s) => s.replace(/^0x/i, '').replace(/^0[23](?=[0-9a-f]{64}$)/i, '');

export const BUILTIN = [
  ['nsec', new RegExp(`nsec1${B32}{20,}`, 'gi')],
  ['npub', new RegExp(`npub1${B32}{20,}`, 'gi')],
  ['token', new RegExp([
    'gh[pousr]_[A-Za-z0-9]{20,}', 'github_pat_[A-Za-z0-9_]{20,}', 'sk-[A-Za-z0-9_-]{20,}', 'AKIA[0-9A-Z]{16}', 'xox[abprs]-[A-Za-z0-9-]{10,}',
    'glpat-[A-Za-z0-9_-]{16,}', 'AIza[0-9A-Za-z_-]{30,}',
  ].join('|'), 'g')],
  ['private-key', new RegExp('BEGIN [A-Z ]*PRIVATE ' + 'KEY', 'g')],
  // 64-hex, optionally with a 0x prefix or the 02/03 compressed-key prefix; no word boundary, so `id_<hex>` and `key_<hex>` match.
  ['hex64', new RegExp(`${NH}(?:0x)?(?:0[23])?[0-9a-f]{64}${NT}`, 'gi'), (m) => lowEntropy(hexCore(m), 4)],
  ['hex128', new RegExp(`${NH}(?:0x)?[0-9a-f]{128}${NT}`, 'gi'), (m) => lowEntropy(hexCore(m), 4)],
  ['uuid', /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi, (m) => lowEntropy(m, 10)],
  ['personal-path', /(?:\/home\/|\/Users\/|[A-Za-z]:[\\/]+Users[\\/]+)([^\\/\s"'`$<>|:()\[\]{},;]+)/gi, (m, g1) => SYNTH.test(g1) || /^[.\-_~]*$/.test(g1)],
  ['session-ref', /\.claude\/projects\/|MEMORY\.md|session [0-9a-f]{8}(?![0-9a-f])/gi],
];

export function loadDenylist(path) {
  if (!path) return [];
  if (!existsSync(path)) throw new Error('denylist file not found');
  const rules = [];
  readFileSync(path, 'utf8').split('\n').forEach((raw, i) => {
    const l = raw.trim();
    if (!l || l.startsWith('#')) return;
    try { rules.push(['denylist', new RegExp(l, 'gi')]); } catch { throw new Error(`denylist line ${i + 1}: invalid regex`); }
  });
  return rules;
}

const sha = (b) => createHash('sha256').update(b).digest('hex');
export function validateAllow(allow) {
  if (!Array.isArray(allow)) throw new Error('allowlist: "allow" must be an array');
  allow.forEach((a, i) => {
    const bad = (why) => { throw new Error(`allowlist entry ${i + 1}: ${why}`); };
    if (!a || typeof a.path !== 'string' || !a.path || typeof a.rule !== 'string' || !a.rule) bad('needs path and rule');
    if (/[*?]|\/$/.test(a.path)) bad('prefix, directory and glob paths are not allowed');
    if (typeof a.reason !== 'string' || !a.reason.trim()) bad('needs a reason');
    const kinds = ['match', 'match_sha256', 'file_sha256'].filter((k) => a[k] !== undefined);
    if (kinds.length !== 1) bad('needs exactly one of match, match_sha256, file_sha256');
    if (a.match !== undefined && (typeof a.match !== 'string' || a.match.length < 8)) bad('match must be an exact token of >= 8 chars');
    if (a.match_sha256 !== undefined && !/^[0-9a-f]{64}$/.test(a.match_sha256)) bad('match_sha256 must be a sha256 hex');
    if (a.file_sha256 !== undefined && !/^[0-9a-f]{64}$/.test(a.file_sha256)) bad('file_sha256 must be a sha256 hex');
    if (a.line !== undefined && !(Number.isInteger(a.line) && a.line > 0)) bad('line must be a positive integer');
  });
  return allow;
}

// Findings in one text; each is {line, rule}. Callers print only rule/location.
export function scanText(rel, text, rules, allow, fileHash) {
  const found = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    for (const [name, re, ignore] of rules) {
      for (const m of lines[i].matchAll(re)) {
        if (ignore && ignore(m[0], m[1])) continue;
        const tok = m[0];
        const ok = allow.some((a) => a.path === rel && a.rule === name
          && (a.line === undefined || a.line === i + 1)
          && (a.file_sha256 !== undefined ? a.file_sha256 === fileHash : a.match !== undefined ? a.match === tok : a.match_sha256 === sha(tok)));
        if (!ok) found.push({ line: i + 1, rule: name });
      }
    }
  }
  return found;
}

function listFiles(root, paths) {
  try {
    const out = execFileSync('git', ['-C', root, 'ls-files', '-z', '--', ...paths], { maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] });
    const l = out.toString('utf8').split('\0').filter(Boolean);
    if (l.length) return l.sort();
  } catch { /* not a git checkout: walk */ }
  const acc = [];
  const walk = (rel) => {
    const abs = join(root, rel); let st; try { st = lstatSync(abs); } catch { return; }
    if (st.isDirectory()) { if (/(^|\/)(node_modules|\.git)$/.test(rel)) return; for (const e of readdirSync(abs)) walk(rel ? `${rel}/${e}` : e); } else acc.push(rel);
  };
  for (const p of paths) walk(p);
  return acc.sort();
}

export function scan(root, { denylistPath, allow = [], paths = ['.'], allowRel = 'tools/scrub-allowlist.json' } = {}) {
  validateAllow(allow);
  // The allowlist's own sha256 fields are hex64-shaped: excuse exactly those tokens, in that file only.
  const selfAllow = allow.flatMap((a) => [a.match_sha256, a.file_sha256].filter(Boolean)).map((h) => ({ path: allowRel, rule: 'hex64', match: h }));
  const allowFull = [...allow, ...selfAllow];
  const rules = [...BUILTIN, ...loadDenylist(denylistPath)];
  const findings = []; let skipped = 0;
  listFiles(root, paths).forEach((rel, idx) => {
    const nameHits = scanText(rel, rel, rules, [], '');
    const shown = nameHits.length ? `<file #${idx + 1}>` : rel;   // a file whose NAME is a finding is shown by index
    for (const h of nameHits) findings.push({ file: shown, line: 0, rule: `name:${h.rule}` });
    const p = join(root, rel);
    let st; try { st = lstatSync(p); } catch { return; }          // listed by git but absent from the work tree
    if (st.isSymbolicLink()) { skipped++; findings.push({ file: shown, line: 0, rule: 'skipped:symlink', note: true }); return; }
    if (!st.isFile()) return;
    let buf; try { buf = readFileSync(p); } catch { findings.push({ file: shown, line: 0, rule: 'skipped:unreadable' }); return; }
    const fileHash = sha(buf);
    const views = [buf.toString('latin1')];
    if (buf.includes(0)) views.push(buf.toString('utf16le'));
    const seen = new Set();
    for (const v of views) for (const h of scanText(rel, v, rules, allowFull, fileHash)) {
      const k = `${h.line}:${h.rule}`;
      if (!seen.has(k)) { seen.add(k); findings.push({ file: shown, ...h }); }
    }
  });
  return findings;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d; };
  const root = resolve(opt('--root', join(dirname(fileURLToPath(import.meta.url)), '..')));
  const report = argv.includes('--report');
  try {
    const ap = opt('--allowlist', join(root, 'tools/scrub-allowlist.json'));
    let allow = [];
    if (existsSync(ap)) { let j; try { j = JSON.parse(readFileSync(ap, 'utf8')); } catch { throw new Error('unreadable allowlist'); } allow = j.allow; }
    const paths = opt('--paths', 'test,lib,tools,schemas,docs/a2a-threads.md').split(',').filter(Boolean);
    const findings = scan(root, { denylistPath: opt('--denylist', process.env.A2A_SCRUB_DENYLIST || ''), allow, paths, allowRel: relative(root, ap).split(sep).join('/') });
    for (const f of findings) console.log(`${f.file}:${f.line}: ${f.rule}`);
    const blocking = findings.filter((f) => !f.note).length;
    console.log(blocking || findings.length ? `scrub-check: ${blocking} finding(s)${findings.length - blocking ? `, ${findings.length - blocking} skipped` : ''}${report ? ' (report mode)' : ''}` : 'scrub-check: clean');
    process.exitCode = !report && blocking ? 1 : 0;
  } catch (e) {
    console.error(`scrub-check: ${e instanceof SyntaxError ? 'unreadable allowlist' : e.message}`);
    process.exitCode = 2;
  }
}
