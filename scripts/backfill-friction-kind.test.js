'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for backfill-friction-kind.js, on a temporary registry and queue.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { plan, apply, main, isCandidate } = require('./backfill-friction-kind.js');

const SCRIPT = path.join(__dirname, 'backfill-friction-kind.js');
const RF = 'claude-code-session (friction report, check-in)';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friction-backfill-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pipelineDir = path.join(dir, 'p');
  const registry = path.join(dir, 'projects.json');
  // The same pipeline registered twice (as happens), one without a queue and one entry without a pipeline.
  fs.writeFileSync(registry, JSON.stringify([{ pipelineDir }, { pipelineDir }, { pipelineDir: path.join(dir, 'empty') }, {}]));
  const env = { ...process.env, AGENT_MANAGER_PROJECTS_REGISTRY_PATH: registry };
  const put = (state, id, record) => {
    const file = path.join(pipelineDir, 'queue', state, `${id}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof record === 'string' ? record : JSON.stringify({ id, ...record }, null, 2) + '\n');
    return file;
  };
  const said = { out: [], err: [] };
  const run = (...argv) => main(argv, env, (s) => said.out.push(s), (s) => said.err.push(s));
  return { dir, env, put, run, said, registry };
}

const friction = { promptContext: { raisedFrom: RF } };

test('a candidate says friction where it was raised from and has no kind', () => {
  assert.equal(isCandidate(friction), true);
  assert.equal(isCandidate({ raisedFrom: 'owner: FRICTION fix' }), true);
  assert.equal(isCandidate({ promptContext: 'text', raisedFrom: RF }), true);
  assert.equal(isCandidate({ ...friction, kind: 'friction' }), false);
  assert.equal(isCandidate({ ...friction, kind: 'feature' }), false);
  assert.equal(isCandidate({ promptContext: { raisedFrom: 'brain-dump-3' } }), false);
  assert.equal(isCandidate({ promptContext: { raisedFrom: 7 } }), false);
  assert.equal(isCandidate({}), false);
  assert.equal(isCandidate(null), false);
});

test('a feature piece and a task id that only contains the word are not friction tasks', () => {
  const from = (raisedFrom) => isCandidate({ raisedFrom });
  assert.equal(from('feature-forge:data-friction-fields-at-filing/FF-1/1b'), false);
  assert.equal(from(' Feature-Forge:friction/FF-1'), false);
  assert.equal(from('hub-worker: refile of adhoc-a-link-sets-blockingfriction-1797134641125'), false);
  assert.equal(from('checker worker (branch agent/adhoc-a-friction-fix-179)'), false);
  assert.equal(from('claude-code-session-d01b0947 (owner: queue the merge-friction tasks)'), true);
  assert.equal(from('claude-code-session-7a7eb23d (friction report, stalls)'), true);
  assert.equal(from('claude-code-session (the frictionless path)'), false);
});

test('a pipeline registered under a second path by a symlink is listed once', (t) => {
  const f = fixture(t);
  f.put('pending', 'a', friction);
  const link = path.join(f.dir, 'link');
  fs.symlinkSync(path.join(f.dir, 'p'), link);
  fs.writeFileSync(f.registry, JSON.stringify([{ pipelineDir: path.join(f.dir, 'p') }, { pipelineDir: link }]));
  assert.deepEqual(plan(f.env).changes.map((i) => i.taskId), ['a']);
});

test('the dry run lists every candidate in every state and changes nothing', (t) => {
  const f = fixture(t);
  const files = [f.put('pending', 'a', friction), f.put('drafting/lane-1', 'b', friction), f.put('done', 'c', { raisedFrom: `${RF} ${'x'.repeat(300)}` })];
  f.put('pending', 'other', { promptContext: { raisedFrom: 'brain-dump-1' } });
  f.put('pending', 'broken', '{');
  f.put('worklogs', 'w', friction);
  const before = files.map((file) => fs.readFileSync(file, 'utf8'));

  assert.equal(f.run(), 0);
  const list = JSON.parse(f.said.out[0]);
  assert.deepEqual(list.map((i) => [i.taskId, i.state, i.currentKind, i.newKind]), [['a', 'pending', null, 'friction'], ['b', 'drafting', null, 'friction'], ['c', 'done', null, 'friction']]);
  assert.equal(list[2].raisedFromSnippet.length, 160);
  assert.match(f.said.err.join('\n'), /3 task\(s\).*Nothing was changed/s);
  assert.match(f.said.err.join('\n'), /not readable.*broken\.json/);
  assert.deepEqual(files.map((file) => fs.readFileSync(file, 'utf8')), before);
});

test('apply changes exactly the listed tasks, leaves drafting ones, and is safe to run again', (t) => {
  const f = fixture(t);
  const a = f.put('pending', 'a', { ...friction, title: 'kept' });
  const b = f.put('drafting/lane-1', 'b', friction);
  const c = f.put('blocked', 'c', friction);
  const list = plan(f.env).changes;
  const later = f.put('pending', 'filed-after-the-list', friction);
  fs.rmSync(c);

  const first = apply(list);
  assert.deepEqual(first.applied, ['a']);
  assert.deepEqual(first.skipped.map((s) => [s.taskId, /drafting|moved/.exec(s.why)[0]]), [['b', 'drafting'], ['c', 'moved']]);
  assert.equal(first.error, null);
  const record = JSON.parse(fs.readFileSync(a, 'utf8'));
  assert.equal(record.kind, 'friction');
  assert.equal(record.title, 'kept');
  assert.equal(JSON.parse(fs.readFileSync(b, 'utf8')).kind, undefined);
  assert.equal(JSON.parse(fs.readFileSync(later, 'utf8')).kind, undefined);

  const text = fs.readFileSync(a, 'utf8');
  const second = apply(list);
  assert.deepEqual(second.applied, []);
  assert.match(second.skipped[0].why, /already has a kind/);
  assert.equal(fs.readFileSync(a, 'utf8'), text);
});

test('apply stops at the first error and keeps what it did', (t) => {
  const f = fixture(t);
  const a = f.put('pending', 'a', friction);
  const b = f.put('pending', 'b', friction);
  const c = f.put('pending', 'c', friction);
  const list = plan(f.env).changes;
  fs.writeFileSync(b, '{');
  const saved = path.join(f.dir, 'list.json');
  fs.writeFileSync(saved, JSON.stringify(list));

  assert.equal(f.run('--apply', saved), 1);
  const result = JSON.parse(f.said.out[0]);
  assert.deepEqual(result.applied, ['a']);
  assert.match(result.error, /^b: /);
  assert.match(f.said.err[0], /stopped at b/);
  assert.equal(JSON.parse(fs.readFileSync(a, 'utf8')).kind, 'friction');
  assert.equal(JSON.parse(fs.readFileSync(c, 'utf8')).kind, undefined);
});

test('a list that is not from the dry run, a bad registry and wrong arguments change nothing', (t) => {
  const f = fixture(t);
  const a = f.put('pending', 'a', friction);
  const good = plan(f.env).changes[0];
  const saved = path.join(f.dir, 'list.json');
  for (const bad of [{}, [{ ...good, newKind: 'feature' }], [{ ...good, state: 'worklogs' }], [{ ...good, file: 1 }], [{ ...good, taskId: undefined }], [null]]) {
    fs.writeFileSync(saved, JSON.stringify(bad));
    assert.equal(f.run('--apply', saved), 1, JSON.stringify(bad));
  }
  assert.match(f.said.err[0], /not a dry-run list/);
  for (const argv of [['--apply'], ['--force', saved], ['--apply', saved, 'x']]) assert.equal(f.run(...argv), 1);
  assert.match(f.said.err.at(-1), /Usage/);
  fs.writeFileSync(f.registry, '{}');
  assert.equal(f.run(), 1);
  assert.match(f.said.err.at(-1), /aborted.*not a list/);
  assert.equal(JSON.parse(fs.readFileSync(a, 'utf8')).kind, undefined);
});

test('a queue folder that cannot be read aborts the dry run', (t) => {
  const f = fixture(t);
  f.put('pending', 'a', friction);
  fs.writeFileSync(path.join(f.dir, 'p', 'queue', 'review'), 'a file where a folder belongs');
  assert.equal(f.run(), 1);
  assert.match(f.said.err[0], /aborted/);
});

test('run as a command it prints the list on stdout', (t) => {
  const f = fixture(t);
  f.put('pending', 'a', friction);
  const run = spawnSync(process.execPath, [SCRIPT], { env: f.env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout)[0].taskId, 'a');
});
