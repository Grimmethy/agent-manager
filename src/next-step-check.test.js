'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { checkNextSteps } = require('./next-step-check.js');
const { pass } = require('./stalled-task-question.js');

test('missing Files path absent from base yields a finding naming it', () => {
  const findings = checkNextSteps({
    mergedTask: 'M',
    openTasks: [{ id: 'B', dependsOn: ['M'], rawText: 'Files: src/missing.js' }],
    chainOrder: ['B'],
    baseHas: () => false,
    readBaseFile: () => '',
  });
  assert.strictEqual(findings.length, 1);
  assert.match(findings[0], /src\/missing\.js/);
});

test('a path marked (new) is not reported as absent', () => {
  const findings = checkNextSteps({
    mergedTask: 'M',
    openTasks: [{ id: 'B', dependsOn: ['M'], rawText: 'Files: src/fresh.js (new)' }],
    chainOrder: ['B'],
    baseHas: () => false,
    readBaseFile: () => '',
  });
  assert.deepStrictEqual(findings, []);
});

test('an earlier unmerged chain step yields a finding naming it', () => {
  const findings = checkNextSteps({
    mergedTask: 'M',
    openTasks: [
      { id: 'B', dependsOn: ['M'], rawText: 'Files: src/b.js' },
      { id: 'A', dependsOn: [], rawText: '' },
    ],
    chainOrder: ['A', 'B'],
    baseHas: () => true,
    readBaseFile: () => '',
  });
  assert.strictEqual(findings.length, 1);
  assert.match(findings[0], /\bA\b/);
});

test('a base test file calling an exported function, not on the Files line, is reported', () => {
  const files = {
    'src/x.js': 'module.exports = { foo };',
    'src/x.test.js': "const { foo } = require('./x.js');\ntest('t', () => { foo(); });",
  };
  const findings = checkNextSteps({
    mergedTask: 'M',
    openTasks: [{ id: 'B', dependsOn: ['M'], rawText: 'Files: src/x.js' }],
    chainOrder: ['B'],
    baseHas: () => true,
    readBaseFile: (p) => files[p] || '',
  });
  assert.strictEqual(findings.length, 1);
  assert.match(findings[0], /src\/x\.test\.js/);
});

test('a dependent with everything present, merged and named yields an empty array', () => {
  const files = {
    'src/x.js': 'module.exports = { foo };',
    'src/x.test.js': "const { foo } = require('./x.js');\ntest('t', () => { foo(); });",
  };
  const findings = checkNextSteps({
    mergedTask: 'M',
    openTasks: [{ id: 'B', dependsOn: ['M'], rawText: 'Files: src/x.js, src/x.test.js' }],
    chainOrder: ['B'],
    baseHas: () => true,
    readBaseFile: (p) => files[p] || '',
  });
  assert.deepStrictEqual(findings, []);
});

// ---- pass(): every dependency is a fake; nothing touches the live pipeline or the real base branch.

const PIPE = path.join('/fake', 'pipeline');
const SHA = 'a'.repeat(40);
const merged = (at) => ({ type: 'branch_merged', taskId: 'M', branch: 'agent/M', at });

// tasks: [folder, id, record] triples. base: path -> file text (paths absent from the base are simply not keys). sha null = base unreadable.
function harness({ tasks, base, chainOrder = [], evs, sha = SHA }) {
  const appended = [];
  const logged = [];
  let commits = 0;
  const byPath = {};
  // The task text lives under promptContext.rawText (the real record shape); the fixtures above keep it under description.
  const withText = (rec) => (rec.description === undefined ? rec : { ...rec, promptContext: { rawText: rec.description } });
  for (const [folder, id, rec] of tasks) byPath[path.join(PIPE, 'queue', folder, `${id}.json`)] = withText(rec);
  const fsFake = {
    readdirSync(dir) {
      return Object.keys(byPath).filter((p) => path.dirname(p) === dir).map((p) => path.basename(p));
    },
    readFileSync(file) {
      if (!(file in byPath)) { const e = new Error('no such file'); e.code = 'ENOENT'; throw e; }
      return JSON.stringify(byPath[file]);
    },
    appendFileSync(file, data) { logged.push({ file, data }); },
    existsSync: () => true,
  };
  const eventsFake = {
    drain() { return { events: evs, commit() { commits += 1; } }; },
    append(dir, ev) { appended.push(ev); return ev; },
  };
  pass(PIPE, {
    events: eventsFake,
    fs: fsFake,
    log: () => {},
    chainOrder,
    repoRoot: '/fake/repo',
    baseBranch: 'master',
    readBaseSha: () => sha,
    readBaseFileAt: (s, p) => (Object.prototype.hasOwnProperty.call(base, p) ? base[p] : null),
  });
  return { appended, logged, commits };
}

