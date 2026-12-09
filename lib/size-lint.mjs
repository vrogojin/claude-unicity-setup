#!/usr/bin/env node
// size-lint.mjs — ratcheting file-size lint: docs/size-baseline.json records the line count of every lib module, hook script and setup.sh.
// A file may shrink but never grow past its recorded size, and a new file must be recorded; the baseline changes only by the explicit
// `--update` command (which refuses to RAISE a recorded size unless `--allow-growth` is also given, so a ratchet-up is a deliberate act).
//
//   node lib/size-lint.mjs                  check: exit 1 on growth or an unrecorded file; says so when files shrank
//   node lib/size-lint.mjs --update         rewrite the baseline (records shrinkage and new files; refuses growth)
//   node lib/size-lint.mjs --update --allow-growth
//   --update refuses to proceed over a malformed baseline unless --force-malformed is also given
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync, realpathSync } from 'node:fs';
import { join, dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(process.env.SIZE_LINT_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..'));
const BASELINE = join(ROOT, 'docs', 'size-baseline.json');

function walk(dir, ext, out = []) {
  if (!existsSync(dir)) return out;
  for (const n of readdirSync(dir).sort()) {
    const p = join(dir, n); const st = statSync(p);
    if (st.isDirectory()) { if (n !== 'node_modules' && n !== 'test') walk(p, ext, out); }
    else if (ext.some((e) => n.endsWith(e))) out.push(p);
  }
  return out;
}
const lines = (f) => { const s = readFileSync(f, 'utf-8'); return s === '' ? 0 : s.split('\n').length - (s.endsWith('\n') ? 1 : 0); };

// Line count of every lib module, hook script and setup.sh under root, keyed by repo-relative path and sorted.
export function measure(root = ROOT) {
  const files = [...walk(join(root, 'lib'), ['.mjs']), ...walk(join(root, 'claude_conf', 'hooks'), ['.sh']), join(root, 'setup.sh')].filter((f) => existsSync(f));
  const out = {}; for (const f of files) out[relative(root, f).split('\\').join('/')] = lines(f);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}
// Diffs a recorded baseline against current sizes into grew/added (both fail the lint) and shrank/removed (informational).
export function compare(base, cur) {
  const grew = [], added = [], shrank = [], removed = [];
  for (const [f, n] of Object.entries(cur)) { if (!(f in base)) added.push([f, n]); else if (n > base[f]) grew.push([f, base[f], n]); else if (n < base[f]) shrank.push([f, base[f], n]); }
  for (const f of Object.keys(base)) if (!(f in cur)) removed.push(f);
  return { grew, added, shrank, removed };
}
const read = () => { try { return JSON.parse(readFileSync(BASELINE, 'utf-8')); } catch { return null; } };
// A baseline must be a plain object whose values are finite non-negative integers; anything else is returned as a problem string (fail closed).
export function baselineProblem(b) {
  if (b === null || typeof b !== 'object' || Array.isArray(b)) return 'not a plain JSON object';
  for (const [k, v] of Object.entries(b)) if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) return `entry ${JSON.stringify(k)} is ${JSON.stringify(v)}, not a non-negative integer`;
  return null;
}

const isMain = (() => { try { return realpathSync(process.argv[1] || '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return resolve(process.argv[1] || '') === fileURLToPath(import.meta.url); } })();
if (isMain) {
  const args = process.argv.slice(2); const cur = measure(); const base = read();
  const bad = base === null ? null : baselineProblem(base);
  if (bad && !(args.includes('--update') && args.includes('--force-malformed'))) {
    console.error(`size-lint: docs/size-baseline.json is malformed (${bad}); fix it or, to overwrite it, run --update --force-malformed`); process.exit(1);
  }
  if (args.includes('--update')) {
    const c = base && !bad ? compare(base, cur) : { grew: [], added: [], shrank: [], removed: [] };
    if (c.grew.length && !args.includes('--allow-growth')) { console.error(`size-lint: refusing to raise recorded sizes without --allow-growth:\n${c.grew.map(([f, a, b]) => `  ${f}: ${a} -> ${b}`).join('\n')}`); process.exit(1); }
    writeFileSync(BASELINE, `${JSON.stringify(cur, null, 2)}\n`); console.log(`size-lint: baseline updated (${Object.keys(cur).length} files)`); process.exit(0);
  }
  if (!base) { console.error('size-lint: docs/size-baseline.json is missing or unreadable: run node lib/size-lint.mjs --update'); process.exit(1); }
  const c = compare(base, cur);
  for (const [f, a, b] of c.shrank) console.log(`size-lint: ${f} shrank ${a} -> ${b} (run --update to ratchet the baseline down)`);
  for (const f of c.removed) console.log(`size-lint: ${f} no longer exists (run --update to drop it)`);
  if (c.grew.length || c.added.length) {
    for (const [f, a, b] of c.grew) console.error(`size-lint: ${f} grew past its recorded size: ${a} -> ${b}`);
    for (const [f, n] of c.added) console.error(`size-lint: ${f} (${n} lines) is not in the baseline: record it with --update`);
    process.exit(1);
  }
  console.log(`size-lint: ok (${Object.keys(cur).length} files${c.shrank.length ? `, ${c.shrank.length} shrank` : ''})`);
}
