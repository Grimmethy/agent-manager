'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// HUB1207 1/2: applyBrainDumpSort must report postcondition-failed when a success-path status
// write does not persist. The writeJsonAtomicSync stub is a no-op, so the brain-dump file still
// holds the 'captured' status and the read-back check has to fail.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ATOMIC_PATH = require.resolve('../src/atomic-write.js');
const MODULE_PATH = require.resolve('../src/apply-group-a-brain-dump.js');

test('applyBrainDumpSort returns postcondition-failed when the status write does not persist', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bd-postcond-'));
  const registryPath = path.join(tmp, 'projects.json');
  fs.writeFileSync(registryPath, '[]');
  const prevRegistry = process.env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH;
  process.env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH = registryPath;

  try {
    // The module destructures writeJsonAtomicSync at load time, so the no-op stub must be in
    // place before it is required. Restore the real function once the module has loaded.
    const atomic = require(ATOMIC_PATH);
    const realWriteJson = atomic.writeJsonAtomicSync;
    atomic.writeJsonAtomicSync = () => {};
    delete require.cache[MODULE_PATH];
    let applyBrainDumpSort;
    try {
      ({ applyBrainDumpSort } = require(MODULE_PATH));
    } finally {
      atomic.writeJsonAtomicSync = realWriteJson;
    }

    const entry = {
      id: 'bd-postcond-1',
      rawText: 'Remember to look into the thing',
      status: 'captured',
      capturedAt: new Date().toISOString(),
    };
    const brainDumpPath = path.join(tmp, 'brain-dump.json');
    fs.writeFileSync(brainDumpPath, JSON.stringify({ entries: [entry] }));
    const secondBrainDir = path.join(tmp, 'vault');
    fs.mkdirSync(secondBrainDir);
    const pipelineDir = path.join(tmp, 'pipeline');
    fs.mkdirSync(pipelineDir);

    const task = {
      id: 'task-postcond-1',
      promptContext: { brainDumpEntryId: entry.id, rawText: entry.rawText, existingQueuedTitles: [] },
    };
    const implementResponse = JSON.stringify({
      secondBrainPath: 'Ideas/thing.md',
      tags: ['thing'],
      actionable: false,
      rationale: 'test',
      belongsToProject: null,
      requiresResearch: false,
      possibleDuplicateOf: null,
      relatedNotes: [],
    });

    const out = applyBrainDumpSort({ implementResponse, task, brainDumpPath, secondBrainDir, pipelineDir });
    assert.equal(out.success, false);
    assert.equal(out.reason, 'postcondition-failed');
    assert.equal(out.brainDumpEntryId, entry.id);
  } finally {
    if (prevRegistry === undefined) delete process.env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH;
    else process.env.AGENT_MANAGER_PROJECTS_REGISTRY_PATH = prevRegistry;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
