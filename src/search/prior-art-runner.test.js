'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const { runPriorArtSearch } = require('./prior-art-runner');
const { readUseAdaptRows } = require('./read-use-adapt-rows');
const { buildExamTasks } = require('./build-exam-tasks');

test('readUseAdaptRows parses rows from prior-art.md', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prior-art-test-'));
  const filePath = path.join(tmpDir, 'prior-art.md');
  
  // Write a sample prior-art.md
  const content = `searched: 2026-01-01T00:00:00.000Z status: done

queries:
- github-repos
- npm

rows:
- example-repo https://github.com/example/repo | label: learn | license: MIT | stars: 100 | last commit: 2026-01-01 | reason: matches slug
- another-lib https://github.com/another/lib | label: adopt | license: Apache-2.0 | stars: 50 | last commit: 2026-01-02 | reason: high stars
`;
  fs.writeFileSync(filePath, content);
  
  const rows = readUseAdaptRows(filePath);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].name, 'example-repo');
  assert.equal(rows[0].url, 'https://github.com/example/repo');
  assert.equal(rows[0].label, 'learn');
  assert.equal(rows[1].name, 'another-lib');
  assert.equal(rows[1].license, 'Apache-2.0');
  
  fs.rmSync(tmpDir, { recursive: true });
});

test('readUseAdaptRows returns empty array for missing file', () => {
  const rows = readUseAdaptRows('/nonexistent/file.md');
  assert.equal(rows.length, 0);
});

test('buildExamTasks builds tasks from rows', () => {
  const rows = [
    { name: 'repo1', url: 'https://github.com/repo1', label: 'learn', license: 'MIT', stars: '100', lastCommit: '2026-01-01', reason: 'test' },
    { name: 'repo2', url: 'https://github.com/repo2', label: 'adopt', license: 'Apache', stars: '50', lastCommit: '2026-01-02', reason: 'test' },
  ];
  
  const tasks = buildExamTasks({
    feature: 'test-feature',
    rows,
    openTasks: [],
    analysisDir: '/tmp/analysis',
  });
  
  assert.equal(tasks.length, 2);
  assert.ok(tasks[0].id.startsWith('repo-exam-test-feature-'));
  assert.equal(tasks[0].domain, 'repo_examination');
  assert.equal(tasks[0].source, 'prior_art');
  assert.ok(tasks[0].title.includes('repo1'));
  assert.equal(tasks[0].promptContext.repoUrl, 'https://github.com/repo1');
});

test('buildExamTasks deduplicates by URL', () => {
  const rows = [
    { name: 'repo1', url: 'https://github.com/repo1', label: 'learn', license: 'MIT', stars: '100', lastCommit: '2026-01-01', reason: 'test' },
    { name: 'repo1-dup', url: 'https://github.com/repo1', label: 'adopt', license: 'Apache', stars: '50', lastCommit: '2026-01-02', reason: 'test' },
  ];
  
  const tasks = buildExamTasks({
    feature: 'test-feature',
    rows,
    openTasks: [],
    analysisDir: '/tmp/analysis',
  });
  
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].promptContext.repoName, 'repo1');
});

test('buildExamTasks skips already-open tasks', () => {
  const rows = [
    { name: 'repo1', url: 'https://github.com/repo1', label: 'learn', license: 'MIT', stars: '100', lastCommit: '2026-01-01', reason: 'test' },
  ];
  
  // First build tasks to get the actual ID
  const tasks1 = buildExamTasks({
    feature: 'test-feature',
    rows,
    openTasks: [],
    analysisDir: '/tmp/analysis',
  });
  
  const existingId = tasks1[0].id;
  const tasks2 = buildExamTasks({
    feature: 'test-feature',
    rows,
    openTasks: [existingId],
    analysisDir: '/tmp/analysis',
  });
  
  assert.equal(tasks2.length, 0);
});

test('runPriorArtSearch enqueues exam tasks when pipelineDir and writeTask provided', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prior-art-runner-test-'));
  const featuresRoot = path.join(tmpDir, 'features');
  const pipelineDir = path.join(tmpDir, 'pipeline');
  fs.mkdirSync(featuresRoot, { recursive: true });
  fs.mkdirSync(pipelineDir, { recursive: true });
  
  const enqueuedTasks = [];
  const writeTask = (dir, state, task) => {
    enqueuedTasks.push({ dir, state, task });
  };
  
  // Mock adapters that return results (runSource expects search() to return an array)
  const mockAdapters = {
    'test-source': {
      name: 'test-source',
      query: 'test-slug',
      search() {
        return [{ name: 'mock-repo', url: 'https://github.com/mock/repo', label: 'learn', license: 'MIT', stars: '10', lastCommit: '2026-01-01', reason: 'test' }];
      },
    },
  };
  
  const result = await runPriorArtSearch({
    featuresRoot,
    slug: 'test-slug',
    pipelineDir,
    writeTask,
    sleep: () => Promise.resolve(),
    now: () => new Date('2026-01-01T00:00:00Z').getTime(),
  }, mockAdapters);
  
  // Verify the prior-art file was written
  assert.ok(result.file);
  assert.equal(result.status, 'done');
  
  // Verify exam tasks were enqueued
  assert.equal(enqueuedTasks.length, 1);
  assert.equal(enqueuedTasks[0].state, 'pending');
  assert.ok(enqueuedTasks[0].task.id.startsWith('repo-exam-test-slug-'));
  assert.equal(enqueuedTasks[0].task.domain, 'repo_examination');
  
  fs.rmSync(tmpDir, { recursive: true });
});

test('runPriorArtSearch does not enqueue when pipelineDir or writeTask missing', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prior-art-runner-test-'));
  const featuresRoot = path.join(tmpDir, 'features');
  fs.mkdirSync(featuresRoot, { recursive: true });
  
  const enqueuedTasks = [];
  const writeTask = (dir, state, task) => {
    enqueuedTasks.push({ dir, state, task });
  };
  
  const mockAdapters = {
    'test-source': {
      name: 'test-source',
      query: 'test-slug',
      search() {
        return [{ name: 'mock-repo', url: 'https://github.com/mock/repo', label: 'learn', license: 'MIT', stars: '10', lastCommit: '2026-01-01', reason: 'test' }];
      },
    },
  };
  
  // Call without pipelineDir and writeTask
  const result = await runPriorArtSearch({
    featuresRoot,
    slug: 'test-slug',
    sleep: () => Promise.resolve(),
    now: () => new Date('2026-01-01T00:00:00Z').getTime(),
  }, mockAdapters);
  
  // Verify the prior-art file was written
  assert.ok(result.file);
  
  // Verify no tasks were enqueued
  assert.equal(enqueuedTasks.length, 0);
  
  fs.rmSync(tmpDir, { recursive: true });
});