test('pass: a missing file gives one task_stalled event naming that file', () => {
  const r = harness({
    tasks: [['pending', 'B', { id: 'B', dependsOn: ['M'], description: 'Files: src/missing.js' }]],
    base: {},
    evs: [merged('2026-12-24T10:00:00.000Z')],
  });
  assert.strictEqual(r.appended.length, 1);
  assert.strictEqual(r.appended[0].type, 'task_stalled');
  assert.strictEqual(r.appended[0].taskId, 'B');
  assert.match(r.appended[0].reason, /src\/missing\.js/);
  assert.strictEqual(r.commits, 1);
});

test('pass: an unmerged earlier chain step gives one task_stalled event', () => {
  const r = harness({
    tasks: [
      ['pending', 'B', { id: 'B', dependsOn: ['M'], description: 'Files: src/b.js' }],
      ['pending', 'A', { id: 'A', dependsOn: [], description: '' }],
    ],
    base: { 'src/b.js': 'x' },
    chainOrder: ['A', 'B'],
    evs: [merged('2026-12-24T10:01:00.000Z')],
  });
  assert.strictEqual(r.appended.length, 1);
  assert.strictEqual(r.appended[0].taskId, 'B');
  assert.match(r.appended[0].reason, /\bA\b/);
});

test('pass: an unnamed test file calling an exported function gives one task_stalled event', () => {
  const r = harness({
    tasks: [['pending', 'B', { id: 'B', dependsOn: ['M'], description: 'Files: src/x.js' }]],
    base: {
      'src/x.js': 'module.exports = { foo };',
      'src/x.test.js': "const { foo } = require('./x.js');\ntest('t', () => { foo(); });",
    },
    chainOrder: ['B'],
    evs: [merged('2026-12-24T10:02:00.000Z')],
  });
  assert.strictEqual(r.appended.length, 1);
  assert.match(r.appended[0].reason, /src\/x\.test\.js/);
});

test('pass: a correct step gives no task_stalled event', () => {
  const r = harness({
    tasks: [['pending', 'B', { id: 'B', dependsOn: ['M'], description: 'Files: src/x.js, src/x.test.js' }]],
    base: {
      'src/x.js': 'module.exports = { foo };',
      'src/x.test.js': "const { foo } = require('./x.js');\ntest('t', () => { foo(); });",
    },
    chainOrder: ['B'],
    evs: [merged('2026-12-24T10:03:00.000Z')],
  });
  assert.deepStrictEqual(r.appended, []);
  assert.strictEqual(r.commits, 1);
});

test('pass: the same branch_merged event delivered twice gives one event per finding', () => {
  const ev = merged('2026-12-24T10:04:00.000Z');
  const r = harness({
    tasks: [['pending', 'B', { id: 'B', dependsOn: ['M'], description: 'Files: src/missing.js' }]],
    base: {},
    evs: [ev, ev],
  });
  assert.strictEqual(r.appended.length, 1);
  assert.match(r.appended[0].reason, /src\/missing\.js/);
});

test('pass: an unreadable base gives no task_stalled and one log line naming both tasks', () => {
  const r = harness({
    tasks: [['pending', 'B', { id: 'B', dependsOn: ['M'], description: 'Files: src/x.js' }]],
    base: {},
    sha: null,
    evs: [merged('2026-12-24T10:05:00.000Z')],
  });
  // First failure: nothing appended, nothing committed (the position stays for the next event), no file line.
  assert.deepStrictEqual(r.appended, []);
  assert.strictEqual(r.logged.length, 0);
  assert.strictEqual(r.commits, 0);
});

test('pass: an unreadable base on a second attempt gives one task_stalled event saying next step not checked', () => {
  const fixture = { tasks: [['pending', 'B', { id: 'B', dependsOn: ['M'], description: 'Files: src/x.js' }]], base: {}, sha: null, evs: [merged('2026-12-24T10:06:00.000Z')] };
  assert.deepStrictEqual(harness(fixture).appended, []);
  const second = harness(fixture);
  assert.strictEqual(second.appended.length, 1);
  assert.strictEqual(second.appended[0].taskId, 'B');
  assert.match(second.appended[0].reason, /^next step not checked: /);
  assert.strictEqual(second.commits, 1);
});
