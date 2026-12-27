'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readPins, setPin, removePin, applyPins, orderDispatch, cli } = require('./work-queue-pins.js');

function world(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wq-pins-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, env: { HOME: dir, AGENT_MANAGER_WORK_QUEUE_PINS: path.join(dir, 'pins.json') } };
}

const row = (id, number, extra) => Object.assign({ id, kind: 'task', parent: null, number }, extra);
const show = (rows) => rows.map((r) => `${r.number}:${r.id}`);
const pin = (id, number, at = '2026-01-01T00:00:00Z', note = '') => ({ id, number, at, note });
const line = () => [row('a', 1), row('b', 2), row('feat', 3, { kind: 'feature' }), row('p1', '3.1', { parent: 'feat' }), row('p2', '3.3', { parent: 'feat' }), row('c', 4), row('d', 5)];

test('a pinned row takes its number and the rest renumber around it, tasks staying under their feature', () => {
  const out = applyPins(line(), [pin('d', 2)]);
  assert.deepStrictEqual(show(out), ['1:a', '2:d', '3:b', '4:feat', '4.1:p1', '4.3:p2', '5:c']);
  assert.strictEqual(out[1].pinned, 2);
  assert.strictEqual(out[0].pinned, undefined);
});

test('a row can be pinned down the list; a feature brings its tasks; a number past the end is last', () => {
  assert.deepStrictEqual(show(applyPins(line(), [pin('a', 4)])), ['1:b', '2:feat', '2.1:p1', '2.3:p2', '3:c', '4:a', '5:d']);
  assert.deepStrictEqual(show(applyPins(line(), [pin('feat', 1)])), ['1:feat', '1.1:p1', '1.3:p2', '2:a', '3:b', '4:c', '5:d']);
  assert.deepStrictEqual(show(applyPins(line(), [pin('a', 99)])).at(-1), '5:a');
});

test('a pinned nested task is lifted to its number on the shared line', () => {
  const out = applyPins(line(), [pin('p2', 1)]);
  assert.deepStrictEqual(show(out), ['1:p2', '2:a', '3:b', '4:feat', '4.1:p1', '5:c', '6:d']);
  assert.strictEqual(out[0].parent, null);
});

test('two pins on one number: the newer takes it, the older the next one', () => {
  const out = applyPins(line(), [pin('c', 1, '2026-01-01T00:00:00Z'), pin('d', 1, '2026-02-01T00:00:00Z')]);
  assert.deepStrictEqual(show(out).slice(0, 3), ['1:d', '2:c', '3:a']);
});

test('applying the pins to their own output changes nothing', () => {
  const pins = [pin('p2', 2), pin('d', 1)];
  const once = applyPins(line(), pins);
  assert.deepStrictEqual(applyPins(once, pins), once);
});

test('a pinned open task the rows do not name joins the list; one that is not open does not; no applying pin gives the rows back', () => {
  const rows = line();
  assert.deepStrictEqual(show(applyPins(rows, [pin('z', 1)], { exists: (id) => id === 'z' }))[0], '1:z');
  assert.strictEqual(applyPins(rows, [pin('z', 1)]), rows);
  assert.strictEqual(applyPins(rows, []), rows);
});

test('rows without numbers are only reordered', () => {
  const out = applyPins([{ id: 'a', parent: null }, { id: 'b', parent: null }], [pin('b', 1)]);
  assert.deepStrictEqual(out.map((r) => [r.id, 'number' in r]), [['b', false], ['a', false]]);
});

