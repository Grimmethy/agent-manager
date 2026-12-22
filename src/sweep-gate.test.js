'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { checkGate, statePath } = require('./sweep-gate.js');

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-gate-test-'));
  const stateDirPath = path.join(dir, 'state');
  const input = path.join(dir, 'input.txt');
  fs.writeFileSync(input, 'one');
  const env = { AGENT_MANAGER_SWEEP_GATE_DIR: stateDirPath };
  return { dir, stateDirPath, input, env };
}

function eventLog(stateDirPath) {
  const f = path.join(stateDirPath, 'sweep-gate-events.log');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('first run then unchanged skips', () => {
  const { input, env } = setup();
  const first = checkGate({ name: 'project', key: input, paths: [input], env });
  assert.strictEqual(first.run, true);
  assert.strictEqual(first.reason, 'first run');
  const second = checkGate({ name: 'project', key: input, paths: [input], env });
  assert.strictEqual(second.run, false);
});

test('corrupt state answers run with reason state corrupt and logs a corrupt line', () => {
  const { input, env, stateDirPath } = setup();
  checkGate({ name: 'project', key: input, paths: [input], env });
  fs.writeFileSync(statePath('project', input, env), '{"sig":"x"');
  const r = checkGate({ name: 'project', key: input, paths: [input], env });
  assert.strictEqual(r.run, true);
  assert.strictEqual(r.reason, 'state corrupt');
  assert.ok(eventLog(stateDirPath).some((e) => e.event === 'corrupt'));
});

test('protected case: changed input plus corrupt state still runs', () => {
  const { input, env } = setup();
  checkGate({ name: 'project', key: input, paths: [input], env });
  fs.writeFileSync(statePath('project', input, env), 'not json');
  fs.writeFileSync(input, 'changed content that is longer');
  const r = checkGate({ name: 'project', key: input, paths: [input], env });
  assert.strictEqual(r.run, true);
});

test('after corrupt recovery, unchanged input skips and logs a skip line', () => {
  const { input, env, stateDirPath } = setup();
  checkGate({ name: 'project', key: input, paths: [input], env });
  fs.writeFileSync(statePath('project', input, env), '{');
  checkGate({ name: 'project', key: input, paths: [input], env });
  const r = checkGate({ name: 'project', key: input, paths: [input], env });
  assert.strictEqual(r.run, false);
  assert.ok(eventLog(stateDirPath).some((e) => e.event === 'skip'));
});

test('pending still forces run after corruption recovery', () => {
  const { input, env } = setup();
  checkGate({ name: 'project', key: input, paths: [input], env });
  fs.writeFileSync(statePath('project', input, env), '{');
  checkGate({ name: 'project', key: input, paths: [input], env });
  const r = checkGate({ name: 'project', key: input, paths: [input], pending: true, env });
  assert.strictEqual(r.run, true);
});

test('corruption in project A does not change project B skip decision', () => {
  const { dir, input, env } = setup();
  const inputB = path.join(dir, 'other.txt');
  fs.writeFileSync(inputB, 'b');
  checkGate({ name: 'project', key: input, paths: [input], env });
  checkGate({ name: 'project', key: inputB, paths: [inputB], env });
  fs.writeFileSync(statePath('project', input, env), '{');
  const b = checkGate({ name: 'project', key: inputB, paths: [inputB], env });
  assert.strictEqual(b.run, false);
});

test('forced write failure still answers run', () => {
  const { dir, input } = setup();
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'file, not a directory');
  const env = { AGENT_MANAGER_SWEEP_GATE_DIR: blocker };
  const r = checkGate({ name: 'project', key: input, paths: [input], env });
  assert.strictEqual(r.run, true);
});
