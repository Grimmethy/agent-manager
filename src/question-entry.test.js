'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// A question that belongs to a Feature Forge entry starts with that entry's developer (each entry gets its own developer, FF-3).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { nextHolder, roleOf } = require('./chain.js');
const questions = require('./question.js');
const { handleQuestion } = require('./question-handler.js');

function world() {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'question-entry-'));
  const opts = { pipelineDir, workerRegistered: () => true, enqueue: () => {}, dequeue: () => {} };
  const file = (over) => questions.fileQuestion({ fromRole: 'reviewer', title: 'Which path?', body: 'a or b', ...over }, opts);
  return { pipelineDir, opts, file };
}
const stages = (r) => r.history.map((h) => h.stage);

test('a handler question with an entry starts with that entry\'s developer and carries the entry', () => {
  const r = world().file({ entry: 'my-entry' });
  assert.strictEqual(r.question.holder, 'developer:my-entry');
  assert.strictEqual(r.question.entry, 'my-entry');
  assert.deepStrictEqual(stages(r), ['filed']);
});

test('without an entry everything is as before', () => {
  const w = world();
  assert.strictEqual(w.file().question.holder, 'developer');
  assert.ok(!('entry' in w.file().question));
  assert.strictEqual(w.file({ fromRole: 'dev-manager' }).question.holder, 'ceo');
});

test('a developer asks the dev manager, also with an entry, and the entry stays on the record', () => {
  const q = world().file({ fromRole: 'developer', entry: 'my-entry' }).question;
  assert.deepStrictEqual([q.holder, q.entry], ['dev-manager', 'my-entry']);
});

test('a malformed entry goes to the general developer and the record says why', () => {
  for (const entry of ['../x', 'Two Words', 'a:b', 7.5]) {
    const r = world().file({ entry });
    assert.strictEqual(r.question.holder, 'developer');
    assert.ok(!('entry' in r.question));
    assert.match(r.history.find((h) => h.stage === 'entry-refused').detail, /not an entry slug/);
  }
});

test('an entry\'s developer passes up to the dev manager, never past it', () => {
  assert.strictEqual(roleOf('developer:my-entry'), 'developer');
  assert.strictEqual(nextHolder('developer:my-entry'), 'dev-manager');
  const r = world().file({ entry: 'my-entry' });
  questions.decide(r, { action: 'up', reason: 'not mine' }, { by: 'developer:my-entry' });
  assert.strictEqual(r.question.holder, 'dev-manager');
});

test('the question worker answers for an entry\'s developer with the developer page', async () => {
  const w = world();
  const skills = path.join(w.pipelineDir, 'skills');
  for (const role of ['developer', 'principles']) {
    fs.mkdirSync(path.join(skills, role), { recursive: true });
    fs.writeFileSync(path.join(skills, role, 'SKILL.md'), `page of ${role}`);
  }
  let prompt = '';
  const provider = { call: async (o) => { prompt = o.prompt; return { response: '{"kind":"other","action":"up","reason":"not settled","recommendation":"a"}' }; } };
  const r = w.file({ entry: 'my-entry' });
  await handleQuestion(r, { env: { QUESTION_ROLE_SKILLS_DIR: skills }, provider, label: 'm' });
  assert.match(prompt, /page of developer/);
  assert.match(prompt, /You are the developer:my-entry/);
  assert.strictEqual(r.question.holder, 'dev-manager');
});
