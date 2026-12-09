// codemap-exports.mjs — export and explanation extraction for lib/gen-codemap.mjs (split out to keep the generator small). Pure: source text in, data out.
//
// EXPLANATION CONVENTION (strict; every export in a map-covered file needs one, a test fails otherwise):
//   * ONE export per statement, and the line IMMEDIATELY above it holds the explanation: a single-line `// what and why` or `/** what and why */`.
//     The `export` keyword must start its line. A statement that exports several names (`export const a = 1, b = 2;`, `export { a, b };`,
//     `export { a, b } from`) gives them NO explanation: split it. (`export { a, b }` without `from` is allowed when each local declaration
//     `function a` / `const b` carries its own explanation line.)
//   * A `//` explanation must be a standalone line (the line above it is not another `//` line: the tail of a multi-line block is a fragment);
//     put a `/** ... */` line directly above the export when a longer `//` block already sits there. At least 2 words and 10 characters; tool
//     directives (eslint, @ts-, prettier, TODO), copyright and licence lines do not count. A blank line above the export means no explanation.
//   * Only real comments count: text inside strings, template literals, regex literals or block comments is never read as code or as an explanation.
//   * The explanation says what the export does AND why it exists or which invariant it keeps; it must not promise more than the code does
//     (state conditions, platform limits and what the caller must still do) and must not narrate history (rounds, items, "now").
//   * Class members and non-exported helpers need no explanation.
// FAIL CLOSED: an `export` the tokenizer cannot classify throws (no silent omission). Syntax handled: function/async function/generator, class,
// const/let/var with identifier and destructuring bindings and several declarators (also across lines), `export default`, `export { }` with
// `as` and `from`, `export * from`, `export * as ns from`. test/codemap-fresh.test.mjs compares the result with the real module namespaces.
import { lex } from './codemap-lex.mjs';

const WORD = /[A-Za-z0-9_$]/;
const NOT_EXPLANATION = /^(?:eslint|@ts-|prettier|istanbul|c8\b|todo\b|fixme\b|copyright\b|\(c\)|@license|license\b|spdx|-{3,}|={3,})/i;
const ID = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const skipWs = (m, i) => { while (i < m.length && /\s/.test(m[i])) i++; return i; };
const readId = (m, i) => { let j = i; while (j < m.length && WORD.test(m[j])) j++; return m.slice(i, j); };
function matchClose(m, i) { // index of the bracket closing m[i]; masked text has no brackets inside literals
  let d = 0; for (let j = i; j < m.length; j++) { if ('([{'.includes(m[j])) d++; else if (')]}'.includes(m[j]) && --d === 0) return j; }
  throw new Error('unbalanced brackets');
}
// End of an initializer/default expression starting at i: the top-level `,` or `;` (or the ASI line end) that finishes it.
function skipExpr(m, i, stops) {
  let d = 0;
  for (; i < m.length; i++) {
    const c = m[i];
    if ('([{'.includes(c)) d++;
    else if (')]}'.includes(c)) { if (d === 0) return i; d--; }
    else if (d === 0 && stops.includes(c)) return i;
    else if (d === 0 && c === '\n' && stops.includes(';')) { // statement-level ASI: continue only when the expression plainly continues
      let b = i - 1; while (b >= 0 && /\s/.test(m[b])) b--; const a = skipWs(m, i);
      if (!',=+-*/%&|^<>?:!~(.'.includes(m[b] || ';') && !'.,?:+-*/%&|^<>=([`'.includes(m[a] || ';')) return i;
    }
  }
  return i;
}
// Binding names of a destructuring pattern starting at s[i]; returns [names, indexAfter].
function pattern(s, i) {
  const names = []; i = skipWs(s, i);
  if (s[i] !== '{' && s[i] !== '[') { const id = readId(s, i); if (!ID.test(id)) throw new Error(`bad binding "${s.slice(i, i + 20)}"`); return [[id], i + id.length]; }
  const obj = s[i] === '{'; const close = obj ? '}' : ']'; i++;
  for (;;) {
    i = skipWs(s, i);
    if (s[i] === close) return [names, i + 1];
    if (s[i] === ',') { i++; continue; }
    if (s.startsWith('...', i)) { const [n, j] = pattern(s, i + 3); names.push(...n); i = j; continue; }
    if (obj) { // key | key = default | key: target [= default]
      let key;
      if (s[i] === '[') { i = matchClose(s, i) + 1; key = null; } else if (s[i] === '"' || s[i] === "'") { i = s.indexOf(s[i], i + 1) + 1; key = null; } else { key = readId(s, i); i += key.length; }
      i = skipWs(s, i);
      if (s[i] === ':') { const [n, j] = pattern(s, i + 1); names.push(...n); i = j; } else if (key) names.push(key); else throw new Error('computed key without target');
    } else { const [n, j] = pattern(s, i); names.push(...n); i = j; }
    i = skipWs(s, i); if (s[i] === '=') i = skipExpr(s, i + 1, ',' + close);
  }
}
// Names declared by `const|let|var` bindings starting at i: identifiers and destructuring, several declarators, across lines.
function declarators(m, i) {
  const names = [];
  for (;;) {
    const [n, j] = pattern(m, i); names.push(...n); i = skipWs(m, j);
    if (m[i] === '=') i = skipWs(m, skipExpr(m, i + 1, ',;'));
    if (m[i] === ',') { i++; continue; }
    return names;
  }
}

