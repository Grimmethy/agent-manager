'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { noCallerYetLine, findChainCallers, filesOfPiece, addBeforeFiles } = require('./split-chain.js');
const { queueSubTasks } = require('./apply-adhoc-diff.js');
const { inertExemptionPhrase } = require('./review-advisory-checks.js');

const CONTRACT = 'SHARED CONTRACT (use exactly these names):\nhandoff_directive.py: parse_directives(). chat_handoff.py: enqueue().\n\n';
const line = (texts, files = ['handoff_directive.py', 'test_handoff_directive.py'], over = {}) => noCallerYetLine({ step: 2, steps: 5, files, later: texts.map((text) => ({ text, files: ['chat_sessions.py'] })), ...over });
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

test('a mention that is no use gives no line: told to leave it alone, a model for style, a docs step, the same file again, its test, another folder', () => {
  const f = ['src/foo_parser.js'];
  for (const text of ['Do NOT touch src/foo_parser.js.', 'Write it in the same style as foo_parser.js.', 'Shared contract: foo_parser.js: parse().\n\nOther work.', 'Run foo_parser.test.js.', 'Call lib/foo_parser.js.']) assert.equal(line([text], f), null, text);
  const named = (files) => noCallerYetLine({ step: 1, steps: 2, files: f, later: [{ text: 'Use foo_parser.js.', files }] });
  assert.equal(named(['README.md']), null);
  assert.equal(named(['src/foo_parser.js']), null);
  assert.equal(named(['test/foo_parser.test.js']), null);
  assert.equal(named([]), null);
  assert.ok(named(['src/run.js']));
  assert.equal(line(['Use src/b/index.js and index.js.'], ['src/a/index.js']), null);
  assert.ok(line(['Use src/a/index.js.'], ['src/a/index.js']));
  assert.ok(line(['Import a/index.js, please.'], ['src/a/index.js']));
});

test('a file that exists already gives no line, and an odd name does not throw', () => {
  assert.equal(line(['Use foo_parser.js.'], ['src/foo_parser.js'], { exists: (f) => f === 'src/foo_parser.js' }), null);
  assert.equal(line(['Use c++x.js(.'], ['c++(x.js']), null);
  assert.deepEqual(filesOfPiece(null, 'Do.\nFiles: src/foo_parser.js (new, exports parse), b.js'), ['src/foo_parser.js', 'b.js']);
  assert.deepEqual(filesOfPiece(['a.js'], 'Files: b.js'), ['a.js']);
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
  assert.match(parser, /Step 3 of 3 names handoff_directive\.py .*no caller yet, inert until step 3\.\nFiles: handoff_directive\.py$/);
  assert.ok(exempt(parser));
  assert.ok(!exempt(store), store);
});

test('queueSubTasks: a piece that is part of a nested chain or already has a chain note gets no second line', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'no-caller-note-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'no-caller-repo-'));
  fs.writeFileSync(path.join(repo, 'old_store.py'), '');
  queueSubTasks([
    { title: 'Edit the store module', rawText: 'Change old_store.py.\nFiles: old_store.py' },
    { title: 'Add the parser module', rawText: 'Create new_parser.py.\nStep 1 of 2 of a chain.\nFiles: new_parser.py' },
    { title: 'Wire both into sessions', rawText: 'Call old_store and new_parser from chat_sessions.py.\nFiles: chat_sessions.py', after: [0] },
  ], dir, 'parent-2', { id: 'parent-2', source: 'manual', generatedForRepoRoot: repo, promptContext: { rawText: 'x' } });
  const adhoc = path.join(dir, 'queue', 'adhoc');
  const texts = fs.readdirSync(adhoc).map((f) => JSON.parse(fs.readFileSync(path.join(adhoc, f), 'utf8')).promptContext.rawText);
  assert.equal(texts.length, 3);
  for (const t of texts) assert.ok(!/has no caller yet/.test(t), t);
});

