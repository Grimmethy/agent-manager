const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const lead = require('./known-lead-check.js');

const KNOWN = Array.from({ length: 942 }, (_, i) => 'https://github.com/o/repo' + i);
const row = (u) => '- ' + u + '\n';

test('normalizeUrl ignores scheme, www, case, query, trailing slash and .git', () => {
  assert.equal(lead.normalizeUrl('https://www.GitHub.com/o/repo5.git'), lead.normalizeUrl('github.com/o/repo5'));
  assert.equal(lead.normalizeUrl('www.GitHub.com'), 'github.com');
  assert.equal(lead.normalizeUrl('https://github.com/o/repo/?a=1'), 'github.com/o/repo');
  assert.notEqual(lead.normalizeUrl('github.com/o/repo1'), lead.normalizeUrl('github.com/o/repo2'));
});

test('handedInUrls skips excluded sections and lines that were not added', () => {
  const diff = [
    'diff --git a/leads.md b/leads.md',
    '--- a/leads.md',
    '+++ b/leads.md',
    '@@ -1,6 +1,9 @@',
    ' # Leads',
    '+https://github.com/a/one',
    ' ## Excluded',
    '+https://github.com/a/two',
    ' ## Found',
    '+https://github.com/a/three',
    ' some text https://github.com/a/context',
    '-https://github.com/a/removed',
    'diff --git a/code.js b/code.js',
    '--- /dev/null',
    '+++ b/code.js',
    '@@ -0,0 +1 @@',
    '+https://github.com/a/js',
  ].join('\n');
  assert.deepEqual(lead.handedInUrls(diff), ['https://github.com/a/one', 'https://github.com/a/three']);
});

test('rawText or no known list gives null and empty notes', () => {
  const withText = { promptContext: { rawText: 'do it', knownUrls: KNOWN } };
  assert.equal(lead.checkKnownLeads(withText, '.'), null);
  assert.equal(lead.knownLeadPromptNote(withText), '');
  assert.equal(lead.knownLeadFollowUpNote(withText), '');
  const noList = { promptContext: {} };
  assert.equal(lead.checkKnownLeads(noList, '.'), null);
  assert.equal(lead.knownLeadPromptNote(noList), '');
});

test('prompt note names the known count when there is no request text', () => {
  assert.match(lead.knownLeadPromptNote({ promptContext: { knownUrls: KNOWN } }), /942/);
});

test('checkKnownLeads counts only handed-in matches in a 942-entry list', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'known-lead-'));
  try {
    const opts = { cwd: dir, stdio: 'ignore' };
    execFileSync('git', ['init', '-q'], opts);
    execFileSync('git', ['config', 'user.name', 'placeholder'], opts);
    execFileSync('git', ['config', 'user.email', 'placeholder@example.invalid'], opts);
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], opts);
    fs.writeFileSync(path.join(dir, 'old.md'), '# Leads\n' + KNOWN.slice(0, 899).map(row).join(''));
    execFileSync('git', ['add', '-A'], opts);
    execFileSync('git', ['commit', '-q', '-m', 'init'], opts);
    fs.appendFileSync(path.join(dir, 'old.md'), row(KNOWN[899]) + '\n## Rejected\n' + row(KNOWN[5]));
    fs.writeFileSync(path.join(dir, 'new.md'), '# New\n' + row(KNOWN[941]));
    const r = lead.checkKnownLeads({ promptContext: { knownUrls: KNOWN } }, dir);
    assert.equal(r.error, undefined);
    assert.equal(r.known, 942);
    assert.equal(r.handedIn, 2);
    assert.deepEqual(r.matches.sort(), [KNOWN[899], KNOWN[941]].sort());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('checkKnownLeads returns an error and does not throw outside a git repo', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'known-lead-nogit-'));
  try {
    const r = lead.checkKnownLeads({ promptContext: { knownUrls: KNOWN } }, dir);
    assert.equal(typeof r.error, 'string');
    assert.ok(r.error.length <= 160);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('knownLeadResultLine labels NOT RUN, FAIL and PASS', () => {
  assert.match(lead.knownLeadResultLine(null), /^NOT RUN/);
  assert.match(lead.knownLeadResultLine({ error: 'boom' }), /^NOT RUN/);
  assert.match(lead.knownLeadResultLine({ known: 3, handedIn: 2, matches: ['https://github.com/a/x'] }), /^FAIL/);
  assert.match(lead.knownLeadResultLine({ known: 3, handedIn: 2, matches: [] }), /^PASS/);
});
