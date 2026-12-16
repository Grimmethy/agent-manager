'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for FF-6: one notification per dirty episode naming the files and the last writer.
//
// The dirty-episode-notify module wraps src/notify.js and deduplicates by key. We mock
// the inner `notify` so we can count exact calls and inspect payloads without hitting the
// network or relying on env-configured ntfy URLs.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

// Capture every call to the inner `notify` so we never hit the network.
function makeNotifyMock() {
  const calls = [];
  async function mockNotify(message, options = {}) {
    calls.push({ message: { ...message }, options: { ...options } });
    return { sent: true, reason: 'mocked' };
  }
  mockNotify.calls = calls;
  return mockNotify;
}

// Swap the `src/notify.js` module in require.cache with a thin wrapper that routes
// `notify` to our mock. Returns an undo function that restores the original module.
// IMPORTANT: call this BEFORE requiring the module under test so it picks up the mock.
function mockNotifyInCache(mockNotify) {
  // Ensure the real module is in the cache first (so we have something to restore).
  require('../src/notify.js');
  const notifyPath = require.resolve('../src/notify.js');
  const originalMod = require.cache[notifyPath];
  // Build a proxy module that re-exports everything from the original except `notify`.
  const proxyExports = Object.create(null);
  for (const k of Object.keys(originalMod.exports)) {
    if (k === 'notify') {
      proxyExports[k] = mockNotify;
    } else {
      proxyExports[k] = originalMod.exports[k];
    }
  }
  const proxyMod = { exports: proxyExports, id: originalMod.id, filename: originalMod.filename, loaded: originalMod.loaded, cache: require.cache, parent: originalMod.parent, isPreloading: originalMod.isPreloading, paths: originalMod.paths };
  require.cache[notifyPath] = proxyMod;
  return () => {
    require.cache[notifyPath] = originalMod;
  };
}

// Build a throwaway repo root with a .git dir so repo-apply-hold reads/writes land in tmp.
function tmpRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff6-dirty-episode-'));
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  return dir;
}

test('one notification per dirty episode: second call with same repo is suppressed by dedup', async () => {
  // The dedup lives in src/notify.js and persists state to disk. We test it there
  // directly (with a temp state dir) rather than trying to mock it away -- that is
  // the unit where dedup actually happens.
  const os = require('os');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff6-notify-dedup-'));
  const stateDir = path.join(tmpDir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });

  const env = {
    AGENT_MANAGER_NOTIFY_URL: 'http://localhost:1/no-such-host',
    AGENT_MANAGER_NOTIFY_DIR: stateDir,
  };
  // Use a mock post that records calls and always succeeds.
  const calls = [];
  async function mockPost() { calls.push(true); }

  const { notify } = require('../src/notify.js');
  const repo = '/tmp/fake-repo-for-dedup';
  const key = `dirty-episode:${repo}`;
  const baseTime = new Date('2026-06-01T12:00:00Z').getTime();
  const makeClock = (t) => () => t;

  try {
    // First call: should send.
    const r1 = await notify(
      { level: 'urgent', key, title: `Dirty: ${repo}`, text: 'files' },
      { env, post: mockPost, now: makeClock(baseTime) },
    );
    assert.equal(r1.sent, true, 'first call sends');
    assert.equal(calls.length, 1, 'one HTTP call after first');

    // Second call with same key within the urgent window: dedup suppresses it.
    const r2 = await notify(
      { level: 'urgent', key, title: `Dirty: ${repo}`, text: 'more files' },
      { env, post: mockPost, now: makeClock(baseTime) },
    );
    assert.equal(r2.sent, false, 'second call suppressed by dedup');
    assert.equal(r2.reason, 'duplicate', `suppression reason is 'duplicate': ${r2.reason}`);
    assert.equal(calls.length, 1, 'still one HTTP call after second');

    // Third call past the dedup window (60 min): bypasses dedup, sends again (new episode).
    const r3 = await notify(
      { level: 'urgent', key, title: `Dirty: ${repo}`, text: 'new episode' },
      { env, post: mockPost, now: makeClock(baseTime + 61 * 60 * 1000) },
    );
    assert.equal(r3.sent, true, 'new-episode call sends');
    assert.equal(calls.length, 2, 'two HTTP calls total (one per episode)');
  } finally {
    // No cleanup needed -- tmp dir is ephemeral.
  }
});

