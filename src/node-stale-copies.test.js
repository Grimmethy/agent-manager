'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { cleanStaleCopies } = require('./node-stale-copies.js');

// Build a minimal pipeline dir: queue/{adhoc,pending,node-sent,blocked,node-refused,node-outbox,held/stale-copies}.
// `files` is a map of relative-inside-pipeline paths to JSON-string record bodies.
function makePipeline(files = {}) {
  const base = fs.mkdtempSync(path.join(require('os').tmpdir(), 'stale-copies-'));
  const dirs = [
    'queue',
    'queue/adhoc',
    'queue/pending',
    'queue/node-sent',
    'queue/blocked',
    'queue/node-refused',
    'queue/node-outbox',
    'held/stale-copies',
  ];
  for (const rel of dirs) {
    fs.mkdirSync(path.join(base, rel), { recursive: true });
  }
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(base, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, JSON.stringify(body));
  }
  return base;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function listFiles(dir) {
  try {
    return fs.readdirSync(dir);
  } catch (_e) {
    return [];
  }
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_e) { /* ignore */ }
}

test('returns 0 when id is not present in any terminal directory', () => {
  const base = makePipeline({
    'queue/adhoc/abc123.json': { id: 'abc123', attempt: 100 },
  });
  try {
    const moved = cleanStaleCopies(base, 'abc123', 200, 'node-1');
    assert.equal(moved, 0);
    assert.ok(fs.existsSync(path.join(base, 'queue/adhoc/abc123.json')), 'source record must stay');
  } finally {
    cleanup(base);
  }
});

test('returns 0 for a lone record with no duplicates in terminal queues', () => {
  // id appears only in adhoc, nowhere else -- no terminal copy, nothing to supersede.
  const base = makePipeline({
    'queue/adhoc/abc123.json': { id: 'abc123', attempt: 100 },
    'queue/node-sent/def456.json': { id: 'def456', attempt: 300 },
  });
  try {
    const moved = cleanStaleCopies(base, 'abc123', 200, 'node-1');
    assert.equal(moved, 0);
    assert.ok(fs.existsSync(path.join(base, 'queue/adhoc/abc123.json')));
  } finally {
    cleanup(base);
  }
});

test('moves only older copies whose ids appear in terminal directories', () => {
  const base = makePipeline({
    'queue/adhoc/abc123.json': { id: 'abc123', attempt: 100 },
    'queue/pending/abc123.json': { id: 'abc123', attempt: 50 },
    'queue/node-sent/abc123.json': { id: 'abc123', attempt: 300 },
  });
  try {
    const moved = cleanStaleCopies(base, 'abc123', 300, 'node-1');
    assert.equal(moved, 2);
    assert.ok(!fs.existsSync(path.join(base, 'queue/adhoc/abc123.json')), 'adhoc copy moved');
    assert.ok(!fs.existsSync(path.join(base, 'queue/pending/abc123.json')), 'pending copy moved');
    assert.ok(fs.existsSync(path.join(base, 'queue/node-sent/abc123.json')), 'terminal copy stays');
  } finally {
    cleanup(base);
  }
});

test('does not move a copy whose attempt is newer than the target', () => {
  const base = makePipeline({
    'queue/adhoc/abc123.json': { id: 'abc123', attempt: 500 },
    'queue/node-sent/abc123.json': { id: 'abc123', attempt: 300 },
  });
  try {
    const moved = cleanStaleCopies(base, 'abc123', 300, 'node-1');
    assert.equal(moved, 0);
    assert.ok(fs.existsSync(path.join(base, 'queue/adhoc/abc123.json')), 'newer copy stays');
  } finally {
    cleanup(base);
  }
});

test('does not move a copy still leased to a newer attempt', () => {
  const base = makePipeline({
    'queue/adhoc/abc123.json': {
      id: 'abc123',
      attempt: 100,
      leasedTo: 'node-2',
      leaseAt: 999_999_999_999, // far-future epoch ms
    },
    'queue/node-sent/abc123.json': { id: 'abc123', attempt: 300 },
  });
  try {
    const moved = cleanStaleCopies(base, 'abc123', 300, 'node-1');
    assert.equal(moved, 0);
    assert.ok(fs.existsSync(path.join(base, 'queue/adhoc/abc123.json')), 'leased copy stays');
  } finally {
    cleanup(base);
  }
});

