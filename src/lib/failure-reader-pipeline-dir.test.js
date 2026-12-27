'use strict';

// src/lib/failure-reader.js loadRecordsFromPipelineDir on temporary pipeline folders: a record under queue/<state>/ is read by id, and a folder with no queue/ gives an empty map.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadRecordsFromPipelineDir } = require('./failure-reader.js');

test('loadRecordsFromPipelineDir returns the record id found under queue/<state>/', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-dir-records-'));
  try {
    const stateDir = path.join(root, 'queue', 'pending');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'HUB0001.json'), JSON.stringify({ id: 'HUB0001', history: [] }));
    const map = loadRecordsFromPipelineDir(root);
    assert.ok(map instanceof Map);
    assert.ok(map.has('HUB0001'));
    assert.equal(map.get('HUB0001').id, 'HUB0001');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('loadRecordsFromPipelineDir returns an empty map when pipelineDir has no queue/ folder', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-dir-records-'));
  try {
    const map = loadRecordsFromPipelineDir(root);
    assert.ok(map instanceof Map);
    assert.equal(map.size, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
