'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { sweep, CONTEXT_LOG_SUBDIR } = require('../src/context-log-sweep.js');

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cls-keep-failed-'));
  const pipelineDir = path.join(root, 'pipeline');
  const inbox = path.join(pipelineDir, 'queue', 'context-log-inbox');
  fs.mkdirSync(inbox, { recursive: true });
  return { root, pipelineDir, inbox };
}

function writeEntry(inbox, name, sessionId, summary) {
  const filePath = path.join(inbox, name);
  fs.writeFileSync(filePath, JSON.stringify({
    sessionId,
    summary,
    taskRef: null,
    extractedAt: new Date().toISOString(),
  }, null, 2));
  return filePath;
}

function run(opts) {
  return sweep({ privateTopics: [], rebuildDiscussedIn: () => {}, ...opts });
}

test('a failed note write keeps its inbox entry and counts one error', async () => {
  const { root, pipelineDir, inbox } = makeFixture();
  // A regular file where the secondBrainDir should be: mkdir under it throws for real.
  const secondBrainDir = path.join(root, 'not-a-dir');
  fs.writeFileSync(secondBrainDir, 'x');
  const filePath = writeEntry(inbox, 'cl-1-aaaaaa.json', 'chat-1700000000-aaaaaaaa', 'failing entry');

  const summary = await run({ pipelineDir, secondBrainDir });

  assert.equal(summary.errors, 1);
  assert.equal(summary.appended, 0);
  assert.ok(fs.existsSync(filePath), 'inbox file must survive a failed write');
});

test('a successful note write removes its inbox entry and counts it appended', async () => {
  const { root, pipelineDir, inbox } = makeFixture();
  const secondBrainDir = path.join(root, 'vault');
  fs.mkdirSync(secondBrainDir);
  const filePath = writeEntry(inbox, 'cl-2-bbbbbb.json', 'chat-1700000001-bbbbbbbb', 'good entry');

  const summary = await run({ pipelineDir, secondBrainDir });

  assert.equal(summary.errors, 0);
  assert.equal(summary.appended, 1);
  assert.equal(fs.existsSync(filePath), false, 'written entry must be removed');
});

test('in a mixed batch only the successfully written entry is removed', async () => {
  const { root, pipelineDir, inbox } = makeFixture();
  const secondBrainDir = path.join(root, 'vault');
  fs.mkdirSync(secondBrainDir);
  const subdir = path.join(secondBrainDir, CONTEXT_LOG_SUBDIR);
  fs.mkdirSync(subdir, { recursive: true });
  // The note path for the failing session is a directory, so appending to it throws.
  const badSession = 'chat-1700000003-cccccccc';
  fs.mkdirSync(path.join(subdir, `${badSession}.md`));

  const goodSession = 'chat-1700000002-dddddddd';
  const goodFile = writeEntry(inbox, 'cl-3-cccccc.json', goodSession, 'good in batch');
  const badFile = writeEntry(inbox, 'cl-4-dddddd.json', badSession, 'bad in batch');

  const summary = await run({ pipelineDir, secondBrainDir });

  assert.equal(summary.errors, 1);
  assert.equal(summary.appended, 1);
  assert.equal(fs.existsSync(goodFile), false, 'successful entry must be removed');
  assert.ok(fs.existsSync(badFile), 'failed entry must stay in the inbox');
});