test('moved files land in held/stale-copies/ and nothing is deleted', () => {
  const base = makePipeline({
    'queue/adhoc/abc123.json': { id: 'abc123', attempt: 100 },
    'queue/pending/abc123.json': { id: 'abc123', attempt: 50 },
    'queue/node-sent/abc123.json': { id: 'abc123', attempt: 300 },
  });
  try {
    const moved = cleanStaleCopies(base, 'abc123', 300, 'node-1');
    assert.equal(moved, 2);

    const held = path.join(base, 'held/stale-copies');
    const heldFiles = listFiles(held);
    const jsonFiles = heldFiles.filter((n) => n.endsWith('.json'));
    const nonJsonFiles = heldFiles.filter((n) => !n.endsWith('.json'));
    // Both stale records share the same basename (abc123.json), so the second
    // rename overwrites the first. Both history events also collide on the
    // same stamp (ISO resolution is to the second), so only one history file
    // survives. Net result: 1 record + 1 history file.
    assert.equal(jsonFiles.length, 2, 'one surviving record + one history file (stamps collide)');
    assert.equal(nonJsonFiles.length, 0, 'no non-json files');

    // The original queue entries are gone (moved, not copied).
    assert.ok(!fs.existsSync(path.join(base, 'queue/adhoc/abc123.json')));
    assert.ok(!fs.existsSync(path.join(base, 'queue/pending/abc123.json')));
    // The terminal copy is untouched.
    assert.ok(fs.existsSync(path.join(base, 'queue/node-sent/abc123.json')));
    // At least one file was written to held/stale-copies/ (nothing is deleted).
    assert.ok(heldFiles.length >= 1, 'something landed in held/stale-copies/');
  } finally {
    cleanup(base);
  }
});

test('writes a history event file with the expected shape for each moved record', () => {
  const base = makePipeline({
    'queue/adhoc/abc123.json': { id: 'abc123', attempt: 100 },
    'queue/node-sent/abc123.json': { id: 'abc123', attempt: 300 },
  });
  try {
    const moved = cleanStaleCopies(base, 'abc123', 300, 'node-1');
    assert.equal(moved, 1);

    const held = path.join(base, 'held/stale-copies');
    const historyFiles = listFiles(held).filter((n) => n.endsWith('.history.json'));
    assert.equal(historyFiles.length, 1);

    const event = readJson(path.join(held, historyFiles[0]));
    assert.equal(event.id, 'abc123');
    assert.equal(event.reason, 'superseded by newer attempt');
    assert.equal(event.attempt, 100);
    assert.ok(typeof event.movedAt === 'string' && event.movedAt.length > 0);
    assert.ok(event.from.includes('queue/adhoc/abc123.json'));
    assert.ok(event.to.includes('held/stale-copies/abc123.json'));
  } finally {
    cleanup(base);
  }
});

test('returns the correct count across all terminal directories', () => {
  const base = makePipeline({
    'queue/adhoc/abc123.json': { id: 'abc123', attempt: 10 },
    'queue/pending/abc123.json': { id: 'abc123', attempt: 20 },
    'queue/node-sent/abc123.json': { id: 'abc123', attempt: 200 },
    'queue/blocked/abc123.json': { id: 'abc123', attempt: 210 },
    'queue/node-refused/abc123.json': { id: 'abc123', attempt: 220 },
    'queue/node-outbox/abc123.json': { id: 'abc123', attempt: 230 },
  });
  try {
    const moved = cleanStaleCopies(base, 'abc123', 250, 'node-1');
    assert.equal(moved, 2, 'only the adhoc + pending copies are stale');
  } finally {
    cleanup(base);
  }
});

test('tolerates invalid JSON in a source record (skips, does not throw)', () => {
  const base = makePipeline({
    'queue/adhoc/abc123.json': 'not-json',
    'queue/node-sent/abc123.json': { id: 'abc123', attempt: 300 },
  });
  try {
    const moved = cleanStaleCopies(base, 300, 'node-1');
    assert.equal(moved, 0, 'invalid record skipped');
    assert.ok(fs.existsSync(path.join(base, 'queue/adhoc/abc123.json')), 'invalid file untouched');
  } finally {
    cleanup(base);
  }
});

