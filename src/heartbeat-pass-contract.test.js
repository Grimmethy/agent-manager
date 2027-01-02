'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// The currentPass allowlist (src/heartbeat.js APPROVED_PASS_SET, mirrored by the case list in write_heartbeat_file of scripts/agent-manager-common.sh) must cover every pass
// label the live call sites hand to maybeLocked / maybeLockedOn (src/lib/draft-context.js writes it as the heartbeat currentPass and throws on an unapproved one, which
// blocks the whole draft). These tests read the sources, so a new call site with a new label fails here instead of blocking drafts on the lanes.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writeHeartbeatFile, APPROVED_PASS_SET, CONFIG_ERROR_KIND } = require('./heartbeat.js');

const SRC = __dirname;

test('a rejected pass throws an error tagged kind configuration, keeping the reason text', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-kind-'));
  try {
    let err;
    try {
      writeHeartbeatFile(dir, 'worker-test', 'working', 'model', 'task-1', 'not-a-real-pass');
    } catch (e) {
      err = e;
    }
    assert.ok(err, 'expected writeHeartbeatFile to throw');
    assert.equal(CONFIG_ERROR_KIND, 'configuration');
    assert.equal(err.kind, 'configuration');
    assert.match(err.message, /unapproved currentPass/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function sourceFiles() {
  const out = [];
  for (const dir of [SRC, path.join(SRC, 'lib')]) {
    for (const name of fs.readdirSync(dir)) if (name.endsWith('.js') && !name.endsWith('.test.js')) out.push(path.join(dir, name));
  }
  return out;
}

// The text of each call of `maybeLocked(` / `maybeLockedOn(` split into its top-level arguments (a small scanner that skips strings and balances brackets).
function callArguments(text) {
  const calls = [];
  const re = /\bmaybeLocked(?:On)?\(/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const before = text.slice(Math.max(0, m.index - 6), m.index);
    if (/const\s$/.test(before) || /function\s$/.test(before)) continue;
    let i = re.lastIndex;
    let depth = 1;
    let quote = null;
    let start = i;
    const args = [];
    for (; i < text.length && depth > 0; i += 1) {
      const c = text[i];
      if (quote) {
        if (c === '\\') i += 1;
        else if (c === quote) quote = null;
        continue;
      }
      if (c === "'" || c === '"' || c === '`') quote = c;
      else if (c === '(' || c === '[' || c === '{') depth += 1;
      else if (c === ')' || c === ']' || c === '}') {
        depth -= 1;
        if (depth === 0) args.push(text.slice(start, i));
      } else if (c === ',' && depth === 1) {
        args.push(text.slice(start, i));
        start = i + 1;
      }
    }
    calls.push(args.map((a) => a.trim()));
  }
  return calls;
}

function passLiterals() {
  const found = new Map();
  for (const file of sourceFiles()) {
    for (const args of callArguments(fs.readFileSync(file, 'utf8'))) {
      const last = args[args.length - 1] || '';
      const lit = /^'([a-z][a-z-]*)'$/.exec(last);
      if (lit) found.set(lit[1], path.relative(path.join(SRC, '..'), file));
    }
  }
  return found;
}

test('the scanner finds the pass labels the call sites use (a floor, so the contract test below cannot pass by finding nothing)', () => {
  const found = passLiterals();
  for (const known of ['plan', 'implement', 'critique', 'revise', 'orient', 'local-agentic-write']) assert.ok(found.has(known), `scanner missed ${known}`);
  assert.ok(found.size >= 8, `only ${found.size} labels found`);
});

test('every pass label a call site hands to maybeLocked or maybeLockedOn is an approved currentPass', () => {
  const missing = [...passLiterals()].filter(([pass]) => !APPROVED_PASS_SET.has(pass)).map(([pass, file]) => `${pass} (${file})`);
  assert.deepEqual(missing, [], `unapproved pass labels used by call sites: ${missing.join(', ')}`);
});

test('a rejected pass throws the exact unapproved-pass message and writes no heartbeat file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-reject-'));
  try {
    let err;
    try {
      writeHeartbeatFile(dir, 'worker-test', 'working', 'model', 'task-1', 'not-a-pass');
    } catch (e) {
      err = e;
    }
    assert.ok(err, 'expected writeHeartbeatFile to throw for an unapproved pass');
    assert.equal(err.message, 'writeHeartbeatFile: unapproved currentPass "not-a-pass"');
    assert.equal(fs.existsSync(path.join(dir, 'worker-test.json')), false, 'a rejected pass must not write a heartbeat');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an approved pass is accepted without a throw and is written to the heartbeat file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-accept-'));
  try {
    assert.doesNotThrow(() => writeHeartbeatFile(dir, 'worker-test', 'working', 'model', 'task-1', 'orient'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'worker-test.json'), 'utf8')).currentPass, 'orient');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the case list of write_heartbeat_file in scripts/agent-manager-common.sh is exactly the JS allowlist', () => {
  const sh = fs.readFileSync(path.join(SRC, '..', 'scripts', 'agent-manager-common.sh'), 'utf8');
  const start = sh.indexOf('write_heartbeat_file() {');
  const caseMatch = /case "\$pass" in\s*\n\s*([a-z|-]+)\) ;;/.exec(sh.slice(start));
  assert.ok(caseMatch, 'case list not found');
  const shell = new Set(caseMatch[1].split('|'));
  assert.deepEqual([...shell].sort(), [...APPROVED_PASS_SET].sort());
});

test('writeHeartbeatFile accepts every label the call sites use, for real, and still rejects an unknown one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-pass-'));
  try {
    for (const pass of passLiterals().keys()) {
      writeHeartbeatFile(dir, 'worker-test', 'working', 'model', 'task-1', pass);
      assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'worker-test.json'), 'utf8')).currentPass, pass);
    }
    assert.throws(() => writeHeartbeatFile(dir, 'worker-test', 'working', 'model', 'task-1', 'not-a-pass'), (err) => {
      assert.equal(err.kind, CONFIG_ERROR_KIND);
      assert.match(err.message, /unapproved currentPass/);
      return true;
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
