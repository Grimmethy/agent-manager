'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// repair-infra-sort-attempts.test.js -- tests for the infra sort attempts repair sweep.
// Run: node --test scripts/repair-infra-sort-attempts.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { repairInfraSortAttempts } = require('../src/repair-infra-sort-attempts.js');

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'repair-infra-'));
  const mk = (...p) => { const d = path.join(root, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
  const A = mk('A');
  const B = mk('B');
  for (const d of ['pending', 'adhoc', 'drafting', 'review', 'blocked', 'done']) {
    mk(A, 'queue', d);
    mk(B, 'queue', d);
  }
  mk(A, 'history');
  mk(B, 'history');
  fs.writeFileSync(path.join(A, 'task-domains.json'), '{}');
  fs.writeFileSync(path.join(B, 'task-domains.json'), '{}');
  const projectsPath = path.join(root, 'projects.json');
  fs.writeFileSync(projectsPath, JSON.stringify([
    { pipelineDir: A, repoRoot: path.join(root, 'repoA'), label: 'A' },
    { pipelineDir: B, repoRoot: path.join(root, 'repoB'), label: 'B' },
  ]));
  return { root, A, B, projectsPath };
}

function writeBrainDump(pipelineDir, data) {
  fs.writeFileSync(path.join(pipelineDir, 'brain-dump.json'), JSON.stringify(data, null, 2));
}

function writeTask(pipelineDir, stage, name, data) {
  const dir = path.join(pipelineDir, 'queue', stage);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), JSON.stringify(data, null, 2));
}

test('repairs only infra-burned entries: sortAttempt >= 3 with all task records classifying as infra', async () => {
  const sb = sandbox();
  // Entry 1: infra-burned (should be repaired)
  writeBrainDump(sb.A, {
    'bd-infra-1': {
      id: 'bd-infra-1',
      sortAttempt: 5,
      contentBurned: false,
      title: 'infra-burned entry',
    },
  });
  // Task records for bd-infra-1 -- all infra (category: infra-error)
  writeTask(sb.A, 'blocked', 'brain-dump-sort-bd-infra-1-0a.json', {
    id: 'brain-dump-sort-bd-infra-1-0a',
    status: 'blocked',
    blockedReason: 'test',
    category: 'infra-error',
  });
  writeTask(sb.A, 'done', 'brain-dump-sort-bd-infra-1-1a.json', {
    id: 'brain-dump-sort-bd-infra-1-1a',
    status: 'done',
    category: 'infra-error',
  });

  const summary = await repairInfraSortAttempts({ projects: [{ pipelineDir: sb.A }] });
  assert.equal(summary.repaired.length, 1, 'one entry was repaired');
  assert.equal(summary.repaired[0].entryId, 'bd-infra-1');
  assert.equal(summary.repaired[0].sortAttempt, 0, 'purely infra: sortAttempt restored to 0');
  assert.equal(summary.repaired[0].infraMigrated, 5, 'all 5 attempts migrated to infraSortAttempts');

  const brainDump = JSON.parse(fs.readFileSync(path.join(sb.A, 'brain-dump.json'), 'utf8'));
  assert.equal(brainDump['bd-infra-1'].sortAttempt, 0);
  assert.equal(brainDump['bd-infra-1'].infraSortAttempts, 5);
  assert.equal(brainDump['bd-infra-1'].repairedInfraSortAttempts, true, 'repairedInfraSortAttempts guard stamped');
});

test('is idempotent: running twice produces the same result', async () => {
  const sb = sandbox();
  writeBrainDump(sb.A, {
    'bd-infra-2': {
      id: 'bd-infra-2',
      sortAttempt: 4,
      contentBurned: false,
      title: 'infra-burned entry 2',
    },
  });
  writeTask(sb.A, 'blocked', 'brain-dump-sort-bd-infra-2-0a.json', {
    id: 'brain-dump-sort-bd-infra-2-0a',
    status: 'blocked',
    blockedReason: 'ECONNREFUSED',
  });

  const summary1 = await repairInfraSortAttempts({ projects: [{ pipelineDir: sb.A }] });
  assert.equal(summary1.repaired.length, 1);
  assert.equal(summary1.repaired[0].sortAttempt, 0);

  const summary2 = await repairInfraSortAttempts({ projects: [{ pipelineDir: sb.A }] });
  assert.equal(summary2.repaired.length, 0, 'second run repairs nothing (idempotent)');

  const brainDump = JSON.parse(fs.readFileSync(path.join(sb.A, 'brain-dump.json'), 'utf8'));
  assert.equal(brainDump['bd-infra-2'].sortAttempt, 0);
  assert.equal(brainDump['bd-infra-2'].infraSortAttempts, 4);
  assert.equal(brainDump['bd-infra-2'].repairedInfraSortAttempts, true);
});

