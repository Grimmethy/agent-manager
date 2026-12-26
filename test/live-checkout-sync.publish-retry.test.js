'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { publishFromSweep } = require('../src/live-checkout-sync');

const SHA = 'a'.repeat(40);
const STATE_FILE = 'live-checkout-sync-state.json';
const AUDIT_FILE = 'live-checkout-sync.audit.jsonl';

// Stub git: fetch succeeds unless fetchFails; rev-parse origin/master returns SHA.
function gitStub({ fetchFails = false } = {}) {
  return (repoDir, args) => {
    if (args[0] === 'fetch') return fetchFails ? { code: 1, out: '', err: 'fetch boom' } : { code: 0, out: '' };
    if (args[0] === 'rev-parse') return { code: 0, out: `${SHA}\n` };
    return { code: 0, out: '' };
  };
}

async function withSandbox(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-retry-'));
  fs.mkdirSync(path.join(dir, 'repo'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function baseOpts(dir, over = {}) {
  const repoDir = path.join(dir, 'repo');
  return {
    repoDir,
    pipelineDir: dir,
    codeRoot: repoDir,
    env: {
      AGENT_MANAGER_LIVE_CHECKOUT_SYNC: 'on',
      AGENT_MANAGER_CODE_PUBLISH_DIR: path.join(dir, 'code-publish'),
      AGENT_MANAGER_CODE_PUBLISH_HOLD: path.join(dir, 'no-hold-file'),
    },
    git: gitStub(),
    notify: async () => ({ sent: true }),
    now: Date.now(),
    ...over,
  };
}

function readState(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, STATE_FILE), 'utf8'));
}

function readAudit(dir) {
  return fs.readFileSync(path.join(dir, AUDIT_FILE), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

async function run(dir, over) {
  const opts = baseOpts(dir, over);
  return publishFromSweep(opts.repoDir, opts.pipelineDir, opts);
}

test('a throwing publish sets the pending marker and writes publish-error with sha and attempt', async () => {
  await withSandbox(async (dir) => {
    await run(dir, { publishCode: () => { throw new Error('git timed out'); } });
    const state = readState(dir);
    assert.deepStrictEqual(state.publishPending, { attempt: 1 });
    assert.strictEqual(state.publishStuckSha, SHA);
    const line = readAudit(dir).find((e) => e.action === 'publish-error');
    assert.ok(line, 'a publish-error line is written');
    assert.strictEqual(line.sha, SHA);
    assert.strictEqual(line.attempt, 1);
  });
});

test('a fetch failure sets a pending marker from the local origin/master and writes publish-error', async () => {
  await withSandbox(async (dir) => {
    await run(dir, {
      git: gitStub({ fetchFails: true }),
      publishCode: () => { throw new Error('publishCode must not run after a fetch failure'); },
    });
    const state = readState(dir);
    assert.strictEqual(state.publishStuckSha, SHA);
    assert.deepStrictEqual(state.publishPending, { attempt: 1 });
    const line = readAudit(dir).find((e) => e.action === 'publish-error');
    assert.ok(line, 'a publish-error line is written');
    assert.strictEqual(line.sha, SHA);
    assert.strictEqual(line.error, 'fetch boom');
    const fetchLine = readAudit(dir).find((e) => e.action === 'fetch-error');
    assert.ok(fetchLine, 'a fetch-error line is written');
    assert.strictEqual(fetchLine.error, 'fetch boom');
  });
});

test('a fetch failure with no git error text is audited with the default message', async () => {
  await withSandbox(async (dir) => {
    const noErrorText = (repoDir, args) => {
      if (args[0] === 'fetch') return { code: 1, out: '' };
      if (args[0] === 'rev-parse') return { code: 0, out: `${SHA}\n` };
      return { code: 0, out: '' };
    };
    await run(dir, {
      git: noErrorText,
      publishCode: () => { throw new Error('publishCode must not run after a fetch failure'); },
    });
    const fetchLine = readAudit(dir).find((e) => e.action === 'fetch-error');
    assert.ok(fetchLine, 'a fetch-error line is written');
    assert.strictEqual(fetchLine.error, 'git fetch origin failed');
    const line = readAudit(dir).find((e) => e.action === 'publish-error');
    assert.ok(line, 'a publish-error line is written');
    assert.strictEqual(line.error, 'git fetch origin failed');
  });
});

test('the next sweep retries a pending publish even when origin/master has not moved, then clears the marker', async () => {
  await withSandbox(async (dir) => {
    await run(dir, { publishCode: () => { throw new Error('boom'); } });
    let calls = 0;
    await run(dir, {
      publishCode: () => { calls++; return { reason: 'published', sha: SHA }; },
    });
    assert.strictEqual(calls, 1, 'publishCode runs again on the next sweep');
    const state = readState(dir);
    assert.ok(!state.publishPending, 'marker cleared after a publish at origin/master');
    assert.strictEqual(state.publishStuckSha, '');
    const published = readAudit(dir).find((e) => e.action === 'published');
    assert.ok(published, 'a published line is written');
    assert.strictEqual(published.sha, SHA);
  });
});

test('the HOLD branch returns without publishing or clearing the pending marker', async () => {
  await withSandbox(async (dir) => {
    await run(dir, { publishCode: () => { throw new Error('boom'); } });
    const holdFile = path.join(dir, 'HOLD-PUBLISH');
    fs.writeFileSync(holdFile, '');
    let calls = 0;
    const result = await run(dir, {
      env: { ...baseOpts(dir).env, AGENT_MANAGER_CODE_PUBLISH_HOLD: holdFile },
      publishCode: () => { calls++; return { reason: 'published', sha: SHA }; },
    });
    assert.strictEqual(calls, 0, 'publishCode does not run while held');
    assert.strictEqual(result.action, 'publish-held');
    const state = readState(dir);
    assert.deepStrictEqual(state.publishPending, { attempt: 1 });
    assert.strictEqual(state.publishStuckSha, SHA);
  });
});
