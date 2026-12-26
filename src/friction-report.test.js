'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { nextHolder, readChain } = require('./chain.js');
const { defaultStoreFile, fileFriction, readStore } = require('./friction-report.js');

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

test('the default store is in the queue folder of the checkout', () => {
  const queueDir = path.join(path.resolve(__dirname, '..'), 'queue', 'friction-reports');
  const file = defaultStoreFile({});
  assert.strictEqual(path.dirname(file), queueDir);
  assert.strictEqual(path.basename(file), 'friction-reports.json');
});

test('with AGENT_MANAGER_PIPELINE_DIR set, the first report makes the queue folder and the file', () => {
  const pipeline = fs.mkdtempSync(path.join(os.tmpdir(), 'friction-pipe-'));
  const saved = process.env.AGENT_MANAGER_PIPELINE_DIR;
  process.env.AGENT_MANAGER_PIPELINE_DIR = pipeline;
  try {
    const file = path.join(pipeline, 'queue', 'friction-reports', 'friction-reports.json');
    assert.strictEqual(defaultStoreFile(), file);
    fileFriction({ role: 'reviewer', text: 'first' });
    assert.strictEqual(readStore(file).reports.length, 1);
  } finally {
    if (saved === undefined) delete process.env.AGENT_MANAGER_PIPELINE_DIR;
    else process.env.AGENT_MANAGER_PIPELINE_DIR = saved;
    fs.rmSync(pipeline, { recursive: true, force: true });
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

test('the chain top role is filed with a handler line, not as a missing one', () => {
  const { dir, storeFile } = tempStore();
  try {
    const top = readChain().top;
    const result = fileFriction({ role: top, text: 'x' }, { storeFile });
    assert.strictEqual(result.missingLine, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the role is trimmed before it is checked and stored', () => {
  const { dir, storeFile } = tempStore();
  try {
    const result = fileFriction({ role: ' reviewer ', text: 'x' }, { storeFile });
    assert.strictEqual(result.missingLine, false);
    assert.strictEqual(readStore(storeFile).reports[0].role, 'reviewer');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing line is recorded once no matter how many reports name it', () => {
  const { dir, storeFile } = tempStore();
  try {
    fileFriction({ role: 'marketing', text: 'one' }, { storeFile });
    fileFriction({ role: 'marketing', text: 'two' }, { storeFile });
    fileFriction({ role: 'reviewer', text: 'three' }, { storeFile });
    const missing = readStore(storeFile).missingLines;
    assert.strictEqual(missing.length, 1);
    assert.strictEqual(missing[0].role, 'marketing');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a report with no entry stores entry as null', () => {
  const { dir, storeFile } = tempStore();
  try {
    fileFriction({ role: 'reviewer', text: 'x' }, { storeFile });
    assert.strictEqual(readStore(storeFile).reports[0].entry, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a report with no text stores text as an empty string', () => {
  const { dir, storeFile } = tempStore();
  try {
    fileFriction({ role: 'reviewer' }, { storeFile });
    assert.strictEqual(readStore(storeFile).reports[0].text, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readStore on a missing file returns an empty store', () => {
  const { dir } = tempStore();
  try {
    assert.deepStrictEqual(readStore(path.join(dir, 'absent.json')), { reports: [], missingLines: [] });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the holder is the role handler applied to the entry, in that order', () => {
  const { dir, storeFile } = tempStore();
  try {
    const result = fileFriction({ role: 'reviewer', entry: 'some-entry', text: 'x' }, { storeFile });
    assert.strictEqual(result.holder, 'developer:some-entry');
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
