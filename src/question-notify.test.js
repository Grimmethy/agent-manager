'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// An answer goes back to the chat that asked: what is sent, where to, what is recorded, and when it is tried again. The chat plugin is a
// fake function or a server this file starts on a free port.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const questions = require('./question.js');
const notify = require('./question-notify.js');

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'question-notify-'));
  assert.ok(dir.startsWith(os.tmpdir() + path.sep), 'the scratch pipeline must be a temp folder');
  const opts = { pipelineDir: dir, workerRegistered: () => false, enqueue: () => {}, dequeue: () => {} };
  const stored = (id) => JSON.parse(fs.readFileSync(path.join(dir, 'queue', 'done', `${id}.json`), 'utf8'));
  return { dir, opts, stored };
}

const ask = (box, extra = {}) => questions.fileQuestion({
  fromRole: 'developer',
  chatId: 'chat-7',
  title: 'Which port',
  body: 'Which port should the page use?',
  ...extra,
}, box.opts);

const answer = (box, id, by = 'owner', words = 'Use 7420.') => questions.answerQuestion(id, { by, answer: words }, box.opts);

// A stand-in for delivery that keeps what it was given and returns the next of `results`.
function fake(...results) {
  const calls = [];
  const deliver = async (record) => {
    calls.push(record.id);
    return results.length > 1 ? results.shift() : results[0];
  };
  return { calls, deliver };
}

const run = (box, f) => questions.deliverPending({ pipelineDir: box.dir, deliver: f.deliver });

test('recording an answer marks it pending on disk before anything is sent', () => {
  const box = sandbox();
  const r = ask(box);
  answer(box, r.id);
  assert.strictEqual(box.stored(r.id).question.delivery.state, 'pending');
  assert.strictEqual(box.stored(r.id).question.delivery.attempts, 0);
});

test('a question with no chat is never sent anywhere', async () => {
  const box = sandbox();
  const r = ask(box, { chatId: '' });
  answer(box, r.id);
  const f = fake({ ok: true });
  assert.deepStrictEqual(await run(box, f), []);
  assert.deepStrictEqual(f.calls, []);
  assert.strictEqual(box.stored(r.id).question.delivery, undefined);
});

test('a delivered answer is sent once, however often it is run', async () => {
  const box = sandbox();
  const r = ask(box);
  answer(box, r.id);
  const f = fake({ ok: true });
  assert.deepStrictEqual(await run(box, f), [r.id]);
  assert.deepStrictEqual(await run(box, f), []);
  assert.deepStrictEqual(f.calls, [r.id]);
  assert.strictEqual(box.stored(r.id).question.delivery.state, 'delivered');
  assert.deepStrictEqual(questions.listOpen(box.opts), []);
});

test('the owner answer given through answerQuestion and a lane answer placed by settle are both sent', async () => {
  const box = sandbox();
  const typed = ask(box);
  answer(box, typed.id);
  // The handler decides on the claimed record; local-worker.sh then moves it to done/ and runs settle.
  const lane = ask(box, { title: 'From a lane' });
  const file = path.join(box.dir, 'queue', 'questions', `${lane.id}.json`);
  const claimed = JSON.parse(fs.readFileSync(file, 'utf8'));
  questions.decide(claimed, { action: 'answer', answer: 'Use 7420.' }, { by: 'ceo (local)' });
  fs.mkdirSync(path.join(box.dir, 'queue', 'done'), { recursive: true });
  fs.rmSync(file);
  fs.writeFileSync(path.join(box.dir, 'queue', 'done', `${lane.id}.json`), JSON.stringify(claimed));
  questions.settle(path.join(box.dir, 'queue', 'done', `${lane.id}.json`), box.opts);
  const f = fake({ ok: true });
  assert.deepStrictEqual((await run(box, f)).sort(), [typed.id, lane.id].sort());
});

