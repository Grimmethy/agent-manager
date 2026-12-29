'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { noCallerYetLine, addBeforeFiles } = require('./split-chain.js');
const { queueSubTasks } = require('./apply-adhoc-diff.js');
const { inertExemptionPhrase } = require('./review-advisory-checks.js');

const CONTRACT = 'SHARED CONTRACT (use exactly these names):\nhandoff_directive.py: parse_directives(). chat_handoff.py: enqueue().\n\n';
const line = (laterTexts, files = ['handoff_directive.py', 'test_handoff_directive.py']) => noCallerYetLine({ step: 2, steps: 5, files, laterTexts });
const exempt = (text) => !!inertExemptionPhrase({ promptContext: { rawText: text } });

test('a later step that names the new file, by name or by stem, exempts the step', () => {
  for (const later of ['Wire handoff_directive.py into chat_sessions.py.', 'Call handoff_directive on each turn.']) {
    const got = line([CONTRACT + 'Other work.', CONTRACT + later]);
    assert.match(got, /^\n\nStep 4 of 5 names handoff_directive\.py /);
    assert.ok(exempt('Create it.' + got));
  }
});

test('no line when no later step names it: only the shared contract, a longer name, or only one of two files', () => {
  assert.equal(line([CONTRACT + 'Other work.']), null);
  assert.equal(line(['Edit old_handoff_directive.py.']), null);
  assert.equal(line(['Use handoff_directive.py.'], ['handoff_directive.py', 'chat_handoff.py']), null);
  assert.equal(line([]), null);
  assert.equal(line(['Use test_handoff_directive.py.'], ['test_handoff_directive.py', 'notes.md']), null);
  assert.equal(line(['Read the store.'], ['src/store.js']), null);
});

test('the line goes before the closing Files line', () => {
  assert.equal(addBeforeFiles('Do it.\nFiles: a.py', '\n\nX.'), 'Do it.\n\nX.\nFiles: a.py');
});

test('queueSubTasks: the independent first step says it has no caller yet; a step no one names stays as it was', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'no-caller-'));
  queueSubTasks([
    { title: 'Add the parser module', rawText: 'Create handoff_directive.py.\nFiles: handoff_directive.py' },
    { title: 'Add the store module', rawText: 'Create chat_handoff.py.', files: ['chat_handoff.py'] },
    { title: 'Wire the parser into sessions', rawText: 'Call handoff_directive from chat_sessions.py.\nFiles: chat_sessions.py', after: [1] },
  ], dir, 'parent-1', { id: 'parent-1', source: 'manual', promptContext: { rawText: 'x' } });
  const adhoc = path.join(dir, 'queue', 'adhoc');
  const texts = fs.readdirSync(adhoc).map((f) => JSON.parse(fs.readFileSync(path.join(adhoc, f), 'utf8')).promptContext.rawText);
  const parser = texts.find((t) => t.startsWith('Create handoff_directive.py'));
  const store = texts.find((t) => t.startsWith('Create chat_handoff.py'));
  assert.match(parser, /Step 3 of 3 names handoff_directive\.py .*no caller yet\.\nFiles: handoff_directive\.py$/);
  assert.ok(exempt(parser));
  assert.ok(!exempt(store), store);
});
