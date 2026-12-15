'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const concerns = require('./concern.js');

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'concern-'));
  const queued = [];
  const opts = { enqueue: (r) => queued.push(r.id), dequeue: (id) => { for (let i = queued.length - 1; i >= 0; i -= 1) if (queued[i] === id) queued.splice(i, 1); }, env: {} };
  const where = (id) => ['pending', 'concerns', 'blocked', 'done'].filter((d) => fs.existsSync(path.join(dir, 'queue', d, `${id}.json`)));
  return { dir, queued, opts, where };
}

const make = (box, extra = {}) => concerns.file(box.dir, { title: 'Try a thing', body: 'Facts about the thing.', ...extra }, box.opts);
const refile = { action: 'refile', reason: 'not yet', needs: 'a measurement' };

test('filing puts a concern in pending/ with a dispatch entry, waiting on the ceo', () => {
  const box = sandbox();
  const r = make(box, { premium: true });
  assert.deepStrictEqual(box.where(r.id), ['pending']);
  assert.deepStrictEqual(box.queued, [r.id]);
  assert.strictEqual(r.source, 'ceo_concern');
  assert.strictEqual(r.concern.role, 'ceo');
  assert.strictEqual(r.premiumPriority, true);
  assert.strictEqual(r.humanQueued, true);
});

test('a concern needs a title and a body', () => {
  const box = sandbox();
  assert.throws(() => concerns.file(box.dir, { title: ' ', body: 'x' }, box.opts), /title is required/);
  assert.throws(() => concerns.file(box.dir, { title: 'x' }, box.opts), /body is required/);
  assert.deepStrictEqual(box.queued, []);
});

test('handing to a role takes it out of the worker queue; handing back returns it', () => {
  const box = sandbox();
  const r = make(box);
  concerns.act(box.dir, r.id, { action: 'hand', role: 'developer', reason: 'code work' }, 'owner', box.opts);
  assert.deepStrictEqual(box.where(r.id), ['concerns']);
  assert.deepStrictEqual(box.queued, []);
  concerns.act(box.dir, r.id, { action: 'hand', role: 'ceo', reason: 'sent back up' }, 'owner', box.opts);
  assert.deepStrictEqual(box.where(r.id), ['pending']);
  assert.deepStrictEqual(box.queued, [r.id]);
});

test('an unknown role, the same role or no reason is refused and nothing moves', () => {
  const box = sandbox();
  const r = make(box);
  assert.throws(() => concerns.act(box.dir, r.id, { action: 'hand', role: 'wizard', reason: 'x' }, 'owner', box.opts), /unknown role/);
  assert.throws(() => concerns.act(box.dir, r.id, { action: 'hand', role: 'ceo', reason: 'x' }, 'owner', box.opts), /already with/);
  assert.throws(() => concerns.act(box.dir, r.id, { action: 'drop' }, 'owner', box.opts), /reason is required/);
  assert.throws(() => concerns.act(box.dir, r.id, { action: 'explode' }, 'owner', box.opts), /unknown action/);
  assert.deepStrictEqual(box.where(r.id), ['pending']);
  assert.strictEqual(concerns.list(box.dir)[0].log.length, 0);
});

test('first refile goes back in the queue; a second with nothing changed is flagged and leaves it', () => {
  const box = sandbox();
  const r = make(box);
  concerns.act(box.dir, r.id, refile, 'ceo', box.opts);
  assert.deepStrictEqual(box.where(r.id), ['pending']);
  concerns.act(box.dir, r.id, refile, 'ceo', box.opts);
  assert.deepStrictEqual(box.where(r.id), ['concerns']);
  assert.deepStrictEqual(box.queued, []);
  const v = concerns.list(box.dir)[0];
  assert.strictEqual(v.state, 'flagged');
  assert.strictEqual(v.refileCount, 2);
  assert.strictEqual(v.needs, 'a measurement');
});

test('a note or a hand-off between refiles counts as a change', () => {
  const box = sandbox();
  const r = make(box);
  concerns.act(box.dir, r.id, refile, 'ceo', box.opts);
  concerns.act(box.dir, r.id, { action: 'note', note: 'measured it' }, 'owner', box.opts);
  concerns.act(box.dir, r.id, refile, 'ceo', box.opts);
  assert.strictEqual(concerns.list(box.dir)[0].state, 'waiting');
  assert.deepStrictEqual(box.where(r.id), ['pending']);
});

test('a note on a flagged concern puts it back in the queue', () => {
  const box = sandbox();
  const r = make(box);
  concerns.act(box.dir, r.id, refile, 'ceo', box.opts);
  concerns.act(box.dir, r.id, refile, 'ceo', box.opts);
  concerns.act(box.dir, r.id, { action: 'note', note: 'new fact' }, 'owner', box.opts);
  assert.deepStrictEqual(box.where(r.id), ['pending']);
  assert.deepStrictEqual(box.queued, [r.id]);
});

