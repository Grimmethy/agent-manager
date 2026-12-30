'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { replayDesignQuestionTriage, triageTaskOf, askThrough } = require('./design-question-replay.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dq-replay-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
fs.mkdirSync(path.join(dir, 'repo', 'src'), { recursive: true });
fs.writeFileSync(path.join(dir, 'repo', 'src', 'a.js'), "'use strict';\nconst LIMIT = 7;\n");
const REPO = path.join(dir, 'repo');
const registeredFor = (project) => (project === REPO ? { repoRoot: REPO } : null);
const code = () => ({ text: '== src/a.js (base master) lines 1-2 ==\n2: const LIMIT = 7;' });

// The shape of a real parked record: no body, no project.
const parked = (id, more = {}) => ({
  id, title: 'Raise the limit', generatedForRepoRoot: REPO, promptContext: { rawText: 'The limit is too low.' },
  needsClarification: { reason: 'design-decision', openQuestions: 'Where does LIMIT live, src/a.js?' }, ...more,
});
const provider = (...replies) => {
  const prompts = [];
  return { prompts, call: async (prompt) => { prompts.push(prompt); return { response: JSON.stringify(replies.shift()) }; } };
};

test('a parked record gives its question, its request and its repo to the triage', () => {
  const t = triageTaskOf(parked('T-1'));
  assert.match(t.body, /Raise the limit[\s\S]*Where does LIMIT live[\s\S]*The limit is too low/);
  assert.equal(t.project, REPO);
  assert.equal(t.reply, null);
  assert.equal(triageTaskOf({ id: 'T-2' }).body, '');
  // A node writes its own path into the record: the repo of the queue it sits in counts, and with none known the task goes up, never to the archive.
  const fromNode = parked('T-3', { fromNode: 'n1', nodeRepoPath: '/there/repo', generatedForRepoRoot: '/there/repo-git' });
  assert.equal(triageTaskOf(fromNode, REPO).project, REPO);
  assert.equal(triageTaskOf(fromNode).project, '');
});

test('each task gives its action and reason, one small question at a time, and the parked files stay byte-identical', async () => {
  const files = ['T-1', 'T-2', 'T-3'].map((id) => path.join(dir, `${id}.json`));
  const records = [
    parked('T-1'),
    parked('T-2', { promptContext: { rawText: 'No regressions found.' } }),
    parked('T-3', { generatedForRepoRoot: '/not/registered' }),
  ];
  files.forEach((f, i) => fs.writeFileSync(f, JSON.stringify(records[i])));
  const before = files.map((f) => fs.readFileSync(f, 'utf8'));
  const names = fs.readdirSync(dir).sort();
  const model = provider(
    { answer: 'yes', quote: 'The limit is too low.' }, { answer: 'yes', file: 'src/a.js', line: 2, fact: 'const LIMIT = 7;' },
    { answer: 'none', quote: 'No regressions found.' },
    { answer: 'yes', quote: 'The limit is too low.' },
  );
  const rows = await replayDesignQuestionTriage(files.map((f) => JSON.parse(fs.readFileSync(f, 'utf8'))), { ask: askThrough(model.call, code), registeredFor });
  assert.deepEqual(rows.map((r) => [r.id, r.action]), [['T-1', 'answered'], ['T-2', 'archive-suggested'], ['T-3', 'archive-suggested']]);
  assert.deepEqual([rows[0].file, rows[0].line, rows[0].fact], ['src/a.js', 2, 'const LIMIT = 7;']);
  assert.ok(rows.every((r) => r.reason));
  assert.equal(model.prompts.length, 4);
  assert.doesNotMatch(model.prompts[0], /The code it names/);
  assert.match(model.prompts[1], /The code it names[\s\S]*const LIMIT = 7;/);
  assert.deepEqual(files.map((f) => fs.readFileSync(f, 'utf8')), before);
  assert.deepEqual(fs.readdirSync(dir).sort(), names);
});

test('a question that names no code, a reply that is not JSON and a prompt over the limit all go up', async () => {
  const run = (call, codeFor, record = parked('T-4')) => replayDesignQuestionTriage([record], { ask: askThrough(call, codeFor), registeredFor }).then((r) => r[0]);
  const none = provider({ answer: 'yes', quote: 'The limit is too low.' });
  assert.equal((await run(none.call, () => ({ text: '' }))).action, 'up');
  assert.equal(none.prompts.length, 1);
  assert.match((await run(async () => ({ response: 'I think so' }), code)).reason, /not one JSON object/);
  const long = parked('T-5', { promptContext: { rawText: 'word '.repeat(200000) } });
  assert.match((await run(async () => assert.fail('no call over the limit'), code, long)).reason, /over limit/);
});

test('an owner-only kind and a critical task are left alone without a model call', async () => {
  const never = async () => assert.fail('no model call');
  const rows = await replayDesignQuestionTriage(
    [parked('T-6', { needsClarification: { kind: 'money', openQuestions: 'What does it cost?' } }), parked('T-7')],
    { ask: never, registeredFor, stalledCritical: (r) => (r.id === 'T-7' ? r : null) },
  );
  assert.deepEqual(rows.map((r) => r.action), ['owner', 'skip-critical']);
});

test('the command without a file says how to use it', () => {
  const r = spawnSync(process.execPath, [path.join(__dirname, 'design-question-replay.js')], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: /);
});
