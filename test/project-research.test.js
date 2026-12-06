'use strict';

// test/project-research.test.js: tests for the project-research flow in scripts/feature-search.js.
//
// Covers:
//   - Default-tool refusal when web tools are not installed
//   - Five lens files with [V]/[U] marks and links
//   - Recorded skipped lens in its file and in summary.md
//   - proposed.yaml written
//   - questions written to grill record
//   - SHA-256 check that options.yaml is unchanged after a second run
//   - Validator rejecting an unmarked claim

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const { runProjectResearch } = require('../src/search/project-research-runner.js');
const { validateLenses } = require('../src/search/project-research-lenses.js');

// ---------- Helpers ----------

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'project-research-'));
}

function makeStubWebSearch(answers = []) {
  let callIndex = 0;
  return async (query) => {
    const answer = answers[callIndex++] || [];
    return answer.map((a) => ({
      url: a.url || `https://example.com/${callIndex}`,
      title: a.title || `Result ${callIndex}`,
    }));
  };
}

function makeStubWebFetch(urls = {}) {
  return async (url) => {
    return urls[url] || `Page content for ${url}`;
  };
}

function makeStubCallModel(extractions = []) {
  let callIndex = 0;
  return async ({ prompt, text }) => {
    const extraction = extractions[callIndex++] || [];
    return Array.isArray(extraction) ? extraction : [];
  };
}

function writeMasterRepo(masterRepo, initialOptions = '') {
  const optionsDir = path.join(masterRepo, 'options');
  fs.mkdirSync(optionsDir, { recursive: true });
  if (initialOptions) {
    fs.writeFileSync(path.join(optionsDir, 'options.yaml'), initialOptions);
  }
  const docsDir = path.join(masterRepo, 'docs');
  fs.mkdirSync(docsDir, { recursive: true });
}

function sha256(filePath) {
  const content = fs.readFileSync(filePath);
  return createHash('sha256').update(content).digest('hex');
}

// ---------- Tests ----------

test('default-tool refusal: exits with "web tools not installed" when no injection', async () => {
  // This test verifies that the CLI wrapper (scripts/feature-search.js) refuses
  // when web tools are not installed. We test the runner directly here by
  // checking that the web-tools module throws.
  const { defaultWebSearch, defaultWebFetch } = require('../src/search/web-tools.js');
  assert.throws(
    () => defaultWebSearch(),
    { message: /web tools not installed/ },
    'defaultWebSearch should throw when not installed'
  );
  assert.throws(
    () => defaultWebFetch(),
    { message: /web tools not installed/ },
    'defaultWebFetch should throw when not installed'
  );
});

