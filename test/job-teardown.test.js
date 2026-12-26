'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runJob, makeJobTempDir } = require('../src/job-teardown.js');

// Capture process.stderr writes so release-failure reports can be asserted on.
function captureStderr() {
  const original = process.stderr.write;
  const chunks = [];
  process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
  return {
    text: () => chunks.join(''),
    restore() { process.stderr.write = original; },
  };
}

test('success: body result is returned and release runs exactly once', async () => {
  let released = 0;
  const result = await runJob('ok', async (ctx) => {
    ctx.onRelease(() => { released++; });
    return 42;
  });
  assert.equal(result, 42);
  assert.equal(released, 1);
});

test('thrown error: body error propagates and release still runs', async () => {
  let released = 0;
  await assert.rejects(
    runJob('throws', async (ctx) => {
      ctx.onRelease(() => { released++; });
      throw new Error('body failed');
    }),
    { message: 'body failed' },
  );
  assert.equal(released, 1);
});

test('abort signal fired during the body: body observes it and release still runs', async () => {
  const ac = new AbortController();
  let released = 0;
  await assert.rejects(
    runJob('abort-mid', async (ctx) => {
      ctx.onRelease(() => { released++; });
      ac.abort();
      if (ac.signal.aborted) {
        throw Object.assign(new Error('job aborted'), { name: 'AbortError' });
      }
      return 'unreachable';
    }),
    { name: 'AbortError', message: 'job aborted' },
  );
  assert.equal(ac.signal.aborted, true);
  assert.equal(released, 1);
});

test('pre-abort: signal already aborted, body skips its work, release still runs', async () => {
  const ac = new AbortController();
  ac.abort();
  let workDone = false;
  let released = 0;
  await assert.rejects(
    runJob('pre-abort', async (ctx) => {
      ctx.onRelease(() => { released++; });
      if (ac.signal.aborted) throw new Error('aborted before start');
      workDone = true;
    }),
    { message: 'aborted before start' },
  );
  assert.equal(workDone, false);
  assert.equal(released, 1);
});

test('failing release does not mask the original body error', async () => {
  const cap = captureStderr();
  try {
    await assert.rejects(
      runJob('mask', async (ctx) => {
        ctx.onRelease(() => { throw new Error('release boom'); });
        throw new Error('body boom');
      }),
      { message: 'body boom' },
    );
    assert.match(cap.text(), /release failed/);
    assert.match(cap.text(), /release boom/);
  } finally {
    cap.restore();
  }
});

test('partial acquire: when the second acquire fails, the first resource is released', async () => {
  let releasedA = 0;
  let releasedB = 0;
  await assert.rejects(
    runJob('partial', async (ctx) => {
      // acquire #1 succeeds and registers its release
      ctx.onRelease(() => { releasedA++; });
      // acquire #2 fails before it can register a release
      await Promise.resolve();
      throw new Error('acquire B failed');
    }),
    { message: 'acquire B failed' },
  );
  assert.equal(releasedA, 1);
  assert.equal(releasedB, 0);
});

test('temp dir is removed by teardown after a successful job', async () => {
  let dirPath;
  await runJob('tmp-ok', async (ctx) => {
    const tmp = makeJobTempDir('jt-test-');
    dirPath = tmp.path;
    ctx.onRelease(() => tmp.cleanup());
    fs.writeFileSync(path.join(tmp.path, 'f.txt'), 'x');
    assert.equal(fs.existsSync(dirPath), true);
  });
  assert.equal(fs.existsSync(dirPath), false);
});

test('temp dir is removed by teardown when the job throws', async () => {
  let dirPath;
  await assert.rejects(
    runJob('tmp-err', async (ctx) => {
      const tmp = makeJobTempDir('jt-test-');
      dirPath = tmp.path;
      ctx.onRelease(() => tmp.cleanup());
      fs.writeFileSync(path.join(tmp.path, 'f.txt'), 'x');
      throw new Error('tmp job failed');
    }),
    { message: 'tmp job failed' },
  );
  assert.equal(fs.existsSync(dirPath), false);
});
