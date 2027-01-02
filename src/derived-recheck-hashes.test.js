'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { nextDerivedRecheckTask, handleRecheckTask, defaultBranchReader, hashCited, logPathFor } = require('./derived-recheck-source.js');

delete process.env.AGENT_MANAGER_MAIN_BRANCH;

const GIT_ID = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
const git = (cwd, args) => cp.execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ID } });

// A temporary repo on branch master. With origin, refs/remotes/origin/master points at HEAD, as after a fetch.
function makeRepo(files, { origin = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'derived-recheck-hashes-'));
  git(root, ['init', '-q']);
  git(root, ['symbolic-ref', 'HEAD', 'refs/heads/master']);
  for (const [rel, text] of Object.entries(files)) {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  }
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'base']);
  if (origin) git(root, ['update-ref', 'refs/remotes/origin/master', 'HEAD']);
  return root;
}

function commitChange(root, rel, text) {
  fs.writeFileSync(path.join(root, rel), text);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'change']);
  git(root, ['update-ref', 'refs/remotes/origin/master', 'HEAD']);
}

const finding = (i) => ({ id: `f${i}`, source: 'derived_task', title: `Finding ${i}`, promptContext: { rawText: `src/f${i}.js:1 has a stale branch` } });

function makeQueue(findings) {
  const pipe = fs.mkdtempSync(path.join(os.tmpdir(), 'derived-recheck-pipe-'));
  const queueDir = path.join(pipe, 'queue');
  fs.mkdirSync(path.join(queueDir, 'derived'), { recursive: true });
  for (const f of findings) fs.writeFileSync(path.join(queueDir, 'derived', `${f.id}.json`), JSON.stringify(f, null, 2));
  return { queueDir, logPath: logPathFor(queueDir) };
}

const logLine = (id, hashes) => JSON.stringify({ findingId: id, verdict: 'STILL_TRUE', hashes, acts: false, at: '2026-12-29T12:00:00.000Z' });

// Counts the git programs run through child_process while fn runs.
function countGit(fn) {
  const real = cp.execFileSync;
  const calls = [];
  cp.execFileSync = function (cmd, args, opts) {
    if (cmd === 'git') calls.push(args);
    return real.call(this, cmd, args, opts);
  };
  try { return { result: fn(), calls }; } finally { cp.execFileSync = real; }
}

const snapshot = (dir) => fs.readdirSync(dir).sort().map((n) => [n, fs.readFileSync(path.join(dir, n), 'utf8')]);

test('50 decided findings are passed over with one git ls-tree and no git show', () => {
  const files = {};
  for (let i = 0; i < 50; i++) files[`src/f${i}.js`] = `const v${i} = ${i};\n`;
  const root = makeRepo(files);
  const findings = Array.from({ length: 50 }, (_, i) => finding(i));
  const { queueDir, logPath } = makeQueue(findings);
  const setup = defaultBranchReader(root);
  fs.writeFileSync(logPath, findings.map((f) => logLine(f.id, hashCited(f, setup))).join('\n') + '\n');

  const reader = defaultBranchReader(root);
  const { result, calls } = countGit(() => nextDerivedRecheckTask({ queueDir, readFile: reader, env: {}, log: () => {} }));
  assert.equal(result, null);
  assert.equal(calls.filter((a) => a[0] === 'ls-tree').length, 1);
  assert.equal(calls.filter((a) => a[0] === 'show').length, 0);
  assert.equal(calls.length, 1);
});

test('a cited file that changed after its verdict is asked again', () => {
  const files = {};
  for (let i = 0; i < 4; i++) files[`src/f${i}.js`] = `const v${i} = ${i};\n`;
  const root = makeRepo(files);
  const findings = [0, 1, 2, 3].map((i) => finding(i));
  const { queueDir, logPath } = makeQueue(findings);
  const setup = defaultBranchReader(root);
  fs.writeFileSync(logPath, findings.map((f) => logLine(f.id, hashCited(f, setup))).join('\n') + '\n');
  commitChange(root, 'src/f2.js', 'const v2 = 99;\n');
  const next = nextDerivedRecheckTask({ queueDir, readFile: defaultBranchReader(root), env: {}, log: () => {} });
  assert.equal(next.promptContext.findingId, 'f2');
});

test('a cited path that is not in the listing hashes as missing', () => {
  const root = makeRepo({ 'src/a.js': 'const a = 1;\n' });
  const reader = defaultBranchReader(root);
  const hashes = hashCited({ promptContext: { rawText: 'src/nope.js:1 is gone' } }, reader);
  assert.equal(hashes['src/nope.js'], 'missing');
  assert.match(reader.hashOf('src/a.js'), /^[0-9a-f]{40}$/);
});

