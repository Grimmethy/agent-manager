'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// promoteAdhocTask (src/task-sources.js --promote-adhoc): the dispatch queue's offer moves ONE ready task from adhoc/ to pending/ under seeding's gates.
// Each case runs the real CLI against a throwaway pipeline. Run: node --test src/promote-adhoc.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CLI = path.join(__dirname, 'task-sources.js');

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'promote-adhoc-'));
  const pipe = path.join(root, 'pipe');
  for (const d of ['adhoc', 'pending', 'drafting/other', 'done', 'blocked']) fs.mkdirSync(path.join(pipe, 'queue', d), { recursive: true });
  fs.mkdirSync(path.join(root, 'repo'));
  fs.mkdirSync(path.join(root, 'home'));
  fs.writeFileSync(path.join(pipe, 'task-domains.json'), '{}');
  const env = {
    ...process.env,
    HOME: path.join(root, 'home'),
    AGENT_MANAGER_REPO_ROOT: path.join(root, 'repo'), AGENT_MANAGER_PIPELINE_DIR: pipe, AGENT_MANAGER_DOMAINS_PATH: path.join(pipe, 'task-domains.json'),
    AGENT_MANAGER_PROJECTS_PATH: path.join(root, 'projects.json'),
    AGENT_MANAGER_TASK_SOURCES: 'none-such',
    OLLAMA_URL: 'http://127.0.0.1:9', MODEL_URL: 'http://127.0.0.1:9',
  };
  return { root, pipe, env };
}

const file = (sb, ...p) => path.join(sb.pipe, 'queue', ...p);
const add = (sb, dir, id, extra = {}) => fs.writeFileSync(file(sb, dir, `${id}.json`), JSON.stringify({ id, domain: 'adhoc', source: 'manual', title: id, promptContext: { rawText: id }, ...extra }));
const run = (sb, args, nodeArgs = []) => spawnSync(process.execPath, [...nodeArgs, CLI, ...args], { env: sb.env, encoding: 'utf8' });
const promote = (sb, ...id) => run(sb, ['--promote-adhoc', ...id]);
const stayed = (sb, r, id) => {
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(fs.existsSync(file(sb, 'adhoc', `${id}.json`)), `${id} stays in adhoc/`);
  assert.ok(!fs.existsSync(file(sb, 'pending', `${id}.json`)), `${id} is not in pending/`);
};

test('a ready task moves to pending/ with its history, and only the named one', () => {
  const sb = sandbox();
  add(sb, 'adhoc', 'older-premium', { premiumPriority: true });
  add(sb, 'adhoc', 'wanted', { history: [{ stage: 'advisory', detail: 'kept' }], createdAt: '2026-01-01T00:00:00.000Z' });
  const r = promote(sb, 'wanted');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const rec = JSON.parse(fs.readFileSync(file(sb, 'pending', 'wanted.json'), 'utf8'));
  assert.equal(rec.status, 'pending');
  assert.equal(rec.source, 'manual');
  assert.equal(rec.createdAt, '2026-01-01T00:00:00.000Z');
  assert.equal(rec.history[0].detail, 'kept');
  assert.equal(rec.generatedForRepoRoot, sb.env.AGENT_MANAGER_REPO_ROOT);
  assert.ok(!fs.existsSync(file(sb, 'adhoc', 'wanted.json')));
  assert.ok(fs.existsSync(file(sb, 'adhoc', 'older-premium.json')), 'another task is not taken instead or as well');
});

