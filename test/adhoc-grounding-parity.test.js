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

// Multi-line fixture with backticks, a dollar sign, leading indentation, a non-ASCII
// character and a trailing newline. Any trim, normalise or escape step in the drafter
// changes these bytes and is caught by the verbatim checks below.
const MULTI_TEXT = '  Rename `oldName` to $newName in the report.\n'
  + '  Keep the indentation: caf\u00e9 and \u00fcnicode stay as written.\n';

test('a multi-line fixture with backticks, $, and non-ASCII reaches the drafter verbatim', () => {
  const task = adhocTask(MULTI_TEXT);
  const resolved = resolveGrounding(task).content;
  assert.strictEqual(resolved, MULTI_TEXT);
  const drafterPrompt = buildWriteAgenticPrompt(task);
  assert.ok(drafterPrompt.includes(MULTI_TEXT), 'drafter prompt must include the multi-line fixture verbatim');
});

// A second, different fixture. Each drafter prompt must carry its own resolver content and
// must not carry the other's, so a constant-output drafter cannot pass.
const SECOND_TEXT = 'Remove the deprecated FLAG_OLD branch from src/cli.js and update its test.';

test('each adhoc fixture gets its own grounding, not a constant or the other fixture', () => {
  const promptA = buildWriteAgenticPrompt(adhocTask(FIXTURE_TEXT));
  const promptB = buildWriteAgenticPrompt(adhocTask(SECOND_TEXT));
  assert.ok(promptA.includes(FIXTURE_TEXT), 'prompt A must carry fixture A');
  assert.ok(promptB.includes(SECOND_TEXT), 'prompt B must carry fixture B');
  assert.ok(!promptA.includes(SECOND_TEXT), 'prompt A must not carry fixture B');
  assert.ok(!promptB.includes(FIXTURE_TEXT), 'prompt B must not carry fixture A');
});

// Single-line fixture: the drafter must not embed the JSON-quoted form of the ask (the
// old silent-fallback shape). Only meaningful on a single-line fixture, since
// JSON.stringify escapes newlines.
test('the drafter does not embed the JSON-stringified ask for a single-line fixture', () => {
  const drafterPrompt = buildWriteAgenticPrompt(adhocTask(FIXTURE_TEXT));
  assert.ok(!drafterPrompt.includes(JSON.stringify(FIXTURE_TEXT)), 'drafter prompt must not contain JSON.stringify(rawText)');
});

// The drafter must fail with the same error the resolver itself throws, so it cannot
// catch and swallow the failure.
test('empty rawText: the drafter throws the same error name the resolver throws', () => {
  const task = adhocTask('');
  let resolverName = null;
  try { resolveGrounding(task); } catch (err) { resolverName = err.name; }
  assert.equal(resolverName, 'GroundingResolverError');
  let drafterName = null;
  try { buildWriteAgenticPrompt(task); } catch (err) { drafterName = err.name; }
  assert.equal(drafterName, resolverName);
});
