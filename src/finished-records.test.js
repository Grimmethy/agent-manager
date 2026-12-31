'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const fr = require('./finished-records.js');
const oldIndex = require('./done-record-index.js');

const MODULE = path.resolve(__dirname, 'finished-records.js');
const HISTORY = [
  { stage: 'applied', detail: 'agent/fix-one-x Applied to main' },
  { stage: 'merged', detail: 'merged @ abc1234' },
];

// Fixture records only. Each test gets its own temp folders, removed afterwards.
const RECORDS = {
  'r1.json': {
    id: 'adhoc-new-fix-1798000000010', title: 'Fix the thing', source: 'adhoc', domain: 'default',
    createdAt: '2026-12-19T09:00:00.000Z', terminalDisposition: 'merged', mergedAt: '2026-12-20T10:00:00.000Z',
    replaces: ['adhoc-old-one-1798000000001'],
    promptContext: { rawText: 'Fix the thing. This replaces task adhoc-old-two-1798000000002 entirely.' },
    history: HISTORY,
  },
  'r2.json': {
    id: 'brain-dump-x-1798000000020', title: 'Cleanup', source: 'brain_dump_sort', terminalDisposition: 'merged',
    mergedAt: '2026-12-21T10:00:00.000Z', pinnedWorker: true,
    promptContext: { rawText: 'Cleanup. This replaces task adhoc-cleanup-1798000000021.', brainDumpEntryId: 'bd-7' },
    history: HISTORY,
  },
  'r3.json': {
    id: 'adhoc-draft-1798000000030', title: 'Unmerged draft', source: 'adhoc', terminalDisposition: 'discarded',
    replaces: ['adhoc-old-one-1798000000001'], promptContext: { rawText: 'Draft.' }, history: [],
  },
  'r4.json': {
    id: 'adhoc-self-1798000000040', title: 'Names itself', source: 'adhoc', terminalDisposition: 'merged',
    mergedAt: '2026-12-22T10:00:00.000Z', replaces: ['adhoc-self-1798000000040'],
    promptContext: { rawText: 'replaces task adhoc-self-1798000000040 and replaces task adhoc-other-1798000000041' },
    history: HISTORY,
  },
};

// Expected values for the pipeline-ops record-index.js fields, written out by hand (that repo is not read here).
const EXPECTED = {
  'r1.json': { id: 'adhoc-new-fix-1798000000010', title: 'Fix the thing', terminalDisposition: 'merged', mergedAt: '2026-12-20T10:00:00.000Z', replaces: ['adhoc-old-one-1798000000001', 'adhoc-old-two-1798000000002'] },
  'r2.json': { id: 'brain-dump-x-1798000000020', title: 'Cleanup', terminalDisposition: 'merged', mergedAt: '2026-12-21T10:00:00.000Z', replaces: ['adhoc-cleanup-1798000000021'] },
  'r3.json': { id: 'adhoc-draft-1798000000030', title: 'Unmerged draft', terminalDisposition: 'discarded', mergedAt: null, replaces: [] },
  'r4.json': { id: 'adhoc-self-1798000000040', title: 'Names itself', terminalDisposition: 'merged', mergedAt: '2026-12-22T10:00:00.000Z', replaces: ['adhoc-other-1798000000041'] },
};

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'finished-records-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'alpha', 'done');
  fs.mkdirSync(projectDir, { recursive: true });
  for (const [name, rec] of Object.entries(RECORDS)) {
    fs.writeFileSync(path.join(projectDir, name), JSON.stringify(rec));
  }
  return { root, projectDir, indexDir: path.join(root, 'index') };
}

function openFor(f, extra = {}) {
  const h = fr.openFinishedRecords({ indexDir: f.indexDir, projects: { alpha: f.projectDir }, log: () => {}, ...extra });
  return h;
}

function counting(opened) {
  return (p) => {
    opened.push(p);
    try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
  };
}

