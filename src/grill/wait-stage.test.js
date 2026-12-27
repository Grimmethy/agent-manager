'use strict';
require('../test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runWaitStage } = require('./wait-stage.js');

const SLUG = 'grid-render';

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grill-wait-'));
  const featuresRoot = path.join(root, 'features');
  const dir = path.join(featuresRoot, SLUG, 'grill');
  fs.mkdirSync(dir, { recursive: true });
  return { root, featuresRoot };
}

test('wait stage returns immediately with waiting status', async () => {
  const f = fixture();
  const onAnswers = async () => [];
  const result = await runWaitStage({
    slug: SLUG,
    featuresRoot: f.featuresRoot,
    onAnswers,
  });
  assert.equal(result.status, 'waiting');
  assert.equal(result.slug, SLUG);
});

test('wait stage fails without onAnswers callback', async () => {
  const f = fixture();
  await assert.rejects(
    runWaitStage({
      slug: SLUG,
      featuresRoot: f.featuresRoot,
    }),
    (err) => err.message.includes('onAnswers'),
  );
});

test('wait stage fails without featuresRoot', async () => {
  await assert.rejects(
    runWaitStage({
      slug: SLUG,
      featuresRoot: null,
      onAnswers: async () => [],
    }),
    (err) => err.message.includes('featuresRoot'),
  );
});
