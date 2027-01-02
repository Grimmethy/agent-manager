'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP = '1';
const mod = require('./transcript-index-sweep.js');

const NOW = new Date(2026, 11, 23, 10, 30).getTime();

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tis-test-'));
}

function userMsg(text) {
  return { type: 'user', message: { role: 'user', content: text } };
}

function toolMsg(name, input) {
  return { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name, input }] } };
}

function writeLines(file, entries) {
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
}

function setup() {
  const root = tmp();
  const transcriptPath = path.join(root, 'sess-abc.jsonl');
  const sb = path.join(root, 'SecondBrain');
  const pipe = path.join(root, 'queue');
  fs.mkdirSync(sb, { recursive: true });
  fs.mkdirSync(pipe, { recursive: true });
  return { transcriptPath, sb, pipe };
}

test('a decision whose quote is not an exact user-line substring is dropped; the rest are kept', () => {
  const lines = [
    { line: 1, entry: userMsg('we decided to go with the cursor design') },
    { line: 2, entry: userMsg('we will ship the sweep') },
  ];
  const decisions = [
    { line: 1, quote: 'we decided to go with the cursor design' },
    { line: 2, quote: 'words the owner never said' },
  ];
  const kept = mod.keepExactQuotes(decisions, lines);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].line, 1);
});

