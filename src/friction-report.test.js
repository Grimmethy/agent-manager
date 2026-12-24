'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { nextHolder, readChain } = require('./chain.js');
const { fileFriction, readStore } = require('./friction-report.js');

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friction-'));
  return { dir, storeFile: path.join(dir, 'friction-reports.json') };
}

test('the live chain sends friction-handler to the ceo', () => {
  assert.strictEqual(nextHolder('friction-handler'), 'ceo');
  assert.strictEqual(readChain().managers['friction-handler'], 'ceo');
});

test('a friction report from any known role is filed and gets no reply', () => {
  const { dir, storeFile } = tempStore();
  try {
    for (const role of Object.keys(readChain().managers)) {
      const result = fileFriction({ role, entry: 'some-entry', text: 'stuck' }, { storeFile });
      assert.strictEqual(result.filed, true, role);
      assert.strictEqual(result.missingLine, false, role);
      assert.strictEqual('answer' in result || 'reply' in result, false, role);
    }
    assert.strictEqual(readStore(storeFile).reports.length, Object.keys(readChain().managers).length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a report naming a role with no handler line goes to the ceo', () => {
  const { dir, storeFile } = tempStore();
  try {
    const result = fileFriction({ role: 'marketing', text: 'no line for me' }, { storeFile });
    assert.strictEqual(result.holder, 'ceo');
    assert.strictEqual(result.missingLine, true);
    assert.strictEqual(readStore(storeFile).reports[0].holder, 'ceo');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the store records the missing line when the next report arrives', () => {
  const { dir, storeFile } = tempStore();
  try {
    fileFriction({ role: 'marketing', text: 'first' }, { storeFile });
    assert.strictEqual(readStore(storeFile).missingLines.length, 0);
    fileFriction({ role: 'reviewer', text: 'second' }, { storeFile });
    const store = readStore(storeFile);
    assert.deepStrictEqual(store.missingLines.map((m) => m.role), ['marketing']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an empty role is refused', () => {
  const { dir, storeFile } = tempStore();
  try {
    assert.throws(() => fileFriction({ role: '  ', text: 'x' }, { storeFile }), /a role is required/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the added modules contain no timer or sleep loop', () => {
  for (const f of ['friction-report.js']) {
    const src = fs.readFileSync(path.join(__dirname, f), 'utf8');
    assert.doesNotMatch(src, /set(Interval|Timeout)|sleep|while\s*\(\s*true\s*\)/, f);
  }
});
