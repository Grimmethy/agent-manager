'use strict';

// readNodeRecord (src/node-registry.js): one node record by id from the nodes file, or null. Every fixture is a temp directory set through env, so no real registry is touched.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readNodeRecord } = require('./node-registry.js');

function withDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nr-read-'));
  try {
    return fn(dir, { AGENT_MANAGER_NODES_DIR: dir, HOME: dir });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const GRIMM = { id: 'grimm', address: '192.168.40.83', lastSeen: '2026-12-22T10:00:00.000Z', state: 'up' };

test('returns the stored record for a known id, with address and lastSeen', () => {
  withDir((dir, env) => {
    fs.writeFileSync(path.join(dir, 'nodes.json'), JSON.stringify({ grimm: GRIMM }));
    const rec = readNodeRecord('grimm', env);
    assert.deepEqual(rec, GRIMM);
    assert.equal(rec.address, '192.168.40.83');
    assert.equal(rec.lastSeen, '2026-12-22T10:00:00.000Z');
  });
});

test('the returned record carries no token material', () => {
  withDir((dir, env) => {
    fs.writeFileSync(path.join(dir, 'nodes.json'), JSON.stringify({ grimm: GRIMM }));
    const rec = readNodeRecord('grimm', env);
    for (const key of Object.keys(rec)) assert.ok(!/token/i.test(key), `unexpected key ${key}`);
  });
});

// Guard C: an id with no entry returns null.
test('unknown id returns null (Guard C)', () => {
  withDir((dir, env) => {
    fs.writeFileSync(path.join(dir, 'nodes.json'), JSON.stringify({ grimm: GRIMM }));
    assert.equal(readNodeRecord('nobody', env), null);
  });
});

// Guard C: Object.prototype keys are not entries. Without the own-property check, '__proto__' would return Object.prototype.
test('inherited prototype key returns null (Guard C)', () => {
  withDir((dir, env) => {
    fs.writeFileSync(path.join(dir, 'nodes.json'), JSON.stringify({ grimm: GRIMM }));
    assert.equal(readNodeRecord('__proto__', env), null);
    assert.equal(readNodeRecord('constructor', env), null);
  });
});

// Guard A: a missing file returns null.
test('missing nodes file returns null (Guard A)', () => {
  withDir((dir, env) => {
    assert.equal(readNodeRecord('grimm', env), null);
  });
});

// Guard B: a top-level array must not be read as a map. With id '0' the array index would otherwise return the object at index 0.
test('non-object file (array) returns null even when the id matches an index (Guard B)', () => {
  withDir((dir, env) => {
    fs.writeFileSync(path.join(dir, 'nodes.json'), JSON.stringify([GRIMM]));
    assert.equal(readNodeRecord('0', env), null);
  });
});

// Guard B: a top-level scalar returns null.
test('non-object file (scalar) returns null (Guard B)', () => {
  withDir((dir, env) => {
    fs.writeFileSync(path.join(dir, 'nodes.json'), JSON.stringify('grimm'));
    assert.equal(readNodeRecord('grimm', env), null);
  });
});

// Guard D: an entry that is not an object returns null.
test('non-object record returns null (Guard D)', () => {
  withDir((dir, env) => {
    fs.writeFileSync(path.join(dir, 'nodes.json'), JSON.stringify({ grimm: 5 }));
    assert.equal(readNodeRecord('grimm', env), null);
  });
});

test('null entry returns null (Guard D)', () => {
  withDir((dir, env) => {
    fs.writeFileSync(path.join(dir, 'nodes.json'), JSON.stringify({ grimm: null }));
    assert.equal(readNodeRecord('grimm', env), null);
  });
});

// Propagation: a read error other than a missing file is thrown, not turned into null.
test('a directory in place of the nodes file propagates the fs error', () => {
  withDir((dir, env) => {
    fs.mkdirSync(path.join(dir, 'nodes.json'));
    assert.throws(() => readNodeRecord('grimm', env), (e) => e.code === 'EISDIR' || e.code === 'EPERM' || e.code === 'EACCES');
  });
});

// Propagation: malformed JSON is thrown, not turned into null.
test('malformed JSON propagates the parse error', () => {
  withDir((dir, env) => {
    fs.writeFileSync(path.join(dir, 'nodes.json'), '{not json');
    assert.throws(() => readNodeRecord('grimm', env), SyntaxError);
  });
});
