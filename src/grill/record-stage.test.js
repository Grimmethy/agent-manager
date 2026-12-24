'use strict';
require('../test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runRecordStage, parseRoundFile, classifyAnswer } = require('./record-stage.js');

const SLUG = 'grid-render';

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grill-record-'));
  const featuresRoot = path.join(root, 'features');
  const dir = path.join(featuresRoot, SLUG, 'grill');
  fs.mkdirSync(dir, { recursive: true });
  return { root, featuresRoot, dir };
}

function writeRoundFile(dir, questions) {
  const lines = [`# Round: ${SLUG}`, '', '## QUESTIONS', ''];
  for (const q of questions) {
    lines.push(`❓ Q${q.n} - ${q.title}: ${q.body}`);
    lines.push(`  ➡️  Recommended answer: ${q.recommendation}`);
    lines.push(`  ✅ Owner's answer: ${q.answer}`);
    lines.push('');
  }
  fs.writeFileSync(path.join(dir, 'round-1.md'), lines.join('\n'), 'utf8');
}

test('record stage parses answers and appends to decisions.md', async () => {
  const f = fixture();
  writeRoundFile(f.dir, [
    { n: 1, title: 'Ownership', body: 'Who owns grid-export?', recommendation: 'The grill agent', answer: 'Yes' },
    { n: 2, title: 'Scope', body: 'Should we include mobile?', recommendation: 'Yes', answer: 'No' },
  ]);

  const roundFile = path.join(f.dir, 'round-1.md');
  let nextFrontierQueued = false;
  const result = await runRecordStage({
    slug: SLUG,
    featuresRoot: f.featuresRoot,
    roundFile,
    onAnswers: async (questions) => questions,
    queueNextFrontier: async () => {
      nextFrontierQueued = true;
    },
  });

  assert.equal(result.recorded, 2);

  const decisionsText = fs.readFileSync(path.join(f.dir, 'decisions.md'), 'utf8');
  assert.ok(decisionsText.includes('## Q1: Ownership'));
  assert.ok(decisionsText.includes('Who owns grid-export?'));
  assert.ok(decisionsText.includes('The grill agent'));
  assert.ok(decisionsText.includes('**Answer (yes):** Yes'));
  assert.ok(decisionsText.includes('## Q2: Scope'));
  assert.ok(decisionsText.includes('**Answer (no):** No'));

  assert.ok(nextFrontierQueued);
});

test('record stage stores cases in cases.jsonl', async () => {
  const f = fixture();
  writeRoundFile(f.dir, [
    { n: 1, title: 'Test', body: 'Question?', recommendation: 'Rec', answer: 'Yes' },
  ]);

  const roundFile = path.join(f.dir, 'round-1.md');
  await runRecordStage({
    slug: SLUG,
    featuresRoot: f.featuresRoot,
    roundFile,
    onAnswers: async (questions) => questions,
    queueNextFrontier: async () => {},
  });

  const casesPath = path.join(f.dir, 'cases.jsonl');
  assert.ok(fs.existsSync(casesPath));
  const casesText = fs.readFileSync(casesPath, 'utf8');
  const cases = casesText.split('\n').filter(Boolean).map(JSON.parse);
  assert.equal(cases.length, 1);
  assert.equal(cases[0].question, 'Question?');
  assert.equal(cases[0].kind, 'yes');
  assert.equal(cases[0].recommendation, 'Rec');
  assert.equal(cases[0].answer, 'Yes');
});

test('record stage classifies free text answers correctly', async () => {
  assert.equal(classifyAnswer('Yes', ''), 'yes');
  assert.equal(classifyAnswer('yes', ''), 'yes');
  assert.equal(classifyAnswer('✅', ''), 'yes');
  assert.equal(classifyAnswer('accepted', ''), 'yes');
  assert.equal(classifyAnswer('No', ''), 'no');
  assert.equal(classifyAnswer('no', ''), 'no');
  assert.equal(classifyAnswer('❌', ''), 'no');
  assert.equal(classifyAnswer('rejected', ''), 'no');
  assert.equal(classifyAnswer('Maybe later', ''), 'free');
  assert.equal(classifyAnswer('I think so', ''), 'free');
});

test('record stage fails if round file is missing', async () => {
  const f = fixture();
  await assert.rejects(
    runRecordStage({
      slug: SLUG,
      featuresRoot: f.featuresRoot,
      roundFile: '/nonexistent/round-1.md',
      onAnswers: async () => [],
      queueNextFrontier: async () => {},
    }),
    (err) => err.message.includes('round file not found'),
  );
});

test('record stage fails if no questions in round file', async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.dir, 'round-1.md'), '# Empty round\n');
  await assert.rejects(
    runRecordStage({
      slug: SLUG,
      featuresRoot: f.featuresRoot,
      roundFile: path.join(f.dir, 'round-1.md'),
      onAnswers: async () => [],
      queueNextFrontier: async () => {},
    }),
    (err) => err.message.includes('no questions found'),
  );
});

test('parseRoundFile extracts questions from round text', () => {
  const text = `# Round: test

## QUESTIONS

❓ Q1 - Title: Body
  ➡️  Recommended answer: Rec
  ✅ Owner's answer: Yes

❓ Q2 - Another: Question
  ➡️  Recommended answer: No
  ❌ Owner's answer: No
`;
  const questions = parseRoundFile(text);
  assert.equal(questions.length, 2);
  assert.equal(questions[0].n, 1);
  assert.equal(questions[0].title, 'Title');
  assert.equal(questions[0].body, 'Body');
  assert.equal(questions[0].recommendation, 'Rec');
  assert.equal(questions[0].answer, 'Yes');
  assert.equal(questions[1].n, 2);
  assert.equal(questions[1].answer, 'No');
});
