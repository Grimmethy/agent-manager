'use strict';

// Grill stage 2 (FF-2): frontier - generate numbered questions with recommended answers.
// Reads facts.md and decisions.md (if any) from features/<slug>/grill/, then calls the model
// to produce a round of questions. Each question has a recommended answer worded so "yes" accepts it.
// Writes to features/<slug>/grill/round-<n>.md and posts to the Feature Forge panel.
// The model is injected: the caller passes the Opus gateway call configured under G6.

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

function buildPrompt({ slug, facts, decisions }) {
  return [
    `You are generating a FRONTIER ROUND for a feature grill.`,
    `Read the facts and any prior decisions, then produce numbered questions.`,
    `Each question must have prerequisites settled (earlier questions answered).`,
    `Word each question so that "yes" accepts the recommended answer.`,
    `Answer with JSON only: {"questions":[{"n":1,"title":"...","body":"...","recommendation":"..."}]}`,
    '',
    `== slug == ${slug}`,
    `== facts.md ==`,
    facts || '(no facts.md yet)',
    `== decisions.md ==`,
    decisions || '(no decisions yet)',
  ].join('\n').slice(0, 12000);
}

function parseModelQuestions(text) {
  const s = String(text || '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  let obj = null;
  if (start !== -1 && end > start) {
    try {
      obj = JSON.parse(s.slice(start, end + 1));
    } catch (err) {
      obj = null;
    }
  }
  if (!obj || !Array.isArray(obj.questions)) {
    return [];
  }
  return obj.questions
    .filter((q) => q && typeof q.n === 'number' && typeof q.title === 'string' && typeof q.body === 'string' && typeof q.recommendation === 'string')
    .map((q) => ({
      n: q.n,
      title: q.title.trim(),
      body: q.body.trim(),
      recommendation: q.recommendation.trim(),
    }));
}

function renderRound(slug, questions) {
  const lines = [`# Round: ${slug}`, '', `Generated: ${new Date().toISOString()}`, ''];
  if (questions.length === 0) {
    lines.push('## FRONTIER EMPTY', '', 'No open questions found. Queue the items stage.');
  } else {
    lines.push('## QUESTIONS', '');
    for (const q of questions) {
      lines.push(`❓ Q${q.n} - ${q.title}: ${q.body}`);
      lines.push(`  ➡️  Recommended answer: ${q.recommendation}`);
      lines.push('');
    }
  }
  return lines.join('\n');
}

// opts: { slug, featuresRoot, model(prompt) -> Promise<string>, postToPanel(slug, roundText) -> Promise<void> }
async function runFrontierStage(opts = {}) {
  const { slug, featuresRoot, model, postToPanel } = opts;
  if (typeof slug !== 'string' || !slug || path.basename(slug) !== slug) {
    throw new Error('grill frontier: a plain feature slug is required');
  }
  if (!featuresRoot) throw new Error('grill frontier: featuresRoot is required');
  if (typeof model !== 'function') throw new Error('grill frontier: a model function is required');

  const dir = path.join(featuresRoot, slug, 'grill');
  const factsPath = path.join(dir, 'facts.md');
  if (!fs.existsSync(factsPath)) {
    throw new Error(`grill frontier: facts.md not found at ${factsPath}`);
  }
  const facts = readIfExists(factsPath);
  const decisions = readIfExists(path.join(dir, 'decisions.md'));

  const questions = parseModelQuestions(await model(buildPrompt({ slug, facts, decisions })));

  const roundText = renderRound(slug, questions);
  const roundNum = (fs.readdirSync(dir).filter((f) => f.startsWith('round-') && f.endsWith('.md')).length) + 1;
  const roundFile = path.join(dir, `round-${roundNum}.md`);
  fs.writeFileSync(roundFile, roundText, 'utf8');

  if (typeof postToPanel === 'function') {
    await postToPanel(slug, roundText);
  }

  return { file: roundFile, questions, isEmpty: questions.length === 0 };
}

module.exports = { runFrontierStage };
