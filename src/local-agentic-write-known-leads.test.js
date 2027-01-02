'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for the known-lead check (src/lib/known-lead-check.js). Each git case runs in a temp repo under os.tmpdir(); nothing touches the live repo or the network.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const lead = require('./lib/known-lead-check.js');

const KNOWN = Array.from({ length: 942 }, (_, i) => `https://github.com/o/repo${i}`);

function withRepo(initialLines, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kl-test-'));
  try {
    const g = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
    g('init', '-q');
    g('config', 'user.name', 'test');
    g('config', 'user.email', 'test@example.invalid');
    fs.writeFileSync(path.join(dir, 'leads.md'), initialLines.join('\n') + '\n');
    g('add', '-A');
    g('commit', '-q', '-m', 'base');
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('normalizeUrl folds scheme, www, case, query, trailing slash and .git', () => {
  assert.equal(lead.normalizeUrl('https://github.com/o/repo5'), 'github.com/o/repo5');
  assert.equal(lead.normalizeUrl('www.GitHub.com/o/repo5.git'), 'github.com/o/repo5');
  assert.equal(lead.normalizeUrl('http://github.com/o/repo5/?tab=1#x'), 'github.com/o/repo5');
  assert.notEqual(lead.normalizeUrl('github.com/o/repo5'), lead.normalizeUrl('github.com/o/repo6'));
});

test('handedInUrls reads only added lines of markdown files', () => {
  const diff = [
    'diff --git a/leads.md b/leads.md',
    '--- a/leads.md',
    '+++ b/leads.md',
    '@@ -1,1 +1,2 @@',
    ' existing https://github.com/o/repo1',
    '+new https://github.com/o/repo2',
    'diff --git a/x.js b/x.js',
    '--- a/x.js',
    '+++ b/x.js',
    '@@ -1 +1 @@',
    "+const u = 'https://github.com/o/repo3';",
  ].join('\n');
  assert.deepEqual(lead.handedInUrls(diff), ['https://github.com/o/repo2']);
});

test('handedInUrls skips added lines under an excluded heading', () => {
  const diff = [
    'diff --git a/leads.md b/leads.md',
    '--- a/leads.md',
    '+++ b/leads.md',
    '@@ -1,1 +1,4 @@',
    ' ## Excluded',
    '+https://github.com/o/repo7',
    ' ## New finds',
    '+https://github.com/o/repo8',
  ].join('\n');
  assert.deepEqual(lead.handedInUrls(diff), ['https://github.com/o/repo8']);
});

test('checkKnownLeads matches a tracked edit through www, case and .git, against a 942-entry list', () => {
  withRepo(['intro'], (dir) => {
    fs.appendFileSync(path.join(dir, 'leads.md'), '- found www.GitHub.com/o/repo5.git\n');
    const r = lead.checkKnownLeads({ id: 't1', promptContext: { knownUrls: KNOWN } }, dir);
    assert.equal(r.known, 942);
    assert.equal(r.handedIn, 1);
    assert.deepEqual(r.matches, ['www.GitHub.com/o/repo5.git']);
    assert.match(lead.knownLeadResultLine(r), /^FAIL: 1 handed-in lead\(s\) already known/);
  });
});

test('checkKnownLeads matches a new untracked markdown file, including a late entry of the list', () => {
  withRepo(['intro'], (dir) => {
    fs.writeFileSync(path.join(dir, 'new.md'), 'found https://github.com/o/repo899\n');
    const r = lead.checkKnownLeads({ id: 't2', promptContext: { knownUrls: KNOWN } }, dir);
    assert.equal(r.known, 942);
    assert.deepEqual(r.matches, ['https://github.com/o/repo899']);
  });
});

test('checkKnownLeads with no match gives a PASS line, and a check that cannot run gives NOT RUN', () => {
  withRepo(['intro'], (dir) => {
    fs.appendFileSync(path.join(dir, 'leads.md'), '- fresh https://example.com/fresh\n');
    const r = lead.checkKnownLeads({ id: 't3', promptContext: { knownUrls: KNOWN } }, dir);
    assert.deepEqual(r.matches, []);
    assert.match(lead.knownLeadResultLine(r), /^PASS: 1 handed-in lead\(s\) checked against 942 known; none already known\./);
  });
  const notRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'kl-norepo-'));
  try {
    const r = lead.checkKnownLeads({ id: 't4', promptContext: { knownUrls: KNOWN } }, notRepo);
    assert.ok(r.error);
    assert.match(lead.knownLeadResultLine(r), /^NOT RUN: known-lead check did not run/);
  } finally {
    fs.rmSync(notRepo, { recursive: true, force: true });
  }
});

test('a task with its own request text, or with no known list, gets no check, no prompt note and no follow-up', () => {
  const withText = { id: 't5', promptContext: { rawText: 'do it', knownUrls: KNOWN } };
  assert.equal(lead.checkKnownLeads(withText, os.tmpdir()), null);
  assert.equal(lead.knownLeadPromptNote(withText), '');
  assert.equal(lead.knownLeadFollowUpNote(withText), '');
  const noList = { id: 't6', promptContext: {} };
  assert.equal(lead.checkKnownLeads(noList, os.tmpdir()), null);
  assert.equal(lead.knownLeadPromptNote(noList), '');
});

test('knownLeadPromptNote states the size of the known list when there is one', () => {
  const note = lead.knownLeadPromptNote({ id: 't7', promptContext: { knownUrls: KNOWN } });
  assert.match(note, /^Already known leads: 942 URLs are on the known list\./);
  assert.ok(note.length <= 4000);
  assert.match(lead.knownLeadFollowUpNote({ id: 't7', promptContext: { knownUrls: KNOWN } }), /942 known URLs/);
});

test('knownLeadPromptNote includes the first URL but not the last URL, and stays under 4000 chars', () => {
  const note = lead.knownLeadPromptNote({ id: 't8', promptContext: { knownUrls: KNOWN } });
  // Should contain the first URL
  assert.ok(note.includes('https://github.com/o/repo0'), 'prompt note should include the first URL');
  // Should NOT contain the last URL (repo941)
  assert.ok(!note.includes('https://github.com/o/repo941'), 'prompt note should NOT include the last URL');
  // Should be at most 4000 characters
  assert.ok(note.length <= 4000, 'prompt note should be at most 4000 characters, got ' + note.length);
});

test('checkKnownLeads matches a URL near the end of a 942-entry list', () => {
  withRepo(['intro'], (dir) => {
    fs.appendFileSync(path.join(dir, 'leads.md'), '- found https://github.com/o/repo941\n');
    const r = lead.checkKnownLeads({ id: 't9', promptContext: { knownUrls: KNOWN } }, dir);
    assert.equal(r.known, 942);
    assert.equal(r.handedIn, 1);
    assert.deepEqual(r.matches, ['https://github.com/o/repo941']);
    assert.match(lead.knownLeadResultLine(r), /^FAIL: 1 handed-in lead\(s\) already known/);
  });
});

test('handedInUrls ignores removed lines and keeps only what the draft adds', () => {
  const diff = [
    'diff --git a/leads.md b/leads.md',
    '--- a/leads.md',
    '+++ b/leads.md',
    '@@ -1,1 +1,1 @@',
    '-https://github.com/o/repo9',
    '+https://github.com/o/repo10',
  ].join('\n');
  assert.deepEqual(lead.handedInUrls(diff), ['https://github.com/o/repo10']);
});