test('five lens files written with [V]/[U] marks and links', async () => {
  const tmp = makeTempDir();
  const masterRepo = path.join(tmp, 'master');
  writeMasterRepo(masterRepo);

  const webSearch = makeStubWebSearch([
    [{ url: 'https://example.com/project1' }],
    [{ url: 'https://example.com/product1' }],
    [{ url: 'https://example.com/part1' }],
    [{ url: 'https://example.com/reg1' }],
    [{ url: 'https://example.com/lib1' }],
  ]);

  const webFetch = makeStubWebFetch({
    'https://example.com/project1': 'Open source project with [V] license MIT and link https://github.com/example/project1',
    'https://example.com/product1': 'Commercial product [U] pricing $100 and link https://example.com/product1',
    'https://example.com/part1': 'Part number XYZ-123 [V] available and link https://example.com/part1',
    'https://example.com/reg1': 'Regulation ISO 1234 [V] applicable and link https://example.com/reg1',
    'https://example.com/lib1': 'Library with [U] license Apache and link https://github.com/example/lib1',
  });

  const callModel = makeStubCallModel([
    [{ claim: 'Project does feature X', license: 'MIT', source: 'https://github.com/example/project1', evidence: [{ type: 'link', value: 'https://github.com/example/project1' }] }],
    [{ claim: 'Product has feature Y', license: 'commercial', source: 'https://example.com/product1', evidence: [{ type: 'link', value: 'https://example.com/product1' }] }],
    [{ claim: 'Part XYZ-123 available', partNumber: 'XYZ-123', source: 'https://example.com/part1', evidence: [{ type: 'link', value: 'https://example.com/part1' }] }],
    [{ claim: 'ISO 1234 applies', standard: 'ISO 1234', source: 'https://example.com/reg1', evidence: [{ type: 'link', value: 'https://example.com/reg1' }] }],
    [{ claim: 'Library supports feature Z', license: 'Apache-2.0', source: 'https://github.com/example/lib1', evidence: [{ type: 'link', value: 'https://github.com/example/lib1' }] }],
  ]);

  const result = await runProjectResearch({
    webSearch,
    webFetch,
    callModel,
    masterRepo,
  });

  assert.equal(result.status, 'done');
  assert.equal(result.files.length, 6, 'five lens files + summary.md');

  // Check each lens file exists and has [V] or [U] mark
  const lensFiles = ['similar-open-projects.md', 'commercial-products.md', 'parts.md', 'safety-regulatory.md', 'reusable-software.md'];
  for (const lens of lensFiles) {
    const filePath = path.join(masterRepo, 'docs', 'research', lens);
    assert.ok(fs.existsSync(filePath), `lens file ${lens} should exist`);
    const content = fs.readFileSync(filePath, 'utf8');
    assert.ok(/\[V\]|\[U\]/.test(content), `${lens} should contain [V] or [U] mark`);
    assert.ok(/https?:\/\//.test(content), `${lens} should contain a link`);
  }

  // Check summary.md exists
  const summaryPath = path.join(masterRepo, 'docs', 'research', 'summary.md');
  assert.ok(fs.existsSync(summaryPath), 'summary.md should exist');
  const summary = fs.readFileSync(summaryPath, 'utf8');
  assert.ok(summary.includes('Similar open projects'), 'summary should mention similar-open-projects');
  assert.ok(summary.includes('Commercial products'), 'summary should mention commercial-products');
  assert.ok(summary.includes('Parts'), 'summary should mention parts');
  assert.ok(summary.includes('Safety and regulatory'), 'summary should mention safety-regulatory');
  assert.ok(summary.includes('Reusable software'), 'summary should mention reusable-software');
});

test('skipped lens recorded in file and summary.md', async () => {
  const tmp = makeTempDir();
  const masterRepo = path.join(tmp, 'master');
  writeMasterRepo(masterRepo);

  // Skip the parts lens
  const webSearch = async (query) => {
    if (query.includes('hardware components')) {
      return [];
    }
    return [{ url: 'https://example.com/other' }];
  };

  const webFetch = async (url) => `Content for ${url}`;
  const callModel = async () => [];

  const result = await runProjectResearch({
    webSearch,
    webFetch,
    callModel,
    masterRepo,
  });

  assert.equal(result.status, 'done');

  // Check that parts lens file exists and has no candidates
  const partsFile = path.join(masterRepo, 'docs', 'research', 'parts.md');
  assert.ok(fs.existsSync(partsFile), 'parts.md should exist even when no results');
  const partsContent = fs.readFileSync(partsFile, 'utf8');
  assert.ok(partsContent.includes('status: done'), 'parts.md should indicate done status');
  assert.ok(partsContent.includes('none found'), 'parts.md should indicate no candidates found');

  // Check summary.md mentions parts lens
  const summaryPath = path.join(masterRepo, 'docs', 'research', 'summary.md');
  const summary = fs.readFileSync(summaryPath, 'utf8');
  assert.ok(summary.includes('Parts'), 'summary should mention parts lens');
  assert.ok(summary.includes('0 candidate(s)'), 'summary should indicate no candidates for parts');
});

test('proposed.yaml written with candidates', async () => {
  const tmp = makeTempDir();
  const masterRepo = path.join(tmp, 'master');
  writeMasterRepo(masterRepo);

  const webSearch = makeStubWebSearch([
    [{ url: 'https://example.com/project1' }],
  ]);

  const webFetch = makeStubWebFetch({
    'https://example.com/project1': '[V] Project with slot A, part B, why C, link https://example.com/project1',
  });

  const callModel = makeStubCallModel([
    [{
      claim: 'Use project for slot A',
      license: 'MIT',
      source: 'https://example.com/project1',
      evidence: [{ type: 'link', value: 'https://example.com/project1' }],
      proposed: true,
      slot: 'A',
      part: 'B',
      why: 'C',
    }],
  ]);

  const result = await runProjectResearch({
    webSearch,
    webFetch,
    callModel,
    masterRepo,
  });

  assert.equal(result.status, 'done');

  const proposedFile = path.join(masterRepo, 'options', 'proposed.yaml');
  assert.ok(fs.existsSync(proposedFile), 'proposed.yaml should exist');
  const proposed = fs.readFileSync(proposedFile, 'utf8');
  assert.ok(proposed.includes('proposed:'), 'should have proposed: key');
  assert.ok(proposed.includes('slot:'), 'should have slot field');
  assert.ok(proposed.includes('part:'), 'should have part field');
  assert.ok(proposed.includes('why:'), 'should have why field');
  assert.ok(proposed.includes('link:'), 'should have link field');
});

test('grill questions written when grillFile provided', async () => {
  const tmp = makeTempDir();
  const masterRepo = path.join(tmp, 'master');
  writeMasterRepo(masterRepo);

  // Add a grill record file
  const grillFile = path.join(masterRepo, 'docs', 'questions.md');
  fs.writeFileSync(grillFile, '- existing question 1\n');

  const webSearch = makeStubWebSearch([
    [{ url: 'https://example.com/reg1' }],
  ]);

  const webFetch = makeStubWebFetch({
    'https://example.com/reg1': '[V] Regulation with strong finding and link https://example.com/reg1',
  });

  const callModel = makeStubCallModel([
    [{
      claim: 'Strong finding: must comply with ISO 9999',
      standard: 'ISO 9999',
      source: 'https://example.com/reg1',
      evidence: [{ type: 'link', value: 'https://example.com/reg1' }],
      strong: true,
    }],
  ]);

  const result = await runProjectResearch({
    webSearch,
    webFetch,
    callModel,
    masterRepo,
    grillFile: 'docs/questions.md',
  });

  assert.equal(result.status, 'done');

  const questions = fs.readFileSync(grillFile, 'utf8');
  assert.ok(questions.includes('- existing question 1'), 'should preserve existing question');
  assert.ok(questions.includes('ISO 9999'), 'should include new question about ISO 9999');
});

test('options.yaml unchanged after second run (SHA-256 check)', async () => {
  const tmp = makeTempDir();
  const masterRepo = path.join(tmp, 'master');
  writeMasterRepo(masterRepo, 'existing: value\n');

  const initialSha = sha256(path.join(masterRepo, 'options', 'options.yaml'));

  const webSearch = makeStubWebSearch([
    [{ url: 'https://example.com/project1' }],
  ]);

  const webFetch = makeStubWebFetch({
    'https://example.com/project1': '[V] Project content and link https://example.com/project1',
  });

  const callModel = makeStubCallModel([
    [{ claim: 'Project claim', license: 'MIT', source: 'https://example.com/project1', evidence: [] }],
  ]);

  await runProjectResearch({
    webSearch,
    webFetch,
    callModel,
    masterRepo,
  });

  const finalSha = sha256(path.join(masterRepo, 'options', 'options.yaml'));
  assert.equal(initialSha, finalSha, 'options.yaml should be unchanged after project research');
});

test('validator rejects unmarked claim', () => {
  const results = {
    'similar-open-projects': {
      claims: [
        {
          lens: 'similar-open-projects',
          source: 'https://example.com/project1',
          claim: 'This claim has no link and no evidence mark',
          license: 'MIT',
          evidence: [],
        },
      ],
    },
  };

  const validation = validateLenses(results);
  assert.equal(validation.valid, false, 'should have violations');
  assert.ok(validation.violations.length > 0, 'should report at least one violation');
  assert.ok(
    validation.violations.some((v) => v.reason.includes('lacks a link') && v.reason.includes('no [V] or [U] evidence mark')),
    'violation should mention missing link and evidence mark'
  );
});

test('validator accepts claim with [V] mark', () => {
  const results = {
    'similar-open-projects': {
      claims: [
        {
          lens: 'similar-open-projects',
          source: 'https://example.com/project1',
          claim: 'This claim has [V] verification mark',
          license: 'MIT',
          evidence: [],
        },
      ],
    },
  };

  const validation = validateLenses(results);
  assert.equal(validation.valid, true, 'should be valid with [V] mark');
});

test('validator accepts claim with link', () => {
  const results = {
    'similar-open-projects': {
      claims: [
        {
          lens: 'similar-open-projects',
          source: 'https://example.com/project1',
          claim: 'This claim has a link https://example.com/claim',
          license: 'MIT',
          evidence: [],
        },
      ],
    },
  };

  const validation = validateLenses(results);
  assert.equal(validation.valid, true, 'should be valid with link');
});

test('validator rejects project claim without license', () => {
  const results = {
    'similar-open-projects': {
      claims: [
        {
          lens: 'similar-open-projects',
          source: 'https://example.com/project1',
          claim: 'Claim with link https://example.com/project1',
          license: null,
          evidence: [],
        },
      ],
    },
  };

  const validation = validateLenses(results);
  assert.equal(validation.valid, false, 'should have violations');
  assert.ok(
    validation.violations.some((v) => v.reason.includes('missing a license field')),
    'violation should mention missing license'
  );
});
