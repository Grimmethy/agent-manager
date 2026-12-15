'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const {
  computeRx580State,
  onLimitStatusChange,
  enableRx580,
  disableRx580,
  isRx580Enabled,
  setManualOverride,
  resetState,
  HYSTERESIS_MS,
} = require('../src/rx580-automation.js');

// ── Test helpers ──────────────────────────────────────────────────────

function createSandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rx580-test-'));
  const lanesPath = path.join(dir, 'lanes.json');
  // Start with an empty registry (no rx580 lane).
  fs.writeFileSync(lanesPath, JSON.stringify([]));
  const env = { AGENT_MANAGER_LANES_PATH: lanesPath };
  return { dir, lanesPath, env, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function makeRegistry(env, entries) {
  const lanesPath = env.AGENT_MANAGER_LANES_PATH;
  fs.writeFileSync(lanesPath, JSON.stringify(entries, null, 2));
}

// Build a default previous-state object for the pure function.
function defaultPrevState(overrides) {
  return Object.assign(
    {
      lastStatus: null,
      statusSince: null,
      lastChangeWasByAutomation: false,
      manualOverride: false,
      actedForStatus: null,
      rx580Enabled: false,
    },
    overrides || {},
  );
}

// ── Pure function tests ───────────────────────────────────────────────

describe('computeRx580State (pure)', () => {
  const t0 = 1_000_000_000_000; // fixed epoch ms for determinism
  const tHysteresis = t0 + HYSTERESIS_MS + 1; // just past hysteresis

  it('returns action "enable" when cloud limited, rx580 off, no override', () => {
    const prev = defaultPrevState({ lastStatus: 'limited', statusSince: t0 });
    const { state: next, action } = computeRx580State(prev, 'limited', tHysteresis);
    assert.equal(action, 'enable', 'should want to enable');
    assert.equal(next.lastChangeWasByAutomation, true, 'should mark automation origin');
    assert.equal(next.manualOverride, false, 'should clear manual override');
  });

  it('returns action "none" when cloud limited but rx580 already on', () => {
    const prev = defaultPrevState({
      lastStatus: 'limited',
      statusSince: t0,
      rx580Enabled: true,
    });
    const { action } = computeRx580State(prev, 'limited', tHysteresis);
    assert.equal(action, 'none', 'should not re-enable');
  });

  it('returns action "none" when cloud limited but manualOverride is set', () => {
    const prev = defaultPrevState({
      lastStatus: 'limited',
      statusSince: t0,
      manualOverride: true,
      rx580Enabled: false,
    });
    const { action } = computeRx580State(prev, 'limited', tHysteresis);
    assert.equal(action, 'none', 'should not enable with manual override');
  });

  it('returns action "disable" when cloud cleared and automation turned it on', () => {
    const prev = defaultPrevState({
      lastStatus: 'clear',
      statusSince: t0,
      lastChangeWasByAutomation: true,
      rx580Enabled: true,
    });
    const { state: next, action } = computeRx580State(prev, 'clear', tHysteresis);
    assert.equal(action, 'disable', 'should want to disable');
    assert.equal(next.lastChangeWasByAutomation, false, 'should clear automation flag');
  });

  it('returns action "none" when cloud cleared but automation did not turn it on', () => {
    const prev = defaultPrevState({
      lastStatus: 'clear',
      statusSince: t0,
      lastChangeWasByAutomation: false,
      rx580Enabled: true,
    });
    const { action } = computeRx580State(prev, 'clear', tHysteresis);
    assert.equal(action, 'none', 'should not disable non-automated change');
  });

  it('respects custom holdMs via options', () => {
    const shortHold = 1000; // 1 second
    const prev = defaultPrevState({ lastStatus: 'limited', statusSince: t0 });
    const justBefore = computeRx580State(prev, 'limited', t0 + shortHold - 1, { holdMs: shortHold });
    assert.equal(justBefore.action, 'none', 'should not act before holdMs');

    const justAfter = computeRx580State(prev, 'limited', t0 + shortHold + 1, { holdMs: shortHold });
    assert.equal(justAfter.action, 'enable', 'should act after holdMs');
  });

  it('defaults holdMs to HYSTERESIS_MS when options omitted', () => {
    const prev = defaultPrevState({ lastStatus: 'limited', statusSince: t0 });
    // Without options, should use HYSTERESIS_MS.
    const tooSoon = computeRx580State(prev, 'limited', t0 + HYSTERESIS_MS - 1);
    assert.equal(tooSoon.action, 'none', 'should not act before default hysteresis');

    const past = computeRx580State(prev, 'limited', t0 + HYSTERESIS_MS + 1);
    assert.equal(past.action, 'enable', 'should act after default hysteresis');
  });

  it('ignores invalid status', () => {
    const prev = defaultPrevState();
    const { action } = computeRx580State(prev, 'bogus', tHysteresis);
    assert.equal(action, 'none', 'invalid status should yield no action');
  });

  it('resets hysteresis timer on status change', () => {
    // First: status goes to 'limited' at t0, then we immediately see 'clear'.
    const prev1 = defaultPrevState({ lastStatus: null, statusSince: t0 });
    const afterLimited = computeRx580State(prev1, 'limited', t0);
    assert.equal(afterLimited.action, 'none', 'first transition starts timer, no action');

    // Now switch to 'clear' at t0 + 1s (well before hysteresis).
    const prev2 = defaultPrevState({
      lastStatus: 'limited',
      statusSince: t0 + 100,
      actedForStatus: null,
    });
    const afterClear = computeRx580State(prev2, 'clear', t0 + 100 + HYSTERESIS_MS + 1);
    assert.equal(afterClear.action, 'none', 'timer was reset by status change');
  });

  it('does not act twice for same status (actedForStatus guard)', () => {
    const prev = defaultPrevState({
      lastStatus: 'limited',
      statusSince: t0,
      actedForStatus: 'limited',
    });
    const { action } = computeRx580State(prev, 'limited', tHysteresis);
    assert.equal(action, 'none', 'already acted for this status');
  });

  it('does not mutate the input prevState', () => {
    const prev = defaultPrevState({ lastStatus: 'limited', statusSince: t0 });
    const prevCopy = Object.assign({}, prev);
    computeRx580State(prev, 'limited', tHysteresis);
    assert.deepEqual(prev, prevCopy, 'prevState should be unchanged');
  });

  it('returns unchanged state for status unchanged and under hysteresis', () => {
    const prev = defaultPrevState({ lastStatus: 'clear', statusSince: t0 });
    const { state: next } = computeRx580State(prev, 'clear', t0 + 100);
    assert.equal(next.lastStatus, 'clear', 'status unchanged');
    assert.equal(next.statusSince, t0, 'timer not reset');
  });
});

// ── Integration tests via onLimitStatusChange ─────────────────────────

describe('RX 580 automation (integration)', () => {
  let sandbox;

  before(() => {
    resetState();
  });

  afterEach(() => {
    resetState();
    if (sandbox) {
      sandbox.cleanup();
      sandbox = null;
    }
  });

  it('turns on rx580 when limit starts (after hysteresis)', () => {
    sandbox = createSandbox();
    const t0 = Date.now();

    // Simulate limit status held for 6 minutes (past hysteresis).
    // First call: status changes to 'limited' (starts hysteresis timer).
    onLimitStatusChange('limited', sandbox.env, t0);
    // Second call: status still 'limited' after 6 minutes (hysteresis passes).
    const acted = onLimitStatusChange('limited', sandbox.env, t0 + 6 * 60 * 1000);

    assert.equal(acted, true, 'automation should have acted');
    assert.equal(isRx580Enabled(sandbox.env), true, 'rx580 should be enabled');
  });

  it('turns off rx580 when limit clears (after hysteresis)', () => {
    sandbox = createSandbox();
    const t0 = Date.now();

    // First, enable rx580 via automation (cloud limited).
    // Two calls: first starts hysteresis, second (6 min later) acts.
    onLimitStatusChange('limited', sandbox.env, t0);
    onLimitStatusChange('limited', sandbox.env, t0 + 6 * 60 * 1000);
    assert.equal(isRx580Enabled(sandbox.env), true, 'rx580 should be enabled');

    // Now, clear the limit (held for 6 minutes).
    // Two calls: first starts hysteresis, second (6 min later) acts.
    const t1 = t0 + 12 * 60 * 1000;
    onLimitStatusChange('clear', sandbox.env, t1);
    const acted = onLimitStatusChange('clear', sandbox.env, t1 + 6 * 60 * 1000);

    assert.equal(acted, true, 'automation should have acted');
    assert.equal(isRx580Enabled(sandbox.env), false, 'rx580 should be disabled');
  });

  it('does not toggle on brief blip', () => {
    sandbox = createSandbox();
    const t0 = Date.now();

    // Rapidly flip status: limited → clear → limited, each for only 3 minutes.
    onLimitStatusChange('limited', sandbox.env, t0 + 3 * 60 * 1000);
    onLimitStatusChange('clear', sandbox.env, t0 + 4 * 60 * 1000);
    onLimitStatusChange('limited', sandbox.env, t0 + 5 * 60 * 1000);

    // rx580 should never have been touched.
    assert.equal(isRx580Enabled(sandbox.env), false, 'rx580 should still be disabled');
  });

  it('respects manual switch off', () => {
    sandbox = createSandbox();
    const t0 = Date.now();

    // Enable rx580 via automation (cloud limited, held for 6 minutes).
    onLimitStatusChange('limited', sandbox.env, t0);
    onLimitStatusChange('limited', sandbox.env, t0 + 6 * 60 * 1000);
    assert.equal(isRx580Enabled(sandbox.env), true, 'rx580 should be enabled');

    // Owner manually disables rx580.
    disableRx580(sandbox.env);
    assert.equal(isRx580Enabled(sandbox.env), false);

    // Cloud clears (held for 6 minutes). Automation should NOT re-enable
    // because it didn't turn rx580 on (owner did), and automation only
    // disables what it enabled.
    onLimitStatusChange('clear', sandbox.env, t0 + 12 * 60 * 1000);
    const acted = onLimitStatusChange('clear', sandbox.env, t0 + 18 * 60 * 1000);

    assert.equal(acted, false, 'automation should not have acted');
    assert.equal(isRx580Enabled(sandbox.env), false, 'rx580 should stay off');
  });

  it('respects manual override flag when limit starts', () => {
    sandbox = createSandbox();
    const t0 = Date.now();

    // Owner manually disables rx580 and sets manual override.
    enableRx580(sandbox.env);
    disableRx580(sandbox.env);
    setManualOverride(true);
    assert.equal(isRx580Enabled(sandbox.env), false);

    // Cloud becomes limited. Automation should NOT re-enable.
    const acted = onLimitStatusChange('limited', sandbox.env, t0 + 6 * 60 * 1000);

    assert.equal(acted, false, 'automation should not have acted');
    assert.equal(isRx580Enabled(sandbox.env), false, 'rx580 should stay off');
  });

  it('ignores repeated status (no-op)', () => {
    sandbox = createSandbox();
    const t0 = Date.now();

    // First call: status changes from null to 'limited' (starts hysteresis).
    const acted1 = onLimitStatusChange('limited', sandbox.env, t0);
    assert.equal(acted1, false, 'first call should not act (hysteresis)');

    // Second call: same status 'limited' after 6 minutes (hysteresis passes, acts).
    const acted2 = onLimitStatusChange('limited', sandbox.env, t0 + 6 * 60 * 1000);
    assert.equal(acted2, true, 'second call should act (hysteresis passed)');

    // Third call: same status 'limited' again (already acted, no-op).
    const acted3 = onLimitStatusChange('limited', sandbox.env, t0 + 7 * 60 * 1000);
    assert.equal(acted3, false, 'repeated status after acting should be ignored');
  });

  it('enableRx580 creates entry if missing', () => {
    sandbox = createSandbox();
    // Registry is empty (no rx580 lane).
    assert.equal(enableRx580(sandbox.env), true);
    assert.equal(isRx580Enabled(sandbox.env), true);

    // Verify the entry structure.
    const entries = JSON.parse(fs.readFileSync(sandbox.lanesPath, 'utf8'));
    const rx580 = entries.find(e => e.gpu === 'rx580');
    assert.ok(rx580, 'rx580 entry should exist');
    assert.equal(rx580.enabled, true);
    assert.equal(rx580.ollamaUrl, 'http://localhost:11434');
  });

  it('disableRx580 is safe when lane missing', () => {
    sandbox = createSandbox();
    // Registry is empty.
    const acted = disableRx580(sandbox.env);
    assert.equal(acted, false, 'should return false when lane missing');
  });
});
