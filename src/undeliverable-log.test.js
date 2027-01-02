'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { appendNotice, readNotices, noticePath } = require('./undeliverable-log.js');

// Each test gets its own temp pipelineDir and removes it in a finally.
function withTmp(fn) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'undel-'));
  try {
    fn(d);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
}

const notice = (over = {}) => ({
  taskId: 'HUB0001',
  draftSha: 'abc123',
  kind: 'unsendable',
  nodeId: 'node-a',
  reason: 'record has no route',
  at: '2026-01-01T00:00:00.000Z',
  ...over,
});

test('the first append returns added and writes one line', () => {
  withTmp((d) => {
    assert.equal(appendNotice(d, notice()), 'added');
    const lines = fs.readFileSync(noticePath(d), 'utf8').split('\n').filter(Boolean);
    assert.equal(lines.length, 1);
  });
});

test('the same taskId and draftSha again returns repeat and writes nothing', () => {
  withTmp((d) => {
    assert.equal(appendNotice(d, notice()), 'added');
    assert.equal(appendNotice(d, notice({ reason: 'different text' })), 'repeat');
    const lines = fs.readFileSync(noticePath(d), 'utf8').split('\n').filter(Boolean);
    assert.equal(lines.length, 1);
  });
});

test('a different draftSha for the same taskId is a new notice', () => {
  withTmp((d) => {
    assert.equal(appendNotice(d, notice()), 'added');
    assert.equal(appendNotice(d, notice({ draftSha: 'def456' })), 'added');
    assert.equal(readNotices(d).length, 2);
  });
});

test('a write error throws and does not return a value', () => {
  withTmp((d) => {
    // make the queue dir a regular file so the read and the write both fail deterministically
    fs.writeFileSync(path.join(d, 'queue'), 'a file where the queue dir should be');
    let result;
    assert.throws(() => {
      result = appendNotice(d, notice());
    });
    assert.equal(result, undefined);
  });
});

test('readNotices returns the six fields for each stored row, one JSON object per line', () => {
  withTmp((d) => {
    appendNotice(d, notice());
    appendNotice(d, notice({ taskId: 'HUB0002' }));
    const lines = fs.readFileSync(noticePath(d), 'utf8').split('\n').filter(Boolean);
    assert.equal(lines.length, 2);
    const parsed = lines.map((l) => JSON.parse(l));
    assert.deepEqual(Object.keys(parsed[0]).sort(), ['at', 'draftSha', 'kind', 'nodeId', 'reason', 'taskId']);
    const rows = readNotices(d);
    assert.deepEqual(rows.map((r) => r.taskId), ['HUB0001', 'HUB0002']);
    assert.equal(rows[0].reason, 'record has no route');
  });
});

test('readNotices returns an empty array when the file does not exist yet', () => {
  withTmp((d) => {
    assert.deepEqual(readNotices(d), []);
  });
});

test('readNotices throws when the store path is a directory', () => {
  withTmp((d) => {
    fs.mkdirSync(noticePath(d), { recursive: true });
    assert.throws(() => readNotices(d), (err) => err.code === 'EISDIR');
  });
});

test('readNotices throws on a corrupt line rather than skipping it', () => {
  withTmp((d) => {
    fs.mkdirSync(path.dirname(noticePath(d)), { recursive: true });
    fs.writeFileSync(noticePath(d), '{"taskId": "HUB0001"\n');
    assert.throws(() => readNotices(d), /corrupt line 1/);
  });
});
