'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildBundle, publishCode, readPublished } = require('./node-code-publish');

const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const OTHER = 'ffffffffffffffffffffffffffffffffffffffff';

function cmdOf(args) {
  return args[0] === 'bundle' ? `bundle ${args[1]}` : args[0];
}

function setup(t, { failVerify = false, lsSha = SHA } = {}) {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ncp-test-out-'));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  const calls = [];
  const state = { scratch: null };
  t.after(() => { if (state.scratch) fs.rmSync(state.scratch, { recursive: true, force: true }); });
  const run = (args, cwd) => {
    calls.push({ args, cwd });
    const cmd = cmdOf(args);
    if (cmd === 'rev-parse') return SHA + '\n';
    if (cmd === 'init') { state.scratch = args[args.length - 1]; return ''; }
    if (cmd === 'bundle create') { fs.writeFileSync(args[2], 'data'); return ''; }
    if (cmd === 'bundle verify') { if (failVerify) throw new Error('verify failed'); return ''; }
    if (cmd === 'ls-remote') return `${lsSha}\t${args[2]}\n`;
    return '';
  };
  return { outDir, calls, state, run, repoDir: '/some/live/copy' };
}

test('happy path builds and publishes the bundle', (t) => {
  const s = setup(t);
  const res = buildBundle({ repoDir: s.repoDir, outDir: s.outDir, run: s.run });
  assert.deepEqual(res, { sha: SHA, bundle: `agent-manager-${SHA.slice(0, 8)}.bundle`, branch: 'master' });
  assert.deepEqual(fs.readdirSync(s.outDir), [res.bundle]);
  assert.equal(fs.existsSync(s.state.scratch), false);
  assert.deepEqual(s.calls.map((c) => cmdOf(c.args)),
    ['rev-parse', 'init', 'fetch', 'rev-parse', 'bundle create', 'bundle verify', 'ls-remote']);
  const fetch = s.calls.find((c) => c.args[0] === 'fetch');
  assert.ok(fetch.args.includes('+refs/remotes/origin/master:refs/heads/master'));
  assert.ok(fetch.args.includes(s.repoDir));
  assert.equal(fetch.cwd, s.state.scratch);
  const onLive = s.calls.filter((c) => c.cwd === s.repoDir);
  assert.equal(onLive.length, 1);
  assert.deepEqual(onLive[0].args, ['rev-parse', '--verify', 'refs/remotes/origin/master']);
});

test('custom repo and branch are used in names and refspec', (t) => {
  const s = setup(t);
  const res = buildBundle({ repoDir: s.repoDir, outDir: s.outDir, run: s.run, repo: 'x', branch: 'main' });
  assert.equal(res.bundle, `x-${SHA.slice(0, 8)}.bundle`);
  assert.equal(res.branch, 'main');
  assert.ok(s.calls.find((c) => c.args[0] === 'fetch').args.includes('+refs/remotes/origin/main:refs/heads/main'));
});

test('failed verify throws and leaves no bundle', (t) => {
  const s = setup(t, { failVerify: true });
  assert.throws(() => buildBundle({ repoDir: s.repoDir, outDir: s.outDir, run: s.run }), /verify failed/);
  assert.deepEqual(fs.readdirSync(s.outDir), []);
});

test('a scratch ref that does not match after fetch names the sha it has', (t) => {
  const s = setup(t);
  const run = (args, cwd) => {
    if (cmdOf(args) === 'rev-parse' && args[2] === 'refs/heads/master') return OTHER + '\n';
    return s.run(args, cwd);
  };
  assert.throws(() => buildBundle({ repoDir: s.repoDir, outDir: s.outDir, run }),
    new RegExp(`scratch refs/heads/master is ${OTHER} after fetch but expected ${SHA}`));
  assert.deepEqual(fs.readdirSync(s.outDir), []);
});

test('ls-remote mismatch refuses and leaves no bundle', (t) => {
  const s = setup(t, { lsSha: OTHER });
  assert.throws(() => buildBundle({ repoDir: s.repoDir, outDir: s.outDir, run: s.run }), /refusing/);
  assert.deepEqual(fs.readdirSync(s.outDir), []);
});

test('scratch ref not at the expected sha after fetch names the actual sha', (t) => {
  const s = setup(t);
  const run = (args, cwd) => {
    if (args[0] === 'rev-parse' && args[2] === 'refs/heads/master') return OTHER + '\n';
    return s.run(args, cwd);
  };
  assert.throws(
    () => buildBundle({ repoDir: s.repoDir, outDir: s.outDir, run }),
    (err) => /scratch refs\/heads\/master is ffffffff\S* after fetch but expected a1b2c3d4/.test(err.message),
  );
  assert.deepEqual(fs.readdirSync(s.outDir), []);
});

