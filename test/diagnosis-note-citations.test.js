'use strict';
// Checks the path:line citations in sections 1 and 2 of the pending apply-retry design note against the live source tree.
// The note cites source lines by hand. Any edit to a cited file moves its lines, so the note must be updated in the same
// change; this test fails until it is. Judging whether the diagnosis is correct stays manual. The unmeasured ages and the
// open DNS/timeout discrepancy stay in the note as later work and are not tested here.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const NOTE_DIR = path.join(ROOT, 'docs', 'design-notes');

// Symbol each citation in sections 1 and 2 must name. A bare :N citation inherits the path of the nearest full citation before it in its bullet.
const EXPECTED = {
  'src/apply-retry-check.js:48': 'isApplyFailure',
  'src/apply-retry-check.js:200': 'applyRetryCheck',
  'src/apply-retry-check.js:496': 'recordModelOutcome',
  'src/apply-retry-check.js:497': 'appendHistoryEvent',
  'src/apply-retry-check.js:500': 'newPath',
  'src/apply-retry-check.js:501': 'mkdirSync',
  'src/apply-retry-check.js:504': 'unlinkSync',
  'src/next-claimable-task.js:272': 'hold',
  'src/next-claimable-task.js:274': 'supersededNote',
  'src/next-claimable-task.js:103': 'supersededNote',
  'src/next-claimable-task.js:228': 'coreGate',
  'src/next-claimable-task.js:294': 'taskMatchesScope',
  'src/next-claimable-task.js:295': 'scopeSkipReason',
  'src/next-claimable-task.js:279': 'pinnedWorker',
  'src/lib/source-scope.js:55': 'sourceEligibleHere',
  'src/lib/source-scope.js:32': 'activeRepoIsCore',
  'src/lane-scope-filter.js:25': 'taskMatchesScope',
  'src/lane-scope-filter.js:58': 'scopeSkipReason',
};

function findNoteText() {
  const names = fs.readdirSync(NOTE_DIR).filter((n) => /^pending-.*-unclaimed\.md$/.test(n));
  assert.equal(names.length, 1, 'expected exactly one design note matching the pattern');
  return fs.readFileSync(path.join(NOTE_DIR, names[0]), 'utf8');
}

function sectionOneAndTwo(text) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.startsWith('## 1.'));
  const end = lines.findIndex((l) => l.startsWith('## 3.'));
  if (start < 0 || end <= start) return [];
  return lines.slice(start, end);
}

function parseCitations(lines) {
  const out = [];
  const re = /`(?:(src\/[\w./-]+\.js):(\d+)|:(\d+))`/g;
  for (const line of lines) {
    if (!line.startsWith('- ')) continue;
    let currentPath = null;
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(line))) {
      if (m[1]) {
        currentPath = m[1];
        out.push({ key: m[1] + ':' + m[2], text: m[0], bullet: line });
      } else {
        out.push({ key: currentPath ? currentPath + ':' + m[3] : null, text: m[0], bullet: line });
      }
    }
  }
  return out;
}

function checkNote(text, root) {
  const failures = [];
  const cites = parseCitations(sectionOneAndTwo(text));
  if (cites.length < 15) {
    failures.push('found ' + cites.length + ' citations in sections 1 and 2; expected at least 15');
  }
  const keys = cites.map((c) => c.key);
  for (const c of cites) {
    if (c.key === null) failures.push('bare citation ' + c.text + ' has no path before it in its bullet');
  }
  for (const key of keys) {
    if (key && !(key in EXPECTED)) failures.push('citation ' + key + ' is not one of the expected citations');
  }
  for (const key of Object.keys(EXPECTED)) {
    if (!keys.includes(key)) failures.push('expected citation ' + key + ' is missing from sections 1 and 2');
  }
  for (const c of cites) {
    if (!c.key || !(c.key in EXPECTED)) continue;
    const sym = EXPECTED[c.key];
    const idx = c.key.lastIndexOf(':');
    const file = c.key.slice(0, idx);
    const lineNo = Number(c.key.slice(idx + 1));
    const abs = path.join(root, file);
    if (!fs.existsSync(abs)) {
      failures.push(c.text + ': path ' + file + ' does not exist');
      continue;
    }
    const src = fs.readFileSync(abs, 'utf8').split('\n');
    if (lineNo < 1 || lineNo > src.length) {
      failures.push(c.key + ': line ' + lineNo + ' is outside the file (' + src.length + ' lines)');
      continue;
    }
    const word = new RegExp('\\b' + sym + '\\b');
    if (!word.test(src[lineNo - 1])) failures.push(c.key + ': token ' + sym + ' is not on that line');
    if (!word.test(c.bullet)) failures.push(c.key + ': the note bullet does not name ' + sym);
  }
  return failures;
}

test('every path:line citation in sections 1 and 2 resolves in the live tree', () => {
  assert.deepEqual(checkNote(findNoteText(), ROOT), []);
});

test('the checker rejects mutated copies of the note', () => {
  const text = findNoteText();
  const mutants = {
    'shifted line': text.replace('src/apply-retry-check.js:500`', 'src/apply-retry-check.js:499`'),
    'renamed token': text.replace('recordModelOutcome({ callId', 'recordModelOutcomeX({ callId'),
    'missing path': text.replace('src/apply-retry-check.js:48`', 'src/does-not-exist.js:48`'),
  };
  for (const [name, mutated] of Object.entries(mutants)) {
    assert.notEqual(mutated, text, name + ': the mutation did not change the note');
    assert.ok(checkNote(mutated, ROOT).length > 0, name + ': mutated note was accepted');
  }
});
