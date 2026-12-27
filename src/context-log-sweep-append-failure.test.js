'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const abg = require('./apply-group-a-brain-dump.js');
const FAIL_ID = 'chat-2-bbbbbbbb';
abg.appendMarkdownLineAtomic = (dest, line) => {
  if (path.basename(dest) === FAIL_ID + '.md') throw new Error('simulated append failure');
  fs.appendFileSync(dest, line);
};
const { sweep, notePath } = require('./context-log-sweep.js');
const { inboxDir } = require('./context-log-marker.js');

test('failed append keeps its inbox file; successful append is consumed', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clsweep-'));
  const pipelineDir = path.join(root, 'pipeline');
  const brainDir = path.join(root, 'brain');
  const dir = inboxDir(pipelineDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  const okFile = path.join(dir, 'ok.json');
  const failFile = path.join(dir, 'fail.json');
  fs.writeFileSync(okFile, JSON.stringify({ sessionId: 'chat-1-aaaaaaaa', summary: 'ok summary' }));
  fs.writeFileSync(failFile, JSON.stringify({ sessionId: FAIL_ID, summary: 'fail summary' }));
  const origErr = console.error;
  console.error = () => {};
  let summary;
  try {
    summary = await sweep({ pipelineDir, repoRoot: undefined, secondBrainDir: brainDir, privateTopics: [], rebuildDiscussedIn: () => {} });
  } finally {
    console.error = origErr;
  }
  assert.strictEqual(summary.errors, 1);
  assert.strictEqual(summary.appended, 1);
  assert.ok(fs.existsSync(failFile), 'failed record must stay in the inbox');
  assert.ok(!fs.existsSync(okFile), 'successful record must be unlinked');
  assert.ok(fs.readFileSync(notePath(brainDir, 'chat-1-aaaaaaaa'), 'utf8').includes('ok summary'));
});
