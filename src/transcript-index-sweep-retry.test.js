'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sweepMod = require('./transcript-index-sweep.js');

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-retry-'));
  const transcriptDir = path.join(root, 'transcripts');
  const brain = path.join(root, 'brain');
  const pipelineDir = path.join(root, 'queue');
  fs.mkdirSync(transcriptDir);
  fs.mkdirSync(brain);
  fs.mkdirSync(pipelineDir);
  const transcriptPath = path.join(transcriptDir, 'sess-1.jsonl');
  const lines = [
    { type: 'user', message: { role: 'user', content: 'we will go with the sqlite approach' }, timestamp: '2026-01-01T10:00:00Z' },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Write', input: { file_path: 'feature-forge/features/alpha-feat/spec.md', content: 'x' } }] }, timestamp: '2026-01-01T10:01:00Z' },
  ];
  fs.writeFileSync(transcriptPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const cursorFile = path.join(pipelineDir, 'transcript-index-cursors.json');
  return { root, brain, pipelineDir, transcriptPath, cursorFile };
}

function optsFor(ctx) {
  return {
    transcriptPath: ctx.transcriptPath,
    secondBrainDir: ctx.brain,
    pipelineDir: ctx.pipelineDir,
    cursorFile: ctx.cursorFile,
    repoRoot: ctx.root,
    now: Date.UTC(2026, 0, 1, 12, 0, 0),
  };
}

const count = (s, sub) => s.split(sub).length - 1;

test('retry after a failed cursor save does not re-append the same chunk', async () => {
  const prevEnv = process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP;
  process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP = '1';
  const ctx = setup();
  try {
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);
    const opts = {
      transcriptPath: ctx.transcriptPath,
      secondBrainDir: ctx.brain,
      pipelineDir: ctx.pipelineDir,
      cursorFile: ctx.cursorFile,
      repoRoot: ctx.root,
      now,
    };
    // A directory at the cursor path makes the cursor save fail after the note append and pending write.
    fs.mkdirSync(ctx.cursorFile);
    const first = await sweepMod.onTranscriptEnd(ctx.transcriptPath, opts);
    assert.strictEqual(first.status, 'error');

    fs.rmdirSync(ctx.cursorFile);
    const second = await sweepMod.sweep({ ...opts });
    assert.strictEqual(second.status, 'swept');

    const note = fs.readFileSync(second.notePath, 'utf8');
    assert.strictEqual(count(note, '## Transcript lines 1-2'), 1);
    assert.strictEqual(count(note, 'Decision (line 1): "we will go with the sqlite approach"'), 1);
    assert.strictEqual(count(note, 'Feature slugs: alpha-feat'), 1);

    const pending = JSON.parse(fs.readFileSync(path.join(ctx.pipelineDir, 'transcript-index-pending', 'sess-1.json'), 'utf8'));
    assert.strictEqual(pending.decisions.length, 1);
    assert.strictEqual(pending.summary.features.filter((f) => f === 'alpha-feat').length, 1);
  } finally {
    if (prevEnv === undefined) delete process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP;
    else process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP = prevEnv;
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('a fresh sweep with no prior note appends the chunk exactly once', async () => {
  const prevEnv = process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP;
  process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP = '1';
  const ctx = setup();
  try {
    // No cursor file and no note exist yet, so the noteHasChunk guard must handle a missing note.
    const result = await sweepMod.sweep(optsFor(ctx));
    assert.strictEqual(result.status, 'swept');
    const note = fs.readFileSync(result.notePath, 'utf8');
    assert.strictEqual(count(note, '## Transcript lines 1-2'), 1);
  } finally {
    if (prevEnv === undefined) delete process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP;
    else process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP = prevEnv;
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test('a later sweep appends only the new line range', async () => {
  const prevEnv = process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP;
  process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP = '1';
  const ctx = setup();
  try {
    const opts = optsFor(ctx);
    const first = await sweepMod.sweep({ ...opts });
    assert.strictEqual(first.status, 'swept');

    const extra = [
      { type: 'user', message: { role: 'user', content: 'we will go with the postgres approach instead' }, timestamp: '2026-01-01T10:02:00Z' },
      { type: 'user', message: { role: 'user', content: 'ok' }, timestamp: '2026-01-01T10:03:00Z' },
    ];
    fs.appendFileSync(ctx.transcriptPath, extra.map((l) => JSON.stringify(l)).join('\n') + '\n');

    const second = await sweepMod.sweep({ ...opts });
    assert.strictEqual(second.status, 'swept');
    const note = fs.readFileSync(second.notePath, 'utf8');
    assert.strictEqual(count(note, '## Transcript lines 3-4'), 1);
    assert.strictEqual(count(note, '## Transcript lines 1-2'), 1);
  } finally {
    if (prevEnv === undefined) delete process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP;
    else process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP = prevEnv;
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});
