'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { sweep, CONTEXT_LOG_SUBDIR, BATCH_CAP } = require('../src/context-log-sweep.js');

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

test('a session id with path characters cannot write outside the context-log subdir', async () => {
  const { root, pipelineDir, inbox } = makeFixture();
  const secondBrainDir = path.join(root, 'vault');
  fs.mkdirSync(secondBrainDir);
  writeEntry(inbox, 'cl-5-eeeeee.json', '../../escape', 'traversal attempt');

  const summary = await run({ pipelineDir, secondBrainDir });

  assert.equal(summary.appended, 1);
  assert.equal(fs.existsSync(path.join(root, 'escape.md')), false, 'must not write outside secondBrainDir');
  assert.equal(fs.existsSync(path.join(secondBrainDir, 'escape.md')), false, 'must not write outside the context-log subdir');
  assert.ok(fs.existsSync(path.join(secondBrainDir, CONTEXT_LOG_SUBDIR, 'escape.md')), 'sanitised note must land in the subdir');
});

test('malformed and summary-less inbox records are skipped while the valid one is written', async () => {
  const { root, pipelineDir, inbox } = makeFixture();
  const secondBrainDir = path.join(root, 'vault');
  fs.mkdirSync(secondBrainDir);
  fs.writeFileSync(path.join(inbox, 'cl-6-ffffff.json'), '{ not json');
  fs.writeFileSync(path.join(inbox, 'cl-7-gggggg.json'), JSON.stringify({ sessionId: 'chat-1700000004-eeeeeeee', summary: '', taskRef: null }));
  const validSession = 'chat-1700000005-ffffffff';
  writeEntry(inbox, 'cl-8-hhhhhh.json', validSession, 'valid among bad');

  const summary = await run({ pipelineDir, secondBrainDir });

  assert.equal(summary.scanned, 1);
  assert.equal(summary.appended, 1);
  assert.equal(summary.errors, 0);
  assert.ok(fs.existsSync(path.join(secondBrainDir, CONTEXT_LOG_SUBDIR, `${validSession}.md`)), 'valid note must exist');
});

test('a sweep processes at most BATCH_CAP inbox entries per run', async () => {
  const { root, pipelineDir, inbox } = makeFixture();
  const secondBrainDir = path.join(root, 'vault');
  fs.mkdirSync(secondBrainDir);
  const total = BATCH_CAP + 5;
  for (let i = 0; i < total; i += 1) {
    const hex = i.toString(16).padStart(8, '0');
    writeEntry(inbox, `cl-b${i}.json`, `chat-1700001${String(i).padStart(3, '0')}-${hex}`, `entry ${i}`);
  }

  const summary = await run({ pipelineDir, secondBrainDir });

  assert.equal(summary.scanned, BATCH_CAP);
  assert.equal(summary.appended, BATCH_CAP);
  assert.equal(fs.readdirSync(inbox).length, total - BATCH_CAP, 'entries beyond the cap stay queued');
});

test('an unresolvable taskRef is omitted: the note is written without a project link', async () => {
  const { root, pipelineDir, inbox } = makeFixture();
  const secondBrainDir = path.join(root, 'vault');
  fs.mkdirSync(secondBrainDir);
  const repoRoot = path.join(root, 'my-repo');
  const session = 'chat-1700000006-abababab';
  const filePath = path.join(inbox, 'cl-9-iiiiii.json');
  fs.writeFileSync(filePath, JSON.stringify({
    sessionId: session, summary: 'ref to nothing', taskRef: 'NO-SUCH-TASK-0001', extractedAt: new Date().toISOString(),
  }));

  const summary = await run({ pipelineDir, repoRoot, secondBrainDir });

  assert.equal(summary.appended, 1);
  const note = fs.readFileSync(path.join(secondBrainDir, CONTEXT_LOG_SUBDIR, `${session}.md`), 'utf8');
  assert.ok(note.includes('ref to nothing'), 'note must still be written');
  assert.equal(note.includes('[[my-repo]]'), false, 'unresolved ref must not be linked');
  assert.equal(note.includes('NO-SUCH-TASK-0001'), false, 'unresolved ref id must be omitted');
});
