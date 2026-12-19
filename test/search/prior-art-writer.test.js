'use strict';
require('../../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writePriorArt } = require('../../src/search/prior-art-writer');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'prior-art-writer-'));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

test('status: failed when any source fails', () => {
  const tmp = makeTempDir();
  try {
    const queries = [
      { source: 'github', label: 'discover' },
      { source: 'npm', label: 'discover' },
    ];
    const results = {
      github: { status: 'done', rows: [{ name: 'foo', url: 'https://github.com/foo' }] },
      npm: { status: 'failed', rows: [] },
    };
    const { file, status } = writePriorArt({
      featuresRoot: tmp,
      slug: 'my-feature',
      isoDate: '2026-09-01T00:00:00.000Z',
      queries,
      results,
    });
    assert.equal(status, 'failed');
    assert.ok(fs.existsSync(file));
    const content = fs.readFileSync(file, 'utf8');
    assert.match(content, /^searched: 2026-09-01T00:00:00\.000Z status: failed$/m);
    assert.ok(content.includes('- github'));
    assert.ok(content.includes('- npm'));
    assert.ok(content.includes('- foo https://github.com/foo | label: learn | license:  | stars:  | last commit:  | reason: unreviewed'));
  } finally {
    cleanup(tmp);
  }
});

test('status: done when at least one source has rows', () => {
  const tmp = makeTempDir();
  try {
    const queries = [
      { source: 'github', label: 'discover' },
      { source: 'npm', label: 'discover' },
    ];
    const results = {
      github: { status: 'done', rows: [{ name: 'foo', url: 'https://github.com/foo' }] },
      npm: { status: 'done', rows: [] },
    };
    const { file, status } = writePriorArt({
      featuresRoot: tmp,
      slug: 'my-feature',
      isoDate: '2026-09-01T00:00:00.000Z',
      queries,
      results,
    });
    assert.equal(status, 'done');
    const content = fs.readFileSync(file, 'utf8');
    assert.match(content, /^searched: 2026-09-01T00:00:00\.000Z status: done$/m);
  } finally {
    cleanup(tmp);
  }
});

test('status: nothing-found when every source has zero rows', () => {
  const tmp = makeTempDir();
  try {
    const queries = [
      { source: 'github', label: 'discover' },
      { source: 'npm', label: 'discover' },
    ];
    const results = {
      github: { status: 'done', rows: [] },
      npm: { status: 'done', rows: [] },
    };
    const { file, status } = writePriorArt({
      featuresRoot: tmp,
      slug: 'my-feature',
      isoDate: '2026-09-01T00:00:00.000Z',
      queries,
      results,
    });
    assert.equal(status, 'nothing-found');
    const content = fs.readFileSync(file, 'utf8');
    assert.match(content, /^searched: 2026-09-01T00:00:00\.000Z status: nothing-found$/m);
  } finally {
    cleanup(tmp);
  }
});

test('queries block lists one source per line', () => {
  const tmp = makeTempDir();
  try {
    const queries = [
      { source: 'github', label: 'discover' },
      { source: 'npm', label: 'discover' },
      { source: 'pypi', label: 'discover' },
    ];
    const results = {
      github: { status: 'done', rows: [] },
      npm: { status: 'done', rows: [] },
      pypi: { status: 'done', rows: [] },
    };
    const { file } = writePriorArt({
      featuresRoot: tmp,
      slug: 'my-feature',
      isoDate: '2026-09-01T00:00:00.000Z',
      queries,
      results,
    });
    const content = fs.readFileSync(file, 'utf8');
    const queriesSection = content.match(/queries:\n((?:- .+\n)+)/);
    assert.ok(queriesSection, 'queries block should exist');
    const block = queriesSection[1];
    assert.ok(block.includes('- github'));
    assert.ok(block.includes('- npm'));
    assert.ok(block.includes('- pypi'));
  } finally {
    cleanup(tmp);
  }
});

test('row format with defaults and custom values', () => {
  const tmp = makeTempDir();
  try {
    const queries = [{ source: 'github', label: 'discover' }];
    const results = {
      github: {
        status: 'done',
        rows: [
          {
            name: 'react',
            url: 'https://github.com/facebook/react',
            label: 'ui',
            license: 'MIT',
            stars: 220000,
            lastCommit: '2026-08-30',
            reason: 'high stars',
          },
          {
            name: 'vanilla',
            url: 'https://github.com/user/vanilla',
          },
        ],
      },
    };
    const { file } = writePriorArt({
      featuresRoot: tmp,
      slug: 'my-feature',
      isoDate: '2026-09-01T00:00:00.000Z',
      queries,
      results,
    });
    const content = fs.readFileSync(file, 'utf8');
    // First row: all fields custom
    assert.ok(content.includes('- react https://github.com/facebook/react | label: ui | license: MIT | stars: 220000 | last commit: 2026-08-30 | reason: high stars'));
    // Second row: defaults applied
    assert.ok(content.includes('- vanilla https://github.com/user/vanilla | label: learn | license:  | stars:  | last commit:  | reason: unreviewed'));
  } finally {
    cleanup(tmp);
  }
});