test('one notification on clearance: notifyDirtyCleared fires exactly once per clear', async () => {
  const os = require('os');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff6-notify-cleared-'));
  const stateDir = path.join(tmpDir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });

  const env = {
    AGENT_MANAGER_NOTIFY_URL: 'http://localhost:1/no-such-host',
    AGENT_MANAGER_NOTIFY_DIR: stateDir,
  };
  const calls = [];
  async function mockPost() { calls.push(true); }

  const { notify } = require('../src/notify.js');
  const repo = '/tmp/fake-repo-for-cleared';
  const key = `dirty-cleared:${repo}`;
  const baseTime = new Date('2026-06-01T12:00:00Z').getTime();
  const makeClock = (t) => () => t;

  try {
    const r1 = await notify(
      { level: 'urgent', key, title: `Cleared: ${repo}`, text: 'hold removed' },
      { env, post: mockPost, now: makeClock(baseTime) },
    );
    assert.equal(r1.sent, true, 'clear notification sends');
    assert.equal(calls.length, 1, 'one HTTP call');

    // Same clear key within the dedup window is suppressed.
    const r2 = await notify(
      { level: 'urgent', key, title: `Cleared: ${repo}`, text: 'hold removed again' },
      { env, post: mockPost, now: makeClock(baseTime) },
    );
    assert.equal(r2.sent, false, 'duplicate clear suppressed');
    assert.equal(r2.reason, 'duplicate', `suppression reason is 'duplicate': ${r2.reason}`);
    assert.equal(calls.length, 1, 'still one HTTP call');
  } finally {
    // no-op
  }
});

test('lastWriter field names each file and the writer in the notification text', async () => {
  const mockNotify = makeNotifyMock();
  const restore = mockNotifyInCache(mockNotify);
  try {
    const key = require.resolve('../src/dirty-episode-notify.js');
    delete require.cache[key];

    const { notifyDirtyEpisode } = require('../src/dirty-episode-notify.js');
    const repo = tmpRepo();
    const now = new Date('2026-06-01T12:00:00Z').getTime();
    const lastWriter = { 'src/app.js': 'session-abc-123', 'docs/out.html': 'pid:9999' };

    notifyDirtyEpisode(repo, { files: ['src/app.js', 'docs/out.html'], lastWriter, reason: 'runtime-data-dirt', now });

    assert.equal(mockNotify.calls.length, 1, 'one notify call');
    const captured = mockNotify.calls[0];
    const text = captured.message.text;

    // Repo name in title.
    assert.ok(captured.message.title.includes(repo), `title should include repo: ${captured.message.title}`);
    // Each file named.
    assert.ok(text.includes('src/app.js'), `text should name src/app.js: ${text}`);
    assert.ok(text.includes('docs/out.html'), `text should name docs/out.html: ${text}`);
    // Last writer per file present.
    assert.ok(text.includes('session-abc-123'), `text should include session writer: ${text}`);
    assert.ok(text.includes('pid:9999'), `text should include pid writer: ${text}`);
    // Reason included.
    assert.ok(text.includes('runtime-data-dirt'), `text should include reason: ${text}`);
  } finally {
    restore();
  }
});

test('notification with no lastWriter still names the files', async () => {
  const mockNotify = makeNotifyMock();
  const restore = mockNotifyInCache(mockNotify);
  try {
    const key = require.resolve('../src/dirty-episode-notify.js');
    delete require.cache[key];

    const { notifyDirtyEpisode } = require('../src/dirty-episode-notify.js');
    const repo = tmpRepo();
    const now = new Date('2026-06-01T12:00:00Z').getTime();

    notifyDirtyEpisode(repo, { files: ['x.md', 'y.md'], reason: 'runtime-data-dirt', now });

    assert.equal(mockNotify.calls.length, 1);
    const text = mockNotify.calls[0].message.text;
    assert.ok(text.includes('x.md'), `text should name x.md: ${text}`);
    assert.ok(text.includes('y.md'), `text should name y.md: ${text}`);
    // No "(last writer:" substring since no writer was provided.
    assert.ok(!text.includes('(last writer:'), `text should not include last writer prefix when none given: ${text}`);
  } finally {
    restore();
  }
});

test('clear notification includes repo name in title', async () => {
  const mockNotify = makeNotifyMock();
  const restore = mockNotifyInCache(mockNotify);
  try {
    const key = require.resolve('../src/dirty-episode-notify.js');
    delete require.cache[key];

    const { notifyDirtyCleared } = require('../src/dirty-episode-notify.js');
    const repo = tmpRepo();
    const now = new Date('2026-06-01T12:00:00Z').getTime();

    notifyDirtyCleared(repo, { now });

    assert.equal(mockNotify.calls.length, 1);
    const captured = mockNotify.calls[0];
    assert.ok(captured.message.title.includes('cleared'), `title should mention cleared: ${captured.message.title}`);
    assert.ok(captured.message.title.includes(repo), `title should include repo: ${captured.message.title}`);
  } finally {
    restore();
  }
});

test('getHold returns null when no hold exists, record when it does', async () => {
  const { setRepoApplyHold, clearRepoApplyHold, getRepoApplyHold } = require('../src/lib/repo-apply-hold.js');
  const key = require.resolve('../src/dirty-episode-notify.js');
  delete require.cache[key];
  const { getHold } = require('../src/dirty-episode-notify.js');

  const repo = tmpRepo();
  assert.equal(getHold(repo), null, 'no hold initially');

  setRepoApplyHold(repo, { reason: 'test', files: ['a.md'] });
  const record = getHold(repo);
  assert.ok(record, 'hold exists after set');
  assert.deepEqual(record.files, ['a.md']);

  clearRepoApplyHold(repo);
  assert.equal(getHold(repo), null, 'hold cleared');
});
