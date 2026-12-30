'use strict';

// Saved answers (Feature Forge 'Questions and work go up a chain...', FF-3). Every answer a role gives is appended as one NDJSON line to
// <pipelineDir>/instances/question-answers.ndjson. Nothing is deleted: a later correction to the same question is a new line, and the
// latest line per question wins when reading.
//
// The ledger is owned by this file. Other code reaches it only through saveAnswer and findAnswers.
//
// A write failure throws at once to the caller (it is NOT best-effort). A malformed ledger line makes findAnswers throw and name the line.
// No model is used: matching is token overlap (Jaccard) on normalized text.
//
// Privacy: answers can hold personal detail, so the ledger stays under the pipeline dir and no answer text is logged.

const fs = require('fs');
const path = require('path');

const LEDGER_FILENAME = 'question-answers.ndjson';

function defaultPipelineDir(env = process.env) {
  return env.AGENT_MANAGER_PIPELINE_DIR || path.join(__dirname, '..');
}

function ledgerPath(pipelineDir) {
  return path.join(pipelineDir || defaultPipelineDir(), 'instances', LEDGER_FILENAME);
}

const text = (value) => (typeof value === 'string' ? value.trim() : '');

function need(value, what) {
  const t = text(value);
  if (!t) throw new Error(`question-answers: ${what} is required`);
  return t;
}

function normalize(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function tokens(s) {
  return new Set(normalize(s).split(' ').filter((t) => t.length > 1));
}

// Appends one answer. Throws synchronously if the ledger cannot be written. Returns the entry written.
function saveAnswer({ question, answer, by, basis, pipelineDir } = {}) {
  const entry = {
    at: new Date().toISOString(),
    question: need(question, 'question'),
    answer: need(answer, 'answer'),
    by: need(by, 'by'),
    basis: text(basis),
  };
  const file = ledgerPath(pipelineDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
  return entry;
}

// Every question's latest entry. A missing ledger is empty. A malformed line throws and names its line number.
function readLatest(pipelineDir) {
  const file = ledgerPath(pipelineDir);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  const latest = new Map();
  raw.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch (e) {
      throw new Error(`question-answers: malformed ledger line ${i + 1} in ${file}: ${e.message}`);
    }
    if (!entry || typeof entry.question !== 'string' || typeof entry.answer !== 'string') {
      throw new Error(`question-answers: ledger line ${i + 1} in ${file} is not an answer entry`);
    }
    latest.set(normalize(entry.question), entry);
  });
  return [...latest.values()];
}

// The saved answers closest to `questionText`, best first, each with a score in (0, 1]. No count cap.
function findAnswers(questionText, { pipelineDir } = {}) {
  const q = tokens(questionText);
  if (!q.size) return [];
  return readLatest(pipelineDir)
    .map((entry) => {
      const t = tokens(entry.question);
      let shared = 0;
      for (const word of q) if (t.has(word)) shared += 1;
      const union = q.size + t.size - shared;
      return { entry, score: union ? shared / union : 0 };
    })
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score || String(b.entry.at || '').localeCompare(String(a.entry.at || '')))
    .map((m) => ({ ...m.entry, score: m.score }));
}

module.exports = { saveAnswer, findAnswers, ledgerPath, LEDGER_FILENAME };
