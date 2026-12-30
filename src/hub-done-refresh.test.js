'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { refreshHubForDoneTask } = require('./hub-done-refresh.js');
const { hubHasUnmergedEarlierSibling } = require('./hub-priority.js');

const BRANCH = 'agent/hub-test-stack';

function makePipeline() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-done-refresh-'));
  for (const s of ['coordinating', 'done', 'approved']) fs.mkdirSync(path.join(dir, 'queue', s), { recursive: true });
  return dir;
}

function writeJson(p, obj) {
  fs.writeFileSync(p, JSON.stringify(obj, null, 2));
}

function seedHub(dir) {
  writeJson(path.join(dir, 'queue', 'coordinating', 'HUB9.json'), {
    id: 'HUB9',
    subTasks: [
      { id: 'HUB9-01', status: 'in-progress' },
      { id: 'HUB9-02', status: 'pending' },
    ],
  });
}

const doneA = () => ({ id: 'HUB9-01', parentHub: 'HUB9', stacked: { branch: BRANCH }, state: 'done' });
const nextB = () => ({ id: 'HUB9-02', parentHub: 'HUB9', stacked: { branch: BRANCH }, dependsOn: ['HUB9-01'], premiumPriority: true });

test('a done piece releases its next sibling with no sweep run', () => {
  const dir = makePipeline();
  seedHub(dir);
  const a = doneA();
  writeJson(path.join(dir, 'queue', 'done', 'HUB9-01.json'), a);
  assert.equal(hubHasUnmergedEarlierSibling(dir, nextB()).blocked, true);
  const r = refreshHubForDoneTask(dir, a);
  assert.equal(r.refreshed, true);
  assert.equal(r.status, 'pending-merge');
  assert.equal(hubHasUnmergedEarlierSibling(dir, nextB()).blocked, false);
});

test('a done record with no hub fields leaves every hub file untouched', () => {
  const dir = makePipeline();
  seedHub(dir);
  const hubPath = path.join(dir, 'queue', 'coordinating', 'HUB9.json');
  const before = fs.readFileSync(hubPath, 'utf8');
  const r = refreshHubForDoneTask(dir, { id: 'LONE-1', stacked: { branch: BRANCH } });
  assert.equal(r.refreshed, false);
  assert.equal(fs.readFileSync(hubPath, 'utf8'), before);
});

test('a done piece whose hub file is missing does not throw', () => {
  const dir = makePipeline();
  const r = refreshHubForDoneTask(dir, doneA());
  assert.equal(r.refreshed, false);
  assert.equal(r.reason, 'no-live-hub');
});
