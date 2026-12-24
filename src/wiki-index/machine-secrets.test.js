'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mayDescribeContents } = require('./machine-secrets.js');

const CLOSED_REASONS = new Set(['secret-name', 'secret-folder', 'not-a-note', 'error', 'note']);

const DENY_FIXTURES = [
  ['password', 'vault/passwords.txt'],
  ['key', 'keys/private-key.md'],
  ['token', 'auth/api-token.txt'],
  ['env', 'project/.env'],
  ['browser profile', 'profiles/Default/Login Data.txt'],
  ['saved login', 'exports/saved-logins.txt'],
];

for (const [kind, p] of DENY_FIXTURES) {
  test(`denies ${kind} name: ${p}`, () => {
    const result = mayDescribeContents(p);
    assert.equal(result.mayDescribe, false);
    assert.ok(
      result.reason === 'secret-name' || result.reason === 'secret-folder',
      `unexpected reason ${result.reason}`,
    );
  });
}

test('denies .ssh folder contents', () => {
  const result = mayDescribeContents('home/.ssh/config.md');
  assert.deepEqual(result, { mayDescribe: false, reason: 'secret-folder' });
});

test('allows a normal .md note', () => {
  const result = mayDescribeContents('wiki/meeting-notes.md');
  assert.equal(result.mayDescribe, true);
});

test('denies an unknown extension as not-a-note', () => {
  assert.deepEqual(mayDescribeContents('wiki/diagram.png'), {
    mayDescribe: false,
    reason: 'not-a-note',
  });
  assert.equal(mayDescribeContents('wiki/data.json').mayDescribe, false);
});

test('returns mayDescribe false with reason error when input throws', () => {
  const hostile = {
    toString() {
      throw new Error('injected failure');
    },
  };
  assert.deepEqual(mayDescribeContents(hostile), { mayDescribe: false, reason: 'error' });
});

test('every output has only the two keys and a closed reason, without echoing the path', () => {
  const inputs = [
    'vault/passwords.txt',
    'wiki/meeting-notes.md',
    'wiki/diagram.png',
    'home/.ssh/config.md',
  ];
  for (const p of inputs) {
    const result = mayDescribeContents(p);
    assert.deepEqual(Object.keys(result).sort(), ['mayDescribe', 'reason']);
    assert.ok(CLOSED_REASONS.has(result.reason), `reason ${result.reason} not in closed set`);
    assert.equal(JSON.stringify(result).includes(p), false);
  }
});
