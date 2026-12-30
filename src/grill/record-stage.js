'use strict';

// Grill stage 4 (FF-2): record - parse answers, append to decisions.md, store in cases.jsonl, queue next frontier.
// Reads the current round file, parses owner's answers (yes/no/free text per question),
// appends decisions to features/<slug>/grill/decisions.md with the owner's words,
// stores each (question, kind, recommendation, answer) as a labelled case in features/<slug>/grill/cases.jsonl,
// then queues the next frontier; when a frontier run finds no open question it writes 'frontier empty'
// and queues the items stage.

const fs = require('node:fs');
const path = require('node:path');

function readIfExists(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return '';
    throw err;
  }
}

function parseRoundFile(roundText) {
  const questions = [];
  const lines = roundText.split('\n');
  let currentQ = null;

  for (const line of lines) {
    const qMatch = line.match(/^❓\s*Q(\d+)\s*-\s*(.+?):\s*(.+)$/);
    if (qMatch) {
      if (currentQ) questions.push(currentQ);
      currentQ = {
        n: parseInt(qMatch[1], 10),
        title: qMatch[2].trim(),
        body: qMatch[3].trim(),
        recommendation: '',
        answer: '',
      };
      continue;
    }
    const recMatch = line.match(/^\s*➡️\s*Recommended answer:\s*(.+)$/);
    if (recMatch && currentQ) {
      currentQ.recommendation = recMatch[1].trim();
      continue;
    }
    const ansMatch = line.match(/^\s*✅\s*Owner's answer:\s*(.+)$/);
    if (ansMatch && currentQ) {
      currentQ.answer = ansMatch[1].trim();
      continue;
    }
    const ansNoMatch = line.match(/^\s*❌\s*Owner's answer:\s*(.+)$/);
    if (ansNoMatch && currentQ) {
      currentQ.answer = ansNoMatch[1].trim();
      continue;
    }
  }
  if (currentQ) questions.push(currentQ);
  return questions;
}

function classifyAnswer(answer, recommendation) {
  const lower = answer.toLowerCase();
  if (lower === 'yes' || lower === '✅' || lower === 'accepted') {
    return 'yes';
  }
  if (lower === 'no' || lower === '❌' || lower === 'rejected') {
    return 'no';
  }
  return 'free';
}

function appendDecision(decisionsText, q) {
  const kind = classifyAnswer(q.answer, q.recommendation);
  const lines = [
    '',
    `## Q${q.n}: ${q.title}`,
    `**Question:** ${q.body}`,
    `**Recommendation:** ${q.recommendation}`,
    `**Answer (${kind}):** ${q.answer}`,
    '',
  ];
  return decisionsText + lines.join('\n');
}

function appendCase(casesPath, q) {
  const kind = classifyAnswer(q.answer, q.recommendation);
  const caseObj = {
    question: q.body,
    kind,
    recommendation: q.recommendation,
    answer: q.answer,
    title: q.title,
    n: q.n,
  };
  const line = JSON.stringify(caseObj) + '\n';
  fs.appendFileSync(casesPath, line, 'utf8');
}

// opts: { slug, featuresRoot, roundFile, onAnswers(answers), queueNextFrontier() -> Promise<void> }
async function runRecordStage(opts = {}) {
  const { slug, featuresRoot, roundFile, onAnswers, queueNextFrontier } = opts;
  if (typeof slug !== 'string' || !slug || path.basename(slug) !== slug) {
    throw new Error('grill record: a plain feature slug is required');
  }
  if (!featuresRoot) throw new Error('grill record: featuresRoot is required');
  if (!roundFile || !fs.existsSync(roundFile)) {
    throw new Error(`grill record: round file not found at ${roundFile}`);
  }
  if (typeof onAnswers !== 'function') {
    throw new Error('grill record: an onAnswers callback is required');
  }
  if (typeof queueNextFrontier !== 'function') {
    throw new Error('grill record: a queueNextFrontier callback is required');
  }

  const roundText = readIfExists(roundFile);
  const questions = parseRoundFile(roundText);

  if (questions.length === 0) {
    throw new Error('grill record: no questions found in round file');
  }

  // Parse answers from the round file (or from onAnswers if provided separately)
  const answers = await onAnswers(questions);

  // Append to decisions.md
  const dir = path.join(featuresRoot, slug, 'grill');
  const decisionsPath = path.join(dir, 'decisions.md');
  const decisionsText = readIfExists(decisionsPath);
  let newDecisions = decisionsText;
  for (const q of answers) {
    newDecisions = appendDecision(newDecisions, q);
  }
  fs.writeFileSync(decisionsPath, newDecisions, 'utf8');

  // Append to cases.jsonl
  const casesPath = path.join(dir, 'cases.jsonl');
  for (const q of answers) {
    appendCase(casesPath, q);
  }

  // Queue next frontier
  await queueNextFrontier();

  return { recorded: answers.length, decisionsPath, casesPath };
}

module.exports = { runRecordStage, parseRoundFile, classifyAnswer };
