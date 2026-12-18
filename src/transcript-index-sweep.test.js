'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  readTranscript, loadCursors, noteName, sweep,
} = require('./transcript-index-sweep.js');

// Synthetic fixture only; never the real ~/.claude or SecondBrain paths.
const FIXTURE = path.join(__dirname, '..', 'test', 'fixtures', 'transcript-index', 'session.jsonl');
const NOW = Date.UTC(2026, 11, 13, 9, 30);
const KILL = 'AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP';

function fixtureLines() {
  return fs.readFileSync(FIXTURE, 'utf8').split('\n').filter((l) => l.trim());
}

function withDirs(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tis-'));
  const sb = path.join(base, 'SecondBrain');
  fs.mkdirSync(sb);
  const d = {
    base,
    sb,
    pipe: path.join(base, 'queue'),
    cursorFile: path.join(base, 'queue', 'transcript-index-cursors.json'),
    transcript: path.join(base, 'session.jsonl'),
  };
  try {
    return fn(d);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

// Runs fn with the kill switch on, then restores the previous value.
function switchOn(fn) {
  const prev = process.env[KILL];
  process.env[KILL] = '1';
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env[KILL];
    else process.env[KILL] = prev;
  }
}

function opts(d, extra = {}) {
  return {
    transcriptPath: d.transcript,
    cursorFile: d.cursorFile,
    secondBrainDir: d.sb,
    pipelineDir: d.pipe,
    repoRoot: d.base,
    now: NOW,
    ...extra,
  };
}

function count(haystack, needle) {
  return haystack.split(needle).length - 1;
}

test('readTranscript returns the whole fixture with 1-based line numbers', () => {
  const lines = readTranscript(FIXTURE);
  assert.equal(lines[0].line, 1);
  assert.equal(lines.filter((l) => l.entry).length, fixtureLines().length);
  assert.ok(fixtureLines().length >= 12);
});

test('a resumed session appends only lines after the stored cursor with no duplicates', () => switchOn(() => withDirs((d) => {
  const lines = fixtureLines();
  fs.writeFileSync(d.transcript, lines.slice(0, 6).join('\n') + '\n');
  const first = sweep(opts(d));
  assert.equal(first.status, 'swept');
  assert.equal(first.fromLine, 1);
  assert.equal(first.toLine, 6);

  fs.writeFileSync(d.transcript, lines.join('\n') + '\n');
  const second = sweep(opts(d, { now: NOW + 60000 }));
  assert.equal(second.status, 'swept');
  assert.equal(second.fromLine, 7);
  assert.equal(second.note, first.note);

  const note = fs.readFileSync(path.join(d.sb, `${first.note}.md`), 'utf8');
  assert.equal(count(note, 'We decided to keep the lunch window'), 1);
  assert.equal(count(note, 'Good, we will go with'), 1);
  assert.equal(count(note, 'Owner decision'), 1);
  assert.equal(loadCursors(d.cursorFile).session.lastLine, 14);
})));

test('a planted non-matching quote is absent from the note', () => switchOn(() => withDirs((d) => {
  fs.copyFileSync(FIXTURE, d.transcript);
  const r = sweep(opts(d));
  assert.equal(r.status, 'swept');
  const note = fs.readFileSync(path.join(d.sb, `${r.note}.md`), 'utf8');
  assert.equal(note.includes('PLANTED-NOISE-7731'), false);
  assert.equal(note.includes('We decided to keep the lunch window'), true);
})));

test('note names match the required pattern and contain no colon', () => {
  const name = noteName(NOW, 'demo-slug');
  assert.match(name, /^Claude Code Session \d{4}-\d{2}-\d{2} \d{4}/);
  assert.equal(name.includes(':'), false);
  const dirty = noteName(NOW, 'a:b/c\\d\u0001e');
  assert.equal(/[:\/\\\x00-\x1f]/.test(dirty), false);
  assert.ok(noteName(NOW, 'x'.repeat(500)).length < 120);
});

test('a real sweep writes a note whose name matches the pattern', () => switchOn(() => withDirs((d) => {
  fs.copyFileSync(FIXTURE, d.transcript);
  const r = sweep(opts(d));
  assert.match(r.note, /^Claude Code Session \d{4}-\d{2}-\d{2} \d{4}/);
  assert.equal(r.note.includes(':'), false);
  assert.deepEqual(fs.readdirSync(d.sb), [`${r.note}.md`]);
})));

test('the kill switch off means nothing is written', () => withDirs((d) => {
  const prev = process.env[KILL];
  delete process.env[KILL];
  try {
    fs.copyFileSync(FIXTURE, d.transcript);
    const r = sweep(opts(d));
    assert.equal(r.status, 'disabled');
    assert.deepEqual(fs.readdirSync(d.sb), []);
    assert.equal(fs.existsSync(d.cursorFile), false);
  } finally {
    if (prev !== undefined) process.env[KILL] = prev;
  }
}));

test('dryRun writes nothing', () => switchOn(() => withDirs((d) => {
  fs.copyFileSync(FIXTURE, d.transcript);
  const r = sweep(opts(d, { dryRun: true }));
  assert.equal(r.status, 'dry-run');
  assert.deepEqual(fs.readdirSync(d.sb), []);
  assert.equal(fs.existsSync(d.cursorFile), false);
  assert.equal(fs.existsSync(path.join(d.pipe, 'transcript-index-pending')), false);
})));

test('a missing secondBrainDir fails open', () => switchOn(() => withDirs((d) => {
  fs.copyFileSync(FIXTURE, d.transcript);
  const r = sweep(opts(d, { secondBrainDir: path.join(d.base, 'no-such-dir') }));
  assert.equal(r.status, 'skipped');
  assert.equal(r.reason, 'secondBrainDir-missing');
  assert.equal(fs.existsSync(d.cursorFile), false);
})));
