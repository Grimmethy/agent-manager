'use strict';

// A decompose's IMPLEMENT draft is a numbered list rendered from task.subTaskProposals; the reviewer was told to expect JSON and rejected valid
// decomposes as "numbered prose, not the required JSON array" (HUB0503). These tests pin the two halves of the fix: the guidance expects the
// numbered list, and the verdict prompt states the structured array's real validity from the record.
// Run: node --test src/review-decompose-format.test.js

process.env.AGENT_MANAGER_REPO_ROOT = require('node:os').tmpdir();

const test = require('node:test');
const assert = require('node:assert/strict');
require('./task-sources.js');
const { buildVerdictPrompt, structuredSubTasksLine } = require('./review-task.js');

const PIECES = [
  { title: 'Add the helper module', rawText: 'Create src/x.js with one exported function and its test.' },
  { title: 'Wire the helper into the route', rawText: 'Call the helper from the route and add a route test.' },
];

function decomposeTask(extra = {}) {
  return {
    id: 'adhoc-decompose-format-1',
    domain: 'adhoc',
    source: 'manual',
    title: 'build x and wire it',
    adhocResolution: 'decompose',
    promptContext: { rawText: 'build x and wire it into the route' },
    planResponse: 'PLAN: split in two',
    implementResponse: '1. Add the helper module\n   Create src/x.js ...\n2. Wire the helper into the route\n   Call the helper ...',
    subTaskProposals: PIECES,
    ...extra,
  };
}

test('structuredSubTasksLine: a valid array of 2+ {title, rawText} entries is reported with its count', () => {
  assert.match(structuredSubTasksLine({ subTaskProposals: PIECES }), /^STRUCTURED SUB-TASKS ON THE RECORD: a valid array of 2 \{title, rawText\} entries/);
  assert.match(structuredSubTasksLine({ subTaskProposals: JSON.stringify(PIECES) }), /a valid array of 2 /, 'a JSON string on the record counts too');
});

test('structuredSubTasksLine: no array, a one-entry array, or an entry without title/rawText is NONE VALID', () => {
  for (const subTaskProposals of [undefined, null, '[not json', [PIECES[0]], [PIECES[0], { title: 'no text' }], [PIECES[0], { title: ' ', rawText: 'r' }], [PIECES[0], 'just a string']]) {
    assert.match(structuredSubTasksLine({ subTaskProposals }), /^STRUCTURED SUB-TASKS ON THE RECORD: NONE VALID/, JSON.stringify(subTaskProposals));
  }
});

test('buildVerdictPrompt: a decompose prompt carries the structured line right after the IMPLEMENT draft', () => {
  const prompt = buildVerdictPrompt(decomposeTask(), { flags: [] }, '');
  const draft = prompt.indexOf('--- IMPLEMENT draft ---');
  const line = prompt.indexOf('STRUCTURED SUB-TASKS ON THE RECORD: a valid array of 2');
  assert.ok(draft >= 0 && line > draft, 'the line follows the draft');
  assert.ok(line < prompt.indexOf('--- Deterministic fact-check pre-filter'), 'and comes before the fact-check block');
  assert.match(buildVerdictPrompt(decomposeTask({ subTaskProposals: [] }), { flags: [] }, ''), /STRUCTURED SUB-TASKS ON THE RECORD: NONE VALID/);
});

test('buildVerdictPrompt: a non-decompose draft gets no structured line', () => {
  const prompt = buildVerdictPrompt(decomposeTask({ adhocResolution: undefined, subTaskProposals: undefined }), { flags: [] }, '');
  assert.doesNotMatch(prompt, /STRUCTURED SUB-TASKS ON THE RECORD/);
});

test('decompose guidance: expects the numbered list and no longer asks for well-formed JSON', () => {
  const prompt = buildVerdictPrompt(decomposeTask(), { flags: [] }, '');
  assert.match(prompt, /NUMBERED LIST/);
  assert.match(prompt, /never reject because the draft is a list or prose rather than JSON/);
  assert.doesNotMatch(prompt, /the JSON itself is malformed/);
  assert.doesNotMatch(prompt, /Is the JSON well-formed/);
  assert.match(prompt, /COVERAGE IS THE MAIN TEST/, 'the coverage rule is unchanged');
});