test('scratch ref missing after fetch says missing', (t) => {
  const s = setup(t);
  const run = (args, cwd) => {
    if (args[0] === 'rev-parse' && args[2] === 'refs/heads/master') return '';
    return s.run(args, cwd);
  };
  assert.throws(
    () => buildBundle({ repoDir: s.repoDir, outDir: s.outDir, run }),
    /scratch refs\/heads\/master is missing after fetch/,
  );
  assert.deepEqual(fs.readdirSync(s.outDir), []);
});

test('empty or non-string repoDir is refused and writes nothing', (t) => {
  const s = setup(t);
  for (const bad of ['', 42]) {
    assert.throws(
      () => buildBundle({ repoDir: bad, outDir: s.outDir, run: s.run }),
      /repoDir is required/,
    );
  }
  assert.deepEqual(fs.readdirSync(s.outDir), []);
  assert.deepEqual(s.calls, []);
});

test('scratch dir is removed on failure', (t) => {
  const s = setup(t, { failVerify: true });
  assert.throws(() => buildBundle({ repoDir: s.repoDir, outDir: s.outDir, run: s.run }));
  assert.ok(s.state.scratch);
  assert.equal(fs.existsSync(s.state.scratch), false);
});

function shaRun(s, sha) {
  return (args, cwd) => {
    if (cmdOf(args) === 'rev-parse') return sha + '\n';
    if (cmdOf(args) === 'ls-remote') return `${sha}\t${args[2]}\n`;
    return s.run(args, cwd);
  };
}

test('publishCode builds the bundle before writing latest.json', (t) => {
  const s = setup(t);
  let latestExistedAtBuild = null;
  const run = (args, cwd) => {
    if (cmdOf(args) === 'bundle verify') latestExistedAtBuild = fs.existsSync(path.join(s.outDir, 'latest.json'));
    return s.run(args, cwd);
  };
  const res = publishCode({ repoDir: s.repoDir, outDir: s.outDir, run });
  assert.equal(res.reason, 'published');
  assert.equal(latestExistedAtBuild, false);
  const list = JSON.parse(fs.readFileSync(path.join(s.outDir, 'latest.json'), 'utf8'));
  assert.deepEqual(list, [{ repo: 'agent-manager', sha: SHA, bundle: `agent-manager-${SHA.slice(0, 8)}.bundle`, branch: 'master' }]);
});

test('same sha with bundle present writes nothing', (t) => {
  const s = setup(t);
  publishCode({ repoDir: s.repoDir, outDir: s.outDir, run: s.run });
  const latest = path.join(s.outDir, 'latest.json');
  const bytes = fs.readFileSync(latest);
  const before = s.calls.length;
  const res = publishCode({ repoDir: s.repoDir, outDir: s.outDir, run: s.run });
  assert.equal(res.reason, 'current');
  assert.deepEqual(s.calls.slice(before).map((c) => cmdOf(c.args)), ['rev-parse']);
  assert.deepEqual(fs.readFileSync(latest), bytes);
});

test('same sha with bundle missing rebuilds', (t) => {
  const s = setup(t);
  const first = publishCode({ repoDir: s.repoDir, outDir: s.outDir, run: s.run });
  fs.rmSync(path.join(s.outDir, first.bundle));
  const res = publishCode({ repoDir: s.repoDir, outDir: s.outDir, run: s.run });
  assert.equal(res.reason, 'published');
  assert.ok(fs.existsSync(path.join(s.outDir, first.bundle)));
});

test('two repos keep both entries', (t) => {
  const s = setup(t);
  publishCode({ repoDir: s.repoDir, outDir: s.outDir, run: s.run });
  publishCode({ repoDir: s.repoDir, outDir: s.outDir, run: s.run, repo: 'x', branch: 'main' });
  const list = JSON.parse(fs.readFileSync(path.join(s.outDir, 'latest.json'), 'utf8'));
  assert.deepEqual(list.map((e) => e.repo).sort(), ['agent-manager', 'x']);
  assert.equal(readPublished(s.outDir, 'agent-manager').sha, SHA);
  assert.equal(readPublished(s.outDir, 'x').branch, 'main');
});

