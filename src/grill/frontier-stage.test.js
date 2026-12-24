'use strict';
require('../test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runFrontierStage } = require('./frontier-stage.js');

const SLUG = 'grid-render';

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grill-frontier-'));
  const featuresRoot = path.join(root, 'features');
  const dir = path.join(featuresRoot, SLUG, 'grill');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(featuresRoot, SLUG, 'request.md'),
    'Grid render\n\nRender the `gridRender` view for the board.\n',
  );
  fs.writeFileSync(
    path.join(dir, 'facts.md'),
    '## CURRENT STATE\nThe board renders through renderBoard.\n\n## OPEN UNKNOWNS\n- who owns grid-export?\n',
  );
  fs.writeFileSync(path.join(dir, 'decisions.md'), '');
  return { root, featuresRoot, dir };
}

function stubModel(calls) {
  return async (prompt) => {
    calls.push(prompt);
    return JSON.stringify({
      questions: [
        { n: 1, title: 'Ownership', body: 'Who owns grid-export?', recommendation: 'The grill agent' },
        { n: 2, title: 'Scope', body: 'Should we include mobile?', recommendation: 'Yes' },
      ],
    });
  };
}

function stubPanel() {
  return { posted: [], count: 0 };
}

test('frontier stage writes round file with numbered questions and recommended answers', async () => {
  const f = fixture();
  const calls = [];
  const panel = stubPanel();
  const result = await runFrontierStage({
    slug: SLUG,
    featuresRoot: f.featuresRoot,
    model: stubModel(calls),
    postToPanel: (slug, text) => {
      panel.posted.push({ slug, text });
      panel.count++;
    },
  });

  assert.ok(result.file.endsWith('round-1.md'));
  assert.equal(result.questions.length, 2);
  assert.equal(result.isEmpty, false);

  const roundText = fs.readFileSync(result.file, 'utf8');
  assert.ok(roundText.includes('❓ Q1 - Ownership: Who owns grid-export?'));
  assert.ok(roundText.includes('➡️  Recommended answer: The grill agent'));
  assert.ok(roundText.includes('❓ Q2 - Scope: Should we include mobile?'));
  assert.ok(roundText.includes('➡️  Recommended answer: Yes'));

  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes('FRONTIER ROUND'));
  assert.ok(panel.count === 1);
});

test('frontier stage handles empty questions', async () => {
  const f = fixture();
  const calls = [];
  const stub = async () => JSON.stringify({ questions: [] });
  const result = await runFrontierStage({
    slug: SLUG,
    featuresRoot: f.featuresRoot,
    model: stub,
  });

  assert.ok(result.isEmpty);
  const roundText = fs.readFileSync(result.file, 'utf8');
  assert.ok(roundText.includes('FRONTIER EMPTY'));
  assert.ok(roundText.includes('No open questions found'));
});

test('frontier stage fails if facts.md is missing', async () => {
  const f = fixture();
  fs.unlinkSync(path.join(f.dir, 'facts.md'));
  const calls = [];
  await assert.rejects(
    runFrontierStage({
      slug: SLUG,
      featuresRoot: f.featuresRoot,
      model: stubModel(calls),
    }),
    (err) => err.message.includes('facts.md'),
  );
  assert.equal(calls.length, 0);
});

test('frontier stage increments round number', async () => {
  const f = fixture();
  // Create a previous round
  fs.writeFileSync(path.join(f.dir, 'round-1.md'), '# Previous round\n');
  const result = await runFrontierStage({
    slug: SLUG,
    featuresRoot: f.featuresRoot,
    model: stubModel([]),
  });
  assert.ok(result.file.endsWith('round-2.md'));
});
