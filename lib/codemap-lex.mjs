// codemap-lex.mjs — a small dependency-free JavaScript lexer for the code map: masks strings, template literals, regex literals and comments so
// declarations are located only in real code, and records the comments (with their line) so explanations are read only from real comments.
// Not a full parser: a regex literal is recognised from the previous significant token (division after `)`, `]`, `}`, identifiers and numbers),
// which is exact for this code base; test/codemap-fresh.test.mjs cross-checks the result against the real module namespaces.
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'delete', 'void', 'throw', 'yield', 'await', 'new', 'instanceof']);
const REGEX_AFTER_CHAR = '(,=:[!&|?{};+-*%<>~^';
const blank = (s) => s.replace(/[^\n]/g, ' ');

// { masked, comments }: masked has the same length and line structure as src (literal contents and comments replaced by spaces; quotes kept);
// comments is [{ start, end, block, text }] in source order.
/** Masks strings, template text, regex literals and comments of JavaScript source (same length and lines) and returns the comments with their positions, so declarations and explanations are read only from real code and real comments. */
export function lex(src) {
  const out = []; const comments = []; const tmpl = []; // tmpl: brace depth of each open `${`
  let i = 0, prev = '', word = '', cur = '';
  const push = (s) => { out.push(s); };
  const sig = (c) => { prev = c; if (/[A-Za-z0-9_$]/.test(c)) { cur += c; word = cur; } else { cur = ''; word = ''; } };
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    if (c === '/' && n === '/') { let e = src.indexOf('\n', i); if (e < 0) e = src.length; comments.push({ start: i, end: e, block: false, text: src.slice(i + 2, e) }); push(blank(src.slice(i, e))); i = e; continue; }
    if (c === '/' && n === '*') { let e = src.indexOf('*/', i + 2); e = e < 0 ? src.length : e + 2; comments.push({ start: i, end: e, block: true, text: src.slice(i + 2, Math.max(i + 2, e - 2)) }); push(blank(src.slice(i, e))); i = e; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1; while (j < src.length && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
      const end = Math.min(j, src.length); push(c + blank(src.slice(i + 1, end)) + (src[end] === c ? c : '')); i = src[end] === c ? end + 1 : end; sig(c); continue;
    }
    if (c === '`' || (c === '}' && tmpl.length && tmpl[tmpl.length - 1] === 0)) { // template text up to the next `${` or closing backtick
      let j = i + 1; if (c === '}') tmpl.pop();
      while (j < src.length && src[j] !== '`' && !(src[j] === '$' && src[j + 1] === '{')) j += src[j] === '\\' ? 2 : 1;
      const end = Math.min(j, src.length); push(c + blank(src.slice(i + 1, end)));
      if (src[end] === '`') { push('`'); i = end + 1; sig('`'); } else if (src[end] === '$') { push('${'); tmpl.push(0); i = end + 2; sig('{'); } else i = end;
      continue;
    }
    if (c === '{' && tmpl.length) tmpl[tmpl.length - 1]++;
    if (c === '}' && tmpl.length) tmpl[tmpl.length - 1]--;
    if (c === '/' && (prev === '' || REGEX_AFTER_CHAR.includes(prev) || REGEX_AFTER_WORD.has(word))) { // regex literal
      let j = i + 1, cls = false; while (j < src.length && src[j] !== '\n' && (cls || src[j] !== '/')) { if (src[j] === '\\') j++; else if (src[j] === '[') cls = true; else if (src[j] === ']') cls = false; j++; }
      const end = Math.min(j, src.length); push(`/${blank(src.slice(i + 1, end))}${src[end] === '/' ? '/' : ''}`); i = src[end] === '/' ? end + 1 : end; sig('/'); prev = ')'; continue;
    }
    push(c); if (/\s/.test(c)) cur = ''; else sig(c); i++;
  }
  return { masked: out.join(''), comments };
}
