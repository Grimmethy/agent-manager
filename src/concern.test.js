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

test('student and teacher are in the role list with their labels', () => {
  const roleList = concerns.roles({});
  for (const [id, label] of [['student', 'Student'], ['teacher', 'Teacher']]) {
    const hit = roleList.find((r) => r.id === id);
    assert.ok(hit, id);
    assert.strictEqual(hit.label, label);
  }
});

test('a concern can be handed to student and to teacher', () => {
  for (const role of ['student', 'teacher']) {
    const box = sandbox();
    const r = make(box);
    concerns.act(box.dir, r.id, { action: 'hand', role, reason: 'learning work' }, 'owner', box.opts);
    assert.strictEqual(concerns.list(box.dir)[0].role, role);
    assert.deepStrictEqual(box.where(r.id), ['concerns']);
    assert.deepStrictEqual(box.queued, []);
  }
});

test('every role in the list accepts a hand-off', () => {
  for (const { id } of concerns.roles({})) {
    if (id === 'ceo') continue;
    const box = sandbox();
    const r = make(box);
    concerns.act(box.dir, r.id, { action: 'hand', role: id, reason: 'x' }, 'owner', box.opts);
    assert.deepStrictEqual(box.where(r.id), [id === 'dev-manager' ? 'pending' : 'concerns'], id);
  }
});

test('a concern handed to the dev manager waits in pending/ with a dispatch entry, and the dev manager has its own colour', () => {
  const box = sandbox();
  const r = make(box);
  concerns.act(box.dir, r.id, { action: 'hand', role: 'dev-manager', reason: 'task stalled' }, 'owner', box.opts);
  assert.deepStrictEqual(box.where(r.id), ['pending']);
  assert.deepStrictEqual(box.queued, [r.id]);
  assert.strictEqual(concerns.list(box.dir)[0].role, 'dev-manager');
  const dm = concerns.professions({}).find((p) => p.id === 'dev-manager');
  assert.strictEqual(dm.label, 'Dev Manager');
  assert.strictEqual(dm.colour, '#C0392B');
});

// ---- profession registry (src/concern-roles.json) ----

function rolesFileEnv(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'concern-roles-'));
  const file = path.join(dir, 'roles.json');
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return { file, env: { CEO_ROLES_PATH: file } };
}

