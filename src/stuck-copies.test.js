'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { recordAfterMerge, listStuckCopies, statePath } = require('./stuck-copies.js');

function tempState() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-copies-test-'));
}

// Fake git: answers by joined args. Records every call so tests can check none is a write.
function fakeGit(answers) {
  const calls = [];
  const fn = (args) => {
    calls.push(args);
    const key = args.join(' ');
    for (const [prefix, answer] of answers) {
      if (key.startsWith(prefix)) {
        if (answer instanceof Error) throw answer;
        return answer;
      }
    }
    throw new Error(`unexpected git call: ${key}`);
  };
  fn.calls = calls;
  return fn;
}

function copyAnswers({ ahead, behind, remote = 'origin\n', shortIds = 'abc1234\ndef5678\n' }) {
  return [
    ['remote', remote],
    ['symbolic-ref', 'master\n'],
    ['rev-list', `${behind}\t${ahead}\n`],
    ['log', shortIds],
  ];
}

const T1 = '2027-01-01T00:00:00.000Z';
const T2 = '2027-01-02T00:00:00.000Z';

test('ahead and behind both above zero gives a stuck record with counts, since and unpushed short ids', () => {
  const stateDir = tempState();
  const git = fakeGit(copyAnswers({ ahead: 1, behind: 30 }));
  const rec = recordAfterMerge('digest-forge', '/fake/repo', { stateDir, execGit: git, now: () => T1 });
  assert.equal(rec.state, 'stuck');
  assert.equal(rec.ahead, 1);
  assert.equal(rec.behind, 30);
  assert.equal(rec.since, T1);
  assert.deepEqual(rec.unpushedShortIds, ['abc1234', 'def5678']);
  assert.deepEqual(listStuckCopies(stateDir), [rec]);
});

test('the record is removed when the copy is level again', () => {
  const stateDir = tempState();
  recordAfterMerge('digest-forge', '/fake/repo', { stateDir, execGit: fakeGit(copyAnswers({ ahead: 1, behind: 2 })), now: () => T1 });
  assert.equal(listStuckCopies(stateDir).length, 1);
  const rec = recordAfterMerge('digest-forge', '/fake/repo', { stateDir, execGit: fakeGit(copyAnswers({ ahead: 0, behind: 0 })), now: () => T2 });
  assert.equal(rec, null);
  assert.deepEqual(listStuckCopies(stateDir), []);
});

test('an only-behind copy gets no record', () => {
  const stateDir = tempState();
  const rec = recordAfterMerge('stageforge', '/fake/repo', { stateDir, execGit: fakeGit(copyAnswers({ ahead: 0, behind: 5 })), now: () => T1 });
  assert.equal(rec, null);
  assert.deepEqual(listStuckCopies(stateDir), []);
});

test('an only-ahead copy gets no record', () => {
  const stateDir = tempState();
  const rec = recordAfterMerge('stageforge', '/fake/repo', { stateDir, execGit: fakeGit(copyAnswers({ ahead: 3, behind: 0 })), now: () => T1 });
  assert.equal(rec, null);
  assert.deepEqual(listStuckCopies(stateDir), []);
});

test('a copy that cannot be read gets an unknown record', () => {
  const stateDir = tempState();
  const git = fakeGit([
    ['remote', 'origin\n'],
    ['symbolic-ref', 'master\n'],
    ['rev-list', new Error('fatal: bad revision')],
  ]);
  const rec = recordAfterMerge('digest-forge', '/fake/repo', { stateDir, execGit: git, now: () => T1 });
  assert.equal(rec.state, 'unknown');
  assert.equal(rec.since, T1);
  assert.match(rec.error, /bad revision/);
  assert.equal(listStuckCopies(stateDir)[0].state, 'unknown');
});

test('a repo with no remote gets no record', () => {
  const stateDir = tempState();
  const rec = recordAfterMerge('local-only', '/fake/repo', { stateDir, execGit: fakeGit(copyAnswers({ ahead: 2, behind: 2, remote: '' })), now: () => T1 });
  assert.equal(rec, null);
  assert.deepEqual(listStuckCopies(stateDir), []);
});

test('since is kept across two stuck merges', () => {
  const stateDir = tempState();
  recordAfterMerge('digest-forge', '/fake/repo', { stateDir, execGit: fakeGit(copyAnswers({ ahead: 1, behind: 4 })), now: () => T1 });
  const second = recordAfterMerge('digest-forge', '/fake/repo', { stateDir, execGit: fakeGit(copyAnswers({ ahead: 1, behind: 9 })), now: () => T2 });
  assert.equal(second.since, T1);
  assert.equal(second.behind, 9);
});

test('recorded git calls contain no merge, reset, stash, push, fetch, checkout or commit', () => {
  const stateDir = tempState();
  const git = fakeGit(copyAnswers({ ahead: 1, behind: 4 }));
  recordAfterMerge('digest-forge', '/fake/repo', { stateDir, execGit: git, now: () => T1 });
  const banned = ['merge', 'reset', 'stash', 'push', 'fetch', 'checkout', 'commit', 'pull', 'rebase'];
  for (const args of git.calls) {
    assert.ok(!banned.includes(args[0]), `banned git command: ${args.join(' ')}`);
  }
  assert.ok(git.calls.length > 0);
});

test('the state file is written under the given state folder', () => {
  const stateDir = tempState();
  recordAfterMerge('digest-forge', '/fake/repo', { stateDir, execGit: fakeGit(copyAnswers({ ahead: 1, behind: 1 })), now: () => T1 });
  assert.ok(fs.existsSync(statePath(stateDir)));
  const data = JSON.parse(fs.readFileSync(statePath(stateDir), 'utf8'));
  assert.equal(data.version, 1);
  assert.equal(data.entries['digest-forge'].state, 'stuck');
});