test('pruning keeps the 3 newest bundles for this repo only', (t) => {
  const s = setup(t);
  const sha = (i) => String(i).repeat(40);
  publishCode({ repoDir: s.repoDir, outDir: s.outDir, run: shaRun(s, sha(9)), repo: 'x', branch: 'main' });
  for (let i = 1; i <= 4; i++) {
    const res = publishCode({ repoDir: s.repoDir, outDir: s.outDir, run: shaRun(s, sha(i)) });
    const when = 1000000 + i * 1000;
    fs.utimesSync(path.join(s.outDir, res.bundle), when, when);
  }
  const bundles = fs.readdirSync(s.outDir).filter((n) => n.startsWith('agent-manager-')).sort();
  assert.equal(bundles.length, 3);
  assert.ok(bundles.includes(`agent-manager-${'4'.repeat(8)}.bundle`));
  assert.ok(!bundles.includes(`agent-manager-${'1'.repeat(8)}.bundle`));
  assert.ok(fs.existsSync(path.join(s.outDir, `x-${'9'.repeat(8)}.bundle`)));
});

test('a failed build leaves the old latest.json byte-identical', (t) => {
  const s = setup(t);
  publishCode({ repoDir: s.repoDir, outDir: s.outDir, run: s.run });
  const latest = path.join(s.outDir, 'latest.json');
  const bytes = fs.readFileSync(latest);
  const failing = (args, cwd) => {
    if (cmdOf(args) === 'rev-parse') return OTHER + '\n';
    if (cmdOf(args) === 'bundle verify') throw new Error('verify failed');
    return s.run(args, cwd);
  };
  assert.throws(() => publishCode({ repoDir: s.repoDir, outDir: s.outDir, run: failing }), /verify failed/);
  assert.deepEqual(fs.readFileSync(latest), bytes);
});

test('publishCode passes its timeout to every git call it makes', (t) => {
  const s = setup(t);
  const timeouts = [];
  const exec = (file, args, o) => {
    timeouts.push(o.timeout);
    if (args[0] === 'bundle' && args[1] === 'create') fs.writeFileSync(args[2], 'data');
    if (args[0] === 'rev-parse') return SHA + '\n';
    if (args[0] === 'ls-remote') return `${SHA}\t${args[2]}\n`;
    return '';
  };
  publishCode({ repoDir: s.repoDir, outDir: s.outDir, timeoutMs: 12345, exec });
  assert.ok(timeouts.length >= 6);
  assert.deepEqual([...new Set(timeouts)], [12345]);
});

// Real-git tests for the kept scratch repo. They use temp folders only.
const { execFileSync } = require('node:child_process');

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function realRun(args, cwd) {
  return execFileSync('git', args, { cwd: cwd || undefined, encoding: 'utf8', timeout: 25000, stdio: ['ignore', 'pipe', 'pipe'] });
}

function tempDir(t, prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

// Makes one commit in dir and points refs/remotes/origin/master at it, as the live copy does.
function commit(dir, msg) {
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', msg);
  const sha = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'update-ref', 'refs/remotes/origin/master', sha);
  return sha;
}

function scratchEntries(outDir) {
  return fs.readdirSync(outDir).filter((n) => n.startsWith('.scratch-'));
}

function headsOf(bundlePath, cwd) {
  return git(cwd, 'bundle', 'list-heads', bundlePath);
}

test('kept scratch repo: a second publish after one commit reuses the folder and bundles the new sha', (t) => {
  const src = tempDir(t, 'ncp-test-src-');
  git(src, 'init', '-q');
  const outDir = tempDir(t, 'ncp-test-kept-');
  const sha1 = commit(src, 'one');
  const r1 = buildBundle({ repoDir: src, outDir, run: realRun });
  assert.equal(r1.sha, sha1);
  const scratch = path.join(outDir, '.scratch-agent-manager.git');
  fs.writeFileSync(path.join(scratch, 'marker'), 'kept');
  const sha2 = commit(src, 'two');
  const r2 = buildBundle({ repoDir: src, outDir, run: realRun });
  assert.equal(r2.sha, sha2);
  assert.equal(fs.readFileSync(path.join(scratch, 'marker'), 'utf8'), 'kept');
  assert.ok(headsOf(path.join(outDir, r2.bundle), src).startsWith(sha2));
  assert.deepEqual(scratchEntries(outDir), ['.scratch-agent-manager.git']);
});

test('a damaged kept scratch repo is replaced by one new folder and still gives a good bundle', (t) => {
  const src = tempDir(t, 'ncp-test-src-');
  git(src, 'init', '-q');
  const outDir = tempDir(t, 'ncp-test-kept-');
  commit(src, 'one');
  buildBundle({ repoDir: src, outDir, run: realRun });
  const scratch = path.join(outDir, '.scratch-agent-manager.git');
  fs.rmSync(path.join(scratch, 'HEAD'));
  const sha2 = commit(src, 'two');
  const r = buildBundle({ repoDir: src, outDir, run: realRun });
  assert.equal(r.sha, sha2);
  assert.ok(headsOf(path.join(outDir, r.bundle), src).startsWith(sha2));
  assert.ok(fs.existsSync(path.join(scratch, 'HEAD')));
  assert.deepEqual(scratchEntries(outDir), ['.scratch-agent-manager.git']);
});