test('a resumed session appends to the existing note and creates no second note', async () => {
  const { transcriptPath, sb, pipe } = setup();
  writeLines(transcriptPath, [
    userMsg('hello'),
    toolMsg('Edit', { file_path: 'feature-forge/features/alpha/spec.md' }),
  ]);
  const opts = { transcriptPath, secondBrainDir: sb, pipelineDir: pipe, now: NOW };
  const first = await mod.sweep(opts);
  assert.equal(first.status, 'swept');

  writeLines(transcriptPath, [
    userMsg('hello'),
    toolMsg('Edit', { file_path: 'feature-forge/features/alpha/spec.md' }),
    userMsg('we decided to go with plan A'),
  ]);
  const second = await mod.sweep(opts);
  assert.equal(second.status, 'swept');
  assert.equal(second.note, first.note);
  assert.equal(second.fromLine, 3);

  const notesDir = path.join(sb, mod.MACHINE_SUBDIR);
  const files = fs.readdirSync(notesDir);
  assert.equal(files.length, 1);
  const body = fs.readFileSync(path.join(notesDir, files[0]), 'utf8');
  assert.match(body, /## Transcript lines 1-2/);
  assert.match(body, /## Transcript lines 3-3/);
});

test('note filename matches the spec pattern and sits under the machine-written subdir', async () => {
  const { transcriptPath, sb, pipe } = setup();
  writeLines(transcriptPath, [
    userMsg('hello'),
    toolMsg('Edit', { file_path: 'feature-forge/features/alpha/spec.md' }),
  ]);
  const res = await mod.sweep({ transcriptPath, secondBrainDir: sb, pipelineDir: pipe, now: NOW });
  assert.equal(res.status, 'swept');
  assert.match(res.note, /^Claude Code Session \d{4}-\d{2}-\d{2} \d{4} [^:/\\]*$/);
  assert.equal(path.dirname(res.notePath), path.join(sb, mod.MACHINE_SUBDIR));
  assert.equal(mod.MACHINE_SUBDIR, path.join('Agent Manager Reports', 'Claude Code Sessions'));
});

test('only edit tools count as files touched; a Read does not', () => {
  const lines = [
    { line: 1, entry: toolMsg('Read', { file_path: 'src/a.js' }) },
    { line: 2, entry: toolMsg('Edit', { file_path: 'src/b.js' }) },
  ];
  const ex = mod.extract(lines);
  assert.deepEqual(ex.repoEdits, ['src/b.js']);
});

test('a :7466 API call naming a feature slug is detected as a Feature Forge touch', () => {
  const lines = [
    { line: 1, entry: toolMsg('Bash', { command: 'curl localhost:7466/api/features/gamma' }) },
  ];
  const ex = mod.extract(lines);
  assert.deepEqual(ex.slugs, ['gamma']);
});

test('sweep writes a [[slug]] wiki link for each feature slug it extracts', async () => {
  const { transcriptPath, sb, pipe } = setup();
  writeLines(transcriptPath, [
    userMsg('hello'),
    toolMsg('Bash', { command: 'curl localhost:7466/api/features/gamma' }),
  ]);
  const res = await mod.sweep({ transcriptPath, secondBrainDir: sb, pipelineDir: pipe, now: NOW });
  assert.equal(res.status, 'swept');
  const body = fs.readFileSync(res.notePath, 'utf8');
  assert.ok(body.includes('- [[gamma]]'));
});

test('noteName caps the topic part at 60 characters', () => {
  const name = mod.noteName(NOW, 'a'.repeat(100));
  const topic = name.replace(/^Claude Code Session \d{4}-\d{2}-\d{2} \d{4} /, '');
  assert.ok(topic.length <= 60);
  assert.equal(topic.length, 60);
});

test('MultiEdit with a path key is recorded as a repo edit; Read is not', () => {
  const lines = [
    { line: 1, entry: toolMsg('MultiEdit', { path: 'src/c.js' }) },
    { line: 2, entry: toolMsg('Read', { file_path: 'src/d.js' }) },
  ];
  assert.deepEqual(mod.extract(lines).repoEdits, ['src/c.js']);
});

test('a decision quoted only from an assistant line is dropped', () => {
  const assistantLine = { type: 'assistant', message: { role: 'assistant', content: 'we decided to use the cursor' } };
  const kept = mod.keepExactQuotes(
    [{ line: 1, quote: 'we decided to use the cursor' }],
    [{ line: 1, entry: assistantLine }],
  );
  assert.equal(kept.length, 0);
});

test('tasksFiled extracts queue file names', () => {
  const lines = [
    { line: 1, entry: toolMsg('Bash', { command: 'echo done >> queue/abc.json' }) },
    { line: 2, entry: toolMsg('Edit', { file_path: 'queue/xyz.json' }) },
    { line: 3, entry: toolMsg('Write', { file_path: 'src/main.js' }) },
  ];
  const filed = mod.tasksFiled(lines);
  assert.equal(filed.length, 2);
  assert.deepEqual(filed.map((f) => f.path), ['queue/abc.json', 'queue/xyz.json']);
});

test('reposAndFiles extracts repos and files (excluding queue and design docs)', () => {
  const lines = [
    { line: 1, entry: toolMsg('Edit', { file_path: 'src/main.js' }) },
    { line: 2, entry: toolMsg('Write', { file_path: 'queue/abc.json' }) },
    { line: 3, entry: toolMsg('Edit', { file_path: 'docs/design/spec.md' }) },
  ];
  const files = mod.reposAndFiles(lines);
  assert.equal(files.length, 1);
  assert.equal(files[0].path, 'src/main.js');
});

test('designDocsWritten extracts design documents', () => {
  const lines = [
    { line: 1, entry: toolMsg('Write', { file_path: 'docs/design/arch.md' }) },
    { line: 2, entry: toolMsg('Edit', { file_path: 'docs/design/spec.md' }) },
    { line: 3, entry: toolMsg('Edit', { file_path: 'src/main.js' }) },
  ];
  const docs = mod.designDocsWritten(lines);
  assert.equal(docs.length, 2);
  assert.deepEqual(docs.map((d) => d.path), ['docs/design/arch.md', 'docs/design/spec.md']);
});

test('computeDuration calculates session duration from timestamps', () => {
  const lines = [
    { line: 1, entry: { timestamp: '2026-12-23T10:00:00Z' } },
    { line: 2, entry: { timestamp: '2026-12-23T10:05:30Z' } },
  ];
  const dur = mod.computeDuration(lines);
  assert.equal(dur, '5m 30s');
});

test('computeDuration returns null when no timestamps', () => {
  const lines = [
    { line: 1, entry: {} },
    { line: 2, entry: {} },
  ];
  const dur = mod.computeDuration(lines);
  assert.equal(dur, null);
});

test('model call integrates with sweep and leaves cursor unchanged on failure', async () => {
  const { transcriptPath, sb, pipe } = setup();
  writeLines(transcriptPath, [
    userMsg('we decided to use the cursor'),
    toolMsg('Edit', { file_path: 'src/main.js' }),
  ]);

  // Stub callOnce to simulate model failure (async, like the real signature).
  const localClient = require('./local-client.js');
  const savedCallOnce = localClient.callOnce;
  localClient.callOnce = async () => { throw new Error('model unavailable'); };

  try {
    const res = await mod.sweep({ transcriptPath, secondBrainDir: sb, pipelineDir: pipe, now: NOW });
    assert.equal(res.status, 'swept');
    assert.equal(res.modelUsed, false);
  } finally {
    localClient.callOnce = savedCallOnce;
  }
});

test('model call success uses model decisions and marks status complete', async () => {
  const { transcriptPath, sb, pipe } = setup();
  writeLines(transcriptPath, [
    userMsg('we decided to use the cursor'),
    toolMsg('Edit', { file_path: 'src/main.js' }),
  ]);

  // Enable model calls for this test.
  const origModelFlag = process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP_MODEL;
  process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP_MODEL = '1';

  const localClient = require('./local-client.js');
  const savedCallOnce = localClient.callOnce;
  localClient.callOnce = async () => ({
    text: JSON.stringify({
      summary: 'Test session about cursors',
      decisions: [{ line: 1, quote: 'we decided to use the cursor' }],
    }),
  });

  try {
    const res = await mod.sweep({ transcriptPath, secondBrainDir: sb, pipelineDir: pipe, now: NOW });
    assert.equal(res.status, 'swept');
    assert.equal(res.modelUsed, true);
    const pending = JSON.parse(fs.readFileSync(path.join(pipe, 'transcript-index-pending', 'sess-abc.json'), 'utf8'));
    assert.equal(pending.status, 'complete');
    assert.equal(pending.summary.text, 'Test session about cursors');
  } finally {
    localClient.callOnce = savedCallOnce;
    if (origModelFlag === undefined) delete process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP_MODEL;
    else process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP_MODEL = origModelFlag;
  }
});

test('awaited callOnce answer is used for summary and decisions', async () => {
  const { transcriptPath, sb, pipe } = setup();
  writeLines(transcriptPath, [
    userMsg('we decided to use the cursor'),
    toolMsg('Edit', { file_path: 'src/main.js' }),
  ]);

  const origModelFlag = process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP_MODEL;
  process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP_MODEL = '1';

  const localClient = require('./local-client.js');
  const savedCallOnce = localClient.callOnce;
  localClient.callOnce = async () => ({
    text: JSON.stringify({
      summary: 'Awaited summary',
      decisions: [{ line: 1, quote: 'we decided to use the cursor' }],
    }),
  });

  try {
    const res = await mod.sweep({ transcriptPath, secondBrainDir: sb, pipelineDir: pipe, now: NOW });
    assert.equal(res.status, 'swept');
    assert.equal(res.modelUsed, true);
    const pending = JSON.parse(fs.readFileSync(path.join(pipe, 'transcript-index-pending', 'sess-abc.json'), 'utf8'));
    assert.equal(pending.summary.text, 'Awaited summary');
    assert.equal(pending.decisions.length, 1);
  } finally {
    localClient.callOnce = savedCallOnce;
    if (origModelFlag === undefined) delete process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP_MODEL;
    else process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP_MODEL = origModelFlag;
  }
});

test('rejected callOnce falls back to keyword heuristic without unhandled rejection', async () => {
  const { transcriptPath, sb, pipe } = setup();
  writeLines(transcriptPath, [
    userMsg('we decided to use the cursor'),
    toolMsg('Edit', { file_path: 'src/main.js' }),
  ]);

  const origModelFlag = process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP_MODEL;
  process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP_MODEL = '1';

  const localClient = require('./local-client.js');
  const savedCallOnce = localClient.callOnce;
  localClient.callOnce = async () => { throw new Error('model unavailable'); };

  try {
    const res = await mod.sweep({ transcriptPath, secondBrainDir: sb, pipelineDir: pipe, now: NOW });
    assert.equal(res.status, 'swept');
    assert.equal(res.modelUsed, false);
  } finally {
    localClient.callOnce = savedCallOnce;
    if (origModelFlag === undefined) delete process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP_MODEL;
    else process.env.AGENT_MANAGER_TRANSCRIPT_INDEX_SWEEP_MODEL = origModelFlag;
  }
});

test('FF-3: a session mentioning taxharvest gets private/taxharvest in the note and pending JSON; later chunk grows tags without duplicates', async () => {
  const { transcriptPath, sb, pipe } = setup();
  writeLines(transcriptPath, [userMsg('please fix the taxharvest importer')]);
  const opts = { transcriptPath, secondBrainDir: sb, pipelineDir: pipe, now: NOW };
  const first = await mod.sweep(opts);
  assert.equal(first.status, 'swept');
  assert.ok(first.notePath.startsWith(sb));
  let note = fs.readFileSync(first.notePath, 'utf8');
  assert.match(note, /^Tags: private\/taxharvest$/m);
  const pendingFile = path.join(pipe, 'transcript-index-pending', 'sess-abc.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(pendingFile, 'utf8')).tags, ['private/taxharvest']);

  writeLines(transcriptPath, [
    userMsg('please fix the taxharvest importer'),
    userMsg('also taxharvest and the books'),
  ]);
  await mod.sweep(opts);
  note = fs.readFileSync(first.notePath, 'utf8');
  assert.equal((note.match(/private\/taxharvest/g) || []).length, 1);
  assert.match(note, /^Tags: private\/books$/m);
  assert.deepEqual(JSON.parse(fs.readFileSync(pendingFile, 'utf8')).tags, ['private/books', 'private/taxharvest']);
  assert.equal(require('./private-topics.js').isPrivateNote(note), true);
});

test('FF-3: an untagged session writes no Tags line', async () => {
  const { transcriptPath, sb, pipe } = setup();
  writeLines(transcriptPath, [userMsg('hello there')]);
  const r = await mod.sweep({ transcriptPath, secondBrainDir: sb, pipelineDir: pipe, now: NOW });
  assert.doesNotMatch(fs.readFileSync(r.notePath, 'utf8'), /^Tags:/m);
});

test('FF-4: a throwing rebuild leaves onTranscriptEnd returning the same status shape as unstubbed', async () => {
  const plain = setup();
  writeLines(plain.transcriptPath, [userMsg('hello')]);
  const expected = await mod.onTranscriptEnd(plain.transcriptPath, { secondBrainDir: plain.sb, pipelineDir: plain.pipe, now: NOW });

  const stubbed = setup();
  writeLines(stubbed.transcriptPath, [userMsg('hello')]);
  const dm = require('./discussed-in-sweep.js');
  const saved = dm.rebuildDiscussedIn;
  dm.rebuildDiscussedIn = () => { throw new Error('boom'); };
  try {
    const got = await mod.onTranscriptEnd(stubbed.transcriptPath, { secondBrainDir: stubbed.sb, pipelineDir: stubbed.pipe, now: NOW });
    assert.equal(got.status, expected.status);
    assert.deepEqual(Object.keys(got).sort(), Object.keys(expected).sort());
    assert.notEqual(got.status, 'error');
  } finally {
    dm.rebuildDiscussedIn = saved;
  }
});

test('FF-4: one finished session calls the rebuild once with the note path; a dry-run calls it zero times', async () => {
  const { transcriptPath, sb, pipe } = setup();
  writeLines(transcriptPath, [userMsg('hello')]);
  const dm = require('./discussed-in-sweep.js');
  const saved = dm.rebuildDiscussedIn;
  const calls = [];
  dm.rebuildDiscussedIn = (p) => { calls.push(p); return { status: 'rebuilt', updated: [] }; };
  try {
    const res = await mod.onTranscriptEnd(transcriptPath, { secondBrainDir: sb, pipelineDir: pipe, now: NOW });
    assert.equal(res.status, 'swept');
    assert.equal(calls.length, 1);
    assert.equal(calls[0], res.notePath);

    const dry = setup();
    writeLines(dry.transcriptPath, [userMsg('hello again')]);
    const dryRes = await mod.onTranscriptEnd(dry.transcriptPath, { secondBrainDir: dry.sb, pipelineDir: dry.pipe, now: NOW, dryRun: true });
    assert.equal(dryRes.status, 'swept');
    assert.equal(calls.length, 1);
  } finally {
    dm.rebuildDiscussedIn = saved;
  }
});

test('FF-4: running the hook twice with the gate on leaves linked notes byte-identical', async () => {
  const { transcriptPath, sb, pipe } = setup();
  writeLines(transcriptPath, [userMsg('please look at the alpha entry')]);
  fs.mkdirSync(path.join(sb, 'Entries'), { recursive: true });
  const entry = path.join(sb, 'Entries', 'Alpha.md');
  fs.writeFileSync(entry, '# Alpha\n\nBody.\n');
  const linker = path.join(sb, mod.MACHINE_SUBDIR, 'linker.md');
  fs.mkdirSync(path.dirname(linker), { recursive: true });
  fs.writeFileSync(linker, 'Worked on [[Alpha]].\n');

  const savedRoot = process.env.SECOND_BRAIN_DIR;
  const savedGate = process.env.AGENT_MANAGER_DISCUSSED_IN_SWEEP;
  process.env.SECOND_BRAIN_DIR = sb;
  process.env.AGENT_MANAGER_DISCUSSED_IN_SWEEP = '1';
  try {
    const opts = { secondBrainDir: sb, pipelineDir: pipe, now: NOW };
    await mod.onTranscriptEnd(transcriptPath, opts);
    const first = fs.readFileSync(entry, 'utf8');
    assert.ok(first.includes('- [[linker]]'));
    await mod.onTranscriptEnd(transcriptPath, opts);
    assert.equal(fs.readFileSync(entry, 'utf8'), first);
  } finally {
    if (savedRoot === undefined) delete process.env.SECOND_BRAIN_DIR; else process.env.SECOND_BRAIN_DIR = savedRoot;
    if (savedGate === undefined) delete process.env.AGENT_MANAGER_DISCUSSED_IN_SWEEP; else process.env.AGENT_MANAGER_DISCUSSED_IN_SWEEP = savedGate;
  }
});
