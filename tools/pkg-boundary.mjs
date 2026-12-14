#!/usr/bin/env node
// pkg-boundary.mjs — package-boundary check: every lib/ module belongs to one package (packages.manifest.json) and may import only the
// packages its own package allows (core -> core; a plugin -> core + itself). The one exception is a declared seam (lib/a2a-plugins.mjs).
//   node tools/pkg-boundary.mjs [--root DIR] [--manifest FILE]      exit 0 clean, 1 violations, 2 usage/manifest error
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, resolve, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2); const opt = {};
for (let i = 0; i < argv.length; i += 2) { if (!argv[i].startsWith('--') || argv[i + 1] === undefined) { console.error('usage: pkg-boundary.mjs [--root DIR] [--manifest FILE]'); process.exit(2); } opt[argv[i].slice(2)] = argv[i + 1]; }
const ROOT = resolve(opt.root || join(HERE, '..'));
const manifestFile = resolve(opt.manifest || join(ROOT, 'packages.manifest.json'));

let M;
try { M = JSON.parse(readFileSync(manifestFile, 'utf-8')); } catch (e) { console.error(`pkg-boundary: cannot read ${manifestFile}: ${e.message}`); process.exit(2); }
const rx = (g) => new RegExp(`^${g.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*/g, '[^/]*')}$`);
const rules = Object.entries(M.packages || {}).flatMap(([pkg, globs]) => globs.map((g) => ({ pkg, re: rx(g) })));
const pkgOf = (rel) => { for (const r of rules) if (r.re.test(rel)) return r.pkg; return M.default || 'core'; };

const walk = (d) => { const out = []; for (const n of readdirSync(d).sort()) { const f = join(d, n); const st = statSync(f); if (st.isDirectory()) out.push(...walk(f)); else if (/\.mjs$/.test(n)) out.push(f); } return out; };
const SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|^\s*import\s+)(['"])(\.{1,2}\/[^'"]+)\1/gm;
const rel = (f) => relative(ROOT, f).split(sep).join('/');

const violations = [];
for (const dir of M.scan || ['lib']) {
  const abs = join(ROOT, dir); if (!existsSync(abs)) continue;
  for (const f of walk(abs)) {
    const from = rel(f); const fp = pkgOf(from); const allowed = new Set((M.allow || {})[fp] || [fp]);
    const seam = new Set(((M.seams || {})[from]) || []);
    const text = readFileSync(f, 'utf-8');
    for (const m of text.matchAll(SPEC)) {
      const to = rel(resolve(dirname(f), m[2])); const tp = pkgOf(to);
      if (!allowed.has(tp) && !seam.has(tp)) violations.push(`${from} (${fp}) imports ${to} (${tp})`);
    }
  }
}
if (violations.length) { console.error(`pkg-boundary: ${violations.length} violation(s)`); for (const v of violations) console.error(`  ${v}`); process.exit(1); }
console.log('pkg-boundary: ok');
