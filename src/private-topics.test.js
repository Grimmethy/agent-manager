'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const pt = require('./private-topics.js');

const DEFAULTS = pt.loadPrivateTopics();

test('default config has exactly the five topics', () => {
  assert.deepEqual(DEFAULTS.map((t) => t.name).sort(),
    ['books', 'clients', 'property-forager', 'sales', 'taxharvest']);
  const dump = JSON.stringify(pt.DEFAULT_PRIVATE_TOPICS);
  for (const n of ['Zebediah', 'Quill', 'Smith']) assert.ok(!dump.includes(n));
});

test('matches by repo, path and text', () => {
  assert.deepEqual(pt.matchTopics({ repo: 'taxharvest', paths: [], text: '' }, DEFAULTS), ['taxharvest']);
  assert.deepEqual(pt.matchTopics({ repo: 'x', paths: ['/w/property-forager/a.js'], text: '' }, DEFAULTS), ['property-forager']);
  assert.deepEqual(pt.matchTopics({ repo: 'x', paths: [], text: 'update the Sales deck' }, DEFAULTS), ['sales']);
  assert.deepEqual(pt.matchTopics({ repo: 'x', paths: ['a.js'], text: 'nothing here' }, DEFAULTS), []);
});

test('word boundaries and case-insensitivity', () => {
  assert.deepEqual(pt.matchTopics({ text: 'my notebooks and salesforce' }, DEFAULTS), []);
  assert.deepEqual(pt.matchTopics({ text: 'BOOKS, then Clients.' }, DEFAULTS), ['books', 'clients']);
  assert.deepEqual(pt.matchTopics({ text: 'property_forager run' }, DEFAULTS), ['property-forager']);
});

test('custom topic list changes the tags; malformed config falls back', () => {
  const custom = pt.loadPrivateTopics(JSON.stringify([{ name: 'zeta', terms: ['zz top'] }]));
  assert.deepEqual(pt.tagsFor({ text: 'zz top and books' }, custom), ['private/zeta']);
  const origErr = console.error;
  console.error = () => {};
  try {
    assert.equal(pt.loadPrivateTopics('[not json').length, 5);
    assert.equal(pt.loadPrivateTopics('Bad Name!').length, 5);
  } finally { console.error = origErr; }
});

test('people detection is generic and returns a boolean only', () => {
  assert.equal(pt.detectPeople('had a call with Zebediah Quill about it'), true);
  assert.equal(pt.detectPeople('ask Dr. Quill'), true);
  assert.equal(pt.detectPeople('ping @zebby about it'), true);
  assert.equal(pt.detectPeople('install @anthropic-ai/sdk with Claude Code'), false);
  assert.equal(pt.detectPeople('fix the sweep in Agent Manager from Feature Forge'), false);
  assert.equal(pt.detectPeople('nothing named here'), false);
  const tags = pt.tagsFor({ text: 'told Zebediah Quill about taxharvest' }, DEFAULTS);
  assert.deepEqual(tags, ['private/people', 'private/taxharvest']);
  assert.ok(!tags.join(' ').includes('Zebediah'));
});

test('tagsFor fails closed when the tagger throws', () => {
  const origErr = console.error;
  console.error = () => {};
  try {
    const input = { get text() { throw new Error('boom'); } };
    assert.deepEqual(pt.tagsFor(input, DEFAULTS), ['private/unclassified']);
  } finally { console.error = origErr; }
});

test('isPrivateNote reads the union of Tags lines', () => {
  assert.equal(pt.isPrivateNote('# n\nTags: private/books\nbody'), true);
  assert.equal(pt.isPrivateNote('x\nTags: public/x\nTags: private/people\n'), true);
  assert.equal(pt.isPrivateNote('# plain note\nmentions private/books inline'), false);
  assert.equal(pt.isPrivateNote(''), false);
  assert.deepEqual(pt.parseTagsFromNote('Tags: b a\nTags: a c'), ['a', 'b', 'c']);
  assert.equal(pt.renderTagsLine([]), '');
  assert.equal(pt.isPrivate(['private/x']), true);
  assert.equal(pt.isPrivate(['x']), false);
});
