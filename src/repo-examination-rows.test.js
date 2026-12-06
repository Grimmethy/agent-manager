'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { readUseAdaptRows } = require('./repo-examination-rows.js');

const FIXTURE = [
  'searched: 2026-12-06 status: done',
  '',
  'queries:',
  '- github-repos: prior art query',
  '',
  'rows:',
  '- widget-lib https://github.com/acme/widget-lib | label: use | license: MIT | stars: 10 | last commit: 2026-01-01 | reason: does the job',
  '- other tool https://github.com/bob/other-tool | label: adapt | license: Apache-2.0 | stars: 5 | last commit: 2025-05-05 | reason: good base',
  '- learn only https://github.com/carol/learn-me | label: learn | license: MIT | stars: 1 | last commit: 2024-01-01 | reason: ideas',
  '- gl thing https://gitlab.com/dan/gl-thing | label: use | license: MIT | stars: 2 | last commit: 2025-02-02 | reason: not github',
  ''
].join('\n');

test('returns only use and adapt GitHub rows', () => {
  const rows = readUseAdaptRows(FIXTURE);
  assert.deepStrictEqual(rows, [
    { owner: 'acme', repo: 'widget-lib', name: 'widget-lib', url: 'https://github.com/acme/widget-lib', label: 'use' },
    { owner: 'bob', repo: 'other-tool', name: 'other tool', url: 'https://github.com/bob/other-tool', label: 'adapt' }
  ]);
});

test('learn rows are excluded', () => {
  const rows = readUseAdaptRows(FIXTURE);
  assert.ok(!rows.some((r) => r.label === 'learn'));
  assert.ok(!rows.some((r) => r.repo === 'learn-me'));
});

test('non-GitHub URLs are excluded', () => {
  const rows = readUseAdaptRows(FIXTURE);
  assert.ok(!rows.some((r) => r.url.includes('gitlab.com')));
});

test('text with no rows heading returns an empty array', () => {
  assert.deepStrictEqual(readUseAdaptRows('searched: 2026-12-06 status: nothing-found\n\nqueries:\n- github-repos: x\n'), []);
  assert.deepStrictEqual(readUseAdaptRows(''), []);
});