test('leaves content-burned entries alone', async () => {
  const sb = sandbox();
  // Entry with contentBurned: true -- should be skipped entirely.
  writeBrainDump(sb.A, {
    'bd-burned-1': {
      id: 'bd-burned-1',
      sortAttempt: 5,
      contentBurned: true,
      title: 'content-burned entry',
    },
  });
  writeTask(sb.A, 'blocked', 'brain-dump-sort-bd-burned-1-0a.json', {
    id: 'brain-dump-sort-bd-burned-1-0a',
    status: 'blocked',
    category: 'infra-error',
  });

  const summary = await repairInfraSortAttempts({ projects: [{ pipelineDir: sb.A }] });
  assert.equal(summary.repaired.length, 0, 'content-burned entry not repaired');

  const brainDump = JSON.parse(fs.readFileSync(path.join(sb.A, 'brain-dump.json'), 'utf8'));
  assert.equal(brainDump['bd-burned-1'].sortAttempt, 5, 'sortAttempt unchanged');
  assert.equal(brainDump['bd-burned-1'].infraSortAttempts, undefined, 'infraSortAttempts not added');
  assert.equal(brainDump['bd-burned-1'].repairedInfraSortAttempts, undefined, 'guard not stamped');
});

test('leaves non-infra entries alone: at least one task record not infra means skip', async () => {
  const sb = sandbox();
  writeBrainDump(sb.A, {
    'bd-mixed-1': {
      id: 'bd-mixed-1',
      sortAttempt: 4,
      contentBurned: false,
      title: 'mixed entry',
    },
  });
  // One infra task, one non-infra task -- should NOT be repaired.
  writeTask(sb.A, 'blocked', 'brain-dump-sort-bd-mixed-1-0a.json', {
    id: 'brain-dump-sort-bd-mixed-1-0a',
    status: 'blocked',
    category: 'infra-error',
  });
  writeTask(sb.A, 'blocked', 'brain-dump-sort-bd-mixed-1-1a.json', {
    id: 'brain-dump-sort-bd-mixed-1-1a',
    status: 'blocked',
    blockedReason: 'model hallucination',
  });

  const summary = await repairInfraSortAttempts({ projects: [{ pipelineDir: sb.A }] });
  assert.equal(summary.repaired.length, 0, 'mixed entry not repaired');

  const brainDump = JSON.parse(fs.readFileSync(path.join(sb.A, 'brain-dump.json'), 'utf8'));
  assert.equal(brainDump['bd-mixed-1'].sortAttempt, 4, 'sortAttempt unchanged');
});

test('skips entries with sortAttempt < 3', async () => {
  const sb = sandbox();
  writeBrainDump(sb.A, {
    'bd-low-1': {
      id: 'bd-low-1',
      sortAttempt: 2,
      contentBurned: false,
      title: 'low attempt entry',
    },
  });
  writeTask(sb.A, 'blocked', 'brain-dump-sort-bd-low-1-0a.json', {
    id: 'brain-dump-sort-bd-low-1-0a',
    status: 'blocked',
    category: 'infra-error',
  });

  const summary = await repairInfraSortAttempts({ projects: [{ pipelineDir: sb.A }] });
  assert.equal(summary.repaired.length, 0, 'low attempt entry not repaired');
});

test('logs touched entries to pipeline history', async () => {
  const sb = sandbox();
  writeBrainDump(sb.A, {
    'bd-log-1': {
      id: 'bd-log-1',
      sortAttempt: 3,
      contentBurned: false,
      title: 'log test entry',
    },
  });
  writeTask(sb.A, 'blocked', 'brain-dump-sort-bd-log-1-0a.json', {
    id: 'brain-dump-sort-bd-log-1-0a',
    status: 'blocked',
    category: 'infra-error',
  });

  await repairInfraSortAttempts({ projects: [{ pipelineDir: sb.A }] });

  const historyFile = path.join(sb.A, 'history', 'repair-infra-sort-attempts.json');
  assert.ok(fs.existsSync(historyFile), 'history file created');
  const history = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
  assert.ok(Array.isArray(history), 'history is an array');
  assert.equal(history.length, 1, 'one history event');
  assert.equal(history[0].type, 'repair-infra-sort-attempts');
  assert.equal(history[0].entryId, 'bd-log-1');
  assert.ok(history[0].timestamp, 'has timestamp');
});
