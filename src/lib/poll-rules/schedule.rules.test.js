'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { languageOf, scanText, scanDiff, registryPolls } = require('../poll-detector.js');
const table = require('./schedule.rules.js');

const LINE = '  { "id": "new-poll", "cadence": { "every": { "interval": "PT1M" } }, "job": { "run-command": { "command": "x" } } }';
const scan = (text, file) => scanText({ language: 'config', path: file, text, tables: [table] });

test('an interval line in schedule.json is listed; a clock-time entry and other files are not', () => {
  assert.strictEqual(languageOf('schedule.json'), 'config');
  assert.deepStrictEqual(scan(`{ "entries": [\n${LINE}\n] }`, 'schedule.json').map((f) => [f.kind, f.line, f.severity]), [['scheduled-interval', 2, 'info']]);
  assert.deepStrictEqual(scan('{ "cadence": { "at": { "time": "02:00" } } }', 'schedule.json'), []);
  assert.deepStrictEqual(scan(LINE, 'plugins.json'), []);
  assert.deepStrictEqual(scan(LINE, 'old-schedule.json'), []);
});

test('a diff that adds an interval entry to the registry is found with the real rule set', () => {
  const diff = ['diff --git a/schedule.json b/schedule.json', '--- a/schedule.json', '+++ b/schedule.json', '@@ -1,1 +1,2 @@', ' {', `+${LINE}`, ''].join('\n');
  assert.deepStrictEqual(scanDiff(diff).map((f) => [f.path, f.line, f.kind]), [['schedule.json', 2, 'scheduled-interval']]);
});

test('registryPolls: every interval entry, with replaceWith as its reason; clock and rule entries are not polls', () => {
  const found = registryPolls([
    { id: 'a', cadence: { every: { interval: 'PT1M' } }, replaceWith: 'a file trigger' },
    { id: 'b', cadence: { every: { interval: 'P1D' } } },
    { id: 'c', cadence: { at: { time: '02:00' } } },
    { id: 'd', cadence: { rule: { name: 'x' } } },
  ]);
  assert.deepStrictEqual(found.map((f) => [f.id, f.interval, f.annotated, f.reason, f.severity]), [['a', 'PT1M', true, 'a file trigger', 'info'], ['b', 'P1D', false, null, 'info']]);
  assert.notStrictEqual(found[0].signature, found[1].signature);
});
