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

test('loadRecordsFromPipelineDir reads records from every queue state folder, not only one', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-dir-records-'));
  try {
    for (const [state, id] of [['pending', 'HUB0001'], ['blocked', 'HUB0002']]) {
      const stateDir = path.join(root, 'queue', state);
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(path.join(stateDir, `${id}.json`), JSON.stringify({ id, history: [] }));
    }
    const map = loadRecordsFromPipelineDir(root);
    assert.equal(map.size, 2);
    assert.ok(map.has('HUB0001'));
    assert.ok(map.has('HUB0002'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('loadRecordsFromPipelineDir keys a record by its id field, not by its filename', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-dir-records-'));
  try {
    const stateDir = path.join(root, 'queue', 'pending');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'OTHER.json'), JSON.stringify({ id: 'HUB0002', history: [] }));
    const map = loadRecordsFromPipelineDir(root);
    assert.equal(map.size, 1);
    assert.ok(map.has('HUB0002'));
    assert.equal(map.get('HUB0002').id, 'HUB0002');
    assert.equal(map.has('OTHER'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('loadRecordsFromPipelineDir ignores JSON files directly under pipelineDir, outside queue/', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-dir-records-'));
  try {
    fs.writeFileSync(path.join(root, 'HUB0003.json'), JSON.stringify({ id: 'HUB0003', history: [] }));
    const map = loadRecordsFromPipelineDir(root);
    assert.equal(map.size, 0);
    assert.equal(map.has('HUB0003'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('loadRecordsFromPipelineDir reads a record under queue/drafting/<lane>/', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-dir-records-'));
  try {
    const laneDir = path.join(root, 'queue', 'drafting', 'lane-a');
    fs.mkdirSync(laneDir, { recursive: true });
    fs.writeFileSync(path.join(laneDir, 'HUB0004.json'), JSON.stringify({ id: 'HUB0004', history: [] }));
    const map = loadRecordsFromPipelineDir(root);
    assert.ok(map.has('HUB0004'));
    assert.equal(map.size, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
