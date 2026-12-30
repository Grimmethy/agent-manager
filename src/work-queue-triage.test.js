'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { triage } = require('./work-queue-triage.js');

const rec = (id, state, summary, extra) => Object.assign({ id, project: 'p', dir: '/p', state, summary }, extra);
const sum = (createdAt, cause, extra) => Object.assign({ title: '', createdAt, cause, dependsOn: [] }, extra);

test('open tasks are grouped by month and cause, oldest month first, the largest group first', () => {
  const records = [
    rec('new', 'pending', sum('2026-12-01T00:00:00Z', 'empty-diff')),
    rec('old1', 'blocked', sum('2026-10-02T00:00:00Z', 'empty-diff')),
    rec('old2', 'blocked', sum('2026-10-09T00:00:00Z', '')),
    rec('old3', 'blocked', sum('2026-10-09T00:00:00Z', '')),
    rec('finished', 'done', sum('2026-09-01T00:00:00Z', 'empty-diff')),
    rec('broken', 'pending', null),
    rec('old4', 'blocked', sum('2026-10-10T00:00:00Z', '')),
  ];
  const out = triage(records, new Map([['old3', 'stall'], ['old1', 'stall']]));
  assert.deepStrictEqual(out.groups.map((g) => [g.key, g.count]), [['2026-10|no failure recorded', 2], ['2026-10|empty-diff', 1], ['2026-10|friction: stall', 1], ['2026-12|empty-diff', 1], ['unknown date|unreadable record', 1]]);
  assert.deepStrictEqual(out.tasks.map((t) => t.id), ['old2', 'old4', 'old1', 'old3', 'new', 'broken']);
  assert.strictEqual(out.groups[0].cause, 'no failure recorded');
});

test('a task says how many open tasks of its project wait on it', () => {
  const records = [
    rec('base', 'blocked', sum('2026-10-01', 'x')),
    rec('w1', 'pending', sum('2026-10-01', 'x', { dependsOn: ['base', 'base'] })),
    rec('w2', 'pending', sum('2026-10-01', 'x', { dependsOn: ['base'] })),
    rec('other', 'pending', sum('2026-10-01', 'x', { dependsOn: ['base'] }), { dir: '/q' }),
    rec('gone', 'done', sum('2026-10-01', 'x', { dependsOn: ['base'] })),
  ];
  assert.strictEqual(triage(records).tasks.find((t) => t.id === 'base').dependents, 2);
});