// The stored texts of chain 1798592603381 (2026-12-30): steps 2 and 4 name only the new function, never the new file, so steps 1 and 3 were refused.
const SAW = 'SHARED CONTRACT (use exactly these names, do not invent others):\nDEFINED BY SUBTASK 0: buildExhaustionRecord(lastVerdict) in src/retries-exhausted-record.js returns an object with fields `category` and `reason` copied from lastVerdict. DEFINED BY SUBTASK 2: checkDraftBeforeBuild(draft, plan) in src/prebuild-criteria-check.js returns an array of {category, reason}; an empty array means the draft passes.\n\n';
const SAW_STEPS = [
  ['Add the failure-record builder', 'Create a new module that takes the last rejection verdict and returns the failure record fields, including its category and reason. This piece does not touch the existing exhaustion writer.', ['src/retries-exhausted-record.js', 'test/retries-exhausted-record.test.js']],
  ['Wire the exhaustion writer', 'Before editing, grep `retries-exhausted` under src. When retries run out, the writer must pass the last verdict through buildExhaustionRecord so the category and reason reach the failure record. If the writer is not in src/local-client.js, stop and report instead of editing.', ['src/local-client.js', 'test/retries-exhausted-cause.test.js'], [0]],
  ['Add the pre-build criteria check', 'Create a new module with one function that checks a draft before build and returns a reason for each rejection.', ['src/prebuild-criteria-check.js', 'test/prebuild-criteria-check.test.js']],
  ['Call the pre-build check', 'Wire checkDraftBeforeBuild into the existing draft pipeline so each rejection is returned to the drafter with its reason. Do not change the existing gates.', ['src/local-client.js', 'test/draft-prebuild-wiring.test.js'], [1, 2]],
  ['Report the counts', 'Add the counts to the status page.', ['src/status-counts.js'], [3]],
];
const sawPieces = () => SAW_STEPS.map(([title, body, files, after]) => ({ title, rawText: SAW + body, files, ...(after ? { after } : {}) }));

test('the SAW chain: steps 1 and 3 say the later step that calls their new function, so the review exempts them', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'no-caller-saw-'));
  queueSubTasks(sawPieces(), dir, 'parent-3', { id: 'parent-3', source: 'manual', promptContext: { rawText: 'x' } });
  const adhoc = path.join(dir, 'queue', 'adhoc');
  const records = fs.readdirSync(adhoc).map((f) => JSON.parse(fs.readFileSync(path.join(adhoc, f), 'utf8')));
  const text = (title) => records.find((r) => r.title.includes(title)).promptContext.rawText;
  assert.match(text('Add the failure-record builder'), /Step 2 of 5 names src\/retries-exhausted-record\.js .*no caller yet, inert until step 2\./);
  assert.match(text('Add the pre-build criteria check'), /Step 4 of 5 names src\/prebuild-criteria-check\.js .*no caller yet, inert until step 4\./);
  for (const [title] of SAW_STEPS) assert.equal(/inert until/.test(text(title)), /^Add the/.test(title), title);
  assert.ok(exempt(text('Add the failure-record builder')));
});

test('findChainCallers: numbers the using steps; none for an unused addition, or when later steps are only tests or documents', () => {
  const chain = sawPieces().map((p) => ({ text: p.rawText, files: p.files }));
  assert.deepEqual(findChainCallers(0, chain), [2]);
  assert.deepEqual(findChainCallers(2, chain), [4]);
  assert.deepEqual(findChainCallers(4, chain), []);
  const use = 'Call buildExhaustionRecord here.';
  assert.deepEqual(findChainCallers(0, [chain[0], { text: 'Change the page.', files: ['src/page.js'] }]), []);
  assert.deepEqual(findChainCallers(0, [chain[0], { text: use, files: ['test/a.test.js', 'docs/a.md'] }]), []);
  assert.deepEqual(findChainCallers(0, [chain[0], { text: 'Do not call buildExhaustionRecord.', files: ['src/page.js'] }]), []);
  assert.deepEqual(findChainCallers(0, [chain[0], { text: SAW + 'Other work.', files: ['src/page.js'] }]), []);
});

test('findChainCallers: only a name declared for the new file counts', () => {
  const callers = (own, later, files = ['src/new-thing.js']) => findChainCallers(0, [{ text: own, files }, { text: later, files: ['src/page.js'] }]);
  for (const own of ['Create src/new-thing.js exporting makeThing.', 'src/new-thing.js: makeThing() builds it.', 'makeThing(a) -> { ok } (src/new-thing.js).', 'Add makeThing(a) to src/new-thing.js.']) assert.deepEqual(callers(own, 'Use makeThing.'), [2], own);
  assert.deepEqual(callers('Create src/new-thing.js, which calls readFileSync(p).', 'Use readFileSync.'), []);
  assert.deepEqual(callers('Create src/new-thing.js; src/old.js: oldThing() stays.', 'Use oldThing.'), []);
  assert.deepEqual(callers('Create src/new-thing.js beside src/old.js, where readRows(a) -> rows stays.', 'Use readRows.'), []);
  assert.deepEqual(callers('makeThing(a) in src/other.js is used.', 'Use makeThing.'), []);
  assert.deepEqual(callers('Create src/new-thing.js exporting run.', 'Then run it.'), []);
});
