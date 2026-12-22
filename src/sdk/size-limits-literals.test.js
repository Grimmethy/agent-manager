const { test } = require('node:test');
const assert = require('node:assert/strict');
const { tokenizeJs, findJsFunctionSpans } = require('./size-limits.js');

const spans = (code) => findJsFunctionSpans(tokenizeJs(code)).map((s) => `${s.name}:${s.startLine}-${s.endLine}`);
const AFTER = '\nfunction b() {}\n';

test('template literals and regex literals do not move where a function ends', () => {
  const cases = {
    apostrophe: "function a(x) {\n  return `the candidate's ${x ? `it's` : 1} }`;\n}",
    multiline: "function a(x) {\n  return `one {\n two ' ${x({ y: '}' })}`;\n}",
    escaped: "function a(x) {\n  return `\\`\\`\\`\\n${x}`;\n}",
    regex: "function a(x) {\n  return x.match(/['`{}\\/]+/g) && /[/]'/.test(x);\n}",
    loneBrace: "function a(x) {\n  return x.replace(/{/g, '');\n}",
    loneQuote: "function a(x) {\n  return x.split(/'/);\n}",
  };
  for (const [name, code] of Object.entries(cases)) {
    const end = code.split('\n').length;
    assert.deepEqual(spans(code + AFTER), [`a:1-${end}`, `b:${end + 1}-${end + 1}`], name);
  }
});

test('division is still division', () => {
  assert.deepEqual(spans('function a(x) {\n  return (x) / 2 + x[0] / 3; // it\n}' + AFTER), ['a:1-3', 'b:4-4']);
});
