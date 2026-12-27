'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { syncMergedStep } = require('./feature-step-on-merge.js');
const { emitFeatureCompleted } = require('./post-op/completion-events.js');

const manifest = [
  { name: 'feat-a', registerPath: '/unused/a', sync: 'http://sync.test/a' },
  { name: 'feat-b', registerPath: '/unused/b', sync: 'http://sync.test/b' },
];

function setup(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'feature-step-'));
  const featuresDir = path.join(root, 'features');
  for (const [slug, body] of Object.entries(files)) {
    fs.mkdirSync(path.join(featuresDir, slug), { recursive: true });
    fs.writeFileSync(path.join(featuresDir, slug, 'checklist.md'), body);
  }
  return { featuresDir, logFile: path.join(root, 'state', 'on-merge.log') };
}

const okRefresh = () => ({ ok: true });
const run = (s, id, extra = {}) => syncMergedStep(id, {
  featuresDir: s.featuresDir, manifest, refresh: okRefresh, logFile: s.logFile, env: {}, ...extra,
});

test('an open line naming the task posts once to its sync address, and refreshes only after the answer', async () => {
  const s = setup({ 'feat-a': '- [ ] first <!-- task: T-12 -->\n- [ ] second <!-- task: T-9 -->\n' });
  const order = [];
  let answer;
  const post = (url) => new Promise((resolve) => { order.push(`post ${url}`); answer = resolve; });
  const refresh = () => { order.push('refresh'); return { ok: true }; };
  const pending = run(s, 'T-12', { post, refresh });
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(order, ['post http://sync.test/a']);
  answer();
  const out = await pending;
  assert.deepStrictEqual(order, ['post http://sync.test/a', 'refresh']);
  assert.deepStrictEqual(out, { synced: true, slug: 'feat-a' });
});

test('a task no line names, or whose only line is ticked, sends no post', async () => {
  const s = setup({ 'feat-a': '- [x] done <!-- task: T-12 -->\n', 'feat-b': '- [ ] other <!-- task: T-5 -->\n' });
  let posts = 0;
  const post = async () => { posts += 1; };
  const none = await run(s, 'T-99', { post });
  const ticked = await run(s, 'T-12', { post });
  assert.strictEqual(posts, 0);
  assert.deepStrictEqual(none, { synced: false, reason: 'no open step names this task' });
  assert.strictEqual(ticked.synced, false);
});

test('a task id that is a prefix of a longer id does not match', async () => {
  const s = setup({ 'feat-a': '- [ ] long <!-- task: T-12 -->\n' });
  let posts = 0;
  const post = async () => { posts += 1; };
  const short = await run(s, 'T-1', { post });
  assert.strictEqual(short.synced, false);
  assert.strictEqual(posts, 0);
  const exact = await run(s, 'T-12', { post });
  assert.strictEqual(exact.synced, true);
  assert.strictEqual(posts, 1);
});

test('the completion listener is called exactly once, for the entry the answer completes', async () => {
  const s = setup({ 'feat-a': '- [ ] last <!-- task: T-7 -->\n', 'feat-b': '- [ ] x <!-- task: T-8 -->\n' });
  const heard = [];
  const refresh = () => { emitFeatureCompleted('feat-a'); emitFeatureCompleted('feat-b'); return { ok: true }; };
  await run(s, 'T-7', { post: async () => {}, refresh, onComplete: (id) => heard.push(id) });
  emitFeatureCompleted('feat-a');
  assert.deepStrictEqual(heard, ['feat-a']);
});

test('a failed post writes one reason line to on-merge.log and does not throw', async () => {
  const s = setup({ 'feat-a': '- [ ] x <!-- task: T-3 -->\n' });
  let refreshed = false;
  const out = await run(s, 'T-3', {
    post: async () => { throw new Error('connection refused'); },
    refresh: () => { refreshed = true; return { ok: true }; },
  });
  assert.strictEqual(out.synced, false);
  assert.match(out.reason, /connection refused/);
  assert.strictEqual(refreshed, false);
  const lines = fs.readFileSync(s.logFile, 'utf8').trim().split('\n');
  assert.strictEqual(lines.length, 1);
  assert.match(lines[0], /connection refused/);
});

test('two open steps naming the task send nothing; checklist bytes are unchanged', async () => {
  const s = setup({ 'feat-a': '- [ ] x <!-- task: T-5 -->\n', 'feat-b': '- [ ] y <!-- task: T-5 -->\n' });
  const before = fs.readFileSync(path.join(s.featuresDir, 'feat-a', 'checklist.md'));
  let posts = 0;
  const out = await run(s, 'T-5', { post: async () => { posts += 1; } });
  assert.strictEqual(posts, 0);
  assert.strictEqual(out.synced, false);
  assert.match(out.reason, /review/);
  assert.deepStrictEqual(fs.readFileSync(path.join(s.featuresDir, 'feat-a', 'checklist.md')), before);
});
