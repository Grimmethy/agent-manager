'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { buildChatTree } = require('./chat-tree');

const byId = (rows) => new Map(rows.map((r) => [r.id, r]));
const KEYS = ['count', 'id', 'kind', 'lastActivity', 'parent', 'role', 'state', 'title', 'viewOnly'];

test('a question sits under its holder chat', () => {
  const { rows, missing } = buildChatTree({
    chats: [{ id: 'c-dev', role: 'developer', title: 'Dev chat', state: 'working', parent: null }],
    questions: [{ id: 'q1', holder: 'c-dev', title: 'Which option?', lastActivity: '2026-12-28T10:00:00Z' }],
    terminals: [],
  }, { knownRoles: ['developer', 'ceo'] });
  assert.deepEqual(missing, []);
  assert.equal(byId(rows).get('q1').parent, 'c-dev');
});

test('an unknown role or a chat with no known parent goes under the CEO', () => {
  const { rows } = buildChatTree({
    chats: [
      { id: 'c-odd', role: 'mystery', title: 'Odd', state: 'working', parent: null },
      { id: 'c-orphan', role: 'developer', title: 'Orphan', state: 'waiting', parent: 'gone' },
    ],
    questions: [{ id: 'q2', holder: 'nobody', title: 'Who?' }],
    terminals: [],
  }, { knownRoles: ['developer', 'ceo'] });
  const m = byId(rows);
  assert.equal(m.get('c-odd').parent, 'ceo');
  assert.equal(m.get('c-orphan').parent, 'ceo');
  assert.equal(m.get('q2').parent, 'ceo');
});

test('a parent loop ends under the CEO and does not hang', () => {
  const { rows } = buildChatTree({
    chats: [
      { id: 'a', role: 'developer', title: 'A', state: 'working', parent: 'b' },
      { id: 'b', role: 'developer', title: 'B', state: 'working', parent: 'a' },
      { id: 'self', role: 'developer', title: 'Self', state: 'working', parent: 'self' },
    ],
    questions: [],
    terminals: [],
  });
  const m = byId(rows);
  assert.equal(m.get('a').parent, 'ceo');
  assert.equal(m.get('b').parent, 'ceo');
  assert.equal(m.get('self').parent, 'ceo');
});

test('a throwing question source is named in missing and the other rows still return', () => {
  const { rows, missing } = buildChatTree({
    chats: [{ id: 'c1', role: 'developer', title: 'C1', state: 'working', parent: null }],
    questions: () => { throw new Error('store unreadable'); },
    terminals: [{ id: 't1', parent: 'c1', title: 'Shell', state: 'working' }],
  });
  assert.deepEqual(missing, ['questions']);
  const ids = rows.map((r) => r.id).sort();
  assert.deepEqual(ids, ['c1', 'ceo', 't1']);
});

test('rows have exactly the nine keys, no message text, and counts equal rows below', () => {
  const { rows } = buildChatTree({
    chats: [
      { id: 'c1', role: 'developer', title: 'C1', state: 'done', parent: null, lastActivity: 1, message: 'SECRET MESSAGE TEXT' },
      { id: 'c2', role: 'developer', title: 'C2', state: 'blocked', parent: 'c1' },
    ],
    questions: [{ id: 'q1', holder: 'c1', title: 'Q', body: 'SECRET MESSAGE TEXT' }],
    terminals: [{ id: 't1', parent: 'c2', title: 'T', state: 'working', output: 'SECRET MESSAGE TEXT' }],
  });
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), KEYS);
    const below = rows.filter((r) => r.parent === row.id).length;
    assert.equal(row.count, below);
  }
  assert.equal(JSON.stringify(rows).includes('SECRET MESSAGE TEXT'), false);
  const m = byId(rows);
  assert.equal(m.get('t1').viewOnly, true);
  assert.equal(m.get('c1').state, 'finished');
  assert.equal(m.get('c2').state, 'stuck');
});
