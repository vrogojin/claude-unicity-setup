// codemap-exports.mjs — export and explanation extraction for lib/gen-codemap.mjs (split out to keep the generator small). Pure: source text in, data out.
//
// EXPLANATION CONVENTION (strict; every export in a map-covered file needs one, a test fails otherwise):
//   the line IMMEDIATELY above the export is a single-line comment holding the explanation: `// what it does and why` or `/** what it does and why */`.
//   A `//` explanation must be a standalone line (the line above it is not another `//` line: the tail of a multi-line block is a fragment);
//   put a `/** ... */` line directly above the export when a longer `//` block already sits there. At least 2 words and 10 characters; tool directives (eslint, @ts-, prettier, TODO) do not count. A blank line above the export means no explanation.
//   One comment covers every name its declaration exports (`export const a = 1, b = 2;`, `export { a, b };`, `export { x } from './m.mjs';`).
//   For `export { local }` lists the comment above the local declaration (`function local`) wins per name over the one above the list.
//   Class members and non-exported helpers need no explanation.
const COMMENT = /^\s*(?:\/\/\s?(.*?)|\/\*\*\s*(.*?)\s*\*\/)\s*$/;
const DIRECTIVE = /^(?:eslint|@ts-|prettier|istanbul|c8\b|todo\b|fixme\b|-{3,}|={3,})/i;
const DECL = '(?:async\\s+)?(?:function\\*?|class|const|let|var)';

// The explanation held by the comment on line i-1, or null.
export function explanationAbove(lines, i) {
  const m = i > 0 ? COMMENT.exec(lines[i - 1]) : null; const t = m ? (m[1] ?? m[2] ?? '').trim() : '';
  if (m && m[1] !== undefined && i > 1 && /^\s*\/\//.test(lines[i - 2])) return null; // the tail of a multi-line `//` block is a fragment, not an explanation: use a `/** */` line
  return t.length >= 10 && t.split(/\s+/).length >= 2 && !DIRECTIVE.test(t) ? t : null;
}
function declaredNames(rest) { // `a = 1, b = [2, 3]` -> ['a','b'] (top-level commas of the first line only)
  const out = []; let depth = 0, cur = '';
  for (const c of rest.replace(/\s\/\/.*$/, '')) { /* a trailing line comment may contain commas */ if ('([{'.includes(c)) depth++; else if (')]}'.includes(c)) depth--; if (c === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += c; }
  out.push(cur); return out.map((p) => /^\s*([A-Za-z0-9_$]+)/.exec(p)?.[1]).filter(Boolean);
}
// Every exported name of a module with its explanation: [{ name, explanation }] sorted by name; explanation is null when missing.
export function exportDecls(src) {
  const lines = src.split(/\r?\n/); const res = new Map();
  const add = (name, explanation) => { if (name && (!res.has(name) || (explanation && !res.get(name)))) res.set(name, explanation); };
  const localDoc = (name) => { const re = new RegExp(`^${DECL}\\s+${name.replace(/\$/g, '\\$')}\\b`); const j = lines.findIndex((l) => re.test(l)); return j >= 0 ? explanationAbove(lines, j) : null; };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]; const doc = explanationAbove(lines, i); let m;
    if ((m = new RegExp(`^export\\s+${DECL}\\s+([A-Za-z0-9_$]+)(.*)$`).exec(l))) {
      const names = /^export\s+(?:const|let|var)\b/.test(l) ? declaredNames(l.replace(/^export\s+(?:const|let|var)\s+/, '')) : [m[1]];
      for (const n of names) add(n, doc);
    } else if (/^export\s+default\b/.test(l)) add('default', doc);
    else if (/^export\s*\{/.test(l)) {
      let j = i, body = l; while (!/\}/.test(body) && j + 1 < lines.length) body += ` ${lines[++j]}`;
      const inner = /\{([^}]*)\}/.exec(body)[1]; const fromMod = /\}\s*from\s/.test(body);
      for (const part of inner.split(',')) { const [local, ...as] = part.trim().split(/\s+as\s+/); const n = (as.pop() || local || '').trim(); if (n) add(n, (fromMod ? null : localDoc(local.trim())) || doc); }
    }
  }
  return [...res].map(([name, explanation]) => ({ name, explanation })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
function expandBraces(s) { const m = /\{([^}]*)\}/.exec(s); return m ? m[1].split(',').flatMap((a) => expandBraces(s.slice(0, m.index) + a + s.slice(m.index + m[0].length))) : [s]; }
// AGENTS.md "lib/ modules" table -> Map<lib-relative file, spec cell>; `{a,b,c}` braces in the file cell are expanded.
export function specsFromAgents(md) {
  const out = new Map(); let inTable = false;
  for (const l of md.split(/\r?\n/)) {
    if (/^##\s+lib\/ modules/.test(l)) { inTable = true; continue; } if (inTable && /^##\s/.test(l)) break; if (!inTable || !l.startsWith('|')) continue;
    const cells = l.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim()); if (cells.length < 3 || !cells[2] || /^-+$/.test(cells[2]) || cells[2] === 'Spec') continue;
    for (const f of [...cells[0].matchAll(/`([^`]+)`/g)].map((x) => x[1])) for (const p of expandBraces(f)) out.set(p, cells[2]);
  }
  return out;
}
