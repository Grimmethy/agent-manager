'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { externalStateScope, isGitRemoteAction, askSections } = require('./external-state-scope');

const DESCRIBED_ONLY = [
  'SAW (2026-11-29): the apply loop ran git push origin agent/x and the push to origin failed with a 403.',
  'COST: the branch never reached the remote.',
  'WANTED: retry the failed step once and record the error text on the task.',
  'ACCEPTANCE: node --test src/apply-retry.test.js passes.',
].join('\n');

test('externalStateScope returns only the WANTED and ACCEPTANCE sections', () => {
  const scope = externalStateScope({ title: 'git push fails', promptContext: { rawText: DESCRIBED_ONLY } });
  assert.equal(scope, 'retry the failed step once and record the error text on the task.\nnode --test src/apply-retry.test.js passes.');
  assert.ok(!scope.includes('git push'));
  assert.ok(!scope.includes('403'));
});

test('externalStateScope leaves out the title and SAW/COST prose', () => {
  const scope = externalStateScope({ title: 'Title mentions git clone https://x', promptContext: { rawText: DESCRIBED_ONLY } });
  assert.ok(!scope.includes('Title mentions'));
  assert.ok(!scope.includes('COST'));
});

test('externalStateScope falls back to title + rawText when no ask section exists', () => {
  const raw = 'Make the gate quieter about remotes.';
  assert.equal(externalStateScope({ title: 'Quiet gate', promptContext: { rawText: raw } }), 'Quiet gate Make the gate quieter about remotes.');
});

test('externalStateScope uses a structured acceptance or target-files field', () => {
  const task = { title: 't', promptContext: { rawText: 'SAW: something broke.', acceptance: ['tests pass'], targetFiles: ['src/a.js'] } };
  assert.equal(externalStateScope(task), 'tests pass\nsrc/a.js');
  assert.equal(externalStateScope({ title: 't', acceptanceCriteria: 'top-level criteria', promptContext: { rawText: 'SAW: x' } }), 'top-level criteria');
});

test('externalStateScope keeps a section header with a dated note and multiple lines', () => {
  const raw = 'SAW: x\nWANTED (owner 2026-12-08): line one\nline two\nRELATED: other task';
  assert.equal(externalStateScope({ promptContext: { rawText: raw } }), 'line one\nline two');
});

test('lower-case "wanted:" in prose does not start a section', () => {
  assert.deepEqual(askSections('The owner wanted: nothing here.'), []);
});

test('a lower-case "note:" line inside WANTED does not end the section', () => {
  assert.deepEqual(askSections('WANTED: do x\nnote: keep y\nSAW: z'), ['do x\nnote: keep y']);
});

test('externalStateScope tolerates a missing or malformed task', () => {
  assert.equal(externalStateScope(null), '');
  assert.equal(externalStateScope({}), '');
  assert.equal(externalStateScope({ title: 'only a title' }), 'only a title');
});

test('isGitRemoteAction is true for imperative remote actions', () => {
  for (const s of [
    'then git push origin main',
    'git fetch the base first',
    'run git pull --rebase',
    'git clone https://github.com/x/y',
    'git remote add upstream https://x',
    'git remote set-url origin git@x:y',
    'push the branch to origin',
    'push to origin after the edit',
    'create the remote on GitHub',
    'create a remote for it',
  ]) assert.equal(isGitRemoteAction(s), true, s);
});

test('isGitRemoteAction is false for bare mentions of a remote', () => {
  for (const s of [
    'the origin remote is already configured',
    'a remote branch named agent/x exists',
    'the remote rejected the update',
    'git clone',
    '',
    null,
  ]) assert.equal(isGitRemoteAction(s), false, String(s));
});

test('described-only task: the scope has no git remote action, the full text does', () => {
  const task = { title: 'push fails', promptContext: { rawText: DESCRIBED_ONLY } };
  assert.equal(isGitRemoteAction(externalStateScope(task)), false);
  assert.equal(isGitRemoteAction(DESCRIBED_ONLY), true);
});

test('a task that asks for a push keeps it in scope', () => {
  const task = { title: 't', promptContext: { rawText: 'SAW: nothing pushed.\nWANTED: git push origin the release branch.' } };
  assert.equal(isGitRemoteAction(externalStateScope(task)), true);
});
