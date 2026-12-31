require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// Tests for the explicit pipelineDir requirement of surfaceDecomposeDesignQuestion.
// Uses node:test. Every write goes to a temp directory, never the live queue.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { surfaceDecomposeDesignQuestion } = require('./decompose-question-surface.js');

const args = {
  title: 'Pipeline dir question',
  promptContext: { source: 'test' },
  originalTaskId: 'task-pipeline-dir-1',
  decomposeBlockedAt: '2026-01-01T00:00:00.000Z',
};

// Spy on the write APIs the module uses, so a test can prove nothing was written.
function withWriteSpy(fn) {
  const origWrite = fs.writeFileSync;
  const origMkdir = fs.mkdirSync;
  let writes = 0;
  fs.writeFileSync = (...a) => { writes++; return origWrite(...a); };
  fs.mkdirSync = (...a) => { writes++; return origMkdir(...a); };
  try {
    fn();
  } finally {
    fs.writeFileSync = origWrite;
    fs.mkdirSync = origMkdir;
  }
  return writes;
}

test('no pipelineDir: throws and writes no file', () => {
  const writes = withWriteSpy(() => {
    assert.throws(() => surfaceDecomposeDesignQuestion(args), TypeError);
  });
  assert.strictEqual(writes, 0, 'no write call may happen when pipelineDir is missing');
});

test('empty or blank pipelineDir: throws before any write', () => {
  const writes = withWriteSpy(() => {
    assert.throws(() => surfaceDecomposeDesignQuestion(args, { pipelineDir: '' }), TypeError);
    assert.throws(() => surfaceDecomposeDesignQuestion(args, { pipelineDir: '   ' }), TypeError);
  });
  assert.strictEqual(writes, 0, 'no write call may happen when pipelineDir is blank');
});

test('explicit temp pipelineDir: write lands inside that directory', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dqs-pipelinedir-'));
  const result = surfaceDecomposeDesignQuestion(args, { pipelineDir: tmp });
  assert.ok(result && result.filePath, 'call should write a record');
  assert.ok(
    result.filePath.startsWith(path.join(tmp, 'queue', 'awaiting-confirm') + path.sep),
    'record must be written inside the given pipelineDir'
  );
  assert.ok(fs.existsSync(result.filePath));
});
