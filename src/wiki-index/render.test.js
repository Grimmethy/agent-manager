'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { renderPage, listedPaths, START, END } = require('./render.js');
const { planPages } = require('./plan.js');

const f = (path, kind = 'text') => ({ path, folder: path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '', kind });
const [MAP, ROOT, SRC] = planPages('sample', [f('readme.md'), f('src/a.js'), f('src/od`d.js'), f('src/b.bin', 'binary'), f('img/x.png', 'binary')]).pages;

test('a new page links pages and lists files between the two marker lines', () => {
  const map = renderPage(MAP, {}).text;
  assert.ok(map.startsWith(`# sample: repo map\n\n${START}\n`) && map.endsWith(`\n${END}\n`));
  assert.ok(map.includes(`[[${ROOT.slug}|./]] -- 1 file\n`) && map.includes(`[[${SRC.slug}|src/]] -- 3 files\n`));
  const src = renderPage(SRC, { 'src/a.js': 'Does [[a]] `thing`\nand more <!-- x -->' }).text;
  assert.ok(src.includes('[[doc/index/sample|repo map]]'));
  assert.ok(src.includes("- `src/a.js` -- Does a 'thing' and more x\n"), src);
  assert.ok(src.includes('- `` src/od`d.js ``\n'), 'a path with a backtick gets a longer code span');
  assert.deepStrictEqual(listedPaths(src), ['src/a.js', 'src/od`d.js', 'src/']);
  assert.deepStrictEqual(listedPaths(map), ['img/']);
  assert.deepStrictEqual(src.match(/\[\[[^\]]*\]\]/g), ['[[doc/index/sample|repo map]]'], 'file rows make no links');
});

test('hand-written text outside the markers is kept byte for byte, and unchanged input gives unchanged output', () => {
  const old = `# My title\r\n\r\nHand words about ${START} markers.\r\n${START}\r\nstale\r\n${END}\r\nAfter, no newline`;
  const out = renderPage(SRC, {}, old);
  assert.strictEqual(out.ok, true);
  assert.ok(out.text.startsWith(`# My title\r\n\r\nHand words about ${START} markers.\r\n${START}\n`));
  assert.ok(out.text.endsWith(`${END}\r\nAfter, no newline`) || out.text.endsWith(`${END}\nAfter, no newline`), JSON.stringify(out.text.slice(-60)));
  assert.ok(!out.text.includes('stale'));
  assert.strictEqual(renderPage(SRC, {}, out.text).text, out.text);
  const fresh = renderPage(SRC, {}).text;
  assert.strictEqual(renderPage(SRC, {}, fresh).text, fresh);
});

test('a hand-written page without markers keeps every byte and gets the generated part after it', () => {
  const out = renderPage(SRC, {}, '# Mine\nwords');
  assert.ok(out.text.startsWith('# Mine\nwords\n\n' + START));
  assert.strictEqual(renderPage(SRC, {}, out.text).text, out.text);
});

test('damaged markers leave the page as it is and name it', () => {
  for (const old of [`a\n${START}\nb\n`, `${END}\n${START}\n`, `${START}\n${START}\n${END}\n`, `b\n${END}\n`, `${START}\n${END}\n${START}\n${END}\n`]) {
    const out = renderPage(SRC, {}, old);
    assert.deepStrictEqual([out.ok, out.damaged, out.text], [false, true, old]);
    assert.match(out.reason, /docs\/index\/sample-src\.md/);
    assert.deepStrictEqual(listedPaths(old), []);
  }
});

test('the repo map links what is written about the repo: a docs page as a wiki link, another file as a row', () => {
  const { planPages } = require('./plan.js');
  const files = ['CONTEXT.md', 'docs/agents/codebase-map.md', 'src/a.js'].map((p) => ({ path: p, folder: p.split('/').slice(0, -1).join('/'), kind: 'text' }));
  const [map] = planPages('s', files).pages;
  assert.deepStrictEqual(map.notes, ['CONTEXT.md', 'docs/agents/codebase-map.md']);
  const { text } = renderPage(map, {});
  assert.ok(text.includes('- `CONTEXT.md`\n'), text);
  assert.ok(text.includes('- [[doc/agents/codebase-map]]\n'), text);
});
