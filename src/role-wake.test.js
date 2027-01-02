'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for src/role-wake.js using node:test. Every question goes through the REAL store (src/question.js) in a
// temp pipeline folder; nothing touches the live pipeline.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const roleWake = require('./role-wake.js');
const question = require('./question.js');

function tmpPipeline(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `role-wake-test-${prefix}-`));
}

function wakeLines(homeDir) {
  const file = path.join(homeDir, 'instances', 'wake.log');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function openWithKey(homeDir, key) {
  return question.listOpen({ pipelineDir: homeDir }).filter((q) => q.body.split('\n').some((l) => l.trim() === key));
}

test('routeEvent: stall belongs to ceo; an unknown event belongs to ceo', () => {
  assert.equal(roleWake.routeEvent('stall'), 'ceo');
  assert.equal(roleWake.routeEvent('something-else'), 'ceo');
});

test('ownerOfNumber: dev-manager names, ceo names, unknown belongs to ceo', () => {
  for (const n of ['first_try_pass_rate', 'developer_cases', 'bad_splits']) {
    assert.equal(roleWake.ownerOfNumber(n), 'dev-manager', n);
  }
  for (const n of ['usage', 'pacing']) {
    assert.equal(roleWake.ownerOfNumber(n), 'ceo', n);
  }
  assert.equal(roleWake.ownerOfNumber('no-such-number'), 'ceo');
});

test('readNumber with no limit for the name logs no limit set and wakes nobody', () => {
  const home = tmpPipeline('nolimit');
  const result = roleWake.readNumber({
    name: 'first_try_pass_rate',
    value: 999,
    settings: { limits: {} },
    homeDir: home,
  });
  assert.equal(result.woke, false);
  assert.equal(result.role, 'dev-manager');
  assert.equal(result.text, 'no limit set');
  assert.equal(question.listOpen({ pipelineDir: home }).length, 0);
  const lines = wakeLines(home);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].role, 'dev-manager');
  assert.equal(lines[0].text, 'no limit set');
  assert.equal(lines[0].woke, false);
});

test('readNumber above its limit files one question for the owner, then nothing more for that key', () => {
  const home = tmpPipeline('limit');
  const settings = { limits: { usage: 100 } };
  const first = roleWake.readNumber({ name: 'usage', value: 150, settings, homeDir: home });
  assert.equal(first.woke, true);
  const second = roleWake.readNumber({ name: 'usage', value: 180, settings, homeDir: home });
  assert.equal(second.woke, false);
  assert.equal(second.duplicate, true);
  const open = openWithKey(home, roleWake.NUMBER_KEY('usage'));
  assert.equal(open.length, 1);
  assert.equal(open[0].where, 'pending');
  assert.equal(wakeLines(home).length, 2);
});

test('readNumber at or below its limit wakes nobody', () => {
  const home = tmpPipeline('below');
  const result = roleWake.readNumber({ name: 'usage', value: 100, settings: { limits: { usage: 100 } }, homeDir: home });
  assert.equal(result.woke, false);
  assert.equal(question.listOpen({ pipelineDir: home }).length, 0);
});

test('two different tasks stall: one open ceo question, two wake.log lines; after it is closed the next stall files a new one', () => {
  const home = tmpPipeline('stall');
  const logged = [];
  const log = (line) => logged.push(line);
  const a = roleWake.wakeForStall({ taskId: 'task-alpha', title: 'Alpha', state: 'blocked', homeDir: home, log });
  const b = roleWake.wakeForStall({ taskId: 'task-beta', title: 'Beta', state: 'needs-clarification', homeDir: home, log });

  assert.equal(a.woke, true);
  assert.equal(a.role, 'ceo');
  assert.equal(b.woke, false);
  assert.equal(b.duplicate, true);

  const open = openWithKey(home, roleWake.STALL_KEY);
  assert.equal(open.length, 1);
  assert.equal(open[0].title, 'Stalled tasks: first stall task-alpha');
  assert.match(open[0].body, /instances\/wake\.log/);

  const lines = wakeLines(home);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map((l) => l.taskId), ['task-alpha', 'task-beta']);
  assert.ok(lines.every((l) => l.event === 'stall' && l.role === 'ceo'));
  assert.equal(logged.length, 0);

  // The owner closes the open stall question; the next stall files a new one.
  question.closeQuestion(a.questionId, { by: 'owner', reason: 'seen' }, { pipelineDir: home });
  assert.equal(openWithKey(home, roleWake.STALL_KEY).length, 0);
  const c = roleWake.wakeForStall({ taskId: 'task-gamma', title: 'Gamma', state: 'blocked', homeDir: home, log });
  assert.equal(c.woke, true);
  assert.notEqual(c.questionId, a.questionId);
  assert.equal(openWithKey(home, roleWake.STALL_KEY).length, 1);
  assert.equal(wakeLines(home).length, 3);
});

test('a question store that throws keeps the owning role and does not throw out of wakeForStall', () => {
  const home = tmpPipeline('throws');
  const logged = [];
  const broken = {
    listOpen() { throw new Error('store unreadable'); },
    fileQuestion() { throw new Error('store unreadable'); },
  };
  const result = roleWake.wakeForStall({
    taskId: 'task-delta',
    title: 'Delta',
    state: 'blocked',
    homeDir: home,
    questions: broken,
    log: (line) => logged.push(line),
  });
  assert.equal(result.role, 'ceo');
  assert.equal(result.woke, false);
  assert.match(result.error, /store unreadable/);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /ceo/);
  assert.match(logged[0], /task-delta/);
  const lines = wakeLines(home);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].role, 'ceo');
  assert.match(lines[0].error, /store unreadable/);
});

