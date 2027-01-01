'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { requeuePriorWorkNote } = require('../src/requeue-prior-work-note.js');

test('captured fields plus a requeue reason give one sentence with the reason', () => {
  const note = requeuePriorWorkNote({
    priorPartialDiff: 'diff --git a/x b/x',
    headCommit: 'abc123',
    keepRef: 'refs/keep/t1',
    requeueReason: 'manual requeue from done/ (via Chat)',
  });
  assert.equal(
    note,
    'The prior work is earlier approved work returned from done/ (requeue reason: manual requeue from done/ (via Chat)).',
  );
});

test('captured fields without a reason give the sentence with no reason clause', () => {
  const note = requeuePriorWorkNote({ headCommit: 'abc123' });
  assert.equal(note, 'The prior work is earlier approved work returned from done/.');
});

test('a record with none of the captured fields gives an empty string', () => {
  assert.equal(requeuePriorWorkNote({ id: 't2', requeueReason: 'something' }), '');
  assert.equal(requeuePriorWorkNote({ priorPartialDiff: '   ' }), '');
  assert.equal(requeuePriorWorkNote(null), '');
});

test('a requeued record builds a prompt that says the prior work is approved and gives the requeue reason', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpw-core-'));
  fs.mkdirSync(path.join(dir, 'queue'), { recursive: true });
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'rpw-worktree-'));
  const manifestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpw-manifest-'));
  const manifest = path.join(manifestDir, 'plugins.json');
  fs.writeFileSync(manifest, '[]');
  const applyClone = fs.mkdtempSync(path.join(os.tmpdir(), 'rpw-apply-'));
  const keys = ['AGENT_MANAGER_REPO_ROOT', 'AGENT_MANAGER_PIPELINE_DIR', 'LOCAL_MODEL', 'AGENT_MANAGER_LOCAL_AGENTIC_WRITE', 'AGENT_MANAGER_PLUGINS_MANIFEST', 'AGENT_MANAGER_CORE_REPO_ROOT', 'AGENT_MANAGER_APPLY_REPO_ROOT', 'AGENT_MANAGER_PROJECTS_REGISTRY_PATH'];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, {
    AGENT_MANAGER_PROJECTS_REGISTRY_PATH: path.join(dir, 'no-registry.json'),
    AGENT_MANAGER_REPO_ROOT: dir,
    AGENT_MANAGER_PIPELINE_DIR: dir,
    LOCAL_MODEL: 'qwen-test',
    AGENT_MANAGER_PLUGINS_MANIFEST: manifest,
    AGENT_MANAGER_CORE_REPO_ROOT: dir,
    AGENT_MANAGER_APPLY_REPO_ROOT: applyClone,
  });
  delete process.env.AGENT_MANAGER_LOCAL_AGENTIC_WRITE;
  const mods = ['../src/plugins-manifest.js', '../src/accessible-roots.js', '../src/agentic-draft-common.js', '../src/local-agentic-write-draft.js'];
  for (const m of mods) delete require.cache[require.resolve(m)];
  const adc = require('../src/agentic-draft-common.js');
  const realRun = adc.runAgenticDraftInWorktree;
  adc.runAgenticDraftInWorktree = async (_t, { runInWorktree }) => {
    await runInWorktree(worktree, {});
    return { succeeded: true, blocked: false, response: 'RESOLUTION: implemented' };
  };
  try {
    const { draftAdhocViaLocalAgenticWrite } = require('../src/local-agentic-write-draft.js');
    const calls = [];
    const task = {
      id: 'rpw-1',
      source: 'manual',
      title: 'finish the change',
      promptContext: { rawText: 'finish the change' },
      requeueReason: 'manual requeue from done/ (via Chat)',
      priorPartialDiff: 'diff --git a/x b/x\n',
      headCommit: 'abc123',
      keepRef: 'refs/keep/rpw-1',
    };
    await draftAdhocViaLocalAgenticWrite(task, {
      runPlan: async (opts) => { calls.push(opts); return { response: 'RESOLUTION: implemented' }; },
    });
    assert.equal(calls.length, 1);
    assert.match(
      calls[0].prompt,
      /The prior work is earlier approved work returned from done\/ \(requeue reason: manual requeue from done\/ \(via Chat\)\)\./,
    );
  } finally {
    adc.runAgenticDraftInWorktree = realRun;
    for (const k of keys) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
    for (const m of mods) delete require.cache[require.resolve(m)];
    for (const d of [dir, worktree, manifestDir, applyClone]) fs.rmSync(d, { recursive: true, force: true });
  }
});