// 2026-12-25: each waiting dependency read every merged redo record again; on a 230 MB done/ one seeding run took over 200 s and its lane stood still.
test('one scan reads a merged redo record once, however many dependencies it asks about', () => {
  const sb = sandbox();
  add(sb, 'done', 'adhoc-redo-other', { mergedAt: '2026-01-01T00:00:00.000Z', replaces: ['b'] });
  const counter = path.join(sb.root, 'count.js');
  const log = path.join(sb.root, 'reads.log');
  fs.writeFileSync(counter, `const fs = require('fs'); const read = fs.readFileSync; fs.readFileSync = function (p, ...a) { if (/done.adhoc-redo-other[.]json$/.test(String(p))) fs.appendFileSync(${JSON.stringify(log)}, 'x'); return read.call(fs, p, ...a); };`);
  const reads = () => { const n = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').length : 0; fs.rmSync(log, { force: true }); return n; };
  add(sb, 'adhoc', 'waits', { dependsOn: ['a', 'b', 'c', 'd'] });
  stayed(sb, run(sb, ['--promote-adhoc', 'waits'], ['-r', counter]), 'waits');
  const many = reads();
  add(sb, 'adhoc', 'waits', { dependsOn: ['a'] });
  stayed(sb, run(sb, ['--promote-adhoc', 'waits'], ['-r', counter]), 'waits');
  const one = reads();
  assert.ok(one >= 1, 'the counter works');
  assert.equal(many, one, 'four dependencies cost the same reads as one');
  add(sb, 'adhoc', 'waits', { dependsOn: ['b'] });
  assert.equal(promote(sb, 'waits').status, 0, 'a replaced dependency still releases its task');
});

test('an unmet dependsOn or softDependsOn keeps the task in adhoc/', () => {
  for (const key of ['dependsOn', 'softDependsOn']) {
    const sb = sandbox();
    add(sb, 'adhoc', 'waits', { [key]: ['not-finished'] });
    stayed(sb, promote(sb, 'waits'), 'waits');
  }
});

test('a task with a finished dependency moves', () => {
  const sb = sandbox();
  add(sb, 'done', 'dep', { mergedAt: '2026-01-01T00:00:00.000Z' });
  add(sb, 'adhoc', 'ready', { dependsOn: ['dep'] });
  assert.equal(promote(sb, 'ready').status, 0);
  assert.ok(fs.existsSync(file(sb, 'pending', 'ready.json')));
});

test('no id moves nothing; an unknown id moves nothing', () => {
  const sb = sandbox();
  add(sb, 'adhoc', 'only');
  stayed(sb, promote(sb), 'only');
  stayed(sb, promote(sb, ''), 'only');
  stayed(sb, promote(sb, 'other'), 'only');
});

// Another process (seeding, or a lane promoting) takes the record while this run is still checking its dependency: the preload moves it to
// drafting/ at that moment. Neither path may then write it into pending/ as well.
function takenDuringGates(sb) {
  const hook = path.join(sb.root, 'hook.js');
  fs.writeFileSync(hook, `
    const fs = require('fs');
    const dep = require(${JSON.stringify(path.join(__dirname, 'dependency-release.js'))});
    const real = dep.dependencyState;
    dep.dependencyState = (...args) => {
      const from = ${JSON.stringify(file(sb, 'adhoc', 'raced.json'))};
      if (fs.existsSync(from)) fs.renameSync(from, ${JSON.stringify(file(sb, 'drafting/other', 'raced.json'))});
      return real(...args);
    };
  `);
  add(sb, 'done', 'dep', { mergedAt: '2026-01-01T00:00:00.000Z' });
  add(sb, 'adhoc', 'raced', { dependsOn: ['dep'] });
  return ['-r', hook];
}

test('a task another process took while its gates were checked is not written to pending/ (promote)', () => {
  const sb = sandbox();
  const r = run(sb, ['--promote-adhoc', 'raced'], takenDuringGates(sb));
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(fs.existsSync(file(sb, 'drafting/other', 'raced.json')), 'the hook ran');
  assert.ok(!fs.existsSync(file(sb, 'pending', 'raced.json')), 'one id in one folder');
});

test('a task another process took while its gates were checked is not written to pending/ (seeding)', () => {
  const sb = sandbox();
  const r = run(sb, [], takenDuringGates(sb));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(fs.existsSync(file(sb, 'drafting/other', 'raced.json')), 'the hook ran');
  assert.ok(!fs.existsSync(file(sb, 'pending', 'raced.json')), 'one id in one folder');
  assert.match(r.stdout, /raced is already queued/);
});

// The record is amended before promotion: the pending copy must carry the amended content and its history entries.
test('an amendment made before promotion reaches pending/ with its history', () => {
  const sb = sandbox();
  add(sb, 'adhoc', 'amend', {
    promptContext: { rawText: 'amended text' },
    history: [{ stage: 'created', detail: 'first' }, { stage: 'amended', detail: 'operator edit' }],
  });
  const r = promote(sb, 'amend');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const rec = JSON.parse(fs.readFileSync(file(sb, 'pending', 'amend.json'), 'utf8'));
  assert.equal(rec.promptContext.rawText, 'amended text');
  assert.deepEqual(rec.history.map((h) => h.stage), ['created', 'amended']);
  assert.equal(rec.history[1].detail, 'operator edit');
});

// The record is gone, or not ready, at the locked re-read: nothing is written to pending/.
test('a record gone or not ready at the locked re-read writes no pending file', () => {
  const sb = sandbox();
  const gone = promote(sb, 'missing');
  assert.equal(gone.status, 1, gone.stdout + gone.stderr);
  assert.ok(!fs.existsSync(file(sb, 'pending', 'missing.json')));
  add(sb, 'adhoc', 'unready', { dependsOn: ['not-finished'] });
  stayed(sb, promote(sb, 'unready'), 'unready');
  assert.equal(fs.readdirSync(file(sb, 'pending')).length, 0, 'pending/ stays empty');
});

// A second promote of the same id after the first succeeded returns null and leaves exactly one pending file.
test('a second promoteAdhocTask call for the same id returns null and leaves exactly one pending file', () => {
  const sb = sandbox();
  add(sb, 'adhoc', 'once');
  assert.equal(promote(sb, 'once').status, 0);
  const second = promote(sb, 'once');
  assert.equal(second.status, 1, second.stdout + second.stderr);
  const names = fs.readdirSync(file(sb, 'pending')).filter((n) => n.startsWith('once'));
  assert.deepEqual(names, ['once.json']);
  assert.ok(!fs.existsSync(file(sb, 'adhoc', 'once.json')));
});

test('a task refused by the seeding gate stays in adhoc/, writes no pending file, and exits 1', () => {
  const sb = sandbox();
  add(sb, 'adhoc', 'gated', { dependsOn: ['not-finished'] });
  const r = promote(sb, 'gated');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(fs.existsSync(file(sb, 'adhoc', 'gated.json')), 'gated stays in adhoc/');
  assert.equal(fs.readdirSync(file(sb, 'pending')).length, 0, 'no file in pending/');
});

test('a promoted task carries generatedForRepoRoot equal to the AGENT_MANAGER_REPO_ROOT of the run', () => {
  const sb = sandbox();
  add(sb, 'adhoc', 'rooted');
  assert.equal(promote(sb, 'rooted').status, 0);
  const rec = JSON.parse(fs.readFileSync(file(sb, 'pending', 'rooted.json'), 'utf8'));
  assert.equal(rec.generatedForRepoRoot, sb.env.AGENT_MANAGER_REPO_ROOT);
});

test('with two ready tasks in adhoc/, promoting one by id leaves the other in adhoc/', () => {
  const sb = sandbox();
  add(sb, 'adhoc', 'first');
  add(sb, 'adhoc', 'second');
  assert.equal(promote(sb, 'second').status, 0);
  assert.ok(fs.existsSync(file(sb, 'adhoc', 'first.json')), 'first stays in adhoc/');
  assert.ok(!fs.existsSync(file(sb, 'pending', 'first.json')), 'first is not in pending/');
});
