// Tests for the pure message builders in branch-confirm-dialog.js
// (buildMergeConfirmMessage, buildDiscardConfirmMessage, addProjectPrefix).
// Run: node --test python/dashboard/static/js/branch-confirm-dialog-pure.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// branch-confirm-dialog.js is a classic script (no `export`), so we load it into
// a VM context the same way the browser does, then read the functions off the
// context. This keeps the test honest about the file's actual global shape.
const VM = require('node:vm');
const FS = require('node:fs');

const JS_DIR = path.join(__dirname);
const ctx = VM.createContext({
  console,
  document: {
    createElement: () => ({
      className: '',
      dataset: {},
      querySelector: () => null,
      closest: () => null,
      appendChild: () => {},
      removeChild: () => {},
      setAttribute: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      focus: () => {},
      textContent: '',
      innerHTML: '',
      parentNode: null,
    }),
    querySelector: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
    body: { appendChild: () => {} },
  },
  escapeHtml: (s) => String(s),
  escapeAttr: (s) => String(s),
});
VM.runInContext(FS.readFileSync(path.join(JS_DIR, 'branch-confirm-dialog.js'), 'utf8'), ctx, {
  filename: 'branch-confirm-dialog.js',
});

const { buildMergeConfirmMessage, buildDiscardConfirmMessage, addProjectPrefix } = ctx;

test('buildMergeConfirmMessage: will-conflict interpolates target and conflictFiles', () => {
  const msg = buildMergeConfirmMessage('agent/x', 'main', true, 'a.js, b.js', false, '');
  assert.ok(msg.includes('WILL CONFLICT'), msg);
  assert.ok(msg.includes('agent/x'), msg);
  assert.ok(msg.includes('main'), msg); // target is interpolated, never hardcoded to "master"
  assert.ok(msg.includes('a.js, b.js'), msg);
  assert.ok(msg.includes('manual resolution'), msg);
});

test('buildMergeConfirmMessage: mid-flight interpolates hubStatus', () => {
  const msg = buildMergeConfirmMessage('agent/x', 'main', false, '', true, '1/3 done, gate pass');
  assert.ok(msg.includes('hub'), msg);
  assert.ok(msg.includes('NOT finished'), msg);
  assert.ok(msg.includes('1/3 done, gate pass'), msg);
  assert.ok(msg.includes('404'), msg);
});

test('buildMergeConfirmMessage: plain merge uses target verbatim', () => {
  const msg = buildMergeConfirmMessage('agent/x', 'develop', false, '', false, '');
  assert.ok(msg.includes('Merge "agent/x" into develop'), msg);
  assert.ok(msg.includes('sync the live dashboard'), msg);
});

test('buildMergeConfirmMessage: plain merge with empty target passes through (caller supplies fallback)', () => {
  // The caller (branches-joblist-hardware-tabs.js) does `|| 'the main branch'` before
  // calling this function, so the pure builder does not need to handle the empty case.
  const msg = buildMergeConfirmMessage('agent/x', '', false, '', false, '');
  assert.ok(msg.includes('Merge "agent/x" into'), msg);
  assert.ok(!msg.includes('the main branch'), msg);
});

test('buildDiscardConfirmMessage: names the branch and marks permanent', () => {
  const msg = buildDiscardConfirmMessage('agent/x');
  assert.ok(msg.includes('Discard "agent/x"?'), msg);
  assert.ok(msg.includes('PERMANENTLY DELETES'), msg);
  assert.ok(msg.includes('archives its task'), msg);
  assert.ok(msg.includes('cannot be undone'), msg);
});

test('addProjectPrefix: active project (no chip, no separate root) returns message unchanged', () => {
  const btn = { dataset: { project: '' }, closest: () => null };
  assert.equal(addProjectPrefix('Hello', btn), 'Hello');
});

test('addProjectPrefix: other project with chip uses chip label', () => {
  const chip = { dataset: { projectChip: 'PF-Client' } };
  const row = { querySelector: (sel) => (sel === '[data-project-chip]' ? chip : null) };
  const btn = { dataset: { project: '/repos/pf' }, closest: (sel) => (sel === '[data-branch-row]' ? row : null) };
  const out = addProjectPrefix('Hello', btn);
  assert.ok(out.startsWith('PROJECT: PF-Client'), out);
  assert.ok(out.includes('not the active project'), out);
  assert.ok(out.includes('/repos/pf'), out);
  assert.ok(out.endsWith('Hello'), out);
});

test('addProjectPrefix: other project without chip falls back to root', () => {
  const btn = { dataset: { project: '/repos/pf' }, closest: () => ({ querySelector: () => null }) };
  const out = addProjectPrefix('Hello', btn);
  assert.ok(out.startsWith('PROJECT: /repos/pf'), out);
});

test('addProjectPrefix: null button returns message unchanged', () => {
  assert.equal(addProjectPrefix('Hello', null), 'Hello');
});

test('buildHeldWarning names the verdict and why, and stays empty for a branch that is not held', () => {
  const { buildHeldWarning } = ctx;
  assert.ok(buildHeldWarning('hold', 'needs <b> reader').startsWith('THIS BRANCH IS ON HOLD.\nWhy: needs \u2039b> reader\n'));
  assert.ok(buildHeldWarning('needs-work', '').includes('no reason was recorded'));
  assert.equal(buildHeldWarning('merge', 'ok'), '');
  assert.ok(buildHeldWarning('', '').startsWith('THIS BRANCH HAS NO VERDICT ON ITS CURRENT COMMIT.\nWhy: nobody has recorded a check of it\n'));
  assert.ok(buildHeldWarning('', 'verdict is for an older commit').includes('Why: verdict is for an older commit\n'));
});
