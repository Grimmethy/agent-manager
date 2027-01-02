'use strict';

// Prompt-contract test: pins load-bearing brainDumpSortImplementPrompt rules as exact
// substrings. Complements src/lib/prompt-implementation.test.js (regex-based). This only
// proves the instruction text is present; it does not prove model compliance.

const test = require('node:test');
const assert = require('node:assert/strict');

const { brainDumpSortImplementPrompt } = require('./prompt-implementation.js');

// Every sentence here must appear verbatim in the prompt built by brainDumpSortImplementPrompt.
const PINNED_RULES = [
  {
    name: 'requiresResearch is true only for EXTERNAL information',
    sentence: 'true ONLY if properly resolving this note means finding NEW information from EXTERNAL sources',
  },
  {
    name: 'internal repo verification is never research',
    sentence: "never true for a note that just needs THIS repo's own code, config, or queue state read/confirmed",
  },
  {
    name: 'research_task may lack web access on some deployments',
    sentence: 'research_task tasks are NOT guaranteed to have web access enabled on every deployment',
  },
];

test('brainDumpSortImplementPrompt contains every pinned load-bearing sentence', () => {
  const prompt = brainDumpSortImplementPrompt({ promptContext: { rawText: 'a test note' } }, 'plan text');
  for (const { name, sentence } of PINNED_RULES) {
    assert.ok(prompt.includes(sentence), `missing pinned rule: ${name}`);
  }
});
