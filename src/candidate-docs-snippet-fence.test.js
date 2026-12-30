'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { renderCandidateSection, snippetMismatch } = require('./candidate-docs.js');

const c = { title: 'Example', strength: 'Strong', body: 'Problem: x' };

test('renderCandidateSection keeps a three-backtick fence when the snippet has no backticks', () => {
  const out = renderCandidateSection(c, 'AC-1', { snippet: 'const x = 1;' });
  assert.ok(out.includes('Snippet:\n```\nconst x = 1;\n```\n'), out);
});

test('renderCandidateSection widens the fence past a three-backtick run in the snippet', () => {
  const snippet = 'const t = ```inner```;';
  const out = renderCandidateSection(c, 'AC-2', { snippet });
  assert.ok(out.includes('Snippet:\n````\n' + snippet + '\n````\n'), out);
});

test('renderCandidateSection widens the fence past a four-backtick run in the snippet', () => {
  const snippet = 'a ```` b';
  const out = renderCandidateSection(c, 'AC-3', { snippet });
  assert.ok(out.includes('Snippet:\n`````\n' + snippet + '\n`````\n'), out);
});

test('snippetMismatch reads a widened fence from the candidate body', () => {
  const snippet = 'const t = ```x```;';
  const body = 'Snippet:\n````\n' + snippet + '\n````\nProblem: y';
  assert.equal(snippetMismatch({ body }, snippet), null);
  assert.notEqual(snippetMismatch({ body }, 'something else entirely'), null);
});
