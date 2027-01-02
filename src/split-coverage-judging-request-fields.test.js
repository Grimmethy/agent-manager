'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { originalAskInjectionLines } = require('./split-coverage-judging-route.js');

const shown = (promptContext, split = true) => originalAskInjectionLines({ promptContext }, split).join('\n');

test('an imported item shows its title, reason and source files to the split reviewer', () => {
  const text = shown({ itemTitle: 'Port the macro helper', itemRationale: 'callers repeat it', itemFiles: ['src/macros.py'] });
  for (const part of ['Port the macro helper', 'callers repeat it', 'src/macros.py', 'not files of this repo']) assert.ok(text.includes(part), part);
});

test('a digest shows every one of its items, numbered', () => {
  const text = shown({ items: [{ file: 'a.js', line: 3 }, 'b.js:9'] });
  assert.match(text, /1\. .*a\.js/);
  assert.match(text, /2\. b\.js:9/);
});

test('a task with its own request text is shown that text and nothing from the other fields', () => {
  const text = shown({ rawText: 'the request', itemTitle: 'other' });
  assert.ok(text.includes('the request'));
  assert.ok(!text.includes('Item: other'));
});

test('nothing to show stays nothing, and a review that is not a split is unchanged', () => {
  assert.equal(shown({}), '');
  assert.equal(shown({ itemTitle: 'x' }, false), '');
});

test('a requeue note or an answer in an empty rawText comes after the item, not instead of it', () => {
  for (const note of ['\n\nNOTE (automatic requeue, 2026-12-09): the cause was fixed', 'HUMAN DESIGN DECISION (answered; wins): use B']) {
    const text = shown({ rawText: note, itemTitle: 'Port the helper', itemRationale: 'callers repeat it' });
    assert.ok(text.indexOf('Item: Port the helper') > 0 && text.indexOf('Item: Port the helper') < text.indexOf(note.trim()), note);
    assert.ok(text.includes('callers repeat it'));
  }
});

test("a chat's answer in an empty request comes after the item, and is kept whole behind a long one", () => {
  const note = 'ANSWER FROM A CHAT (c, t): use B THE-END';
  const own = shown({ rawText: note, itemTitle: 'Port the helper' });
  assert.ok(own.indexOf('Item: Port the helper') > 0 && own.indexOf('Item: Port the helper') < own.indexOf(note));
  assert.ok(shown({ rawText: `${'START '.padEnd(9000, 'b')}\n\n${note}` }).includes(note));
});

test('a request that only ENDS with a note is shown as before', () => {
  const text = shown({ rawText: 'the request\n\nNOTE (automatic requeue, x): y', itemTitle: 'other' });
  assert.ok(text.includes('the request') && !text.includes('Item: other'));
});

test('a note alone with no item fields is still shown', () => {
  assert.ok(shown({ rawText: 'NOTE (automatic requeue, x): y' }).includes('NOTE (automatic requeue'));
});

test('a discovery split shows what was asked and which files', () => {
  const files = [{ path: 'a/b.py', content: 'SECRET-CONTENT' }];
  const dive = shown({ projectName: 'o/r', communityName: 'scripts', files });
  for (const part of ['external project o/r', 'scripts', 'a/b.py', 'adapting or ignoring']) assert.ok(dive.includes(part), part);
  assert.ok(!dive.includes('SECRET-CONTENT'));
  assert.match(shown({ communityName: 'src/x', files }), /architectural friction .*src\/x/);
});

test('a request kept in body is shown before a note, once', () => {
  for (const note of ['NOTE (automatic requeue, x): y', 'HUMAN DESIGN DECISION (x): y', '--- REQUEUE FEEDBACK (x) ---', '[Discussed x] y']) {
    const text = shown({ rawText: note, body: 'split this long function' });
    assert.ok(text.indexOf('split this long function') > 0 && text.indexOf('split this long function') < text.indexOf(note), note);
  }
  assert.equal(shown({ body: 'NOTE (x): only a body' }).split('only a body').length, 2);
});

test('item fields win over the discovery wording, and odd files do not throw', () => {
  const both = shown({ itemTitle: 'Port it', communityName: 'scripts', files: [{ path: 'a.py' }] });
  assert.ok(both.includes('Item: Port it') && !both.includes('architectural friction'));
  assert.equal(shown({ communityName: 'scripts', files: 'a.py' }), '');
  assert.match(shown({ communityName: 'scripts', files: ['a.py', null] }), /a\.py/);
});

test('a long request is cut, never the note behind it', () => {
  for (const note of ['NOTE (automatic requeue, x): y THE-END', 'NOTE (x): z\n\nHUMAN DESIGN DECISION (x): y THE-END']) {
    const text = shown({ rawText: note, body: 'START '.padEnd(9000, 'b') });
    for (const part of ['START', '...[truncated]', note]) assert.ok(text.includes(part), part);
  }
});
