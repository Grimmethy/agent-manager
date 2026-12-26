'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sweepMod = require('./transcript-index-sweep.js');

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const LINES = [
  { type: 'user', message: { role: 'user', content: 'we will go with the sqlite approach' }, timestamp: '2026-01-01T10:00:00Z' },
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Write', input: { file_path: 'feature-forge/features/alpha-feat/spec.md', content: 'x' } }] }, timestamp: '2026-01-01T10:01:00Z' },
];
const EXTRA = { type: 'user', message: { role: 'user', content: 'ok carry on' }, timestamp: '2026-01-01T10:02:00Z' };

function writeTranscript(file, lines) {
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-inflight-'));
  const transcriptDir = path.join(root, 'transcripts');
  const brain = path.join(root, 'brain');
  const pipelineDir = path.join(root, 'queue');
  fs.mkdirSync(transcriptDir);
  fs.mkdirSync(brain);
  fs.mkdirSync(pipelineDir);
  const transcriptPath = path.join(transcriptDir, 'sess-1.jsonl');
  writeTranscript(transcriptPath, LINES);
  const cursorFile = path.join(pipelineDir, 'transcript-index-cursors.json');
  const pendingFile = path.join(pipelineDir, 'transcript-index-pending', 'sess-1.json');
  const notesDir = path.join(brain, 'Agent Manager Reports', 'Claude Code Sessions');
  const opts = { transcriptPath, secondBrainDir: brain, pipelineDir, cursorFile, repoRoot: root, now: NOW };
  return { root, transcriptPath, cursorFile, pendingFile, notesDir, opts };
}

function findNotes(ctx) {
  if (!fs.existsSync(ctx.notesDir)) return [];
  return fs.readdirSync(ctx.notesDir).filter((f) => f.endsWith('.md'));
}

const count = (s, sub) => s.split(sub).length - 1;

function withSweepEnabled(fn) {
  return async () => {
    const prevEnv = process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP;
    process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP = '1';
    const ctx = setup();
    try {
      await fn(ctx);
    } finally {
      if (prevEnv === undefined) delete process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP;
      else process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP = prevEnv;
      fs.rmSync(ctx.root, { recursive: true, force: true });
    }
  };
}

test('pending write throws after append: retry appends the chunk exactly once', withSweepEnabled(async (ctx) => {
  // A directory at the pending file path makes the pending write throw after the chunk append.
  fs.mkdirSync(ctx.pendingFile, { recursive: true });
  await assert.rejects(sweepMod.sweep({ ...ctx.opts }));
  const notesAfterFail = findNotes(ctx);
  assert.strictEqual(notesAfterFail.length, 1);
  const failedNote = fs.readFileSync(path.join(ctx.notesDir, notesAfterFail[0]), 'utf8');
  assert.strictEqual(count(failedNote, '## Transcript lines 1-2'), 1);

  fs.rmSync(ctx.pendingFile, { recursive: true, force: true });
  const second = await sweepMod.sweep({ ...ctx.opts });
  assert.strictEqual(second.status, 'swept');
  const note = fs.readFileSync(second.notePath, 'utf8');
  assert.strictEqual(count(note, '## Transcript lines 1-2'), 1);
}));

test('transcript grows between failed run and retry: retry uses journaled note and range', withSweepEnabled(async (ctx) => {
  fs.mkdirSync(ctx.pendingFile, { recursive: true });
  await assert.rejects(sweepMod.sweep({ ...ctx.opts }));
  const [journaledNote] = findNotes(ctx);

  // Grow the transcript, then clear the failure and retry.
  writeTranscript(ctx.transcriptPath, [...LINES, EXTRA]);
  fs.rmSync(ctx.pendingFile, { recursive: true, force: true });
  const retry = await sweepMod.sweep({ ...ctx.opts });
  assert.strictEqual(retry.status, 'swept');
  assert.strictEqual(path.basename(retry.notePath), journaledNote);
  assert.strictEqual(retry.toLine, 2);

  const note = fs.readFileSync(retry.notePath, 'utf8');
  assert.strictEqual(count(note, '## Transcript lines 1-2'), 1);
  assert.strictEqual(count(note, '## Transcript lines 1-3'), 0);

  // The grown line is picked up by the next sweep, not lost.
  const next = await sweepMod.sweep({ ...ctx.opts });
  assert.strictEqual(next.status, 'swept');
  assert.strictEqual(next.fromLine, 3);
  assert.strictEqual(next.toLine, 3);
  assert.strictEqual(count(fs.readFileSync(next.notePath, 'utf8'), '## Transcript lines 3-3'), 1);
}));

test('successful sweep saves cursor with no inflight field and lastLine at last appended line', withSweepEnabled(async (ctx) => {
  const result = await sweepMod.sweep({ ...ctx.opts });
  assert.strictEqual(result.status, 'swept');
  const cursors = JSON.parse(fs.readFileSync(ctx.cursorFile, 'utf8'));
  assert.strictEqual(Object.prototype.hasOwnProperty.call(cursors['sess-1'], 'inflight'), false);
  assert.strictEqual(cursors['sess-1'].lastLine, 2);
}));

const NEW_DECISION = { type: 'user', message: { role: 'user', content: 'we will go with the postgres approach' }, timestamp: '2026-01-01T10:02:00Z' };

test('dry-run after a completed sweep counts only the newly appended line', withSweepEnabled(async (ctx) => {
  const first = await sweepMod.sweep({ ...ctx.opts });
  assert.strictEqual(first.status, 'swept');
  writeTranscript(ctx.transcriptPath, [...LINES, NEW_DECISION]);
  const dry = await sweepMod.sweep({ ...ctx.opts, dryRun: true });
  assert.strictEqual(dry.status, 'dry-run');
  assert.strictEqual(dry.fromLine, 3);
  assert.strictEqual(dry.toLine, 3);
  assert.strictEqual(dry.decisions, 1);
}));

test('dry-run retry of a journaled run counts only decisions up to the journaled end line', withSweepEnabled(async (ctx) => {
  fs.mkdirSync(ctx.pendingFile, { recursive: true });
  await assert.rejects(sweepMod.sweep({ ...ctx.opts }));
  writeTranscript(ctx.transcriptPath, [...LINES, NEW_DECISION]);
  const dry = await sweepMod.sweep({ ...ctx.opts, dryRun: true });
  assert.strictEqual(dry.status, 'dry-run');
  assert.strictEqual(dry.toLine, 2);
  assert.strictEqual(dry.decisions, 1);
}));

test('in-flight journal write throws: no chunk is appended to the note', withSweepEnabled(async (ctx) => {
  // A directory at the cursor path makes the journal write (before the append) throw.
  fs.mkdirSync(ctx.cursorFile);
  await assert.rejects(sweepMod.sweep({ ...ctx.opts }));
  assert.deepStrictEqual(findNotes(ctx), []);
}));
