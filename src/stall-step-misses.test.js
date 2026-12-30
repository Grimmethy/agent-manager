'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { recordMiss, kindOf, FILE } = require('./stall-step-misses.js');
const { actionRoutes } = require('./manager-action-routes.js');

function world() {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step-misses-'));
  const filed = [];
  const fileFix = async (fix, taskId, by) => { filed.push({ fix, taskId, by }); return filed.length === 1 ? { ok: true, taskId: 'adhoc-new' } : { ok: true, sighted: 'adhoc-new' }; };
  const miss = (over = {}) => recordMiss({ taskId: 'T-1', step: 'action', model: 'small', reply: 'maybe', reason: 'unknown action "maybe" (one of answer, up)', chosen: { action: 'requeue', text: 'again' }, ...over }, { pipelineDir, fileFix, now: 'NOW' });
  return { pipelineDir, filed, miss, lines: () => fs.readFileSync(path.join(pipelineDir, FILE), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) };
}

test('one miss writes one whole line and files nothing', async () => {
  const w = world();
  assert.deepStrictEqual(await w.miss(), { count: 1, filed: null });
  assert.deepStrictEqual(w.lines(), [{ at: 'NOW', taskId: 'T-1', step: 'action', model: 'small', reply: 'maybe', reason: 'unknown action "maybe" (one of answer, up)', chosen: { action: 'requeue', text: 'again' } }]);
  assert.strictEqual(w.filed.length, 0);
});

test('the second miss of the same kind files one fix with both cases; the third only asks for a sighting', async () => {
  const w = world();
  await w.miss();
  assert.deepStrictEqual(await w.miss({ taskId: 'T-2', reply: 'perhaps', reason: 'unknown action "perhaps" (one of answer, up)' }), { count: 2, filed: 'adhoc-new' });
  const { fix } = w.filed[0];
  for (const part of ['T-1', 'T-2', 'maybe', 'perhaps', '"requeue"']) assert.ok(fix.seen.includes(part), part);
  await w.miss({ taskId: 'T-3' });
  assert.strictEqual(w.filed.length, 2);
  assert.deepStrictEqual([w.filed[1].fix.keys, w.filed[1].fix.where, w.filed[1].fix.title], [fix.keys, fix.where, fix.title], 'the same search finds the task');
});

test('another step or another reason starts its own count; a call that threw never files', async () => {
  const w = world();
  await w.miss();
  await w.miss({ step: 'cause' });
  await w.miss({ reason: 'the reply has no "reason"' });
  for (let i = 0; i < 3; i += 1) await w.miss({ reason: 'call threw: down', reply: undefined });
  assert.strictEqual(w.filed.length, 0);
  assert.strictEqual(w.lines().length, 6);
});

test('the bigger-read misses with different model sentences are one kind; the second files one fix', async () => {
  const w = world();
  const a = 'the model asked for the bigger read: the list has 12 items and needs a closer look';
  const b = 'the model asked for the bigger read: "requeue" is not clear from the text';
  assert.strictEqual(kindOf(a), kindOf(b));
  assert.strictEqual(kindOf(a), 'the model asked for the bigger read');
  const base = { step: 'action', model: 'small', reply: 'bigger', chosen: { action: 'answer', text: 'ok' } };
  assert.deepStrictEqual(await w.miss({ ...base, taskId: 'T-1', reason: a }), { count: 1, filed: null });
  assert.deepStrictEqual(await w.miss({ ...base, taskId: 'T-2', reason: b }), { count: 2, filed: 'adhoc-new' });
  assert.strictEqual(w.filed.length, 1);
});

test('kindOf: numbers, quoted text and the words of a JSON error make no difference', () => {
  assert.strictEqual(kindOf('prompt over limit (50000 > 45056 tokens)'), kindOf('prompt over limit (61234 > 45056 tokens)'));
  assert.strictEqual(kindOf('Unexpected token \'a\', "abc" is not valid JSON'), kindOf('the reply held no JSON object'));
  assert.notStrictEqual(kindOf('the reply has no "kind"'), kindOf('unknown action "x" (one of answer, up)'));
});

test('a folder that cannot be written, or a filing that is refused, is one log line and no throw', async (t) => {
  const said = [];
  t.mock.method(console, 'error', (l) => said.push(l));
  const w = world();
  fs.writeFileSync(path.join(w.pipelineDir, 'queue-events'), 'a file where the folder belongs');
  assert.strictEqual(await w.miss(), null);
  assert.strictEqual(said.length, 1);
  fs.rmSync(path.join(w.pipelineDir, 'queue-events'));
  await w.miss();
  assert.strictEqual(await recordMiss({ taskId: 'T-2', step: 'action', reason: 'unknown action "z" (one of answer, up)' }, { pipelineDir: w.pipelineDir, fileFix: async () => ({ ok: false, reason: 'no queue' }) }), null);
  assert.match(said[1], /not filed: no queue/);
  assert.strictEqual(w.lines().length, 2, 'the case is kept');
});

test('the filing path: a fault that holds nothing up is filed without premium, red or blocks; a blocking one as before', async () => {
  const w = world();
  await w.miss();
  await w.miss();
  const domainsPath = path.join(w.pipelineDir, 'task-domains.json');
  fs.writeFileSync(domainsPath, '{}');
  const sent = [];
  const asked = [];
  const routes = actionRoutes({ fix: w.filed[0].fix, ownerQueue: { pipelineDir: w.pipelineDir, domainsPath }, gate: (bin, cmd, json) => { asked.push(JSON.parse(json)); return cmd === 'check' ? { action: 'file', fingerprint: 'f' } : {}; }, fileTask: (input) => { sent.push(input); return { record: { id: 'x' } }; } });
  assert.deepStrictEqual(await routes['file-fix']({ id: 'T-1' }, { by: 'dev-manager', blocking: false }), { ok: true, taskId: 'x' });
  assert.deepStrictEqual(['premiumPriority', 'severity', 'blocks'].filter((k) => k in sent[0]), []);
  assert.match(sent[0].promptContext.rawText, /BLOCKS: nothing/);
  assert.strictEqual(asked[0].blocksWork, false);
  await routes['file-fix']({ id: 'T-1' }, { by: 'dev-manager' });
  assert.deepStrictEqual([sent[1].premiumPriority, sent[1].severity, sent[1].blocks], [true, 'red', ['T-1']]);
});