test('wakeForLoops: a stopped loop files one question; a second call files none and logs a duplicate', () => {
  const home = tmpPipeline('loops');
  const logged = [];
  const log = (line) => logged.push(line);
  const now = Date.now();
  const loops = [
    { name: 'review', lastResultAt: now - 3600000, waiting: 4, oldestWaitingAt: now - 7200000, usualGapMs: 600000, stopped: true, unknown: false },
    { name: 'apply', lastResultAt: now - 60000, waiting: 0, oldestWaitingAt: null, usualGapMs: 600000, stopped: false, unknown: false },
  ];
  const first = roleWake.wakeForLoops({ loops, homeDir: home, log });
  assert.equal(first.length, 1);
  assert.equal(first[0].woke, true);
  assert.equal(openWithKey(home, roleWake.LOOP_KEY('review')).length, 1);
  assert.equal(question.listOpen({ pipelineDir: home }).length, 1);

  const second = roleWake.wakeForLoops({ loops, homeDir: home, log });
  assert.equal(second[0].woke, false);
  assert.equal(second[0].duplicate, true);
  assert.equal(question.listOpen({ pipelineDir: home }).length, 1);
  assert.equal(logged.length, 0);
  const lines = wakeLines(home).filter((l) => l.event === 'loop');
  assert.equal(lines.length, 2);
  assert.equal(lines[1].duplicate, true);
});

test('wakeForLoops: a question store that throws is logged and does not throw out', () => {
  const home = tmpPipeline('loops-throws');
  const logged = [];
  const broken = {
    listOpen() { return []; },
    fileQuestion() { throw new Error('store unreadable'); },
  };
  const loops = [{ name: 'merger', lastResultAt: Date.now() - 3600000, waiting: null, oldestWaitingAt: null, usualGapMs: 600000, stopped: true, unknown: false }];
  const results = roleWake.wakeForLoops({ loops, homeDir: home, questions: broken, log: (line) => logged.push(line) });
  assert.equal(results[0].woke, false);
  assert.match(results[0].error, /store unreadable/);
  assert.ok(logged.some((l) => /merger/.test(l)));
});

test('wakeForLoops: the question body carries the loop name, last result, usual gap and waiting count', () => {
  const home = tmpPipeline('loops-body');
  const last = Date.now() - 3600000;
  const loops = [{ name: 'review', lastResultAt: last, waiting: 4, oldestWaitingAt: null, usualGapMs: 600000, stopped: true, unknown: false }];
  roleWake.wakeForLoops({ loops, homeDir: home, log: () => {} });
  const open = openWithKey(home, roleWake.LOOP_KEY('review'));
  assert.equal(open.length, 1);
  const lines = open[0].body.split('\n');
  assert.equal(lines[0], 'The review loop has stopped while work waits.');
  assert.ok(lines[1].startsWith(`Last result: ${new Date(last).toISOString()} (`), lines[1]);
  assert.ok(/^Last result: .* \(60 min ago\)\.$/.test(lines[1]), lines[1]);
  assert.equal(lines[2], 'Usual gap between results: 10 min.');
  assert.equal(lines[3], 'Number waiting: 4.');
});

test('wakeForLoops: a loop with no last result, gap or waiting count is written as not known', () => {
  const home = tmpPipeline('loops-unknown');
  const loops = [{ name: 'merger', lastResultAt: null, waiting: null, oldestWaitingAt: null, usualGapMs: null, stopped: true, unknown: true }];
  roleWake.wakeForLoops({ loops, homeDir: home, log: () => {} });
  const lines = openWithKey(home, roleWake.LOOP_KEY('merger'))[0].body.split('\n');
  assert.equal(lines[1], 'Last result: not known (not known).');
  assert.equal(lines[2], 'Usual gap between results: not known.');
  assert.equal(lines[3], 'Number waiting: not known.');
});

test('readNumber with a non-number limit (string or Infinity) is treated as no limit and wakes nobody', () => {
  const home = tmpPipeline('nonnumber');
  const str = roleWake.readNumber({ name: 'usage', value: 999, settings: { limits: { usage: '100' } }, homeDir: home });
  assert.equal(str.text, 'no limit set');
  assert.equal(str.woke, false);
  const inf = roleWake.readNumber({ name: 'usage', value: 999, settings: { limits: { usage: Infinity } }, homeDir: home });
  assert.equal(inf.text, 'no limit set');
  assert.equal(inf.woke, false);
  assert.equal(question.listOpen({ pipelineDir: home }).length, 0);
});

test('duplicate is false the first time a key is seen and true on a repeat', () => {
  const home = tmpPipeline('dup-first');
  const first = roleWake.wakeForStall({ taskId: 'task-one', title: 'One', state: 'blocked', homeDir: home, log: () => {} });
  assert.equal(first.duplicate, false);
  assert.equal(first.woke, true);
  const second = roleWake.wakeForStall({ taskId: 'task-two', title: 'Two', state: 'blocked', homeDir: home, log: () => {} });
  assert.equal(second.duplicate, true);
  assert.equal(second.woke, false);
  const n1 = roleWake.readNumber({ name: 'usage', value: 150, settings: { limits: { usage: 100 } }, homeDir: home });
  assert.equal(n1.duplicate, false);
  const n2 = roleWake.readNumber({ name: 'usage', value: 150, settings: { limits: { usage: 100 } }, homeDir: home });
  assert.equal(n2.duplicate, true);
});
