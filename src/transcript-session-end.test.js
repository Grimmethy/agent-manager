'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { main } = require('../scripts/transcript-session-end.js');

// Every fixture lives in a fresh temp dir under os.tmpdir(); never the real ~/.claude or SecondBrain.
function withTmp(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tse-'));
  try {
    return fn(path.join(tmp, 'queue', 'transcript-index-inbox'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('a valid payload writes exactly one marker with the three fields', () => withTmp((inbox) => {
  const marker = main(JSON.stringify({ session_id: 's1', transcript_path: '/x.jsonl' }), { inboxDir: inbox });
  assert.ok(marker);
  assert.deepEqual(fs.readdirSync(inbox), ['s1.json']);
  const onDisk = JSON.parse(fs.readFileSync(path.join(inbox, 's1.json'), 'utf8'));
  assert.equal(onDisk.sessionId, 's1');
  assert.equal(onDisk.transcriptPath, '/x.jsonl');
  assert.match(onDisk.endedAt, /^\d{4}-\d{2}-\d{2}T/);
}));

test('a second payload for the same session overwrites the single marker', () => withTmp((inbox) => {
  const first = main(JSON.stringify({ session_id: 's1', transcript_path: '/a.jsonl' }), { inboxDir: inbox });
  main(JSON.stringify({ session_id: 's1', transcript_path: '/b.jsonl' }), { inboxDir: inbox });
  assert.deepEqual(fs.readdirSync(inbox), ['s1.json']);
  const onDisk = JSON.parse(fs.readFileSync(path.join(inbox, 's1.json'), 'utf8'));
  assert.equal(onDisk.transcriptPath, '/b.jsonl');
  assert.ok(onDisk.endedAt >= first.endedAt);
}));

test('malformed JSON writes nothing and creates no inbox', () => withTmp((inbox) => {
  assert.equal(main('{not json', { inboxDir: inbox }), null);
  assert.equal(fs.existsSync(inbox), false);
}));

test('a missing session_id writes nothing', () => withTmp((inbox) => {
  assert.equal(main(JSON.stringify({ transcript_path: '/x.jsonl' }), { inboxDir: inbox }), null);
  assert.equal(fs.existsSync(inbox), false);
}));

test('a session_id with a path separator or .. is rejected and writes nothing', () => withTmp((inbox) => {
  for (const bad of ['a/b', '../evil', '..', 'x\\y']) {
    assert.equal(main(JSON.stringify({ session_id: bad, transcript_path: '/x' }), { inboxDir: inbox }), null, bad);
  }
  assert.equal(fs.existsSync(inbox), false);
}));

test('the hook source contains no timers or sleep', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'transcript-session-end.js'), 'utf8');
  assert.doesNotMatch(src, /setInterval|setTimeout|sleep/);
});
