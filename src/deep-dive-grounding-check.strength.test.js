'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  runGroundingCheck, checkFabricatedSymbols, realFilesOf, buildGroundingCheckPrompt, setGrepForTesting,
} = require('./deep-dive-grounding-check.js');

// No test may reach the real repo grep.
setGrepForTesting(() => []);

// Fixture content only -- no real project file is read.
const REAL_FILE = {
  path: 'src/widget.js',
  content: 'class TextFileToDocument {\n  run() { return []; }\n}\n',
};

const taskWith = (files, extraPromptContext = {}) => ({
  source: 'deep_dive',
  promptContext: { files, ...extraPromptContext },
});

// Check 2 stub: a fixed verdict. Any test that reaches Check 2 passes one of these.
const stubCall = (responseText) => async () => ({ response: responseText });
// Must never be called: a test that expects Check 1 to short-circuit uses this.
const noModelCall = async () => { throw new Error('Check 2 must not run in this test'); };

async function withKillSwitch(value, fn) {
  const key = 'AGENT_MANAGER_DEEP_DIVE_GROUNDING_CHECK';
  const prev = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
}

// --- isEnabled (kill switch), observed through runGroundingCheck ---------------------

test('kill switch: the check stays on unless the variable is exactly "false"', async () => {
  const task = taskWith([REAL_FILE]);
  const draft = 'The `TextFileConverter` class does the work.';
  for (const value of [undefined, 'true', 'off', '']) {
    const r = await withKillSwitch(value, () => runGroundingCheck(task, draft, { call: noModelCall }));
    assert.equal(r.verdict, 'ungrounded', `env=${JSON.stringify(value)}`);
  }
});

test('kill switch: AGENT_MANAGER_DEEP_DIVE_GROUNDING_CHECK=false turns the check off', async () => {
  const task = taskWith([REAL_FILE]);
  const draft = 'The `TextFileConverter` class does the work.';
  const r = await withKillSwitch('false', () => runGroundingCheck(task, draft, { call: noModelCall }));
  assert.equal(r.verdict, 'ok');
});

// --- realFilesOf ---------------------------------------------------------------------

test('realFilesOf keeps only entries whose content is a string', () => {
  const files = [REAL_FILE, { path: 'a.js', content: 42 }, null, { path: 'b.js' }];
  assert.deepEqual(realFilesOf(taskWith(files)).map((f) => f.path), ['src/widget.js']);
});

test('realFilesOf returns an empty list when files is missing or not an array', () => {
  assert.deepEqual(realFilesOf({ promptContext: {} }), []);
  assert.deepEqual(realFilesOf({}), []);
  assert.deepEqual(realFilesOf(taskWith('not-an-array')), []);
});

// --- clip (observed through the Check 2 prompt, which clips the write-up at 4000) ----

test('clip returns a write-up unchanged at the limit and truncates one character beyond it', () => {
  const task = taskWith([REAL_FILE]);

  const atLimit = 'x'.repeat(4000);
  const p1 = buildGroundingCheckPrompt(task, atLimit);
  assert.ok(p1.includes(atLimit), 'a write-up at the limit must appear whole');
  assert.ok(!p1.includes('...[truncated]'), 'a write-up at the limit must not be marked truncated');

  const over = 'x'.repeat(4001);
  const p2 = buildGroundingCheckPrompt(task, over);
  assert.ok(p2.includes('x'.repeat(4000) + '\n...[truncated]'), 'an over-limit write-up must be cut and marked');
  assert.ok(!p2.includes('x'.repeat(4001)), 'the over-limit write-up must not appear whole');
});

// --- Check 1: PascalCase identifier rule --------------------------------------------

test('Check 1 flags a PascalCase backtick identifier of 4+ characters absent from every real file', () => {
  const r = checkFabricatedSymbols(taskWith([REAL_FILE]), 'It uses `Gizmo` here.');
  assert.equal(r.length, 1);
  assert.equal(r[0].kind, 'class');
  assert.match(r[0].detail, /`Gizmo`/);
});

test('Check 1 does not flag a PascalCase identifier shorter than 4 characters', () => {
  assert.deepEqual(checkFabricatedSymbols(taskWith([REAL_FILE]), 'It uses `Abc` here.'), []);
});

test('Check 1 does not flag a lowercase or snake_case identifier', () => {
  assert.deepEqual(checkFabricatedSymbols(taskWith([REAL_FILE]), 'Use `pipeline` and `my_helper` here.'), []);
});

test('Check 1 passes a PascalCase identifier that appears in a real file', () => {
  assert.deepEqual(checkFabricatedSymbols(taskWith([REAL_FILE]), 'It uses `TextFileToDocument` here.'), []);
});

// --- missing-path rule: final-segment match ------------------------------------------

test('a missing cited path is flagged by name when its final segment is absent from fetched content', () => {
  const task = taskWith([REAL_FILE], { missingCitedPaths: ['old/vanished/gone_module.py'] });
  const r = checkFabricatedSymbols(task, 'Cites `old/vanished/gone_module.py` here.', { grep: () => [] });
  assert.equal(r.length, 1);
  assert.equal(r[0].kind, 'import');
  assert.ok(r[0].detail.includes('old/vanished/gone_module.py'));
});

test('a missing cited path passes when its final segment appears in fetched content', () => {
  const task = taskWith([REAL_FILE], { missingCitedPaths: ['pkg/TextFileToDocument.py'] });
  assert.deepEqual(
    checkFabricatedSymbols(task, 'Cites `pkg/TextFileToDocument.py` here.', { grep: () => [] }),
    [],
  );
});

// --- Check 2: the stubbed model verdict passes through -------------------------------

test('Check 2 reports the stubbed model verdict and never reaches the real model', async () => {
  const task = taskWith([REAL_FILE]);
  const draft = 'The TextFileToDocument class has a run method.';
  const r = await runGroundingCheck(task, draft, {
    call: stubCall('NOT_GROUNDED -- run returns a list, not a dict'),
  });
  assert.equal(r.verdict, 'ungrounded');
  assert.match(r.reason, /run returns a list/);
});