test('a failed delivery is recorded, listed with the reason, and tried again at the next run', async () => {
  const box = sandbox();
  const r = ask(box);
  answer(box, r.id);
  const f = fake({ ok: false, reason: 'the chat plugin answered 500' }, { ok: true });
  assert.deepStrictEqual(await run(box, f), []);
  const open = questions.listOpen(box.opts);
  assert.strictEqual(open.length, 1);
  assert.strictEqual(open[0].undelivered, 'the chat plugin answered 500');
  assert.strictEqual(box.stored(r.id).question.delivery.attempts, 1);
  assert.deepStrictEqual(await run(box, f), [r.id]);
  assert.strictEqual(box.stored(r.id).question.delivery.attempts, 2);
  assert.deepStrictEqual(questions.listOpen(box.opts), []);
});

test('a closed chat is listed and not tried again', async () => {
  const box = sandbox();
  const r = ask(box);
  answer(box, r.id);
  const f = fake({ ok: false, closed: true, reason: 'that chat is closed' });
  await run(box, f);
  await run(box, f);
  assert.deepStrictEqual(f.calls, [r.id]);
  assert.strictEqual(questions.listOpen(box.opts)[0].undelivered, 'that chat is closed');
});

test('when nothing answers, the others are marked without being tried', async () => {
  const box = sandbox();
  const first = ask(box, { title: 'One' });
  const second = ask(box, { title: 'Two' });
  answer(box, first.id);
  answer(box, second.id);
  const f = fake({ ok: false, unreachable: true, reason: 'the chat plugin did not answer' });
  await run(box, f);
  assert.strictEqual(f.calls.length, 1);
  assert.strictEqual(box.stored(first.id).question.delivery.state, 'failed');
  assert.strictEqual(box.stored(second.id).question.delivery.state, 'failed');
});

test('a delivery that throws is recorded as failed and does not stop the others', async () => {
  const box = sandbox();
  const first = ask(box, { title: 'One' });
  const second = ask(box, { title: 'Two' });
  answer(box, first.id);
  answer(box, second.id);
  let calls = 0;
  const sent = await questions.deliverPending({
    pipelineDir: box.dir,
    deliver: async () => {
      calls += 1;
      if (calls === 1) throw new Error('boom');
      return { ok: true };
    },
  });
  assert.strictEqual(calls, 2);
  assert.strictEqual(sent.length, 1);
});

test('the address is the environment, else plugins.json in the pipeline folder, else none', () => {
  const box = sandbox();
  assert.strictEqual(notify.chatPluginUrl(box.dir, {}), '');
  fs.writeFileSync(path.join(box.dir, 'plugins.json'), JSON.stringify([
    { name: 'other', url: 'http://localhost:1' },
    { name: 'agent-manager-chat-plugin', url: 'http://localhost:2/' },
  ]));
  assert.strictEqual(notify.chatPluginUrl(box.dir, {}), 'http://localhost:2');
  assert.strictEqual(notify.chatPluginUrl(box.dir, { AGENT_MANAGER_CHAT_PLUGIN_URL: 'http://localhost:3' }), 'http://localhost:3');
});

test('an undefined environment falls back to process.env and does not throw', () => {
  const box = sandbox();
  const url = notify.chatPluginUrl(box.dir, undefined);
  assert.strictEqual(typeof url, 'string');
});

const recorded = {
  id: 'question-a',
  title: 'Which port',
  question: { chatId: 'chat-7', answer: { by: 'ceo (local)', text: 'Use 7420.' } },
};

const sendWith = (status) => notify.deliver(recorded, {
  pipelineDir: os.tmpdir(),
  env: { AGENT_MANAGER_CHAT_PLUGIN_URL: 'http://chat.test' },
  fetch: async () => ({ ok: status < 300, status }),
});

test('410 means the chat is closed, another refusal is only a failure', async () => {
  assert.deepStrictEqual(await sendWith(202), { ok: true });
  assert.strictEqual((await sendWith(410)).closed, true);
  const failed = await sendWith(404);
  assert.strictEqual(failed.ok, false);
  assert.strictEqual(failed.closed, undefined);
});