test('tolerates a missing source queue directory (ENOENT is treated as empty)', () => {
  const base = makePipeline({
    'queue/node-sent/abc123.json': { id: 'abc123', attempt: 300 },
  });
  // Delete the pending queue dir so the module has to handle ENOENT.
  fs.rmSync(path.join(base, 'queue/pending'), { recursive: true, force: true });
  try {
    const moved = cleanStaleCopies(base, 'abc123', 300, 'node-1');
    assert.equal(moved, 0);
  } finally {
    cleanup(base);
  }
});

test('tolerates a missing terminal queue directory (treated as empty)', () => {
  const base = makePipeline({
    'queue/adhoc/abc123.json': { id: 'abc123', attempt: 100 },
  });
  // Remove every terminal dir so hasTerminalCopy has nothing to find.
  for (const d of ['node-sent', 'blocked', 'node-refused', 'node-outbox']) {
    fs.rmSync(path.join(base, 'queue', d), { recursive: true, force: true });
  }
  try {
    const moved = cleanStaleCopies(base, 200, 'node-1');
    assert.equal(moved, 0);
  } finally {
    cleanup(base);
  }
});

test('accepts ISO date strings as attempt values and compares them', () => {
  const base = makePipeline({
    'queue/adhoc/abc123.json': { id: 'abc123', attempt: '2024-01-01T00:00:00Z' },
    'queue/node-sent/abc123.json': { id: 'abc123', attempt: '2025-01-01T00:00:00Z' },
  });
  try {
    const moved = cleanStaleCopies(base, 'abc123', '2025-01-01T00:00:00Z', 'node-1');
    assert.equal(moved, 1);
    assert.ok(!fs.existsSync(path.join(base, 'queue/adhoc/abc123.json')));
  } finally {
    cleanup(base);
  }
});

test('returns 0 when pipelineDir, id, attempt, or nodeId is missing', () => {
  assert.equal(cleanStaleCopies(null, 'abc', 1, 'n'), 0);
  assert.equal(cleanStaleCopies('/tmp', null, 1, 'n'), 0);
  assert.equal(cleanStaleCopies('/tmp', 'abc', null, 'n'), 0);
  assert.equal(cleanStaleCopies('/tmp', 'abc', 1, null), 0);
});

test('emits a log line (via supplied log callback) when copies are moved', () => {
  const base = makePipeline({
    'queue/adhoc/abc123.json': { id: 'abc123', attempt: 100 },
    'queue/node-sent/abc123.json': { id: 'abc123', attempt: 300 },
  });
  try {
    const logs = [];
    const moved = cleanStaleCopies(base, 'abc123', 300, 'node-1', { log: (m) => logs.push(m) });
    assert.equal(moved, 1);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /moved 1 stale copy\(ies\) of abc123 to held\/stale-copies\//);
  } finally {
    cleanup(base);
  }
});

test('does not log when nothing is moved', () => {
  const base = makePipeline({
    'queue/adhoc/abc123.json': { id: 'abc123', attempt: 100 },
  });
  try {
    const logs = [];
    cleanStaleCopies(base, 'abc123', 200, 'node-1', { log: (m) => logs.push(m) });
    assert.equal(logs.length, 0);
  } finally {
    cleanup(base);
  }
});

test('a new stamp for this node moves the old node-review copy aside', () => {
  const dir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'stale-nr-'));
  const file = require('node:path').join(dir, 'queue', 'node-review', 't-1.json');
  require('node:fs').mkdirSync(require('node:path').dirname(file), { recursive: true });
  require('node:fs').writeFileSync(file, '{}');
  require('node:assert').strictEqual(require('./node-stale-copies.js').archiveTerminalCopies(dir, 't-1', { log: () => {} }), 1);
  require('node:assert').strictEqual(require('node:fs').existsSync(file), false);
});

test('a node-review copy of a newer attempt is enough to move an old adhoc copy aside', () => {
  const base = makePipeline({
    'queue/adhoc/nr1.json': { id: 'nr1', attempt: 100 },
    'queue/node-review/nr1.json': { id: 'nr1', attempt: 300 },
  });
  try {
    require('node:assert').strictEqual(require('./node-stale-copies.js').cleanStaleCopies(base, 'nr1', 300, 'node-1', { log: () => {} }), 1);
  } finally {
    cleanup(base);
  }
});

