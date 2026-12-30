'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveNodePipelineDirs, describeNodePipelines } = require('./node-pipeline-dirs.js');

function scratch() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-pipeline-dirs-'));
  const registryPath = path.join(root, 'projects.json');
  const entries = [];
  const add = (label, { exists = true, pipelineName } = {}) => {
    const repoRoot = path.join(root, label);
    const pipelineDir = path.join(root, pipelineName || `${label}-pipeline`);
    if (exists) fs.mkdirSync(path.join(pipelineDir, 'queue'), { recursive: true });
    fs.mkdirSync(repoRoot, { recursive: true });
    entries.push({ label, repoRoot, pipelineDir });
    fs.writeFileSync(registryPath, JSON.stringify(entries));
    return { repoRoot, pipelineDir };
  };
  return { root, registryPath, add };
}

test('unset or empty AGENT_MANAGER_NODE_PIPELINE_DIRS defaults to every registered project, filtered by the deny list', () => {
  const s = scratch(); const a = s.add('a');
  assert.deepEqual(resolveNodePipelineDirs({ env: {}, registryPath: s.registryPath }), [a.pipelineDir]);
  assert.deepEqual(resolveNodePipelineDirs({ env: { AGENT_MANAGER_NODE_PIPELINE_DIRS: ' , ' }, registryPath: s.registryPath }), [a.pipelineDir]);
  // deny list still takes projects off the default
  const s2 = scratch(); const a2 = s2.add('a'); const b2 = s2.add('b');
  assert.deepEqual(resolveNodePipelineDirs({ env: { AGENT_MANAGER_NODE_PIPELINE_DENY: 'b' }, registryPath: s2.registryPath }), [a2.pipelineDir]);
});

test('an explicit list is served as written, in order, without duplicates', () => {
  const s = scratch(); const a = s.add('a'); const b = s.add('b');
  const env = { AGENT_MANAGER_NODE_PIPELINE_DIRS: `${b.pipelineDir}, ${a.pipelineDir},${b.pipelineDir}` };
  assert.deepEqual(resolveNodePipelineDirs({ env, registryPath: s.registryPath }), [b.pipelineDir, a.pipelineDir]);
});

test('`all` offers the pipeline of every registered project, one per project', () => {
  const s = scratch();
  const dirs = ['a', 'b', 'c', 'd', 'e', 'f'].map((l) => s.add(l).pipelineDir);
  const got = resolveNodePipelineDirs({ env: { AGENT_MANAGER_NODE_PIPELINE_DIRS: 'all' }, registryPath: s.registryPath });
  assert.deepEqual(got.sort(), dirs.sort());
  assert.deepEqual(resolveNodePipelineDirs({ env: { AGENT_MANAGER_NODE_PIPELINE_DIRS: '*' }, registryPath: s.registryPath }).sort(), dirs.sort(), '* means the same');
});

test('`all` skips a project whose pipeline directory is not on this machine, and counts a symlinked alias of a pipeline once', () => {
  const s = scratch();
  const a = s.add('a'); s.add('ghost', { exists: false });
  const aliasRepo = path.join(s.root, 'a-alias'); fs.mkdirSync(aliasRepo);
  const aliasPipeline = path.join(s.root, 'a-pipeline-link'); fs.symlinkSync(a.pipelineDir, aliasPipeline);
  const entries = JSON.parse(fs.readFileSync(s.registryPath, 'utf8'));
  entries.push({ label: 'a-alias', repoRoot: aliasRepo, pipelineDir: aliasPipeline });
  fs.writeFileSync(s.registryPath, JSON.stringify(entries));
  assert.deepEqual(resolveNodePipelineDirs({ env: { AGENT_MANAGER_NODE_PIPELINE_DIRS: 'all' }, registryPath: s.registryPath }), [a.pipelineDir]);
});

test('`all` reads the registry on every call: a project added later is served at once', () => {
  const s = scratch(); const a = s.add('a');
  const env = { AGENT_MANAGER_NODE_PIPELINE_DIRS: 'all' };
  assert.deepEqual(resolveNodePipelineDirs({ env, registryPath: s.registryPath }), [a.pipelineDir]);
  const b = s.add('b');
  assert.deepEqual(resolveNodePipelineDirs({ env, registryPath: s.registryPath }), [a.pipelineDir, b.pipelineDir]);
});

test('the deny list takes a project off by label (any case) or by directory, and also takes off an explicit entry', () => {
  const s = scratch(); const a = s.add('a'); const b = s.add('b'); const c = s.add('c');
  const all = { AGENT_MANAGER_NODE_PIPELINE_DIRS: 'all' };
  assert.deepEqual(resolveNodePipelineDirs({ env: { ...all, AGENT_MANAGER_NODE_PIPELINE_DENY: 'B' }, registryPath: s.registryPath }), [a.pipelineDir, c.pipelineDir]);
  assert.deepEqual(resolveNodePipelineDirs({ env: { ...all, AGENT_MANAGER_NODE_PIPELINE_DENY: `${a.pipelineDir},c` }, registryPath: s.registryPath }), [b.pipelineDir]);
  const listed = { AGENT_MANAGER_NODE_PIPELINE_DIRS: `${a.pipelineDir},${b.pipelineDir}`, AGENT_MANAGER_NODE_PIPELINE_DENY: 'a' };
  assert.deepEqual(resolveNodePipelineDirs({ env: listed, registryPath: s.registryPath }), [b.pipelineDir]);
});

test('`all` next to an explicit directory serves both; an unreadable registry gives only the explicit entries', () => {
  const s = scratch(); const a = s.add('a');
  const extra = path.join(s.root, 'extra-pipeline'); fs.mkdirSync(extra);
  const env = { AGENT_MANAGER_NODE_PIPELINE_DIRS: `${extra},all` };
  assert.deepEqual(resolveNodePipelineDirs({ env, registryPath: s.registryPath }), [extra, a.pipelineDir]);
  assert.deepEqual(resolveNodePipelineDirs({ env, registryPath: path.join(s.root, 'missing.json') }), [extra]);
});

test('describeNodePipelines says per project whether it is served and whether a node can clone it', () => {
  const s = scratch(); s.add('good'); s.add('norem'); s.add('ssh'); s.add('denied');
  const remotes = { good: 'https://github.com/o/good.git', norem: '', ssh: 'git@github.com:o/ssh.git', denied: 'https://github.com/o/denied' };
  const rows = describeNodePipelines({ env: { AGENT_MANAGER_NODE_PIPELINE_DIRS: 'all', AGENT_MANAGER_NODE_PIPELINE_DENY: 'denied' }, registryPath: s.registryPath, readRemote: (root) => remotes[path.basename(root)] });
  const by = Object.fromEntries(rows.map((r) => [r.label, r]));
  assert.deepEqual([by.good.served, by.good.cloneable, by.good.why], [true, true, 'ok']);
  assert.deepEqual([by.norem.served, by.norem.cloneable], [true, false]);
  assert.match(by.norem.why, /no origin remote/);
  assert.match(by.ssh.why, /not a github https url/);
  assert.deepEqual([by.denied.served, by.denied.cloneable], [false, true]);
  assert.match(by.denied.why, /not served/);
});
