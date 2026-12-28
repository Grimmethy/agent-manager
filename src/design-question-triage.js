'use strict';

// Pure design-question triage. The gates run in order and stop at the first
// one that settles. Every stop appends one NDJSON row through the injected
// ledger (an object with append(text)). Nothing here reads chain.json or the
// ledger file directly.

const fs = require('node:fs');
const path = require('node:path');

const Q1_TEXT = 'Is there anything to do?';
const Q3_TEXT = 'Is the open question a fact the repo can answer, and where?';

// `fact` ({ file, line, fact }) goes on the row and the result of an answered question only.
function stop(ledger, step, action, reason, quote, fact) {
  const row = {
    step,
    action,
    reason,
    quote: quote ? quote : null,
    at: new Date().toISOString(),
    ...(fact || {}),
  };
  ledger.append(JSON.stringify(row) + '\n');
  return { action, reason, ...(fact || {}) };
}

// True only when `file` is a relative path inside `root` and `fact` (the text the model quotes) stands on that line of it: a line number alone proves nothing.
function verifyFact(root, file, line, fact) {
  if (typeof root !== 'string' || !root) return false;
  if (typeof file !== 'string' || !file) return false;
  if (typeof fact !== 'string' || !fact.trim()) return false;
  if (!Number.isInteger(line) || line < 1) return false;
  if (path.isAbsolute(file)) return false;
  const abs = path.resolve(root, file);
  const rel = path.relative(path.resolve(root), abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  let text;
  try {
    if (!fs.statSync(abs).isFile()) return false;
    text = fs.readFileSync(abs, 'utf8');
  } catch (err) {
    return false;
  }
  const onLine = text.split('\n')[line - 1];
  return onLine !== undefined && onLine.includes(fact.trim());
}

async function runDesignQuestionTriage({ task, ask, registeredFor, isOwnerOnly, stalledCritical, ledger }) {
  const body = typeof task.body === 'string' ? task.body : '';
  const project = task.project ? task.project : '';

  // Gate 1: owner-only kind goes to the owner, no model call.
  if (task.reply && isOwnerOnly(task.reply.kind)) {
    return stop(ledger, 'owner', 'owner', 'owner-only kind: ' + task.reply.kind, null);
  }

  // Gate 2: a critical stalled task is never archived, no model call.
  if (stalledCritical != null) {
    return stop(ledger, 'skip-critical', 'skip-critical', 'critical stalled task is never archived', null);
  }

  // Q1: is there anything to do? The answer needs a verbatim quote from the body.
  let r1;
  try {
    r1 = await ask({ question: Q1_TEXT, body, task });
  } catch (err) {
    return stop(ledger, 'Q1', 'up', 'model error: ' + err.message, null);
  }
  const quote = r1 && typeof r1.quote === 'string' ? r1.quote : '';
  if (!quote || !body.includes(quote)) {
    return stop(ledger, 'Q1', 'up', 'quote missing or not verbatim in task body', quote);
  }
  const answer = String(r1.answer == null ? '' : r1.answer).trim().toLowerCase();
  if (answer === 'none') {
    // An archive suggestion needs a registered project, so an empty project
    // stays up even when the model says there is nothing to do.
    if (!project) {
      return stop(ledger, 'Q1', 'up', 'empty project: no registered repo to archive against', quote);
    }
    return stop(ledger, 'Q1', 'archive-suggested', 'nothing to do, quoted from task body', quote);
  }

  // Q2: is the project registered?
  if (!project) {
    return stop(ledger, 'Q2', 'up', 'empty project: no registered repo', quote);
  }
  const reg = registeredFor(project);
  if (!reg) {
    return stop(ledger, 'Q2', 'archive-suggested', 'project is not registered', quote);
  }

  // Q3: is the open question a fact the repo can answer, and where?
  let r3;
  try {
    r3 = await ask({ question: Q3_TEXT, body, task, repoRoot: reg.repoRoot });
  } catch (err) {
    return stop(ledger, 'Q3', 'up', 'model error: ' + err.message, quote);
  }
  const isFact = String(r3 && r3.answer != null ? r3.answer : '').trim().toLowerCase() === 'yes';
  if (!isFact) {
    return stop(ledger, 'Q3', 'up', 'not a fact the repo can answer', quote);
  }
  if (!verifyFact(reg.repoRoot, r3.file, r3.line, r3.fact)) {
    return stop(ledger, 'Q3', 'up', 'the quoted text does not stand on that file and line in the registered repo', quote);
  }
  return stop(ledger, 'Q3', 'answered', 'fact verified at file and line', quote, { file: r3.file, line: r3.line, fact: r3.fact.trim() });
}

module.exports = { runDesignQuestionTriage, Q1_TEXT, Q3_TEXT };