test('dispatch: only the pinned tasks and the tasks of a pinned feature move; the others keep their order', () => {
  const ordered = ['a', 'p1', 'b', 'c', 'p2', 'd'].map((taskId) => ({ task: { taskId }, reason: 'r' }));
  const ids = (list) => list.map((i) => i.task.taskId);
  const rowsFor = (pins) => applyPins(line(), pins);
  assert.deepStrictEqual(ids(orderDispatch(ordered, rowsFor([pin('d', 1)]))), ['d', 'a', 'p1', 'b', 'c', 'p2']);
  assert.deepStrictEqual(ids(orderDispatch(ordered, rowsFor([pin('feat', 1)]))), ['p1', 'p2', 'a', 'b', 'c', 'd']);
  // demoted: a goes right after the last unmoved task above it in the rows (c, row 3 once a has left)
  assert.deepStrictEqual(ids(orderDispatch(ordered, rowsFor([pin('a', 4)]))), ['p1', 'b', 'c', 'a', 'p2', 'd']);
  // two moves under different anchors: d to the front, a right after b
  assert.deepStrictEqual(ids(orderDispatch(ordered, rowsFor([pin('d', 1), pin('a', 3)]))), ['d', 'p1', 'b', 'a', 'c', 'p2']);
  assert.match(orderDispatch(ordered, rowsFor([pin('d', 1)]))[0].reason, /^pinned #1 by the owner; r/);
  assert.strictEqual(orderDispatch(ordered, line()), ordered);
});

test('the file: set, replace, remove; bad input is refused; a corrupted file is never written over', (t) => {
  const { env } = world(t);
  assert.deepStrictEqual(readPins(env), []);
  setPin(env, { id: 'a', number: 3, note: '  keep  ' });
  setPin(env, { id: 'b', number: '1' });
  setPin(env, { id: 'a', number: 2 });
  assert.deepStrictEqual(readPins(env).map((p) => [p.id, p.number, p.note]), [['b', 1, ''], ['a', 2, '']]);
  assert.deepStrictEqual(removePin(env, { id: 'b' }).map((p) => p.id), ['a']);
  for (const bad of [{ id: '../x', number: 1 }, { id: 'a', number: 0 }, { id: 'a', number: 1.5 }, { id: 'a', number: 'x' }, {}]) assert.throws(() => setPin(env, bad), /must be/);
  fs.writeFileSync(env.AGENT_MANAGER_WORK_QUEUE_PINS, '{ half');
  assert.throws(() => setPin(env, { id: 'a', number: 1 }), /corrupted/);
  assert.strictEqual(fs.readFileSync(env.AGENT_MANAGER_WORK_QUEUE_PINS, 'utf8'), '{ half');
});

test('the CLI answers one JSON line, with a status for a refusal', (t) => {
  const { env } = world(t);
  const run = (args) => { let text = ''; cli({ stdin: () => JSON.stringify(args), out: (s) => { text += s; }, env }); return JSON.parse(text); };
  assert.strictEqual(run({ action: 'set', id: 'a', number: 1 }).pins.length, 1);
  assert.strictEqual(run({ action: 'list' }).pins.length, 1);
  assert.deepStrictEqual([run({ action: 'set', id: 'a', number: -1 }).status, run({ action: 'nope' }).status], [400, 400]);
});

test('applyPins: a waiting row has no number and stays last, also under a pin past the end', () => {
  const rows = [{ id: 'a', parent: null, number: 1 }, { id: 'b', parent: null, number: 2 }, { id: 'w', parent: null, group: 'waiting', number: 3 }];
  const out = applyPins(rows, [{ id: 'a', number: 9 }]);
  assert.deepStrictEqual(out.map((r) => [r.id, r.number, r.group]), [['b', 1, undefined], ['a', 2, undefined], ['w', undefined, 'waiting']]);
  assert.strictEqual(rows[2].number, 3, 'the given rows are not changed');
});

test('applyPins: a pinned waiting row is numbered like any other', () => {
  const rows = [{ id: 'a', parent: null }, { id: 'w', parent: null, group: 'waiting' }];
  assert.deepStrictEqual(applyPins(rows, [{ id: 'w', number: 1 }]).map((r) => [r.id, r.group]), [['w', undefined], ['a', undefined]]);
});
