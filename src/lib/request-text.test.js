'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { requestText, requestJson, LIMIT } = require('./request-text.js');
const { buildPlanPrompt } = require('../prompts.js');
const { adhocHarnessSearchPlanPrompt, adhocHarnessSearchImplementPrompt } = require('../prompts.js');
const { buildWriteAgenticPrompt } = require('../local-agentic-write-draft.js');
const { buildOrientPrompt } = require('../orient-pass.js');

const digest = (count, size) => ({
  projectSlug: 'demo',
  items: Array.from({ length: count }, (_, i) => ({ n: i + 1, rule: 'silent-catch-block', file: `src/file-${i + 1}.py`, line: 10 + i, snippet: 's'.repeat(size), enclosingCode: 'e'.repeat(size) })),
});
const task = (ctx) => ({ id: 't', title: 'Digest', domain: 'adhoc', source: 'adhoc', promptContext: ctx, history: [] });

test('a small record and a task with its own words read as before', () => {
  const small = { projectSlug: 'demo', items: [{ n: 1 }] };
  assert.equal(requestText(small), JSON.stringify(small));
  assert.equal(requestText({ rawText: 'do it', other: 1 }), 'do it');
});

test('a record of twelve findings keeps all twelve, shortening only code', () => {
  const ctx = digest(12, 3000);
  const out = requestText(ctx);
  assert.ok(out.length <= LIMIT, String(out.length));
  for (let i = 1; i <= 12; i++) assert.ok(out.includes(`"file":"src/file-${i}.py","line":${9 + i}`), `finding ${i}`);
  assert.ok(out.includes('...[cut]'));
  assert.equal(ctx.items[0].snippet.length, 3000, 'the record is not changed');
});

test('a record that fits is shown whole', () => {
  const ctx = digest(12, 400);
  assert.equal(requestText(ctx), JSON.stringify(ctx));
});

test('the words of a candidate come before its file text and are not cut', () => {
  const ctx = { candidateId: 'AC-1', fetchedFiles: [{ path: 'src/a.js', content: 'c'.repeat(40000) }], body: `### fix register()\n${'b'.repeat(9000)}END-OF-BODY` };
  const out = requestText(ctx);
  assert.ok(out.length <= LIMIT);
  assert.ok(out.includes('END-OF-BODY'));
  assert.ok(out.indexOf('END-OF-BODY') < out.indexOf('"fetchedFiles"'));
});

test('a record with no code to shorten is still bounded and says it was cut', () => {
  const out = requestJson({ note: 'n'.repeat(LIMIT * 2) });
  assert.ok(out.endsWith('\n...[truncated]'));
  assert.ok(out.length <= LIMIT + 20);
});

test('every drafting prompt shows the last finding', () => {
  const t = task(digest(12, 3000));
  const prompts = {
    plan: buildPlanPrompt(t),
    searchPlan: adhocHarnessSearchPlanPrompt(t),
    searchImplement: adhocHarnessSearchImplementPrompt(t, 'plan'),
    write: buildWriteAgenticPrompt({ ...t, domain: 'observability' }),
    orient: buildOrientPrompt(t, ''),
  };
  for (const [name, prompt] of Object.entries(prompts)) assert.ok(prompt.includes('src/file-12.py'), name);
});
