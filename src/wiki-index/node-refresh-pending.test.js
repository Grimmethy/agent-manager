'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { add, pendingFor, pendingFile } = require('./node-refresh-pending.js');
const { runOnMerge } = require('./on-merge.js');

function world(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-pending-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nodesDir = path.join(dir, 'nodes');
  fs.mkdirSync(nodesDir);
  fs.writeFileSync(path.join(nodesDir, 'nodes.json'), JSON.stringify({ 'node-a': { id: 'node-a' }, 'node-b': { id: 'node-b' } }));
  return { dir, env: { WIKI_INDEX_STATE_DIR: path.join(dir, 'state'), AGENT_MANAGER_NODES_DIR: nodesDir } };
}

test('add makes the repo pending for every node', (t) => {
  const w = world(t);
  assert.deepStrictEqual(add('sample-repo', w.env), { nodes: 2 });
  assert.deepStrictEqual(pendingFor('node-a', w.env), ['sample-repo']);
  assert.deepStrictEqual(pendingFor('node-b', w.env), ['sample-repo']);
});

test('re-adding a repo leaves one entry per node', (t) => {
  const w = world(t);
  add('sample-repo', w.env);
  add('sample-repo', w.env);
  add('other-repo', w.env);
  assert.deepStrictEqual(pendingFor('node-a', w.env), ['other-repo', 'sample-repo']);
  assert.deepStrictEqual(pendingFor('node-b', w.env), ['other-repo', 'sample-repo']);
});

test('a pending file that is not JSON makes add throw and is left unchanged', (t) => {
  const w = world(t);
  fs.mkdirSync(w.env.WIKI_INDEX_STATE_DIR, { recursive: true });
  fs.writeFileSync(pendingFile(w.env), '{not json');
  assert.throws(() => add('sample-repo', w.env));
  assert.strictEqual(fs.readFileSync(pendingFile(w.env), 'utf8'), '{not json');
});

test('a failing add is a row on the merge, and the merge stays ok', async (t) => {
  const w = world(t);
  const repoRoot = path.join(w.dir, 'sample-repo');
  fs.mkdirSync(repoRoot);
  const env = { ...w.env, WIKI_INDEX: 'on' };
  const publishCalls = [];
  const publishResult = { ok: true, reason: 'stub' };
  const row = await runOnMerge(repoRoot, {
    env,
    generate: async () => ({ changed: [], failed: [], missing: [] }),
    writeMap: async () => ({ ok: true, written: false }),
    publish: (...args) => { publishCalls.push(args); return publishResult; },
    addPending: () => { throw new Error('boom'); },
  });
  assert.strictEqual(publishCalls.length, 1);
  assert.strictEqual(publishCalls[0][0], repoRoot);
  assert.deepStrictEqual(row.published, { ok: true, reason: 'stub' });
  assert.strictEqual(row.published.ok, true);
  assert.strictEqual(row.pending.error, 'boom');
});
