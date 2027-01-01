'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readPreviousStatus, writePreviousStatus, planTransitions, STATE_FILE } = require('./feature-status-state.js');

const tmpFolder = () => fs.mkdtempSync(path.join(os.tmpdir(), 'feature-status-state-'));

test('a missing state file reads as no previous status', () => {
  const folder = tmpFolder();
  const r = readPreviousStatus(folder);
  assert.equal(r.noPreviousStatus, true);
  assert.deepEqual(r.statuses, {});
});

test('an unreadable state file reads as no previous status', () => {
  const folder = tmpFolder();
  // A directory at the file path makes readFileSync fail (EISDIR) regardless of user, so this works under root too.
  fs.mkdirSync(path.join(folder, STATE_FILE));
  const r = readPreviousStatus(folder);
  assert.equal(r.noPreviousStatus, true);
  assert.deepEqual(r.statuses, {});
});

test('an invalid JSON state file reads as no previous status', () => {
  const folder = tmpFolder();
  fs.writeFileSync(path.join(folder, STATE_FILE), '{"alpha": ');
  const r = readPreviousStatus(folder);
  assert.equal(r.noPreviousStatus, true);
  assert.deepEqual(r.statuses, {});
});

test('a JSON value that is not an object reads as no previous status', () => {
  const folder = tmpFolder();
  fs.writeFileSync(path.join(folder, STATE_FILE), '["open"]');
  const r = readPreviousStatus(folder);
  assert.equal(r.noPreviousStatus, true);
  assert.deepEqual(r.statuses, {});
});

test('a write then a read round-trips the statuses and leaves no temp file behind', () => {
  const folder = tmpFolder();
  const statuses = { alpha: 'open', beta: 'complete' };
  writePreviousStatus(folder, statuses);
  const r = readPreviousStatus(folder);
  assert.equal(r.noPreviousStatus, false);
  assert.deepEqual(r.statuses, statuses);
  assert.deepEqual(fs.readdirSync(folder), [STATE_FILE]);
});

test('planTransitions follows the transition rules', () => {
  const cases = [
    {
      name: 'a new slug is stored and not announced',
      previous: {},
      current: { alpha: 'open' },
      hasListener: true,
      stored: { alpha: 'open' },
      announce: [],
    },
    {
      name: 'a new slug already complete is stored and not announced',
      previous: {},
      current: { alpha: 'complete' },
      hasListener: true,
      stored: { alpha: 'complete' },
      announce: [],
    },
    {
      name: 'open to complete with a listener is announced and stored complete',
      previous: { alpha: 'open' },
      current: { alpha: 'complete' },
      hasListener: true,
      stored: { alpha: 'complete' },
      announce: ['alpha'],
    },
    {
      name: 'open to complete without a listener stays open in the file',
      previous: { alpha: 'open' },
      current: { alpha: 'complete' },
      hasListener: false,
      stored: { alpha: 'open' },
      announce: [],
    },
    {
      name: 'complete to complete is stored and not announced',
      previous: { alpha: 'complete' },
      current: { alpha: 'complete' },
      hasListener: true,
      stored: { alpha: 'complete' },
      announce: [],
    },
    {
      name: 'complete to open is stored as the current status',
      previous: { alpha: 'complete' },
      current: { alpha: 'open' },
      hasListener: true,
      stored: { alpha: 'open' },
      announce: [],
    },
    {
      name: 'complete with an unknown current status stays complete with a listener',
      previous: { alpha: 'complete' },
      current: { alpha: null },
      hasListener: true,
      stored: { alpha: 'complete' },
      announce: [],
    },
    {
      name: 'complete with an unknown current status stays complete without a listener',
      previous: { alpha: 'complete' },
      current: { alpha: null },
      hasListener: false,
      stored: { alpha: 'complete' },
      announce: [],
    },
    {
      name: 'a missing previous status with an unknown current status stores nothing',
      previous: {},
      current: { alpha: null },
      hasListener: true,
      stored: {},
      announce: [],
    },
  ];
  for (const c of cases) {
    const out = planTransitions(c.previous, c.current, c.hasListener);
    assert.deepEqual(out.stored, c.stored, c.name);
    assert.deepEqual(out.announce, c.announce, c.name);
  }
});

test('planTransitions with no current statuses stores nothing and announces nothing', () => {
  for (const current of [undefined, null]) {
    const out = planTransitions({ alpha: 'open' }, current, true);
    assert.deepEqual(out, { stored: {}, announce: [] });
  }
});

test('planTransitions treats a non-object previous as a first run', () => {
  for (const previous of [null, ['alpha'], 'alpha']) {
    const out = planTransitions(previous, { alpha: 'complete' }, true);
    assert.deepEqual(out.stored, { alpha: 'complete' });
    assert.deepEqual(out.announce, []);
  }
});

test('an unknown current status with no stored status stores no key for it', () => {
  const out = planTransitions({}, { alpha: null }, true);
  assert.deepEqual(out.stored, {});
  assert.deepEqual(out.announce, []);
});

test('a new slug does not stop the loop over the slugs after it', () => {
  const out = planTransitions({ beta: 'open' }, { alpha: 'open', beta: 'complete', gamma: null }, true);
  assert.deepEqual(out.stored, { alpha: 'open', beta: 'complete' });
  assert.deepEqual(out.announce, ['beta']);
});
