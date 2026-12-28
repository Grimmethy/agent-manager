'use strict';

// Parity test: the drafter's adhoc grounding read (buildWriteAgenticPrompt in
// src/local-agentic-write-draft.js) and resolveGrounding (src/grounding-resolver.js)
// must return byte-identical content for one adhoc fixture.
//
// Also: an adhoc task with empty rawText must fail in the drafter, because the resolver
// throws there (the old inline path silently fell back to JSON.stringify).
//
// Environment: HOME and every state path the drafter reads are redirected to a temp
// directory. Nothing here imports src/local-client.js or calls 127.0.0.1:11434.
// Non-adhoc tasks keep the inline fallback and are not covered by this test.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'adhoc-grounding-parity-'));
const stateDirs = {
  HOME: path.join(tmpRoot, 'home'),
  AGENT_MANAGER_PIPELINE_DIR: path.join(tmpRoot, 'pipeline'),
};
for (const [k, v] of Object.entries(stateDirs)) {
  fs.mkdirSync(v, { recursive: true });
  process.env[k] = v;
}

const { buildWriteAgenticPrompt } = require('../src/local-agentic-write-draft.js');
const { resolveGrounding } = require('../src/grounding-resolver.js');

function adhocTask(rawText) {
  return {
    id: 'adhoc-parity-fixture',
    kind: 'adhoc',
    domain: 'adhoc',
    title: 'Parity fixture',
    promptContext: { rawText },
  };
}

const FIXTURE_TEXT = 'Add SYNTAX_OK to the report output. Cite src/report.js for the change.';

test('drafter grounding and resolveGrounding are byte-identical for an adhoc fixture', () => {
  const task = adhocTask(FIXTURE_TEXT);
  const drafterPrompt = buildWriteAgenticPrompt(task);
  const resolved = resolveGrounding(task).content;
  assert.strictEqual(resolved, FIXTURE_TEXT);
  assert.ok(drafterPrompt.includes(resolved), 'drafter prompt must carry the resolver content verbatim');
});

test('an adhoc task with empty rawText fails in the drafter (no silent JSON fallback)', () => {
  const task = adhocTask('');
  assert.throws(() => buildWriteAgenticPrompt(task), (err) => err && err.name === 'GroundingResolverError');
});
