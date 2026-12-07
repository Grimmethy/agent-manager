'use strict';

// Scans JavaScript source text for module specifiers: require('x'), import('x'), import 'x' and from 'x'.
// Not a parser. Comments and the contents of string, template and regex literals are blanked first (length is
// preserved), so code-looking text inside them never matches. Known limits: regex-literal detection is a heuristic
// (a '/' starts a regex unless the previous significant character is an identifier char that is not a keyword such
// as `return`, a digit, ')', ']' or a quote); a template literal ends at its first unescaped backtick, so backticks
// nested inside ${...} are not supported. A call argument that is not a single plain quoted string, or a template with
// no ${}, is counted in nonLiteral; its variables are never resolved.

const IDENT_CHAR = /[A-Za-z0-9_$]/;
const WS = /\s/;
const REGEX_KEYWORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);

function regexAllowedAt(out, i) {
  let j = i - 1;
  while (j >= 0 && WS.test(out[j])) j--;
  if (j < 0) return true;
  const p = out[j];
  if (IDENT_CHAR.test(p)) {
    let s = j;
    while (s > 0 && IDENT_CHAR.test(out[s - 1])) s--;
    return REGEX_KEYWORDS.has(out.slice(s, j + 1).join(''));
  }
  return !(p === ')' || p === ']' || p === '"' || p === "'" || p === '`');
}

// Returns the source with comments and literal contents replaced by spaces (newlines kept), same length as src.
function maskSource(src) {
  const out = src.split('');
  const n = out.length;
  const blank = (from, to) => { for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' '; };
  let i = 0;
  while (i < n) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') {
      let end = src.indexOf('\n', i);
      if (end === -1) end = n;
      blank(i, end);
      i = end;
    } else if (c === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      const end = close === -1 ? n : close + 2;
      blank(i, end);
      i = end;
    } else if (c === '"' || c === "'" || c === '`') {
      let k = i + 1;
      let closed = false;
      while (k < n) {
        const ch = src[k];
        if (ch === '\\') { k += 2; continue; }
        if (ch === c) { closed = true; break; }
        if (c !== '`' && ch === '\n') break;
        k++;
      }
      const end = Math.min(k, n);
      blank(i + 1, end);
      i = closed ? k + 1 : end;
    } else if (c === '/' && regexAllowedAt(out, i)) {
      let k = i + 1;
      let inClass = false;
      let closed = false;
      while (k < n && src[k] !== '\n') {
        const ch = src[k];
        if (ch === '\\') { k += 2; continue; }
        if (ch === '[') inClass = true;
        else if (ch === ']') inClass = false;
        else if (ch === '/' && !inClass) { closed = true; break; }
        k++;
      }
      if (closed) { blank(i + 1, k); i = k + 1; } else i++;
    } else {
      i++;
    }
  }
  return out.join('');
}

// Reads the argument of a require( / import( call. Returns the plain string value, or null when the argument is
// anything else (variable, concatenation, escapes, interpolated template, empty).
function readCallArgument(masked, src, start) {
  let p = start;
  while (p < masked.length && WS.test(masked[p])) p++;
  const q = masked[p];
  if (q !== "'" && q !== '"' && q !== '`') return null;
  const close = masked.indexOf(q, p + 1);
  if (close === -1) return null;
  let e = close + 1;
  while (e < masked.length && WS.test(masked[e])) e++;
  if (masked[e] !== ')') return null;
  const raw = src.slice(p + 1, close);
  if (raw.includes('\\') || (q === '`' && raw.includes('${'))) return null;
  return raw;
}

function scanModuleSpecifiers(sourceText) {
  const src = sourceText == null ? '' : String(sourceText);
  const masked = maskSource(src);
  const hits = [];
  let m;

  const callRe = /(^|[^\w$.])(?:require|import)\s*\(/g;
  while ((m = callRe.exec(masked)) !== null) {
    const pos = m.index + m[1].length;
    hits.push({ pos, spec: readCallArgument(masked, src, m.index + m[0].length) });
  }

  // `from 'x'` (import/export) and side-effect `import 'x'`: the specifier is always a literal.
  const staticRe = /(^|[^\w$.])(?:from|import)\s*(['"])/g;
  while ((m = staticRe.exec(masked)) !== null) {
    const open = m.index + m[0].length - 1;
    const close = masked.indexOf(m[2], open + 1);
    if (close === -1) continue;
    hits.push({ pos: m.index + m[1].length, spec: src.slice(open + 1, close) });
  }

  hits.sort((a, b) => a.pos - b.pos);
  const literal = [];
  let nonLiteral = 0;
  for (const h of hits) {
    if (h.spec === null) nonLiteral++;
    else literal.push(h.spec);
  }
  return { literal, nonLiteral };
}

module.exports = { scanModuleSpecifiers };
