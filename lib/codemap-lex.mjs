// codemap-lex.mjs — a small dependency-free JavaScript lexer for the code map: masks strings, template literals, regex literals and comments so
// declarations are located only in real code, and records the comments (with their line) so explanations are read only from real comments.
// Not a full parser: a `/` is a regex literal when the previous significant token cannot end an operand (an operator, `(`, `,`, a keyword such as
// `return`, the `)` closing an if/while/for/with header, or a prefix `++`) and a division otherwise (after an identifier, number, `]`, `}`, a
// postfix `++` or an ordinary `)`). The lexer reports whether the source ended inside an unterminated string, template, regex or comment so
// callers fail closed; test/codemap-fresh.test.mjs cross-checks the result against the real module namespaces.
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'delete', 'void', 'throw', 'yield', 'await', 'new', 'instanceof']);
const HEADER_WORDS = new Set(['if', 'while', 'for', 'with']);
const REGEX_AFTER_CHAR = '(,=:[!&|?{};+-*%<>~^';
const blank = (s) => s.replace(/[^\n]/g, ' ');
const WORDCH = /[A-Za-z0-9_$]/;

/** Masks strings, template text, regex literals and comments of JavaScript source (same length and lines) and returns the comments with their positions plus which construct, if any, was left unterminated at the end, so declarations and explanations are read only from real code and real comments. */
export function lex(src) {
  const out = []; const comments = []; const tmpl = []; const parens = []; // tmpl: brace depth of each open `${`; parens: is this `(` an if/while/for/with header
  let i = 0, hist = '', word = '', cur = '', closedHeader = false, unterminated = null;
  const sig = (c) => { hist = (hist + c).slice(-3); if (WORDCH.test(c)) { cur += c; word = cur; } else { cur = ''; word = ''; } };
  const prev = () => hist[hist.length - 1] || '';
  const regexAllowed = () => {
    const p = prev();
    if (p === '') return true;
    if (p === ')') return closedHeader;
    if ((p === '+' || p === '-') && hist.length >= 2 && hist[hist.length - 2] === p) { const b = hist[hist.length - 3] || ''; return !(WORDCH.test(b) || b === ')' || b === ']'); } // postfix ++/-- is followed by a division
    return REGEX_AFTER_CHAR.includes(p) || REGEX_AFTER_WORD.has(word);
  };
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    if (c === '/' && n === '/') { let e = src.indexOf('\n', i); if (e < 0) e = src.length; comments.push({ start: i, end: e, block: false, text: src.slice(i + 2, e) }); out.push(blank(src.slice(i, e))); i = e; continue; }
    if (c === '/' && n === '*') {
      let e = src.indexOf('*/', i + 2); if (e < 0) { unterminated = 'block comment'; e = src.length; } else e += 2;
      comments.push({ start: i, end: e, block: true, text: src.slice(i + 2, Math.max(i + 2, e - 2)) }); out.push(blank(src.slice(i, e))); i = e; continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1; while (j < src.length && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
      const end = Math.min(j, src.length); if (src[end] !== c) unterminated = 'string';
      out.push(c + blank(src.slice(i + 1, end)) + (src[end] === c ? c : '')); i = src[end] === c ? end + 1 : end; sig(c); continue;
    }
    if (c === '`' || (c === '}' && tmpl.length && tmpl[tmpl.length - 1] === 0)) { // template text up to the next `${` or closing backtick
      let j = i + 1; if (c === '}') tmpl.pop();
      while (j < src.length && src[j] !== '`' && !(src[j] === '$' && src[j + 1] === '{')) j += src[j] === '\\' ? 2 : 1;
      const end = Math.min(j, src.length); out.push(c + blank(src.slice(i + 1, end)));
      if (src[end] === '`') { out.push('`'); i = end + 1; sig('`'); } else if (src[end] === '$') { out.push('${'); tmpl.push(0); i = end + 2; sig('{'); } else { unterminated = 'template literal'; i = end; }
      continue;
    }
    if (c === '{' && tmpl.length) tmpl[tmpl.length - 1]++;
    if (c === '}' && tmpl.length) tmpl[tmpl.length - 1]--;
    if (c === '/' && regexAllowed()) { // regex literal
      let j = i + 1, cls = false; while (j < src.length && src[j] !== '\n' && (cls || src[j] !== '/')) { if (src[j] === '\\') j++; else if (src[j] === '[') cls = true; else if (src[j] === ']') cls = false; j++; }
      const end = Math.min(j, src.length); if (src[end] !== '/') unterminated = 'regex literal';
      out.push(`/${blank(src.slice(i + 1, end))}${src[end] === '/' ? '/' : ''}`); i = src[end] === '/' ? end + 1 : end; sig('/'); hist = hist.slice(0, -1) + ')'; closedHeader = false; continue;
    }
    if (c === '(') parens.push(HEADER_WORDS.has(word));
    out.push(c);
    if (/\s/.test(c)) cur = ''; else { if (c === ')') closedHeader = parens.pop() === true; sig(c); }
    i++;
  }
  if (tmpl.length) unterminated = unterminated || 'template literal';
  return { masked: out.join(''), comments, unterminated };
}
