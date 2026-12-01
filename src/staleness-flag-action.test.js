'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { actOnStaleness, decide, mode, confidenceNum, LEDGER, MIN_CONFIDENCE } = require('./staleness-flag-action.js');

// --- decide -----------------------------------------------------------------

test('decide: high-confidence already-implemented returns shouldClose true with evidence line preserved', () => {
  const d = decide({
    signal: 'already-implemented',
    confidence: 'high',
    evidence: ['asks to add `foo` -- but it is already defined in src/bar.js'],
    disposition: 'retire',
  });
  assert.equal(d.shouldClose, true);
  assert.equal(d.evidenceLine, 'asks to add `foo` -- but it is already defined in src/bar.js');
  assert.match(d.reason, /already-implemented/);
});

test('decide: invalid-premise does NOT trigger closure', () => {
  const d = decide({
    signal: 'invalid-premise',
    confidence: 'high',
    evidence: ['every file this task names is absent from the repo: src/x.js'],
  });
  assert.equal(d.shouldClose, false);
  assert.match(d.reason, /invalid-premise.*does not trigger closure/);
});

test('decide: evidenceLine field is correctly captured and stored when provided', () => {
  const explicit = 'custom evidence line from audit';
  const d = decide({
    signal: 'already-implemented',
    confidence: 0.95,
    evidenceLine: explicit,
    evidence: ['ignored because evidenceLine is set'],
  });
  assert.equal(d.shouldClose, true);
  assert.equal(d.evidenceLine, explicit);
});

test('decide: falls back to evidence[0] when evidenceLine is not provided', () => {
  const d = decide({
    signal: 'already-implemented',
    confidence: 0.9,
    evidence: ['first evidence line'],
  });
  assert.equal(d.shouldClose, true);
  assert.equal(d.evidenceLine, 'first evidence line');
});

test('decide: low confidence does NOT trigger closure', () => {
  const d = decide({
    signal: 'already-implemented',
    confidence: 0.5,
    evidence: ['some evidence'],
  });
  assert.equal(d.shouldClose, false);
  assert.match(d.reason, /confidence.*below threshold/);
});

test('decide: medium confidence (0.6) does NOT trigger closure (below 0.8 threshold)', () => {
  const d = decide({
    signal: 'already-implemented',
    confidence: 'medium',
    evidence: ['some evidence'],
  });
  assert.equal(d.shouldClose, false);
});

test('decide: duplicate-of does NOT trigger closure', () => {
  const d = decide({
    signal: 'duplicate-of',
    confidence: 'high',
    evidence: ['~95% token overlap'],
  });
  assert.equal(d.shouldClose, false);
});

// --- mode -------------------------------------------------------------------

test('mode: off, on, anything else is dry-run', () => {
  assert.deepEqual(
    ['off', 'ON', ' on ', '', undefined, 'yes'].map((v) => mode({ AGENT_MANAGER_STALENESS_FLAG_ACTION: v })),
    ['off', 'on', 'on', 'dry-run', 'dry-run', 'dry-run'],
  );
});

// --- actOnStaleness ---------------------------------------------------------

function tmpLedgerDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'staleness-flag-'));
}

test('actOnStaleness: dry-run (default) returns closed:false and writes a would-park row', () => {
  const dir = tmpLedgerDir();
  const audit = {
    signal: 'already-implemented',
    confidence: 'high',
    evidence: ['asks to add `bar` -- but it is already defined in src/baz.js'],
    disposition: 'retire',
  };
  const r = actOnStaleness(audit, { env: { AGENT_MANAGER_INSTANCES_DIR: dir } });
  assert.equal(r.closed, false);
  assert.equal(r.mode, 'dry-run');
  assert.equal(r.signal, 'already-implemented');
  assert.equal(r.evidenceLine, 'asks to add `bar` -- but it is already defined in src/baz.js');
  assert.match(r.reason, /already-implemented/);

  const rows = fs.readFileSync(path.join(dir, LEDGER), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, 'would-park');
  assert.equal(rows[0].evidenceLine, 'asks to add `bar` -- but it is already defined in src/baz.js');
});

test('actOnStaleness: mode on returns closed:true', () => {
  const dir = tmpLedgerDir();
  const audit = {
    signal: 'already-implemented',
    confidence: 0.95,
    evidence: ['evidence line'],
  };
  const r = actOnStaleness(audit, { env: { AGENT_MANAGER_STALENESS_FLAG_ACTION: 'on', AGENT_MANAGER_INSTANCES_DIR: dir } });
  assert.equal(r.closed, true);
  assert.equal(r.mode, 'on');
  const rows = fs.readFileSync(path.join(dir, LEDGER), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  assert.equal(rows[0].action, 'parked');
});

test('actOnStaleness: invalid-premise returns closed:false (never closes)', () => {
  const dir = tmpLedgerDir();
  const audit = {
    signal: 'invalid-premise',
    confidence: 'high',
    evidence: ['every file absent'],
  };
  const r = actOnStaleness(audit, { env: { AGENT_MANAGER_INSTANCES_DIR: dir } });
  assert.equal(r.closed, false);
  assert.match(r.reason, /does not trigger closure/);
});

test('actOnStaleness: mode off returns null', () => {
  const audit = {
    signal: 'already-implemented',
    confidence: 'high',
    evidence: ['evidence'],
  };
  assert.equal(actOnStaleness(audit, { env: { AGENT_MANAGER_STALENESS_FLAG_ACTION: 'off' } }), null);
});

test('actOnStaleness: below-threshold confidence returns closed:false', () => {
  const dir = tmpLedgerDir();
  const audit = {
    signal: 'already-implemented',
    confidence: 0.5,
    evidence: ['evidence'],
  };
  const r = actOnStaleness(audit, { env: { AGENT_MANAGER_INSTANCES_DIR: dir } });
  assert.equal(r.closed, false);
  assert.match(r.reason, /below threshold/);
});

test('actOnStaleness: evidence line preserved in ledger row', () => {
  const dir = tmpLedgerDir();
  const evidenceLine = 'custom-evidence-line-from-audit';
  const audit = {
    signal: 'already-implemented',
    confidence: 'high',
    evidenceLine,
    evidence: ['ignored'],
  };
  actOnStaleness(audit, { env: { AGENT_MANAGER_INSTANCES_DIR: dir } });
  const rows = fs.readFileSync(path.join(dir, LEDGER), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  assert.equal(rows[0].evidenceLine, evidenceLine);
});

// --- confidenceNum ------------------------------------------------------------

test('confidenceNum: maps string labels and numbers correctly', () => {
  assert.equal(confidenceNum('high'), 0.95);
  assert.equal(confidenceNum('medium'), 0.6);
  assert.equal(confidenceNum('low'), 0.3);
  assert.equal(confidenceNum(0.9), 0.9);
  assert.equal(confidenceNum(0.5), 0.5);
  assert.equal(confidenceNum('unknown'), 0);
  assert.equal(confidenceNum(null), 0);
});

test('MIN_CONFIDENCE is 0.8', () => {
  assert.equal(MIN_CONFIDENCE, 0.8);
});
