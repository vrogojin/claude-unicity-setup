#!/usr/bin/env node
// pkg-boundary.mjs — package-boundary check, FAIL CLOSED. Every scanned source file belongs to one package (pkg-boundary.json) and may import
// only the packages its own package allows (core -> core; a plugin -> core + itself). A declared seam (lib/a2a-plugins.mjs) is the one exception.
//   node tools/pkg-boundary.mjs [--root DIR] [--manifest FILE]      exit 0 clean, 1 violations, 2 usage / manifest error
//
// What is checked, per file under the manifest's `scan` dirs (.mjs .js .cjs .mts; `scanOptional` dirs are skipped only when absent):
//   * static imports, `export ... from`, side-effect imports (`import './x'`, `import'./x'`, `;import './x'`), literal `import('./x')`, literal `require('./x')`;
//   * specifiers are normalised first: `?query` / `#hash` stripped, `file://` URLs converted to paths, extension-less targets completed, bare specifiers
//     that resolve to a file of this repo (root-relative, lib/-relative, file-relative) are classified like relative ones;
//   * anything that cannot be resolved statically is a violation unless the file is listed in the manifest's `dynamicAllow`: a non-literal
//     `import(...)` / `require(...)`, any `createRequire`, `new URL(<file path>)` or `new URL(..., import.meta.url)`.
// Comments and string bodies are removed by a small tokenizer before scanning, so `// from './x'` or a template holding source text cannot cause a false
// positive. Known limit: the tokenizer decides regex-vs-division from the previous token (a heuristic); a file it cannot tokenise (unterminated
// string/comment/regex) is a violation, never a silent pass. Ids passed through eval / Function / child-process `node -e` are out of scope.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, resolve, dirname, relative, sep, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const die = (msg, code = 2) => { console.error(`pkg-boundary: ${msg}`); process.exit(code); };
const argv = process.argv.slice(2); const opt = {};
for (let i = 0; i < argv.length; i += 2) { if (!argv[i].startsWith('--') || argv[i + 1] === undefined) die('usage: pkg-boundary.mjs [--root DIR] [--manifest FILE]'); opt[argv[i].slice(2)] = argv[i + 1]; }
const ROOT = resolve(opt.root || join(HERE, '..'));
const manifestFile = resolve(opt.manifest || join(ROOT, 'pkg-boundary.json'));

// ---- manifest: strict shape; a foreign / empty / partial file is an error, never "everything is core" ----
let M;
try { M = JSON.parse(readFileSync(manifestFile, 'utf-8')); } catch (e) { die(`cannot read ${manifestFile}: ${e.message}`); }
const KEYS = new Set(['kind', 'version', 'comment', 'scan', 'scanOptional', 'default', 'packages', 'allow', 'seams', 'dynamicAllow']);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const strs = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string' && x);
if (!isObj(M)) die('the manifest must be a JSON object');
if (M.kind !== 'pkg-boundary') die(`not a pkg-boundary manifest (kind must be "pkg-boundary", got ${JSON.stringify(M.kind)}): refusing to treat every file as core`);
if (M.version !== 1) die('unsupported manifest version (expected 1)');
for (const k of Object.keys(M)) if (!KEYS.has(k)) die(`unknown manifest key "${k}"`);
if (!strs(M.scan) || !M.scan.length) die('"scan" must be a non-empty list of directories');
if (M.scanOptional !== undefined && !strs(M.scanOptional)) die('"scanOptional" must be a list of directories');
if (typeof M.default !== 'string' || !M.default) die('"default" must name the default package');
if (!isObj(M.packages) || !Object.keys(M.packages).length) die('"packages" must be a non-empty object');
for (const [p, g] of Object.entries(M.packages)) if (!strs(g) || !g.length) die(`packages.${p} must be a non-empty list of path patterns`);
if (!isObj(M.allow)) die('"allow" must be an object');
const KNOWN = new Set([M.default, ...Object.keys(M.packages)]);
for (const p of KNOWN) if (!strs(M.allow[p]) || !M.allow[p].length || !M.allow[p].every((x) => KNOWN.has(x))) die(`allow.${p} must be a non-empty list of known packages`);
if (M.seams !== undefined) { if (!isObj(M.seams)) die('"seams" must be an object'); for (const [f, l] of Object.entries(M.seams)) if (!strs(l) || !l.every((x) => KNOWN.has(x))) die(`seams.${f} must list known packages`); }
if (M.dynamicAllow !== undefined) { if (!isObj(M.dynamicAllow)) die('"dynamicAllow" must be an object {file: reason}'); for (const [f, r] of Object.entries(M.dynamicAllow)) if (typeof r !== 'string' || !r) die(`dynamicAllow.${f} needs a reason string`); }
const optional = new Set(M.scanOptional || []);
for (const d of M.scan) { const p = join(ROOT, d); if (!existsSync(p) || !statSync(p).isDirectory()) die(`scan entry "${d}" is not a directory under ${ROOT} (list it in scanOptional if it may be absent)`); }

