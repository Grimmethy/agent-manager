'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { groundingBlock, groundingBlockForTask } = require('./prompt-grounding.js');

const repoRoot = path.resolve(__dirname, '..');
const DASHBOARD_FILE = 'python/dashboard/app_settings_helpers.py';
const HEADER = 'Ground truth from target file. Do not invent alternative names.';

test('lists the exact CLAUDE_MODEL_CHOICES line for the dashboard helpers file', () => {
  const out = groundingBlockForTask(repoRoot, [DASHBOARD_FILE]);
  assert.ok(
    out.split('\n').includes('CLAUDE_MODEL_CHOICES = ["sonnet", "opus", "haiku", "fable"]'),
    out,
  );
});

test('output begins with the labelled header', () => {
  const out = groundingBlockForTask(repoRoot, [DASHBOARD_FILE]);
  assert.ok(out.startsWith(HEADER), out);
});

test('unreadable path gets a labelled not readable line', () => {
  const missing = 'no/such/dir/definitely-missing-file.py';
  const out = groundingBlock(missing, repoRoot);
  assert.equal(out, `${missing}: not readable`);
});

test('file with no column-zero ALL_CAPS assignments gets a labelled none found line', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-grounding-'));
  try {
    const file = path.join(dir, 'fixture.py');
    fs.writeFileSync(file, 'x = 1\n    INDENTED = 2\n_PRIVATE = 3\nlower_case = 4\n');
    const out = groundingBlock(file, '/');
    assert.equal(out, `${file}: none found`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('indented and underscore-prefixed names are not listed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-grounding-'));
  try {
    const file = path.join(dir, 'fixture.py');
    fs.writeFileSync(file, 'REAL_NAME = 1\n    INDENTED = 2\n_PRIVATE = 3\n');
    const out = groundingBlock(file, '/');
    assert.ok(out.includes('REAL_NAME = 1'), out);
    assert.ok(!out.includes('INDENTED'), out);
    assert.ok(!out.includes('_PRIVATE'), out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
