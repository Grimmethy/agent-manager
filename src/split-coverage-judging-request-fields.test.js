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