const rx = (g) => new RegExp(`^${g.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*/g, '[^/]*')}$`);
const rules = Object.entries(M.packages).flatMap(([pkg, globs]) => globs.map((g) => ({ pkg, re: rx(g) })));
const pkgOf = (rel) => { for (const r of rules) if (r.re.test(rel)) return r.pkg; return M.default; };
const rel = (f) => relative(ROOT, f).split(sep).join('/');
const EXT = /\.(mjs|js|cjs|mts)$/;
// scans source files by extension, plus extensionless executables with a node shebang (bin/a2a)
const walk = (d) => { const out = []; for (const n of readdirSync(d).sort()) { if (n === 'node_modules' || n.startsWith('.')) continue; const f = join(d, n); const st = statSync(f); if (st.isDirectory()) out.push(...walk(f)); else if (EXT.test(n) || (!/\./.test(n) && /^#!.*\bnode\b/.test(readFileSync(f, 'utf-8').slice(0, 120)))) out.push(f); } return out; };

// ---- tokenizer: drops comments, replaces every string/template literal by a placeholder, keeps the values ----
const REGEX_AFTER = /[(,=:[!&|?{};+\-*%<>~^]$|(^|[^\w$.])(return|typeof|case|void|delete|in|of|new|throw|else|do)$/;
function strip(src) {
  const strings = []; const n = src.length; let i = 0;
  const ph = (value, dynamic) => { strings.push({ value, dynamic }); return `\u0001${strings.length - 1}\u0001`; };
  const line = () => src.slice(0, i).split('\n').length;
  const fail = (what) => { throw new Error(`${what} at line ${line()}`); };
  // run(nested): tokenise code until EOF (top level) or until the `}` closing a template `${` (nested); returns the code with literals replaced
  function run(nested) {
    let out = ''; let depth = 0;
    while (i < n) {
      const c = src[i]; const d = src[i + 1];
      if (c === '/' && d === '/') { while (i < n && src[i] !== '\n') i++; continue; }
      if (c === '/' && d === '*') { const e = src.indexOf('*/', i + 2); if (e < 0) fail('unterminated block comment'); out += ' '; i = e + 2; continue; }
      if (c === '"' || c === "'") { const at = i; let j = i + 1; let v = ''; while (j < n && src[j] !== c) { if (src[j] === '\\') { v += src[j + 1] ?? ''; j += 2; } else if (src[j] === '\n') { i = at; fail('unterminated string'); } else v += src[j++]; } if (j >= n) { i = at; fail('unterminated string'); } out += ph(v, false); i = j + 1; continue; }
      if (c === '`') {
        const at = i; i++; let v = ''; let dyn = false;
        while (i < n && src[i] !== '`') {
          if (src[i] === '\\') { v += src[i + 1] ?? ''; i += 2; continue; }
          if (src[i] === '$' && src[i + 1] === '{') { dyn = true; i += 2; run(true); continue; }   // run() leaves i after the closing }
          v += src[i++];
        }
        if (i >= n) { i = at; fail('unterminated template literal'); }
        i++; out += ph(v, dyn); continue;
      }
      if (c === '{') { depth++; out += c; i++; continue; }
      if (c === '}') { if (nested && depth === 0) { i++; return out; } depth--; out += c; i++; continue; }
      if (c === '/') {
        const prev = out.replace(/\s+$/, '');
        if (prev === '' || REGEX_AFTER.test(prev)) {
          const at = i; let j = i + 1; let cls = false;
          while (j < n && (cls || src[j] !== '/')) { if (src[j] === '\n') { i = at; fail('unterminated regular expression'); } if (src[j] === '\\') j++; else if (src[j] === '[') cls = true; else if (src[j] === ']') cls = false; j++; }
          if (j >= n) { i = at; fail('unterminated regular expression'); }
          j++; while (/[a-z]/i.test(src[j] || '')) j++;
          out += ' 0 '; i = j; continue;
        }
      }
      out += c; i++;
    }
    if (nested) fail('unterminated template substitution');
    return out;
  }
  try { return { code: run(false), strings }; } catch (e) { return { error: e.message }; }
}

// ---- specifier -> repo-relative target (or null when it is outside this repo / a builtin / an external package) ----
const strip2 = (s) => s.replace(/[?#].*$/, '');
function target(spec, fromFile) {
  const isUrl = typeof spec === 'string' && spec.startsWith('file:');
  const outside = (r) => r.startsWith('..') || isAbsolute(r);   // another drive on Windows: relative() returns an absolute path
  const out = (r) => (isUrl ? { bad: `file URL points outside the repository: ${spec.slice(0, 80)}` } : null);   // fail closed for file:// URLs
  let s = spec; if (!s || s.startsWith('node:') || /^data:|^https?:/.test(s)) return null;
  if (s.startsWith('file:')) { try { s = fileURLToPath(s); } catch { return { bad: `unparseable file URL ${spec.slice(0, 60)}` }; } } else s = strip2(s);
  const cands = isAbsolute(s) ? [s] : /^\.{1,2}\//.test(s) ? [resolve(dirname(fromFile), s)] : [resolve(dirname(fromFile), s), resolve(ROOT, s), resolve(ROOT, 'lib', s)];
  for (const c of cands) for (const e of ['', '.mjs', '.js', '.cjs', '.mts', '/index.mjs', '/index.js']) { const f = c + e; try { if (statSync(f).isFile()) { const r = relative(ROOT, f); return outside(r) ? out(r) : { rel: r.split(sep).join('/') }; } } catch { /* try the next candidate */ } }
  if (/^\.{1,2}\//.test(s) || isAbsolute(s)) { const r = relative(ROOT, cands[0]); return outside(r) ? out(r) : { rel: r.split(sep).join('/') }; }   // unresolvable relative path: still classified by its name
  return null;
}

const violations = []; const seenFiles = [];
const V = (from, msg) => violations.push(`${from}: ${msg}`);
const STR = '\\u0001(\\d+)\\u0001';
const reFrom = new RegExp(`\\bfrom\\s*${STR}`, 'g');
const reSide = new RegExp(`(?:^|[^\\w$.])import\\s*${STR}`, 'g');
const reDynLit = new RegExp(`(?:^|[^\\w$.])import\\s*\\(\\s*${STR}\\s*[,)]`, 'g');
const reReqLit = new RegExp(`(?:^|[^\\w$.])require\\s*\\(\\s*${STR}\\s*[,)]`, 'g');
const reDynAny = /(?:^|[^\w$.])import\s*\(/g;
const reReqAny = /(?:^|[^\w$.])require\s*\(/g;
const reNewUrl = new RegExp(`new\\s+URL\\s*\\(\\s*(?:${STR}|([^,)]*))`, 'g');

for (const dir of [...M.scan, ...optional]) {
  const abs = join(ROOT, dir); if (!existsSync(abs)) { if (optional.has(dir)) continue; die(`scan dir ${dir} disappeared`); }
  for (const f of walk(abs)) {
    const from = rel(f); seenFiles.push(from); const fp = pkgOf(from); const allowed = new Set(M.allow[fp]); const seam = new Set((M.seams || {})[from] || []);
    const tk = strip(readFileSync(f, 'utf-8')); if (tk.error) { V(from, `cannot tokenise (${tk.error}): fail closed`); continue; }
    const { code, strings } = tk; const dynOk = !!(M.dynamicAllow || {})[from];
    const check = (spec, dynamic) => {
      if (dynamic) { if (!dynOk) V(from, 'dynamic specifier with ${...} (not statically resolvable; list the file in dynamicAllow if intended)'); return; }
      const t = target(spec, f); if (!t) return; if (t.bad) { V(from, t.bad); return; }
      const tp = pkgOf(t.rel); if (!allowed.has(tp) && !seam.has(tp)) V(from, `(${fp}) imports ${t.rel} (${tp})`);
    };
    for (const re of [reFrom, reSide, reDynLit, reReqLit]) for (const m of code.matchAll(re)) { const s = strings[Number(m[1])]; check(s.value, s.dynamic); }
    // non-literal forms: every import( / require( that the literal patterns above did not consume
    const litDyn = new Set([...code.matchAll(reDynLit)].map((m) => m.index)); const litReq = new Set([...code.matchAll(reReqLit)].map((m) => m.index));
    for (const m of code.matchAll(reDynAny)) if (!litDyn.has(m.index) && !dynOk) V(from, 'non-literal import() (not statically resolvable; list the file in dynamicAllow if intended)');
    for (const m of code.matchAll(reReqAny)) if (!litReq.has(m.index) && !dynOk) V(from, 'non-literal require() (not statically resolvable; list the file in dynamicAllow if intended)');
    if (/\bcreateRequire\b/.test(code) && !dynOk) V(from, 'createRequire (resolves modules outside the checked import forms; list the file in dynamicAllow if intended)');
    for (const m of code.matchAll(reNewUrl)) {
      const lit1 = m[1] !== undefined ? strings[Number(m[1])] : null; const rest = code.slice(m.index, m.index + 200);
      const isFileRef = /import\.meta\.url/.test(rest.split(')')[0] || '') || (lit1 && (/^\.{1,2}\//.test(lit1.value) || /^file:/.test(lit1.value) || EXT.test(lit1.value)));
      if (!isFileRef) continue;
      if (lit1 && !lit1.dynamic && !/import\.meta\.url/.test(rest.split(')')[0])) { check(lit1.value, false); continue; }
      if (!dynOk) V(from, 'new URL(<file>) / new URL(..., import.meta.url) names a file outside the checked import forms (list the file in dynamicAllow if intended)');
    }
  }
}
if (!seenFiles.length) die('no source files found under the scan dirs: refusing to report ok', 2);
if (violations.length) { console.error(`pkg-boundary: ${violations.length} violation(s)`); for (const v of violations) console.error(`  ${v}`); process.exit(1); }
console.log(`pkg-boundary: ok (${seenFiles.length} files)`);
