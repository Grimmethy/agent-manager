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