test('a failing listing makes next return null and moves nothing', () => {
  const root = makeRepo({ 'src/f0.js': 'x\n' }, { origin: false });
  const { queueDir, logPath } = makeQueue([finding(0)]);
  const before = snapshot(path.join(queueDir, 'derived'));
  const lines = [];
  const next = nextDerivedRecheckTask({ queueDir, readFile: defaultBranchReader(root), env: {}, log: (l) => lines.push(l) });
  assert.equal(next, null);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /f0/);
  assert.deepEqual(snapshot(path.join(queueDir, 'derived')), before);
  assert.equal(fs.existsSync(logPath), false);
});

// Plain in-memory reader: unlike defaultBranchReader it sees changes made during the test.
const memReader = (contents, state = {}) => (file) => {
  if (state.broken) throw new Error('unreadable');
  return contents[file];
};

const verdictFor = (queueDir, extra = {}) => ({ promptContext: { findingId: 'f0', findingFile: path.join(queueDir, 'derived', 'f0.json') }, title: 'Finding 0', ...extra });

test('a cited file that changes during the model read is held, not written', async () => {
  const { queueDir, logPath } = makeQueue([finding(0)]);
  const contents = { 'src/f0.js': 'const v0 = 0;\n' };
  const ask = async () => {
    contents['src/f0.js'] = 'const v0 = 99;\n';
    return 'VERDICT: STILL_TRUE\nPROOF: const v0 = 0;';
  };
  const out = await handleRecheckTask(verdictFor(queueDir), { queueDir, readFile: memReader(contents), ask, log: () => {}, env: {} });
  assert.equal(out.ok, false);
  assert.equal(out.decision, 'hold');
  assert.match(out.reason, /changed or vanished/);
  assert.equal(fs.existsSync(logPath), false);
});

test('a finding that vanishes during the model read is held, not written', async () => {
  const { queueDir, logPath } = makeQueue([finding(0)]);
  const contents = { 'src/f0.js': 'const v0 = 0;\n' };
  const ask = async () => {
    fs.unlinkSync(path.join(queueDir, 'derived', 'f0.json'));
    return 'VERDICT: STILL_TRUE\nPROOF: const v0 = 0;';
  };
  const out = await handleRecheckTask(verdictFor(queueDir), { queueDir, readFile: memReader(contents), ask, log: () => {}, env: {} });
  assert.equal(out.ok, false);
  assert.equal(out.decision, 'hold');
  assert.match(out.reason, /changed or vanished/);
  assert.equal(fs.existsSync(logPath), false);
});

test('a cited file that cannot be read after the model call is held, not written', async () => {
  const { queueDir, logPath } = makeQueue([finding(0)]);
  const contents = { 'src/f0.js': 'const v0 = 0;\n' };
  const state = { broken: false };
  const ask = async () => {
    state.broken = true;
    return 'VERDICT: STILL_TRUE\nPROOF: const v0 = 0;';
  };
  const out = await handleRecheckTask(verdictFor(queueDir), { queueDir, readFile: memReader(contents, state), ask, log: () => {}, env: {} });
  assert.equal(out.ok, false);
  assert.equal(out.decision, 'hold');
  assert.match(out.reason, /changed or vanished/);
  assert.equal(fs.existsSync(logPath), false);
});

test('an unchanged finding during the model read is still written (control)', async () => {
  const { queueDir, logPath } = makeQueue([finding(0)]);
  const contents = { 'src/f0.js': 'const v0 = 0;\n' };
  const ask = async () => 'VERDICT: STILL_TRUE\nPROOF: const v0 = 0;';
  const out = await handleRecheckTask(verdictFor(queueDir), { queueDir, readFile: memReader(contents), ask, log: () => {}, env: {} });
  assert.equal(out.ok, true);
  assert.equal(out.decision, 'would stamp');
  assert.equal(fs.readFileSync(logPath, 'utf8').trim().split('\n').length, 1);
});

test('a finding that cites an unreadable file only after the first load is held, not written', async () => {
  const gate = require('./derived-gate.js');
  const { queueDir, logPath } = makeQueue([{ id: 'f0', source: 'derived_task', title: 'Finding 0', promptContext: { rawText: 'a remark with no file' } }]);
  const realRead = gate.readJson;
  let calls = 0;
  gate.readJson = (file) => {
    calls += 1;
    const v = realRead(file);
    return calls === 2 ? { ...v, promptContext: { rawText: 'src/gone.js:1 has a stale branch' } } : v;
  };
  let out;
  try {
    const readFile = () => undefined;
    readFile.hashOf = () => { throw new Error('listing failed'); };
    out = await handleRecheckTask(verdictFor(queueDir), { queueDir, readFile, ask: async () => { throw new Error('should not be asked'); }, log: () => {}, env: {} });
  } finally { gate.readJson = realRead; }
  assert.equal(calls, 2);
  assert.equal(out.ok, false);
  assert.equal(out.decision, 'hold');
  assert.match(out.reason, /changed or vanished/);
  assert.equal(fs.existsSync(logPath), false);
});
