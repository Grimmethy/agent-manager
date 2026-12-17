require('./test-tmp-cleanup');   // removes temp folders this file makes (src/test-tmp-cleanup.js)
// repo-examination-install.js with every external call stubbed. No network, no real install.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const { installInScratch, MAX_BYTES } = require('./repo-examination-install.js');

const ROOT = path.resolve('/scratch-root/repo-exam');
const MB = 1024 * 1024;

function stubs({ size = 499 * MB, bytes, hits = [], installErr, grepErr, installDir = '/scratch-root/repo-exam/x/pkg' } = {}) {
  const calls = { install: 0, grep: 0 };
  return {
    calls,
    probeSize: () => size,
    runInstall: (args) => {
      calls.install++;
      calls.args = args;
      if (installErr) throw installErr;
      return { installDir, bytes: bytes === undefined ? size : bytes };
    },
    grepPackage: () => {
      calls.grep++;
      if (grepErr) throw grepErr;
      return hits;
    },
  };
}

function base(repo, extra) {
  return { repo, version: '1.2.3', root: ROOT, env: {}, ...extra };
}

test('redirects TMPDIR, PIP_CACHE_DIR, XDG_STATE_HOME and HOME inside <root>/<repo>', () => {
  const s = stubs();
  const r = installInScratch(base('widget', { probeSize: s.probeSize, runInstall: s.runInstall, grepPackage: s.grepPackage }));
  const prefix = path.join(ROOT, 'widget') + path.sep;
  for (const k of ['TMPDIR', 'PIP_CACHE_DIR', 'XDG_STATE_HOME', 'HOME']) {
    assert.ok(r.env[k].startsWith(prefix), `${k}=${r.env[k]} is not under ${prefix}`);
    assert.ok(s.calls.args.env[k].startsWith(prefix), `installer ${k} is not under ${prefix}`);
  }
});

test('a known 499 MB release installs and reports installed', () => {
  const s = stubs({ size: 499 * MB });
  const r = installInScratch(base('widget', { probeSize: s.probeSize, runInstall: s.runInstall, grepPackage: s.grepPackage }));
  assert.equal(r.status, 'installed');
  assert.equal(r.bytes, 499 * MB);
  assert.equal(s.calls.install, 1);
});

test('a known 511 MB release returns needs-owner with bytes set and never calls the installer', () => {
  const s = stubs({ size: 511 * MB });
  const r = installInScratch(base('widget', { probeSize: s.probeSize, runInstall: s.runInstall, grepPackage: s.grepPackage }));
  assert.equal(r.status, 'needs-owner');
  assert.equal(r.bytes, 511 * MB);
  assert.equal(r.reason, 'download-over-500MB');
  assert.equal(s.calls.install, 0);
});

test('an unknown size streams with maxBytes; an OVER_LIMIT abort returns needs-owner', () => {
  const over = Object.assign(new Error('too big'), { code: 'OVER_LIMIT' });
  const s = stubs({ size: null, installErr: over });
  const r = installInScratch(base('widget', { probeSize: s.probeSize, runInstall: s.runInstall, grepPackage: s.grepPackage }));
  assert.equal(r.status, 'needs-owner');
  assert.equal(s.calls.args.maxBytes, MAX_BYTES);
});

test('an unknown size below the limit installs', () => {
  const s = stubs({ size: null, bytes: 10 * MB });
  const r = installInScratch(base('widget', { probeSize: s.probeSize, runInstall: s.runInstall, grepPackage: s.grepPackage }));
  assert.equal(r.status, 'installed');
  assert.equal(r.bytes, 10 * MB);
});

test('telemetry hits are reported and do not change the status', () => {
  const hits = ['pkg/core.py:12: import sentry_sdk'];
  const s = stubs({ hits });
  const r = installInScratch(base('widget', { probeSize: s.probeSize, runInstall: s.runInstall, grepPackage: s.grepPackage }));
  assert.equal(r.status, 'installed');
  assert.deepEqual(r.telemetryHits, hits);
});

test('a telemetry grep failure reports error text and still returns installed', () => {
  const s = stubs({ grepErr: new Error('unreadable') });
  const r = installInScratch(base('widget', { probeSize: s.probeSize, runInstall: s.runInstall, grepPackage: s.grepPackage }));
  assert.equal(r.status, 'installed');
  assert.equal(r.telemetryHits, null);
  assert.match(r.error, /unreadable/);
});

test('an installer that throws returns status error', () => {
  const s = stubs({ installErr: new Error('pip exploded') });
  const r = installInScratch(base('widget', { probeSize: s.probeSize, runInstall: s.runInstall, grepPackage: s.grepPackage }));
  assert.equal(r.status, 'error');
  assert.match(r.error, /pip exploded/);
});

test('rejects a repo name with path separators', () => {
  const s = stubs();
  assert.throws(() => installInScratch(base('../escape', { probeSize: s.probeSize, runInstall: s.runInstall, grepPackage: s.grepPackage })), /Invalid repo/);
});