test('ask parks it for the owner', () => {
  const box = sandbox();
  const r = make(box);
  concerns.act(box.dir, r.id, { action: 'ask', reason: 'spend money?' }, 'ceo', box.opts);
  assert.deepStrictEqual(box.where(r.id), ['concerns']);
  assert.strictEqual(concerns.list(box.dir)[0].state, 'needs-owner');
});

test('break closes the parent and files each piece; running it again files none twice', () => {
  const box = sandbox();
  const r = make(box);
  const done = concerns.act(box.dir, r.id, { action: 'break', pieces: [{ title: 'one', body: 'a' }, { title: 'two', body: 'b' }] }, 'ceo', box.opts);
  assert.deepStrictEqual(box.where(r.id), ['done']);
  assert.deepStrictEqual(box.queued, [`${r.id}-p1`, `${r.id}-p2`]);
  assert.strictEqual(concerns.list(box.dir).find((v) => v.id === `${r.id}-p1`).parent, r.id);
  const onDisk = JSON.parse(fs.readFileSync(path.join(box.dir, 'queue', 'done', `${r.id}.json`), 'utf8'));
  assert.strictEqual(onDisk.concern.pendingPieces, undefined);
  assert.deepStrictEqual(onDisk.concern.pieces, [`${r.id}-p1`, `${r.id}-p2`]);
  // A piece that has since been handed on must not be filed a second time.
  concerns.act(box.dir, `${r.id}-p1`, { action: 'hand', role: 'developer', reason: 'x' }, 'owner', box.opts);
  done.concern.pendingPieces = [{ title: 'one', body: 'a' }];
  concerns.place(box.dir, done, null, box.opts);
  assert.deepStrictEqual(box.where(`${r.id}-p1`), ['concerns']);
  assert.strictEqual(concerns.list(box.dir).length, 3);
  assert.throws(() => concerns.act(box.dir, r.id, { action: 'note', note: 'x' }, 'owner', box.opts), /not open to change/);
});

test('a concern a worker holds cannot be changed, and lists as working', () => {
  const box = sandbox();
  const r = make(box);
  const lane = path.join(box.dir, 'queue', 'drafting', 'worker-1');
  fs.mkdirSync(lane, { recursive: true });
  fs.renameSync(path.join(box.dir, 'queue', 'pending', `${r.id}.json`), path.join(lane, `${r.id}.json`));
  assert.throws(() => concerns.act(box.dir, r.id, { action: 'drop', reason: 'x' }, 'owner', box.opts), /not open to change/);
  assert.strictEqual(concerns.list(box.dir)[0].where, 'working');
});

test('a bad id is refused before any file is read', () => {
  const box = sandbox();
  assert.throws(() => concerns.act(box.dir, '../../etc/x', { action: 'drop', reason: 'x' }, 'owner', box.opts), /bad id/);
});

test('settle moves a finished worker record to where its state says', () => {
  const box = sandbox();
  const r = make(box);
  concerns.decide(r, { action: 'hand', role: 'security', reason: 'malware risk' }, { by: 'ceo', env: {} });
  r.terminalDisposition = 'recorded';
  const done = path.join(box.dir, 'queue', 'done', `${r.id}.json`);
  fs.mkdirSync(path.dirname(done), { recursive: true });
  fs.renameSync(path.join(box.dir, 'queue', 'pending', `${r.id}.json`), done);
  fs.writeFileSync(done, JSON.stringify(r));
  concerns.settle(done, box.opts);
  assert.deepStrictEqual(box.where(r.id), ['concerns']);
  assert.strictEqual(concerns.list(box.dir)[0].role, 'security');
});

test('a stuck concern in blocked/ shows why and can be acted on', () => {
  const box = sandbox();
  const r = make(box);
  r.blockedReason = 'script handler failed: no JSON';
  const blocked = path.join(box.dir, 'queue', 'blocked', `${r.id}.json`);
  fs.mkdirSync(path.dirname(blocked), { recursive: true });
  fs.writeFileSync(blocked, JSON.stringify(r));
  fs.rmSync(path.join(box.dir, 'queue', 'pending', `${r.id}.json`));
  assert.strictEqual(concerns.list(box.dir)[0].stuck, 'script handler failed: no JSON');
  concerns.act(box.dir, r.id, { action: 'note', note: 'try again' }, 'owner', box.opts);
  assert.deepStrictEqual(box.where(r.id), ['pending']);
  assert.strictEqual(concerns.list(box.dir)[0].stuck, '');
});

test('a concern can be handed to the marketing role', () => {
  const box = sandbox();
  const r = make(box);
  concerns.act(box.dir, r.id, { action: 'hand', role: 'marketing', reason: 'social media work' }, 'owner', box.opts);
  assert.strictEqual(concerns.list(box.dir)[0].role, 'marketing');
  assert.deepStrictEqual(box.where(r.id), ['concerns']);
});
