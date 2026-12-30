// The parts of JavaScript that are text, not code, for the size-limit tokenizer: quoted strings, template literals (with `${}` inside them)
// and regex literals. Reading a quote, backtick or brace inside one of them as code made the function scanner report a 17-line function as
// 1851 lines. Kept out of size-limits.js so that file stays under its own cap.

// Returns read(i): consumes a literal (or a template's `${`-closing brace) starting at i and returns the index after it, or -1 when i
// starts ordinary code. `tokens` is the tokenizer's live list, `emit` adds to it, `addLine` counts a newline inside a literal.
function createLiteralReader(text, { tokens, emit, addLine }) {
  // One entry per open `${`: the brace depth inside it, so its closing `}` returns to the template text.
  const templates = [];

  function quoted(from) {
    let j = from + 1;
    while (j < text.length && text[j] !== text[from]) {
      if (text[j] === '\\') j++;
      else if (text[j] === '\n') addLine();
      j++;
    }
    emit('string', text.substring(from, j + 1));
    return j + 1;
  }

  function templateText(from) {
    let j = from;
    while (j < text.length && text[j] !== '`') {
      if (text[j] === '$' && text[j + 1] === '{') {
        templates.push(0);
        return j + 2;
      }
      if (text[j] === '\\') j++;
      if (text[j] === '\n') addLine();
      j++;
    }
    emit('string', '`');
    return j + 1;
  }

  // A `/` starts a regex literal when a value cannot precede it; -1 means it is a division.
  function regex(from) {
    const prev = tokens[tokens.length - 1];
    if (prev && (['identifier', 'number', 'string'].includes(prev.type) || [')', ']', '<', 'this'].includes(prev.value))) return -1;
    let inClass = false;
    for (let j = from + 1; j < text.length && text[j] !== '\n'; j++) {
      if (text[j] === '\\') j++;
      else if (text[j] === '[') inClass = true;
      else if (text[j] === ']') inClass = false;
      else if (text[j] === '/' && !inClass) {
        emit('string', text.substring(from, j + 1));
        return j + 1;
      }
    }
    return -1;
  }

  return function read(i) {
    const ch = text[i];
    if (ch === '"' || ch === "'") return quoted(i);
    if (ch === '`') return templateText(i + 1);
    if (ch === '/') return regex(i);
    if (templates.length && ch === '{') templates[templates.length - 1]++;
    if (templates.length && ch === '}') {
      if (templates[templates.length - 1] === 0) {
        templates.pop();
        return templateText(i + 1);
      }
      templates[templates.length - 1]--;
    }
    return -1;
  };
}

module.exports = { createLiteralReader };
