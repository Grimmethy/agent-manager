'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'misdirected-reclassify-'));
process.env.HOME = path.join(tmp, 'home');
fs.mkdirSync(process.env.HOME, { recursive: true });
const root = path.join(tmp, 'repo');
fs.mkdirSync(root);

const { reclassifyParkedMisdirected, RECLASSIFIED_EVENT } = require('../src/misdirected-reclassify.js');

function parked(id, extra) {
  return { id, blockedStage: 'needs-clarification', blockedReason: '', generatedForRepoRoot: root, history: [], ...extra };
}

function fixtures() {
  const a = parked('task-a', {
    blockedReason: 'Agentic implement pass tagged BLOCKER-TYPE: infra-error -- a tool/environment failure, not a design question, requeued for a clean retry',
    infraErrorNote: 'the branch does not exist in any repo I can access',
  });
  const b = parked('task-b', {
    blockedReason: 'Agentic implement pass hit a tool timeout -- requeued for a clean retry',
    infraErrorNote: 'the tool timed out while reading a file',
  });
  return { a, b };
}

const projects = [{ label: 'generic', repoRoot: root }];

test('reclassifies a misdirected record and leaves a timeout record unchanged', () => {
  const { a, b } = fixtures();
  const bBefore = structuredClone(b);
  const out = reclassifyParkedMisdirected([a, b], projects);
  assert.deepEqual(out.changed, ['task-a']);
  assert.notEqual(a.blockedReason, 'Agentic implement pass tagged BLOCKER-TYPE: infra-error -- a tool/environment failure, not a design question, requeued for a clean retry');
  const events = a.history.filter((h) => h.stage === RECLASSIFIED_EVENT);
  assert.equal(events.length, 1);
  assert.match(events[0].detail, /previous blockedReason: Agentic implement pass tagged/);
  assert.deepEqual(b, bBefore);
});

test('a second run changes nothing', () => {
  const { a, b } = fixtures();
  reclassifyParkedMisdirected([a, b], projects);
  const snapshot = structuredClone([a, b]);
  const out = reclassifyParkedMisdirected([a, b], projects);
  assert.deepEqual(out.changed, []);
  assert.deepEqual([a, b], snapshot);
  assert.equal(a.history.filter((h) => h.stage === RECLASSIFIED_EVENT).length, 1);
});
