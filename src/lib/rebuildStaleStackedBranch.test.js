'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { prepareStackedBranch } = require('./rebuildStaleStackedBranch.js');
const { StackedRebuildFailure } = require('./stacked-rebuild-failure.js');

const SHARED = 'Docs/ARCH_IMPORT_CANDIDATES.md';

// Fake git runner: no repo, no remote, no model. Throws where git would fail.
function scripted(o = {}) {
  let unmerged = [...(o.unmerged || [])];
  const calls = [];
  const run = (args) => {
    const cmd = args.join(' ');
    calls.push(cmd);
    if (cmd === 'rev-parse origin/feat') return 'oldsha\n';
    if (cmd.startsWith('branch ') || cmd.startsWith('push ')) return '';
    if (cmd === 'rebase --rebase-merges origin/main') throw new Error('rebase conflict');
    if (cmd === 'rebase --abort') { if (o.abortError) throw o.abortError; return ''; }
    if (cmd === 'rebase --continue') {
      if (o.continueFails) throw new Error('continue failed');
      unmerged = [];
      return '';
    }
    if (cmd.startsWith('checkout --theirs ') || cmd.startsWith('add ')) return '';
    if (cmd === 'diff --name-only --diff-filter=U') return unmerged.join('\n');
    if (cmd === 'checkout -B feat oldsha' || cmd === 'checkout -B feat origin/main' ||
        cmd === 'checkout --detach origin/main' || cmd.startsWith('checkout -B feat feat-rescued-')) return '';
    if (cmd === 'cherry origin/main oldsha') {
      if (o.cherryFails) throw new Error('cherry unavailable');
      return '+ c1\n';
    }
    if (cmd === 'cherry-pick c1') throw new Error('cherry-pick conflict');
    if (cmd === 'cherry-pick --abort' || cmd === 'merge --abort') return '';
    if (cmd === 'merge --no-commit --no-ff oldsha') throw new Error('merge conflict');
    throw new Error(`unexpected git call in test: ${cmd}`);
  };
  run.calls = calls;
  return run;
}

const args = (run, taskId) => [{ run, name: 'feat', remote: 'origin/feat', mainBranch: 'main' }, taskId];

test('shared-docs-only rebase conflict is resolved and the rebase continues', () => {
  const run = scripted({ unmerged: [SHARED] });
  assert.doesNotThrow(() => prepareStackedBranch(...args(run)));
  assert.ok(run.calls.includes(`checkout --theirs ${SHARED}`));
  assert.ok(run.calls.includes('rebase --continue'));
  assert.ok(!run.calls.includes('cherry origin/main oldsha'), 'no cherry-pick fallback needed');
});

test('a non-shared path aborts and throws StackedRebuildFailure with the taskId', () => {
  const run = scripted({ unmerged: ['src/x.js'] });
  assert.throws(() => prepareStackedBranch(...args(run, 'HUB1342')), (err) =>
    err instanceof StackedRebuildFailure && err.taskId === 'HUB1342' && err.conflictingPaths.includes('src/x.js'));
});

test('an unmerged set that does not shrink aborts with a no-progress reason', () => {
  const run = scripted({
    unmerged: [SHARED, 'docs/candidates/arch-import-candidates.md'],
    continueFails: true,
    cherryFails: true,
  });
  assert.throws(() => prepareStackedBranch(...args(run)), (err) =>
    err instanceof StackedRebuildFailure && /no progress/.test(err.reason));
});

test('a failing rebase --abort is present in the thrown StackedRebuildFailure', () => {
  const abortError = new Error('abort boom');
  const run = scripted({ unmerged: ['src/x.js'], abortError });
  assert.throws(() => prepareStackedBranch(...args(run)), (err) =>
    err instanceof StackedRebuildFailure && err.rebaseAbortError === abortError);
  assert.ok(!run.calls.includes('cherry origin/main oldsha'), 'fallback not stacked on a half-aborted rebase');
});

test('a call with no taskId still works and reports taskId as null', () => {
  const run = scripted({ unmerged: ['src/x.js'] });
  assert.throws(() => prepareStackedBranch(...args(run)), (err) =>
    err instanceof StackedRebuildFailure && err.taskId === null);
});