test('a second pass over unchanged records opens no record', (t) => {
  const f = fixture(t);
  const opened = [];
  const h = openFor(f, { readRecord: counting(opened) });
  t.after(() => h.close());
  const first = fr.readFactsByProject(h, 'alpha');
  assert.equal(first.length, 4);
  assert.equal(opened.length, 4);
  const before = opened.length;
  const second = fr.readFactsByProject(h, 'alpha');
  assert.equal(opened.length, before, 'no record should be opened on the second pass');
  assert.deepEqual(second, first);
  const probe = new DatabaseSync(h.indexFile);
  try {
    assert.equal(probe.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  } finally {
    probe.close();
  }
});

test('one changed record opens exactly that record', (t) => {
  const f = fixture(t);
  const opened = [];
  const h = openFor(f, { readRecord: counting(opened) });
  t.after(() => h.close());
  fr.readFactsByProject(h, 'alpha');
  const before = opened.length;
  const changed = path.join(f.projectDir, 'r2.json');
  const rec = { ...RECORDS['r2.json'], title: 'Cleanup, now with a longer title' };
  fs.writeFileSync(changed, JSON.stringify(rec));
  const facts = fr.readFactsByProject(h, 'alpha');
  assert.deepEqual(opened.slice(before), [changed]);
  assert.equal(facts.find((r) => r.file === 'r2.json').title, 'Cleanup, now with a longer title');
});

test('two readers read while one writer writes without failing', async (t) => {
  const f = fixture(t);
  const init = openFor(f);
  fr.readFactsByProject(init, 'alpha');
  init.close();

  // Run in separate processes. The writer replaces r2.json by rename, so a reader never sees half a record.
  const script = `
    const fs = require('fs');
    const path = require('path');
    const fr = require(process.argv[1]);
    const [indexDir, projectDir, role] = process.argv.slice(2);
    const h = fr.openFinishedRecords({ indexDir, projects: { alpha: projectDir }, log: () => {} });
    for (let i = 0; i < 40; i += 1) {
      if (role === 'writer') {
        const target = path.join(projectDir, 'r2.json');
        const tmp = target + '.' + i + '.tmp';
        const rec = { id: 'brain-dump-x-1798000000020', title: 'Cleanup ' + 'x'.repeat(i), terminalDisposition: 'merged', mergedAt: '2026-12-21T10:00:00.000Z', history: [] };
        fs.writeFileSync(tmp, JSON.stringify(rec));
        fs.renameSync(tmp, target);
      }
      const facts = fr.readFactsByProject(h, 'alpha');
      if (facts.length !== 4) throw new Error('expected 4 facts, got ' + facts.length);
    }
    h.close();
  `;
  const run = (role) => new Promise((resolve) => {
    const p = spawn(process.execPath, ['-e', script, MODULE, f.indexDir, f.projectDir, role], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ role, code, err }));
  });
  const results = await Promise.all([run('reader'), run('reader'), run('writer')]);
  for (const r of results) assert.equal(r.code, 0, `${r.role} failed: ${r.err}`);

  const after = openFor(f);
  t.after(() => after.close());
  const facts = fr.readFactsByProject(after, 'alpha');
  assert.equal(facts.length, 4);
  assert.equal(facts.find((r) => r.file === 'r2.json').title, 'Cleanup ' + 'x'.repeat(39));
});

test('a damaged index is rebuilt from the records and the facts read back correctly', (t) => {
  const f = fixture(t);
  const h1 = openFor(f);
  const before = fr.readFactsByProject(h1, 'alpha');
  h1.close();

  fs.writeFileSync(path.join(f.indexDir, fr.INDEX_FILE_NAME), 'this is not a database\n'.repeat(200));
  const logs = [];
  const opened = [];
  const h2 = openFor(f, { readRecord: counting(opened), log: (l) => logs.push(l) });
  t.after(() => h2.close());
  const after = fr.readFactsByProject(h2, 'alpha');
  assert.deepEqual(after, before);
  assert.equal(opened.length, 4, 'the rebuild reads every record');
  assert.ok(logs.some((l) => /damaged/.test(l)), 'the damage is logged');
});

test('an index of another version is rebuilt silently', (t) => {
  const f = fixture(t);
  const h1 = openFor(f);
  const before = fr.readFactsByProject(h1, 'alpha');
  h1.close();
  const db = new DatabaseSync(path.join(f.indexDir, fr.INDEX_FILE_NAME));
  db.prepare("UPDATE meta SET v = '1' WHERE k = 'version'").run();
  db.close();
  const logs = [];
  const opened = [];
  const h2 = openFor(f, { readRecord: counting(opened), log: (l) => logs.push(l) });
  t.after(() => h2.close());
  assert.deepEqual(fr.readFactsByProject(h2, 'alpha'), before);
  assert.equal(opened.length, 4);
  assert.deepEqual(logs, []);
});

test('facts equal the old done-record-index fields and the expected record-index fields on the same fixtures', (t) => {
  const f = fixture(t);
  const oldFacts = oldIndex.loadDoneFacts(f.projectDir, { indexDir: null, log: () => {} });
  const h = openFor(f);
  t.after(() => h.close());
  const rows = fr.readFactsByProject(h, 'alpha');
  assert.equal(rows.length, oldFacts.length);

  // (a) every field of the old factsOf
  for (const o of oldFacts) {
    const row = rows.find((r) => r.file === o.file);
    assert.ok(row, `row for ${o.file}`);
    for (const k of Object.keys(o)) {
      assert.deepEqual(row[k], o[k], `${o.file} field ${k}`);
    }
  }

  // (b) the record-index fields, against the hand-written expected values
  for (const [file, exp] of Object.entries(EXPECTED)) {
    const row = rows.find((r) => r.file === file);
    assert.ok(row, `row for ${file}`);
    for (const k of Object.keys(exp)) {
      assert.deepEqual(row[k], exp[k], `${file} field ${k}`);
    }
  }
});
