'use strict';
// End-to-end checks for the files-to-create suppression: the real stale check (detectStaleDecomposePremise) and the real
// queueSubTasks piece writer. HOME and every state path are temp dirs; nothing touches the live queue or the host Ollama.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ftc-e2e-home-'));
process.env.HOME = tmpHome;

const { detectStaleDecomposePremise } = require('./decompose-premise-check.js');
const { queueSubTasks } = require('./apply-adhoc-diff.js');

const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ftc-e2e-repo-'));
// Missing from the repo: lineCountFn returns null and resolveFn finds nothing.
const opts = (context) => ({
  repoRoot,
  lineCountFn: () => null,
  resolveFn: () => null,
  textFn: () => null,
  context,
});
const task = (rawText) => ({ title: 'sub', promptContext: { decomposedFrom: 'parent-e2e', rawText } });
const RAW_OWN = 'Create src/new-module.js with the helper. Then at src/new-module.js:12 export it.';

test('a missing path the sub-task itself creates is not reported as stale', () => {
  const blocked = detectStaleDecomposePremise(task(RAW_OWN), opts({}));
  assert.ok(blocked && blocked.stale, 'without filesToCreate the missing citation is still a stale premise');
  const ok = detectStaleDecomposePremise(task(RAW_OWN), opts({ createdFiles: new Set(['src/new-module.js']) }));
  assert.ok(!ok || !ok.stale, 'with the path in createdFiles it is not stale');
});

test('a missing path a sibling creates is not reported as stale', () => {
  const raw = 'Edit the helper at src/sibling-made.js:17 to call the new export.';
  const blocked = detectStaleDecomposePremise(task(raw), opts({}));
  assert.ok(blocked && blocked.stale, 'no sibling creates it: still stale');
  const ok = detectStaleDecomposePremise(task(raw), opts({ siblingCreatedFiles: new Set(['src/sibling-made.js']) }));
  assert.ok(!ok || !ok.stale, 'a sibling creates it: not stale');
});

test('a missing path nobody creates is still reported as stale', () => {
  const raw = 'Edit src/nobody-makes.js:13 to add the call.';
  const r = detectStaleDecomposePremise(task(raw), opts({ createdFiles: new Set(['src/other.js']), siblingCreatedFiles: new Set(['src/x.js']) }));
  assert.ok(r && r.stale, 'absent from the repo and from both sets: still blocks');
});

function findRecord(dir, id) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { const hit = findRecord(p, id); if (hit) return hit; } else if (e.name === `${id}.json`) return p;
  }
  return null;
}

test('queueSubTasks gives each piece its own filesToCreate and the siblings\' paths as siblingFilesToCreate', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ftc-e2e-pipe-'));
  const queued = queueSubTasks([
    { title: 'Make a', rawText: 'Create src/a-new.js with the helper.' },
    { title: 'Make b', rawText: 'Create src/b-new.js with the helper.' },
  ], pipelineDir, 'parent-e2e', {});
  assert.ok(queued.length >= 2, 'two pieces queued');
  const recs = queued.map((q) => JSON.parse(fs.readFileSync(findRecord(pipelineDir, q.id), 'utf8')));
  const a = recs.find((r) => r.promptContext.filesToCreate.includes('src/a-new.js'));
  assert.ok(a, 'piece a records src/a-new.js as its own file to create');
  assert.ok(!a.promptContext.filesToCreate.includes('src/b-new.js'), 'piece a does not own b\'s file');
  assert.ok(a.promptContext.siblingFilesToCreate.includes('src/b-new.js'), 'piece a is told its sibling creates src/b-new.js');
});