test('a chat plugin that never answers ends at the time limit as unreachable', async () => {
  const server = http.createServer(() => {});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const result = await notify.deliver(recorded, {
    pipelineDir: os.tmpdir(),
    env: { AGENT_MANAGER_CHAT_PLUGIN_URL: `http://127.0.0.1:${server.address().port}` },
    timeoutMs: 200,
  });
  server.closeAllConnections();
  server.close();
  assert.strictEqual(result.unreachable, true);
});

test('the answer command prints the record, then posts who answered and what to the asking chat', async () => {
  const box = sandbox();
  const r = ask(box);
  const got = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (d) => { body += d; });
    request.on('end', () => {
      got.push({ url: request.url, header: request.headers['x-question-delivery'], body: JSON.parse(body) });
      response.writeHead(202);
      response.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const env = {
    PATH: process.env.PATH,
    HOME: box.dir,
    AGENT_MANAGER_PIPELINE_DIR: box.dir,
    AGENT_MANAGER_CHAT_PLUGIN_URL: `http://127.0.0.1:${server.address().port}`,
  };
  const stdout = await new Promise((resolve, reject) => {
    const args = [path.join(__dirname, 'question.js'), 'answer', JSON.stringify({ id: r.id, by: 'owner', answer: 'Use 7420.' })];
    execFile('node', args, { env }, (error, out) => (error ? reject(error) : resolve(out)));
  });
  server.close();
  assert.strictEqual(JSON.parse(stdout).question.state, 'answered');
  assert.deepStrictEqual(got, [{
    url: '/api/chat/chat-7/answer',
    header: '1',
    body: { questionId: r.id, title: 'Which port', by: 'owner', answer: 'Use 7420.' },
  }]);
  assert.strictEqual(box.stored(r.id).question.delivery.state, 'delivered');
});

test('a lane answer is sent under the name that gave it, never as the owner', async () => {
  let body = null;
  await notify.deliver(recorded, {
    pipelineDir: os.tmpdir(),
    env: { AGENT_MANAGER_CHAT_PLUGIN_URL: 'http://chat.test' },
    fetch: async (url, options) => {
      body = JSON.parse(options.body);
      return { ok: true, status: 202 };
    },
  });
  assert.strictEqual(body.by, 'ceo (local)');
});

test('readChat: the turns in time order, without empty, pending, failed and marker ones', async () => {
  const asked = [];
  const transcript = [{ role: 'user', text: ' a ' }, { role: 'assistant', text: 'b' }, { role: 'assistant', text: '' }, { role: 'assistant', text: 'c', pending: true },
    { role: 'assistant', text: 'd', error: 'x' }, { role: 'assistant', text: 'e', marker: true }, { role: 'system', text: 'f' }, null];
  const r = await notify.readChat('a/b', { env: { AGENT_MANAGER_CHAT_PLUGIN_URL: 'http://chat.test/' }, fetch: async (url) => { asked.push(url); return { ok: true, status: 200, json: async () => ({ transcript }) }; } });
  assert.deepStrictEqual(r, { ok: true, turns: [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }] });
  assert.deepStrictEqual(asked, ['http://chat.test/api/chat/a%2Fb']);
});

test('readChat: every way it can fail is a reason, never a throw', async () => {
  const box = sandbox();
  const read = (fetch, env = { AGENT_MANAGER_CHAT_PLUGIN_URL: 'http://chat.test' }) => notify.readChat('c', { pipelineDir: box.dir, env, fetch });
  assert.match((await read(async () => ({ ok: false, status: 404 }))).reason, /closed or unknown/);
  assert.match((await read(async () => ({ ok: false, status: 500 }))).reason, /answered 500/);
  assert.match((await read(async () => { throw new Error('refused'); })).reason, /did not answer: refused/);
  assert.match((await read(async () => ({ ok: true, status: 200, json: async () => { throw new Error('bad json'); } }))).reason, /bad json/);
  assert.match((await read(async () => ({ ok: true, status: 200, json: async () => ({}) }))).reason, /without a transcript/);
  assert.match((await read(async () => { throw new Error('must not be called'); }, {})).reason, /no chat plugin address/);
});