// Every exported name of a module: [{ name, explanation }] sorted by name; explanation is null when missing (and always for the names of a multi-name
// statement). `file` only labels errors. Throws on an `export` it cannot classify and on source that ends inside an unterminated string, template,
// regex or comment (the lexer lost sync, so the inventory cannot be trusted).
/** Lists every exported name of a module with its one-line explanation (null when missing); throws, naming the file, on an export it cannot classify or on source the lexer cannot follow to the end, so nothing is silently omitted. */
export function exportDecls(src, file = '') {
  const where = file ? `${file}: ` : '';
  const { masked: m, comments, unterminated } = lex(src); const lines = src.split(/\r?\n/);
  if (unterminated) throw new Error(`codemap: ${where}the source ends inside an unterminated ${unterminated}; the export inventory cannot be trusted`);
  const starts = [0]; for (let k = 0; k < src.length; k++) if (src[k] === '\n') starts.push(k + 1);
  const lineOf = (pos) => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= pos) lo = mid; else hi = mid - 1; } return lo; };
  const docs = new Map(); // line index -> { kind, text } of a comment that is the whole line
  for (const c of comments) {
    const l = lineOf(c.start); if (m.slice(starts[l], c.start).trim() !== '' || (c.block && (lineOf(c.end - 1) !== l || !c.text.startsWith('*') || m.slice(c.end, starts[l + 1] ?? m.length).trim() !== ''))) continue;
    docs.set(l, { kind: c.block ? 'jsdoc' : 'line', text: c.text.replace(/^\*/, '').trim() });
  }
  const explanationAbove = (l) => {
    const d = docs.get(l - 1); if (!d || (d.kind === 'line' && docs.get(l - 2)?.kind === 'line')) return null;
    return d.text.length >= 10 && d.text.split(/\s+/).length >= 2 && !NOT_EXPLANATION.test(d.text) ? d.text : null;
  };
  let localDecl = null; // identifier -> line index of its (non-exported) declaration, built once, only when an export list needs it
  const localDoc = (name) => {
    if (!localDecl) { localDecl = new Map(); const re = /^(?:async[ \t]+)?(?:function[ \t]*\*?|class|const|let|var)[ \t]+([A-Za-z0-9_$]+)/gm; /* column 0 only: a nested declaration of the same name is not the export */ for (let mt; (mt = re.exec(m));) if (!localDecl.has(mt[1])) localDecl.set(mt[1], lineOf(mt.index)); }
    return localDecl.has(name) ? explanationAbove(localDecl.get(name)) : null;
  };
  const res = new Map(); const add = (name, explanation, shared) => { if (!res.has(name)) res.set(name, { name, explanation: shared ? null : explanation }); };
  const re = /(?<![A-Za-z0-9_$.])export(?![A-Za-z0-9_$])/g;
  for (let mt; (mt = re.exec(m));) {
    const p = mt.index; const line = lineOf(p); let q = skipWs(m, p + 6);
    if (m[q] === ':' || m[q] === '(' || m[q] === ',' || m[q] === ')' || m[q] === '=') continue; // an object key / call named `export`, not a declaration
    const fail = (why) => { throw new Error(`codemap: ${where}cannot classify export at line ${line + 1} (${why}): ${lines[line].trim().slice(0, 100)}`); };
    const first = m.slice(starts[line], p).trim() === ''; const doc = first ? explanationAbove(line) : null;
    const word = readId(m, q);
    try {
      if (word === 'default') add('default', doc, false);
      else if (m[q] === '{') {
        const close = matchClose(m, q); const after = m.slice(skipWs(m, close + 1)).startsWith('from') && !WORD.test(m[skipWs(m, close + 1) + 4] || ''); const parts = m.slice(q + 1, close).split(',').map((x) => x.trim()).filter(Boolean);
        for (const part of parts) {
          const [local, ...as] = part.split(/\s+as\s+/); const name = (as.pop() || local).trim(); if (!name) fail('empty specifier');
          add(name, after ? doc : (parts.length === 1 ? doc : null) || localDoc(local.trim()), after && parts.length > 1);
        }
        re.lastIndex = close;
      } else if (m[q] === '*') {
        const r = /^\*\s*(?:as\s+([A-Za-z_$][\w$]*)\s+)?from\s*['"]/.exec(m.slice(q)); if (!r) fail('bad export *');
        const target = /from\s*(['"])([^'"\n]*)\1/.exec(src.slice(q)); add(r[1] || `* from ${target ? target[2] : '?'}`, doc, false);
      } else if (word === 'function' || word === 'async' || word === 'class') {
        let r = q; if (word === 'async') { r = skipWs(m, r + 5); if (readId(m, r) !== 'function') fail('async without function'); }
        if (readId(m, r) === 'class') r = skipWs(m, r + 5); else r = skipWs(m, r + 8);
        if (m[r] === '*') r = skipWs(m, r + 1);
        const name = readId(m, r); if (!ID.test(name)) fail('missing name'); add(name, doc, false);
      } else if (word === 'const' || word === 'let' || word === 'var') {
        const names = declarators(m, skipWs(m, q + word.length)); for (const n of names) add(n, doc, names.length > 1);
      } else fail('unknown form');
    } catch (e) { if (e.message.startsWith('codemap:')) throw e; fail(e.message); }
  }
  return [...res.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function expandBraces(s) { const x = /\{([^}]*)\}/.exec(s); return x ? x[1].split(',').flatMap((a) => expandBraces(s.slice(0, x.index) + a + s.slice(x.index + x[0].length))) : [s]; }
// Cells of one markdown table row; a `|` inside backticks or escaped as `\|` does not split.
function cellsOf(row) {
  const cells = []; let cur = '', code = false;
  for (let i = 0; i < row.length; i++) {
    const c = row[i];
    if (c === '`') code = !code;
    if (c === '\\' && row[i + 1] === '|') { cur += '|'; i++; } else if (c === '|' && !code) { cells.push(cur.trim()); cur = ''; } else cur += c;
  }
  cells.push(cur.trim()); return cells.slice(1, -1);
}
// AGENTS.md "lib/ modules" table -> Map<lib-relative file, spec cell>; `{a,b,c}` braces in the file cell are expanded. Throws when a row of the table
// does not have exactly 3 cells, so a stray pipe can never shift the spec column silently.
/** Reads the AGENTS.md lib/ table into a map from lib-relative file to its governing spec cell, throwing on a malformed row so a stray pipe cannot shift the column. */
export function specsFromAgents(md) {
  const out = new Map(); let inTable = false;
  for (const l of md.split(/\r?\n/)) {
    if (/^##\s+lib\/ modules/.test(l)) { inTable = true; continue; } if (inTable && /^##\s/.test(l)) break; if (!inTable || !l.startsWith('|')) continue;
    const cells = cellsOf(l); if (cells.length !== 3) throw new Error(`AGENTS.md lib/ table row has ${cells.length} cells, expected 3: ${l.slice(0, 80)}`);
    if (!cells[2] || /^-+$/.test(cells[2]) || cells[2] === 'Spec') continue;
    for (const f of [...cells[0].matchAll(/`([^`]+)`/g)].map((x) => x[1])) for (const p of expandBraces(f)) out.set(p, cells[2]);
  }
  return out;
}
