'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { saveAnswer, findAnswers, ledgerPath } = require('./question-answers.js');

function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'question-answers-'));
  assert.ok(dir.startsWith(os.tmpdir() + path.sep), 'the scratch pipeline must be a temp folder');
  return dir;
}

function lines(pipelineDir) {
  const file = ledgerPath(pipelineDir);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim());
}

test('saveAnswer appends exactly one NDJSON line with question, answer, by, basis and a timestamp', () => {
  const pipelineDir = scratch();
  saveAnswer({ question: 'Which branch do I merge into?', answer: 'Merge into master.', by: 'ceo (local)', basis: 'P-2', pipelineDir });
  const got = lines(pipelineDir);
  assert.strictEqual(got.length, 1);
  const entry = JSON.parse(got[0]);
  assert.strictEqual(entry.question, 'Which branch do I merge into?');
  assert.strictEqual(entry.answer, 'Merge into master.');
  assert.strictEqual(entry.by, 'ceo (local)');
  assert.strictEqual(entry.basis, 'P-2');
  assert.ok(!Number.isNaN(Date.parse(entry.at)), 'at is an ISO timestamp');
});

test('saveAnswer throws synchronously when the ledger location cannot be written', () => {
  const pipelineDir = scratch();
  // The 'instances' folder is a regular file, so the ledger folder cannot be created. This fails for root too, unlike a read-only mode.
  fs.writeFileSync(path.join(pipelineDir, 'instances'), 'not a folder');
  assert.throws(
    () => saveAnswer({ question: 'q', answer: 'a', by: 'ceo', basis: '', pipelineDir }),
    (e) => e instanceof Error,
  );
});

test('findAnswers returns an empty list for a missing or empty ledger', () => {
  const pipelineDir = scratch();
  assert.deepStrictEqual(findAnswers('anything at all', { pipelineDir }), []);
  fs.mkdirSync(path.dirname(ledgerPath(pipelineDir)), { recursive: true });
  fs.writeFileSync(ledgerPath(pipelineDir), '');
  assert.deepStrictEqual(findAnswers('anything at all', { pipelineDir }), []);
});

test('a correction is a new line, findAnswers returns it, and nothing is removed', () => {
  const pipelineDir = scratch();
  saveAnswer({ question: 'Who approves the release notes?', answer: 'The dev manager.', by: 'dev-manager', basis: '', pipelineDir });
  const before = lines(pipelineDir).length;
  const original = fs.readFileSync(ledgerPath(pipelineDir), 'utf8');
  saveAnswer({ question: 'Who approves the release notes?', answer: 'The CEO, not the dev manager.', by: 'ceo', basis: 'correction', pipelineDir });
  assert.strictEqual(lines(pipelineDir).length, before + 1, 'the ledger has one more line');
  assert.ok(fs.readFileSync(ledgerPath(pipelineDir), 'utf8').startsWith(original), 'earlier lines are untouched');
  const found = findAnswers('who approves release notes', { pipelineDir });
  assert.strictEqual(found.length, 1);
  assert.strictEqual(found[0].answer, 'The CEO, not the dev manager.');
  assert.strictEqual(found[0].by, 'ceo');
});

test('findAnswers returns the closest matches best first and skips unrelated answers', () => {
  const pipelineDir = scratch();
  saveAnswer({ question: 'Which project runs next', answer: 'Round robin.', by: 'ceo', basis: '', pipelineDir });
  saveAnswer({ question: 'What colour is the logo', answer: 'Blue.', by: 'ceo', basis: '', pipelineDir });
  const found = findAnswers('which project runs next after the logo', { pipelineDir });
  assert.ok(found.length >= 1);
  assert.strictEqual(found[0].answer, 'Round robin.');
  assert.ok(found.every((f) => f.score > 0));
});

test('findAnswers throws and names the line number on a malformed line', () => {
  const pipelineDir = scratch();
  saveAnswer({ question: 'first question', answer: 'a', by: 'ceo', basis: '', pipelineDir });
  fs.appendFileSync(ledgerPath(pipelineDir), '{"question": "half a wri');
  assert.throws(
    () => findAnswers('first question', { pipelineDir }),
    (e) => /line 2\b/.test(e.message),
  );
});
