'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildExamTasks } = require('./repo-examination-tasks.js');

const FEATURE = 'dedupe-cache';
const ROWS = [
  { owner: 'acme', repo: 'widget', disposition: 'use' },
  { owner: 'acme', repo: 'gadget', disposition: 'adapt' },
  { owner: 'acme', repo: 'thing', disposition: 'learn' },
];

function asOpen(tasks) {
  return tasks.map((t) => ({ state: 'pending', title: t.title, promptContext: { rawText: t.rawText } }));
}

test('one use + one adapt + one learn row gives exactly two tasks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rex-'));
  const tasks = buildExamTasks({ feature: FEATURE, rows: ROWS, openTasks: [], analysisDir: dir });
  assert.equal(tasks.length, 2);
  assert.deepEqual(tasks.map((t) => t.key).sort(), ['acme-gadget', 'acme-widget']);
});

test('second call with the emitted tasks open gives none', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rex-'));
  const first = buildExamTasks({ feature: FEATURE, rows: ROWS, openTasks: [], analysisDir: dir });
  const second = buildExamTasks({ feature: FEATURE, rows: ROWS, openTasks: asOpen(first), analysisDir: dir });
  assert.equal(second.length, 0);
});

test('analysis file without the feature gives coverage-only; one listing the feature gives none', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rex-'));
  fs.writeFileSync(path.join(dir, 'acme-widget.md'), 'notes only\n');
  fs.writeFileSync(path.join(dir, 'acme-gadget.md'), `covers ${FEATURE}\n`);
  const tasks = buildExamTasks({ feature: FEATURE, rows: ROWS, openTasks: [], analysisDir: dir });
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].key, 'acme-widget');
  assert.equal(tasks[0].mode, 'coverage-only');
});