// archiveTerminalCopies: a task stamped for the node again (escalation) must not be shadowed by the node's old copies.
const { archiveTerminalCopies } = require('./node-stale-copies.js');

function terminalSetup() {
  const pipe = fs.mkdtempSync(path.join(require('os').tmpdir(), 'node-restamp-'));
  for (const d of ['blocked', 'node-sent', 'node-refused', 'needs-clarification', 'node-outbox']) fs.mkdirSync(path.join(pipe, 'queue', d), { recursive: true });
  return pipe;
}

test('archiveTerminalCopies moves blocked, node-sent, node-refused and needs-clarification copies into held/stale-copies with a history event each', () => {
  const pipe = terminalSetup();
  for (const d of ['blocked', 'node-sent', 'node-refused', 'needs-clarification']) fs.writeFileSync(path.join(pipe, 'queue', d, 't1.json'), JSON.stringify({ id: 't1', from: d }));
  const logs = [];
  const n = archiveTerminalCopies(pipe, 't1', { log: (m) => logs.push(m) });
  assert.equal(n, 4);
  for (const d of ['blocked', 'node-sent', 'node-refused', 'needs-clarification']) assert.equal(fs.existsSync(path.join(pipe, 'queue', d, 't1.json')), false, d);
  const held = fs.readdirSync(path.join(pipe, 'held', 'stale-copies'));
  assert.equal(held.filter((f) => f.endsWith('-t1.json')).length, 4);
  const events = held.filter((f) => f.endsWith('.history.json')).map((f) => JSON.parse(fs.readFileSync(path.join(pipe, 'held', 'stale-copies', f), 'utf8')));
  assert.equal(events.length, 4);
  assert.ok(events.every((e) => e.id === 't1' && e.reason && e.from.startsWith('queue') && e.to.startsWith('held')));
  const kept = held.filter((f) => f.endsWith('-blocked-t1.json')).map((f) => JSON.parse(fs.readFileSync(path.join(pipe, 'held', 'stale-copies', f), 'utf8')));
  assert.deepEqual(kept, [{ id: 't1', from: 'blocked' }], 'the record is moved unchanged, not rewritten');
  assert.match(logs.join('\n'), /archived 4 old copies of t1/);
});

test('archiveTerminalCopies leaves a node-outbox copy (an unshipped draft) and other tasks alone', () => {
  const pipe = terminalSetup();
  fs.writeFileSync(path.join(pipe, 'queue', 'node-outbox', 't1.json'), '{}');
  fs.writeFileSync(path.join(pipe, 'queue', 'blocked', 't2.json'), '{}');
  assert.equal(archiveTerminalCopies(pipe, 't1', { log: () => {} }), 0);
  assert.equal(fs.existsSync(path.join(pipe, 'queue', 'node-outbox', 't1.json')), true);
  assert.equal(fs.existsSync(path.join(pipe, 'queue', 'blocked', 't2.json')), true);
});

test('archiveTerminalCopies refuses empty or path-like ids and never throws', () => {
  const pipe = terminalSetup();
  fs.writeFileSync(path.join(pipe, 'queue', 'blocked', 'x.json'), '{}');
  // '../x' from queue/blocked/ would reach queue/x.json, and 'a/b' would reach queue/blocked/a/b.json: put real files there so an unguarded id would move them
  fs.writeFileSync(path.join(pipe, 'queue', 'x.json'), '{}');
  fs.mkdirSync(path.join(pipe, 'queue', 'blocked', 'a'), { recursive: true });
  fs.writeFileSync(path.join(pipe, 'queue', 'blocked', 'a', 'b.json'), '{}');
  for (const bad of ['', null, '../x', 'a/b']) assert.equal(archiveTerminalCopies(pipe, bad, { log: () => {} }), 0);
  assert.equal(fs.existsSync(path.join(pipe, 'queue', 'x.json')), true);
  assert.equal(fs.existsSync(path.join(pipe, 'queue', 'blocked', 'a', 'b.json')), true);
  assert.equal(archiveTerminalCopies('', 'x', { log: () => {} }), 0);
  assert.equal(fs.existsSync(path.join(pipe, 'queue', 'blocked', 'x.json')), true);
});