test('a failing publish with a kept scratch repo leaves no .part file', (t) => {
  const src = tempDir(t, 'ncp-test-src-');
  git(src, 'init', '-q');
  const outDir = tempDir(t, 'ncp-test-kept-');
  commit(src, 'one');
  buildBundle({ repoDir: src, outDir, run: realRun });
  commit(src, 'two');
  const failing = (args, cwd) => {
    if (args[0] === 'bundle' && args[1] === 'verify') throw new Error('verify failed');
    return realRun(args, cwd);
  };
  assert.throws(() => buildBundle({ repoDir: src, outDir, run: failing }), /verify failed/);
  assert.deepEqual(fs.readdirSync(outDir).filter((n) => n.endsWith('.part')), []);
});

test('old bundles are pruned as before and the kept scratch folder stays', (t) => {
  const src = tempDir(t, 'ncp-test-src-');
  git(src, 'init', '-q');
  const outDir = tempDir(t, 'ncp-test-kept-');
  for (let i = 0; i < 4; i++) {
    commit(src, 'c' + i);
    publishCode({ repoDir: src, outDir, run: realRun });
  }
  const bundles = fs.readdirSync(outDir).filter((n) => n.startsWith('agent-manager-') && n.endsWith('.bundle'));
  assert.equal(bundles.length, 3);
  assert.deepEqual(scratchEntries(outDir), ['.scratch-agent-manager.git']);
});

test('readPublished on a missing or unparsable file is null', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ncp-test-read-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(readPublished(dir, 'agent-manager'), null);
  fs.writeFileSync(path.join(dir, 'latest.json'), '{not json');
  assert.equal(readPublished(dir, 'agent-manager'), null);
});

test('readPublished list form returns {repo, sha} for one and for several entries', (t) => {
  const dir = tempDir(t, 'ncp-test-list-');
  fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify([{ repo: 'a', sha: SHA, bundle: 'a.bundle', branch: 'master' }]));
  assert.deepEqual(readPublished(dir), [{ repo: 'a', sha: SHA }]);
  fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify([
    { repo: 'a', sha: SHA, bundle: 'a.bundle' }, { repo: 'b', sha: OTHER, bundle: 'b.bundle' }, { repo: 'c' },
  ]));
  assert.deepEqual(readPublished(dir), [{ repo: 'a', sha: SHA }, { repo: 'b', sha: OTHER }]);
});

test('readPublished list form gives [] for empty, missing and corrupt', (t) => {
  const dir = tempDir(t, 'ncp-test-list-');
  assert.deepEqual(readPublished(dir), []);
  assert.deepEqual(readPublished(path.join(dir, 'nope')), []);
  fs.writeFileSync(path.join(dir, 'latest.json'), '{not json');
  assert.deepEqual(readPublished(dir), []);
});

test('readPublished list form uses AGENT_MANAGER_CODE_PUBLISH_DIR without a dir argument', (t) => {
  const dir = tempDir(t, 'ncp-test-list-');
  fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify([{ repo: 'a', sha: SHA, bundle: 'a.bundle' }]));
  const prev = process.env.AGENT_MANAGER_CODE_PUBLISH_DIR;
  process.env.AGENT_MANAGER_CODE_PUBLISH_DIR = dir;
  try {
    assert.deepEqual(readPublished(), [{ repo: 'a', sha: SHA }]);
    delete process.env.AGENT_MANAGER_CODE_PUBLISH_DIR;
    assert.deepEqual(readPublished(), []);
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_CODE_PUBLISH_DIR;
    else process.env.AGENT_MANAGER_CODE_PUBLISH_DIR = prev;
  }
});

test('readPublished with a repo still returns the single entry or null', (t) => {
  const dir = tempDir(t, 'ncp-test-list-');
  const entry = { repo: 'a', sha: SHA, bundle: 'a.bundle', branch: 'master' };
  fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify([entry]));
  assert.deepEqual(readPublished(dir, 'a'), entry);
  assert.equal(readPublished(dir, 'zzz'), null);
});

test('source avoids history-changing git verbs, the force flag and timers', () => {
  const src = fs.readFileSync(path.join(__dirname, 'node-code-publish.js'), 'utf8');
  const banned = [/\breset\b/, /\bcheckout\b/, /\bstash\b/, /\bmerge\b/, /\bpush\b/, /--force/, /\s-f\b/, new RegExp('set' + 'Interval'), new RegExp('set' + 'Timeout')];
  for (const re of banned) {
    assert.equal(re.test(src), false, `source matches ${re}`);
  }
});
