const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { splitSections, digestSection, renderDiffForPrompt } = require('./review-file-digest.js');

test('splitSections preserves byte-for-byte content', () => {
  const diff = [
    'diff --git a/file1.txt b/file1.txt',
    'index 123..456 789',
    '--- a/file1.txt',
    '+++ b/file1.txt',
    '@@ -1,3 +1,5 @@',
    ' line1',
    '+added1',
    '+added2',
    ' line2',
    'diff --git a/file2.txt b/file2.txt',
    'index 789..012 345',
    '--- a/file2.txt',
    '+++ b/file2.txt',
    '@@ -1,2 +0,0 @@',
    '-old1',
    '-old2',
  ].join('\n');

  const sections = splitSections(diff);
  assert.equal(sections.length, 2);
  assert.equal(sections.join(''), diff);
});

test('splitSections handles empty input', () => {
  const sections = splitSections('');
  assert.equal(sections.length, 0);
});

test('splitSections handles single section', () => {
  const diff = 'diff --git a/file.txt b/file.txt\nindex 1..2 3\n--- a/file.txt\n+++ b/file.txt\n@@ -1,1 +1,1 @@\n-old\n+new\n';
  const sections = splitSections(diff);
  assert.equal(sections.length, 1);
  assert.equal(sections[0], diff);
});

test('digestSection returns correct lineCount, byteCount, sha256', () => {
  const section = [
    'diff --git a/test.txt b/test.txt',
    'index 123..456 789',
    '--- a/test.txt',
    '+++ b/test.txt',
    '@@ -1,3 +1,5 @@',
    ' line1',
    '+added1',
    '+added2',
    ' line2',
    '+added3',
  ].join('\n');

  const result = digestSection(section, 20);
  assert.equal(result.lineCount, section.split('\n').length);
  assert.equal(result.byteCount, Buffer.byteLength(section, 'utf8'));
  assert.equal(result.sha256, crypto.createHash('sha256').update(section).digest('hex'));
});

test('digestSection firstAdded excludes +++ lines', () => {
  const section = [
    'diff --git a/test.txt b/test.txt',
    '+++ b/test.txt',
    '@@ -1,1 +1,3 @@',
    '+new1',
    '+++ this should not be included',
    '+new2',
  ].join('\n');

  const result = digestSection(section, 20);
  assert.equal(result.firstAdded.length, 2);
  assert.equal(result.firstAdded[0], 'new1');
  assert.equal(result.firstAdded[1], 'new2');
});

test('digestSection firstAdded excludes FIND text from edit-form blocks', () => {
  const section = [
    'diff --git a/edit.txt b/edit.txt',
    '+++ b/edit.txt',
    '@@ -1,5 +1,7 @@',
    ' old1',
    'FIND:',
    '   find1',
    '   find2',
    '=====',
    '+added1',
    '+added2',
    '+added3',
  ].join('\n');

  const result = digestSection(section, 20);
  assert.equal(result.firstAdded.length, 3);
  for (const line of result.firstAdded) {
    assert.ok(!line.includes('find1'), `Line should not contain FIND text: ${line}`);
    assert.ok(!line.includes('find2'), `Line should not contain FIND text: ${line}`);
  }
});

test('digestSection respects firstLines limit', () => {
  const lines = ['diff --git a/test.txt b/test.txt', '+++ b/test.txt'];
  for (let i = 1; i <= 25; i++) {
    lines.push(`+line${i}`);
  }
  const section = lines.join('\n');

  const result = digestSection(section, 20);
  assert.equal(result.firstAdded.length, 20);
  assert.equal(result.firstAdded[0], 'line1');
  assert.equal(result.firstAdded[19], 'line20');
});

