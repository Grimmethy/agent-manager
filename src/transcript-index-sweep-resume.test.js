'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP = '1';
const mod = require('./transcript-index-sweep.js');

const NOW = new Date(2026, 11, 23, 10, 30).getTime();
const CURSOR_NAME = 'transcript-index-cursors.json';

function writeTranscript(file, count) {
  const entries = [];
  for (let i = 1; i <= count; i++) {
    entries.push({ type: 'user', message: { role: 'user', content: `plain line ${i}` } });
  }
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
}

function setup(count) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tis-resume-'));
  const transcriptPath = path.join(root, 'sess-resume.jsonl');
  const sb = path.join(root, 'SecondBrain');
  const pipe = path.join(root, 'queue');
  fs.mkdirSync(sb, { recursive: true });
  fs.mkdirSync(pipe, { recursive: true });
  writeTranscript(transcriptPath, count);
  const opts = { transcriptPath, secondBrainDir: sb, pipelineDir: pipe, repoRoot: root, now: NOW };
  const cursorFile = path.join(pipe, CURSOR_NAME);
  const notePath = path.join(sb, mod.MACHINE_SUBDIR, `${mod.noteName(NOW, 'session')}.md`);
  return { opts, cursorFile, notePath };
}

function readNote(notePath) {
  return fs.readFileSync(notePath, 'utf8');
}

function countOf(text, needle) {
  return text.split(needle).length - 1;
}

function readCursor(cursorFile) {
  return JSON.parse(fs.readFileSync(cursorFile, 'utf8'))['sess-resume'];
}

test('cursor save fails after the append: rerun leaves the chunk exactly once', async () => {
  const { opts, cursorFile, notePath } = setup(4);
  const realRename = fs.renameSync;
  let cursorRenames = 0;
  fs.renameSync = function (from, to) {
    if (path.basename(String(to)) === CURSOR_NAME && ++cursorRenames === 2) {
      throw new Error('injected: cursor save');
    }
    return realRename.apply(this, arguments);
  };
  try {
    await assert.rejects(mod.sweep(opts), /injected: cursor save/);
  } finally {
    fs.renameSync = realRename;
  }
  assert.equal(countOf(readNote(notePath), '## Transcript lines 1-4'), 1, 'chunk written by the faulted run');

  const rerun = await mod.sweep(opts);
  assert.equal(rerun.status, 'no-new-lines');
  const note = readNote(notePath);
  assert.equal(countOf(note, '## Transcript lines 1-4'), 1, 'chunk present exactly once after rerun');
  assert.equal(countOf(note, '<!-- transcript-index-sweep:sess-resume:4 -->'), 1, 'marker present exactly once');
  const cur = readCursor(cursorFile);
  assert.equal(cur.lastLine, 4);
  assert.equal(cur.pending, undefined);
});

test('append fails: rerun leaves the chunk exactly once and no chunk after the failure', async () => {
  const { opts, cursorFile, notePath } = setup(4);
  // A directory at the note path makes the append throw (EISDIR) before any note content is written.
  fs.mkdirSync(notePath, { recursive: true });
  await assert.rejects(mod.sweep(opts), /EISDIR/);
  assert.throws(() => readNote(notePath), /EISDIR/, 'no note content after the failure');
  const afterFail = readCursor(cursorFile);
  assert.equal(afterFail.lastLine, undefined, 'cursor not advanced by the failed run');

  fs.rmSync(notePath, { recursive: true, force: true });
  const rerun = await mod.sweep(opts);
  assert.equal(rerun.status, 'swept');
  const note = readNote(notePath);
  assert.equal(countOf(note, '## Transcript lines 1-4'), 1, 'chunk present exactly once after rerun');
  assert.equal(readCursor(cursorFile).lastLine, 4);
});

test('clean runs append each new line exactly once and set lastLine to toLine', async () => {
  const { opts, cursorFile, notePath } = setup(3);
  const first = await mod.sweep(opts);
  assert.equal(first.status, 'swept');
  assert.equal(first.fromLine, 1);
  assert.equal(first.toLine, 3);
  let cur = readCursor(cursorFile);
  assert.equal(cur.lastLine, 3);
  assert.equal(cur.pending, undefined);

  writeTranscript(opts.transcriptPath, 5);
  const second = await mod.sweep(opts);
  assert.equal(second.status, 'swept');
  assert.equal(second.fromLine, 4);
  assert.equal(second.toLine, 5);
  const note = readNote(notePath);
  assert.equal(countOf(note, '## Transcript lines 1-3'), 1);
  assert.equal(countOf(note, '## Transcript lines 4-5'), 1);
  cur = readCursor(cursorFile);
  assert.equal(cur.lastLine, 5);
});
