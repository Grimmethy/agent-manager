'use strict';

// The dashboard page's shared reasons list exists, matches the source of truth, and loads before the scripts that read it; and no script tag of the page points at a missing file.
//
// Run: node --test python/dashboard/static/js/nc-reasons.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const STATIC = path.join(ROOT, 'python', 'dashboard', 'static');
const PAGE = fs.readFileSync(path.join(ROOT, 'python', 'dashboard', 'templates', 'index.html'), 'utf8');
const scriptTags = () => [...PAGE.matchAll(/<script src="\/static\/([^"?]+)/g)].map((m) => m[1]);

test('the browser list equals DESIGN_DECISION_REASONS of src/nc-reasons.js', () => {
  const ctx = {};
  vm.runInNewContext(fs.readFileSync(path.join(STATIC, 'js', 'nc-reasons.js'), 'utf8'), ctx);
  assert.deepEqual([...ctx.DESIGN_DECISION_REASONS], [...require(path.join(ROOT, 'src', 'nc-reasons.js')).DESIGN_DECISION_REASONS]);
});

test('the page loads nc-reasons.js before every script that reads the global', () => {
  const tags = scriptTags();
  const at = tags.indexOf('js/nc-reasons.js');
  assert.ok(at >= 0, 'index.html has the nc-reasons.js script tag');
  const readers = tags.filter((t) => t.endsWith('.js') && t !== 'js/nc-reasons.js' && /(^|[^A-Za-z0-9_.])DESIGN_DECISION_REASONS\b/.test(fs.readFileSync(path.join(STATIC, t), 'utf8').replace(/^\s*\/\/.*$/gm, '')));
  assert.ok(readers.includes('js/queue-tab.js') && readers.includes('js/task-detail-modal.js'), `the two known readers are found (${readers.join(', ')})`);
  for (const r of readers) assert.ok(tags.indexOf(r) > at, `${r} is loaded after nc-reasons.js`);
});

test('with the list loaded, the two readers get past their first lines (the 2026-11-30 failure was a ReferenceError there)', () => {
  // task-detail-modal.js has its own guarded alias (see task-detail-modal-load.test.js), so only queue-tab.js keeps the bare alias.
  for (const rel of ['js/queue-tab.js']) {
    const head = fs.readFileSync(path.join(STATIC, rel), 'utf8').split('\n').filter((l) => /^var \w*DESIGN_DECISION_REASONS = DESIGN_DECISION_REASONS;/.test(l));
    assert.equal(head.length, 1, `${rel} has its alias line`);
    assert.throws(() => vm.runInNewContext(head[0], {}), /DESIGN_DECISION_REASONS is not defined/, 'without the list the alias line throws');
    const ctx = {};
    vm.runInNewContext(`${fs.readFileSync(path.join(STATIC, 'js', 'nc-reasons.js'), 'utf8')}\n${head[0]}`, ctx);
    assert.equal(Object.values(ctx).filter((v) => Array.isArray(v) && v.includes('apply-failed')).length, 2);
  }
});

test('every script tag of the page names a file that exists', () => {
  const missing = scriptTags().filter((t) => !fs.existsSync(path.join(STATIC, t)));
  assert.deepEqual(missing, []);
  assert.ok(scriptTags().length > 20, 'the tags were found');
});