test('renderDiffForPrompt with limit and budget', () => {
  const smallSection = [
    'diff --git a/small.txt b/small.txt',
    '+++ b/small.txt',
    '@@ -1,1 +1,1 @@',
    '+small added',
  ].join('\n');

  const largeSection = [
    'diff --git a/large.txt b/large.txt',
    '+++ b/large.txt',
    '@@ -1,1 +1,100 @@',
  ];
  for (let i = 1; i <= 100; i++) {
    largeSection.push(`+large line ${i}`);
  }
  const largeSectionStr = largeSection.join('\n');

  const fullDiff = smallSection + '\n' + largeSectionStr;

  // With generous budget and limit, should include both
  const result1 = renderDiffForPrompt(fullDiff, { limit: 10, budget: 10000 });
  assert.ok(result1.includes('small.txt'));
  assert.ok(result1.includes('large.txt'));

  // With tight budget, should omit large section
  const result2 = renderDiffForPrompt(fullDiff, { limit: 10, budget: 100 });
  assert.ok(result2.includes('small.txt'));
  assert.ok(!result2.includes('large.txt'));
});

test('renderDiffForPrompt respects section limit', () => {
  const section1 = [
    'diff --git a/file1.txt b/file1.txt',
    '+++ b/file1.txt',
    '@@ -1,1 +1,1 @@',
    '+file1',
  ].join('\n');

  const section2 = [
    'diff --git a/file2.txt b/file2.txt',
    '+++ b/file2.txt',
    '@@ -1,1 +1,1 @@',
    '+file2',
  ].join('\n');

  const section3 = [
    'diff --git a/file3.txt b/file3.txt',
    '+++ b/file3.txt',
    '@@ -1,1 +1,1 @@',
    '+file3',
  ].join('\n');

  const diff = section1 + '\n' + section2 + '\n' + section3;

  // Limit to 2 sections
  const result = renderDiffForPrompt(diff, { limit: 2, budget: 10000 });
  assert.ok(result.includes('file1.txt'));
  assert.ok(result.includes('file2.txt'));
  assert.ok(result.includes('omitted'));
});

test('renderDiffForPrompt does not mutate input', () => {
  const diff = [
    'diff --git a/file.txt b/file.txt',
    '+++ b/file.txt',
    '@@ -1,1 +1,1 @@',
    '+added',
  ].join('\n');

  const inputCopy = diff;
  renderDiffForPrompt(diff, { limit: 1, budget: 1000 });
  assert.equal(diff, inputCopy);
});

test('renderDiffForPrompt throws on missing options', () => {
  assert.throws(() => renderDiffForPrompt('text'), /options/);
  assert.throws(() => renderDiffForPrompt('text', {}), /limit/);
  assert.throws(() => renderDiffForPrompt('text', { limit: 1 }), /budget/);
});

test('renderDiffForPrompt with large added file and small file', () => {
  // Create a large section with many added lines
  const largeLines = ['diff --git a/large.txt b/large.txt', '+++ b/large.txt'];
  for (let i = 1; i <= 50; i++) {
    largeLines.push(`+large line ${i}`);
  }
  const largeSection = largeLines.join('\n');

  // Small section
  const smallSection = [
    'diff --git a/small.txt b/small.txt',
    '+++ b/small.txt',
    '@@ -1,1 +1,1 @@',
    '+small',
  ].join('\n');

  // Large first, then small
  const diff1 = largeSection + '\n' + smallSection;
  const result1 = renderDiffForPrompt(diff1, { limit: 10, budget: 10000 });
  assert.ok(result1.includes('large.txt'));
  assert.ok(result1.includes('small.txt'));

  // Small first, then large
  const diff2 = smallSection + '\n' + largeSection;
  const result2 = renderDiffForPrompt(diff2, { limit: 10, budget: 10000 });
  assert.ok(result2.includes('small.txt'));
  assert.ok(result2.includes('large.txt'));
});

test('renderDiffForPrompt deleted sections pass through unchanged', () => {
  const deletedSection = [
    'diff --git a/deleted.txt b/deleted.txt',
    '+++ /dev/null',
    '@@ -1,3 +0,0 @@',
    '-line1',
    '-line2',
    '-line3',
  ].join('\n');

  const result = renderDiffForPrompt(deletedSection, { limit: 1, budget: 1000 });
  assert.equal(result, deletedSection);
});

test('sha256 matches hash of original section bytes', () => {
  const section = [
    'diff --git a/test.txt b/test.txt',
    '+++ b/test.txt',
    '@@ -1,1 +1,1 @@',
    '+new line',
  ].join('\n');

  const result = digestSection(section, 20);
  const expectedHash = crypto.createHash('sha256').update(section).digest('hex');
  assert.equal(result.sha256, expectedHash);
});
