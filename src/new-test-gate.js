'use strict';

// Pure gate: a change to code must come with at least one new test.
// Assumptions (confirm with the owner):
//  - testPattern is a RegExp, or a string passed to new RegExp. The caller supplies it.
//  - A docs file is a changed file ending in .md, .txt or .rst (the only hard-coded values here).
//  - A test file is a changed file matching testPattern.
//  - A code file is any changed file that is neither a test file nor a docs file.
//  - A new test is a name in addedTestNames that is not in baseTestNames.

const DOCS_PATTERN = /\.(md|txt|rst)$/i;

function toNonGlobalRegExp(pattern) {
  if (pattern instanceof RegExp) {
    return new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''));
  }
  return new RegExp(pattern);
}

function assertArray(name, value) {
  if (!Array.isArray(value)) {
    throw new TypeError(`checkNewTestGate: ${name} must be an array`);
  }
}

function checkNewTestGate({ changedFiles, testPattern, addedTestNames, baseTestNames } = {}) {
  assertArray('changedFiles', changedFiles);
  assertArray('addedTestNames', addedTestNames);
  assertArray('baseTestNames', baseTestNames);
  if (testPattern === undefined || testPattern === null) {
    throw new TypeError('checkNewTestGate: testPattern is required');
  }

  const testRe = toNonGlobalRegExp(testPattern);
  const isTestFile = (file) => testRe.test(file);
  const isDocsFile = (file) => DOCS_PATTERN.test(file);

  const codeFiles = changedFiles.filter((file) => !isTestFile(file) && !isDocsFile(file));
  if (codeFiles.length === 0) return { ok: true };

  const base = new Set(baseTestNames);
  const newTests = addedTestNames.filter((name) => !base.has(name));
  if (newTests.length > 0) return { ok: true };

  return {
    ok: false,
    reason: `no new test for changed code: ${codeFiles.join(', ')}; add a test matching ${testRe.source}`,
  };
}

module.exports = { checkNewTestGate };
