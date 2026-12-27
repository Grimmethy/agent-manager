'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { checkRequestPaths } = require('../src/request-path-check');

const HEADING = 'From the request, word for word';

test('FF-5: merge-batch-ledger.jsonl keeps its brace row format on one line', () => {
  const request = 'Append rows to merge-batch-ledger.jsonl {batch, row, status} for each merge.';
  const pieces = [{ text: 'Step 1 of 2 of a chain.\nFiles: src/split-chain.js', Files: ['src/split-chain.js'] }];
  const { pieces: out, history } = checkRequestPaths(request, pieces);
  const line = out[0].text.split('\n').find((l) => l.includes('merge-batch-ledger.jsonl'));
  assert.ok(line, 'the path must be added');
  assert.ok(line.includes('{batch, row, status}'), 'brace format must share the path line');
  assert.ok(out[0].text.includes(HEADING));
  assert.ok(out[0].text.trimEnd().endsWith('Files: src/split-chain.js'), 'Files line stays last');
  assert.ok(history.some((h) => h.includes('merge-batch-ledger.jsonl')));
});

test('a split that already names every path comes back unchanged', () => {
  const request = 'Change src/a.js and test/a.test.js.';
  const pieces = [{ text: 'Edit src/a.js and test/a.test.js', Files: ['src/a.js', 'test/a.test.js'] }];
  const { pieces: out, history } = checkRequestPaths(request, pieces);
  assert.deepEqual(out, pieces);
  assert.deepEqual(history, []);
});

test('a path on an out-of-scope or do-not-touch line is not added', () => {
  const request = 'Update src/main.js.\nsrc/legacy.js is out of scope for this change.\nDo not touch config/app.json.';
  const pieces = [{ text: 'Step 1 of 1', Files: ['src/main.js'] }];
  const { pieces: out, history } = checkRequestPaths(request, pieces);
  assert.ok(!out[0].text.includes('legacy.js'));
  assert.ok(!out[0].text.includes('app.json'));
  assert.ok(history.some((h) => h.startsWith('skipped src/legacy.js')));
  assert.ok(history.some((h) => h.startsWith('skipped config/app.json')));
});

test('the history names each added path', () => {
  const request = 'Also touch lib/extra.js.';
  const pieces = [{ text: 'Step 1 of 1', Files: ['src/a.js'] }];
  const { pieces: out, history } = checkRequestPaths(request, pieces);
  assert.ok(out[0].text.includes('lib/extra.js'));
  assert.equal(history.filter((h) => h.includes('lib/extra.js')).length, 1);
});

test('an unreadable request returns the pieces unchanged with a did-not-run history line', () => {
  const pieces = [{ text: 'Step 1 of 1', Files: ['src/a.js'] }];
  const { pieces: out, history } = checkRequestPaths(undefined, pieces);
  assert.deepEqual(out, pieces);
  assert.equal(history.length, 1);
  assert.ok(history[0].includes('did not run'));
});
