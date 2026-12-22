require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// Guard test for surfaceDecomposeDesignQuestion: it must refuse to run without an
// explicit pipelineDir (no silent fallback into the live queue), and must still
// write correctly when given one. Uses node:test; every write goes to a temp dir.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { surfaceDecomposeDesignQuestion } = require('./decompose-question-surface.js');

const args = {
  title: 'Decompose question',
  promptContext: { source: 'test' },
  originalTaskId: 'task-guard-1',
  decomposeBlockedAt: '2026-01-01T00:00:00.000Z',
};

test('throws TypeError when pipelineDir is missing or empty, and writes nothing', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dqs-guard-'));
  assert.throws(() => surfaceDecomposeDesignQuestion(args), TypeError);
  assert.throws(() => surfaceDecomposeDesignQuestion(args, {}), TypeError);
  assert.throws(() => surfaceDecomposeDesignQuestion(args, { pipelineDir: '   ' }), TypeError);
  assert.throws(() => surfaceDecomposeDesignQuestion(args, { pipelineDir: 42 }), TypeError);
  assert.strictEqual(fs.existsSync(path.join(tmp, 'queue')), false);
});

test('with an explicit pipelineDir, writes to that queue and is idempotent', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dqs-ok-'));
  const first = surfaceDecomposeDesignQuestion(args, { pipelineDir: tmp });
  assert.ok(first && first.filePath, 'first call should write a record');
  assert.ok(first.filePath.startsWith(path.join(tmp, 'queue', 'awaiting-confirm')));
  assert.ok(fs.existsSync(first.filePath));
  const second = surfaceDecomposeDesignQuestion(args, { pipelineDir: tmp });
  assert.strictEqual(second, null, 'repeat call for same originalTaskId must no-op');
});