test('the shipped registry has seventeen professions, each with a label, and every declared colour is hex and not reserved', () => {
  const all = concerns.professions({});
  assert.strictEqual(all.length, 17);
  const reserved = ['#F28C28', '#E5383B', '#808080']; // critical orange, edits-on red, disconnected grey (chat plugin static/professions.json)
  for (const p of all) assert.ok(p.label, p.id);
  // student and teacher ship with no colour yet (the profession-registry entry sets colours later), so only the declared colours are checked
  const declared = JSON.parse(fs.readFileSync(path.join(__dirname, 'concern-roles.json'), 'utf8')).filter((e) => e.colour);
  for (const e of declared) {
    assert.match(e.colour, /^#[0-9A-Fa-f]{6}$/, e.id);
    assert.ok(!reserved.includes(e.colour.toUpperCase()), `${e.id} uses a reserved colour`);
  }
  assert.strictEqual(new Set(declared.map((e) => e.colour.toUpperCase())).size, declared.length, 'declared colours are distinct');
});

test('Conversational is the last entry, marked chats-only, and no list of roles for concerns holds it', () => {
  const all = concerns.professions({});
  const last = all[all.length - 1];
  assert.deepStrictEqual([last.id, last.label, last.chatsOnly], ['conversational', 'Conversational', true]);
  assert.strictEqual(concerns.roles({}).length, 16);
  assert.ok(!concerns.roles({}).some((r) => r.id === 'conversational'));
  assert.ok(concerns.roles({}).every((r) => r.colour && r.chatsOnly === false));
});

test('the escalation handler and the Cletus handler are listed, and no id repeats', () => {
  const all = concerns.professions({});
  const byId = new Map(all.map((p) => [p.id, p]));
  assert.strictEqual(byId.get('escalation-handler').label, 'Escalation Handler');
  assert.strictEqual(byId.get('escalation-handler').colour, '#5B93F0');
  assert.strictEqual(byId.get('cletus-handler').label, 'Cletus Handler');
  assert.strictEqual(byId.get('cletus-handler').colour, '#B8962E');
  assert.strictEqual(byId.size, all.length);
  assert.ok(concerns.roles({}).some((r) => r.id === 'escalation-handler'));
  assert.ok(concerns.roles({}).some((r) => r.id === 'cletus-handler'));
});

test('the feature request handler is listed with its label and a colour no other profession uses', () => {
  const all = concerns.professions({});
  const frh = all.find((p) => p.id === 'feature-request-handler');
  assert.ok(frh, 'feature-request-handler is listed');
  assert.strictEqual(frh.label, 'Feature Request Handler');
  assert.strictEqual(frh.colour, '#FF7B39');
  const others = all.filter((p) => p.id !== 'feature-request-handler' && p.colour);
  assert.ok(others.every((p) => p.colour.toUpperCase() !== '#FF7B39'), 'colour is not shared');
  assert.ok(concerns.roles({}).some((r) => r.id === 'feature-request-handler'));
});

test('a concern cannot be handed to Conversational', () => {
  const box = sandbox();
  const r = make(box);
  assert.throws(() => concerns.act(box.dir, r.id, { action: 'hand', role: 'conversational', reason: 'chat it' }, 'owner', box.opts), /chats only and takes no concerns/);
  assert.strictEqual(concerns.list(box.dir)[0].role, 'ceo');
});

test('a profession with no colour reads as the neutral grey and one with no label shows its id', () => {
  const { env } = rolesFileEnv([{ id: 'alpha', label: 'Alpha' }, { id: 'beta', colour: 'blue' }, { id: 'gamma', label: 'Gamma', colour: '#112233' }, { label: 'no id' }]);
  const list = concerns.professions(env);
  assert.deepStrictEqual(list.map((p) => [p.id, p.label, p.colour]), [['alpha', 'Alpha', '#808080'], ['beta', 'beta', '#808080'], ['gamma', 'Gamma', '#112233']]);
  assert.strictEqual(concerns.NEUTRAL_GREY, '#808080');
});

test('a list that cannot be read gives the last good list with a warning', () => {
  const { file, env } = rolesFileEnv([{ id: 'alpha', label: 'Alpha', colour: '#112233' }]);
  assert.strictEqual(concerns.readProfessions(env).stale, false);
  fs.writeFileSync(file, '{ not json');
  const second = concerns.readProfessions(env);
  assert.strictEqual(second.stale, true);
  assert.match(second.warning, /last good list/);
  assert.deepStrictEqual(second.list.map((p) => p.id), ['alpha']);
  fs.rmSync(file);
  assert.deepStrictEqual(concerns.roles(env).map((p) => p.id), ['alpha']);
  fs.writeFileSync(file, JSON.stringify([{ id: 'beta', label: 'Beta', colour: '#445566' }]));
  assert.deepStrictEqual(concerns.readProfessions(env), { list: [{ id: 'beta', label: 'Beta', colour: '#445566', chatsOnly: false }], stale: false, warning: null });
});

test('a list that was never readable throws, and a list that is not an array is unreadable', () => {
  assert.throws(() => concerns.professions({ CEO_ROLES_PATH: path.join(os.tmpdir(), 'no-such-roles-file.json') }));
  const { env } = rolesFileEnv({ id: 'alpha' });
  assert.throws(() => concerns.professions(env), /not an array/);
});

// ---- daily check flag ----

test('daily on and off sets checkDaily, keeps the role, state and place, and logs each change', () => {
  const box = sandbox();
  const r = make(box);
  concerns.act(box.dir, r.id, { action: 'daily', on: true }, 'owner', box.opts);
  let v = concerns.list(box.dir)[0];
  assert.strictEqual(v.checkDaily, true);
  assert.strictEqual(v.role, 'ceo');
  assert.strictEqual(v.state, 'waiting');
  assert.deepStrictEqual(box.where(r.id), ['pending']);
  assert.deepStrictEqual(box.queued, [r.id]);
  assert.strictEqual(v.log.length, 1);
  assert.strictEqual(v.log[0].action, 'daily');
  concerns.act(box.dir, r.id, { action: 'daily', on: false }, 'owner', box.opts);
  v = concerns.list(box.dir)[0];
  assert.strictEqual(v.checkDaily, false);
  assert.strictEqual(v.log.length, 2);
});

test('daily on a closed concern is refused and changes nothing', () => {
  const box = sandbox();
  const r = make(box);
  concerns.act(box.dir, r.id, { action: 'drop', reason: 'not needed' }, 'owner', box.opts);
  assert.throws(() => concerns.act(box.dir, r.id, { action: 'daily', on: true }, 'owner', box.opts), /not open to change/);
  assert.deepStrictEqual(box.where(r.id), ['done']);
  const v = concerns.list(box.dir)[0];
  assert.strictEqual(v.checkDaily, false);
  assert.strictEqual(v.log.length, 1);
});

test('daily needs a literal true or false, and a bad value changes nothing', () => {
  const box = sandbox();
  const r = make(box);
  for (const on of ['true', 1, undefined, null]) {
    assert.throws(() => concerns.act(box.dir, r.id, { action: 'daily', on }, 'owner', box.opts), /daily must be true or false/);
  }
  const v = concerns.list(box.dir)[0];
  assert.strictEqual(v.checkDaily, false);
  assert.strictEqual(v.log.length, 0);
  assert.deepStrictEqual(box.where(r.id), ['pending']);
});

test('daily keeps a handed-off concern with its role, state and place', () => {
  const box = sandbox();
  const r = make(box);
  concerns.act(box.dir, r.id, { action: 'hand', role: 'developer', reason: 'code work' }, 'owner', box.opts);
  concerns.act(box.dir, r.id, { action: 'daily', on: true }, 'owner', box.opts);
  const v = concerns.list(box.dir)[0];
  assert.strictEqual(v.role, 'developer');
  assert.strictEqual(v.state, 'waiting');
  assert.deepStrictEqual(box.where(r.id), ['concerns']);
  assert.strictEqual(v.checkDaily, true);
});

test('a daily action between two refiles is not a change, so the second refile flags it', () => {
  const box = sandbox();
  const r = make(box);
  concerns.act(box.dir, r.id, refile, 'ceo', box.opts);
  concerns.act(box.dir, r.id, { action: 'daily', on: true }, 'owner', box.opts);
  concerns.act(box.dir, r.id, refile, 'ceo', box.opts);
  assert.strictEqual(concerns.list(box.dir)[0].state, 'flagged');
  assert.deepStrictEqual(box.where(r.id), ['concerns']);
});

test('list gives the time of the newest note, or null when there is none', () => {
  const box = sandbox();
  const r = make(box);
  assert.strictEqual(concerns.list(box.dir)[0].lastNoteAt, null);
  concerns.act(box.dir, r.id, { action: 'note', note: 'first' }, 'owner', box.opts);
  concerns.act(box.dir, r.id, { action: 'daily', on: true }, 'owner', box.opts);
  const v = concerns.list(box.dir)[0];
  assert.strictEqual(v.lastNoteAt, v.log[0].at);
});

test('daily on a blocked concern keeps its blocked reason and its place in blocked/', () => {
  const box = sandbox();
  const r = make(box);
  r.blockedReason = 'script handler failed: no JSON';
  const blocked = path.join(box.dir, 'queue', 'blocked', `${r.id}.json`);
  fs.mkdirSync(path.dirname(blocked), { recursive: true });
  fs.writeFileSync(blocked, JSON.stringify(r));
  fs.rmSync(path.join(box.dir, 'queue', 'pending', `${r.id}.json`));
  concerns.act(box.dir, r.id, { action: 'daily', on: true }, 'owner', box.opts);
  assert.deepStrictEqual(box.where(r.id), ['blocked']);
  const onDisk = JSON.parse(fs.readFileSync(blocked, 'utf8'));
  assert.strictEqual(onDisk.blockedReason, 'script handler failed: no JSON');
  assert.strictEqual(onDisk.concern.checkDaily, true);
  assert.strictEqual(concerns.list(box.dir)[0].stuck, 'script handler failed: no JSON');
});

test('a hand-off between two refiles counts as a change, so the second refile does not flag it', () => {
  const box = sandbox();
  const r = make(box);
  concerns.act(box.dir, r.id, refile, 'ceo', box.opts);
  concerns.act(box.dir, r.id, { action: 'hand', role: 'developer', reason: 'code work' }, 'owner', box.opts);
  concerns.act(box.dir, r.id, refile, 'ceo', box.opts);
  const v = concerns.list(box.dir)[0];
  assert.strictEqual(v.state, 'waiting');
  assert.strictEqual(v.role, 'developer');
  assert.deepStrictEqual(box.where(r.id), ['concerns']);
});

test('lastNoteAt is the newest of several notes, not the first', () => {
  const box = sandbox();
  const r = make(box);
  concerns.decide(r, { action: 'note', note: 'first' }, { by: 'owner', now: '2026-01-01T00:00:00.000Z', env: {} });
  concerns.decide(r, { action: 'note', note: 'second' }, { by: 'owner', now: '2026-01-02T00:00:00.000Z', env: {} });
  concerns.place(box.dir, r, null, box.opts);
  assert.strictEqual(concerns.list(box.dir)[0].lastNoteAt, '2026-01-02T00:00:00.000Z');
});
