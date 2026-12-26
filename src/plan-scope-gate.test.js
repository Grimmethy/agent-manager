'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { planScopeLines } = require('./plan-scope-gate.js');
const { DEFERRED_WORK_RES, describesProgramBehaviour } = require('./review-deterministic-gates.js');

// One sample per DEFERRED_WORK_RES entry, in the same order.
const DEFERRED_SAMPLES = [
  'rename the folders as a human follow-up',
  'Follow-up: rename the git remote',
  'the git remote is left for the owner',
];

test('each DEFERRED_WORK_RES pattern is returned; a program-behaviour line is not', () => {
  assert.strictEqual(DEFERRED_SAMPLES.length, DEFERRED_WORK_RES.length);
  DEFERRED_SAMPLES.forEach((sample, i) => {
    assert.ok(DEFERRED_WORK_RES[i].test(sample), `sample ${i + 1} matches its pattern`);
    const out = planScopeLines({ criteria: [], planText: sample, repoRoot: '/srv/repo' });
    assert.deepStrictEqual(out, [`plan: ${sample}`], `sample ${i + 1} is returned`);
  });
  const behaviour = 'a question with no task text is left for the owner';
  assert.strictEqual(describesProgramBehaviour(behaviour), true);
  const out = planScopeLines({ criteria: [behaviour], planText: behaviour, repoRoot: '/srv/repo' });
  assert.deepStrictEqual(out, []);
});

test('paths outside /srv/repo, ~/ paths and git remotes are returned; inside path is not', () => {
  const lines = [
    'edit /etc/passwd',
    'edit /srv/repo-old/x',
    'edit /srv/repo/src/a.js',
    'copy ~/notes/x into the repo',
    'point the origin at git@github.com:owner/repo.git',
  ];
  const out = planScopeLines({ criteria: [], planText: lines.join('\n'), repoRoot: '/srv/repo' });
  assert.strictEqual(out.length, 4);
  assert.ok(out.includes(`plan: ${lines[0]}`));
  assert.ok(out.includes(`plan: ${lines[1]}`));
  assert.ok(out.includes(`plan: ${lines[3]}`));
  assert.ok(out.includes(`plan: ${lines[4]}`));
  assert.ok(!out.some((s) => s.includes('/srv/repo/src/a.js')));
});

test('AGENT_MANAGER_PLAN_SCOPE_GATE=off set after load returns []', () => {
  const prev = process.env.AGENT_MANAGER_PLAN_SCOPE_GATE;
  try {
    process.env.AGENT_MANAGER_PLAN_SCOPE_GATE = 'off';
    const out = planScopeLines({ criteria: ['rename the folders as a human follow-up'], planText: 'edit /etc/passwd', repoRoot: '/srv/repo' });
    assert.deepStrictEqual(out, []);
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_PLAN_SCOPE_GATE;
    else process.env.AGENT_MANAGER_PLAN_SCOPE_GATE = prev;
  }
});

test('every returned string starts with a prefix and is at most 200 characters', () => {
  const long = 'human follow-up ' + 'x'.repeat(300) + ' /etc/passwd';
  const out = planScopeLines({ criteria: [long], planText: long + '\nedit /etc/passwd', repoRoot: '/srv/repo' });
  assert.ok(out.length > 0);
  for (const s of out) {
    assert.ok(s.startsWith('criterion: ') || s.startsWith('plan: '), `prefix on ${s.slice(0, 20)}`);
    assert.ok(s.length <= 200, `length ${s.length}`);
  }
});

test('bad input returns []', () => {
  assert.deepStrictEqual(planScopeLines(), []);
  assert.deepStrictEqual(planScopeLines(null), []);
  assert.deepStrictEqual(planScopeLines({ criteria: 'x', planText: '', repoRoot: '/srv/repo' }), []);
  assert.deepStrictEqual(planScopeLines({ criteria: [], planText: 5, repoRoot: '/srv/repo' }), []);
  assert.deepStrictEqual(planScopeLines({ criteria: [], planText: '', repoRoot: null }), []);
});
