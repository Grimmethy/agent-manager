'use strict';

// RX 580 failover automation: when the Haiku cloud lanes are plan-limited,
// enable the local worker-rx580 lane; when the limit clears, disable it —
// but only if the automation itself turned it on. Manual overrides are
// respected. Hysteresis prevents toggling on brief blips.
//
// Design: event-driven. The module exposes `onLimitStatusChange(newStatus)`
// which the caller invokes whenever the cloud plan-limit state flips.
// No setInterval, no sleep loops, no cron. Hysteresis is enforced via a
// timestamp comparison inside the event handler.
//
// The hysteresis state machine is extracted into the pure function
// `computeRx580State(prevState, candidateStatus, now, options)` which
// takes a previous-state object, a candidate new status ('limited' |
// 'clear'), an injected clock, and options (defaulting `holdMs` to
// HYSTERESIS_MS). It returns `{ state, action }` with no side effects.
// The wrapper `onLimitStatusChange` retains file I/O and registry updates.
//
// Lane I/O reads/writes the lanes registry (lanes.json) directly. The rx580
// lane is identified by `gpu: 'rx580'`; its id auto-derives as `worker-rx580`.

const fs = require('fs');
const path = require('path');

const HYSTERESIS_MS = 5 * 60 * 1000; // 5 minutes
const RX580_GPU = 'rx580';

// Module-level state (single instance per require). Tests can reset by
// re-requiring or by calling the internal reset exposed for testing.
let state = {
  lastStatus: null,           // 'limited' | 'clear' | null
  statusSince: null,          // timestamp when current status began holding
  rx580Enabled: false,        // current effective enabled state
  lastChangeWasByAutomation: false, // did automation last toggle the switch?
  manualOverride: false,      // owner manually flipped the switch
  actedForStatus: null,       // status we've already acted on (to avoid repeated actions)
};

function getRegistryPath(env) {
  return (env && env.AGENT_MANAGER_LANES_PATH) || path.join(__dirname, '..', 'lanes.json');
}

function readRegistry(env) {
  const file = getRegistryPath(env);
  try {
    const text = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(text);
    const entries = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.lanes) ? parsed.lanes : []);
    return entries || [];
  } catch {
    return [];
  }
}

function writeRegistry(entries, env) {
  const file = getRegistryPath(env);
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(file, JSON.stringify(entries, null, 2));
}

function findRx580Entry(entries) {
  return entries.findIndex(e => e && e.gpu === RX580_GPU);
}

function isRx580Enabled(env) {
  const entries = readRegistry(env);
  const idx = findRx580Entry(entries);
  if (idx === -1) return false;
  // enabled === false means disabled; undefined or true means enabled.
  return entries[idx].enabled !== false;
}

function enableRx580(env) {
  const entries = readRegistry(env);
  const idx = findRx580Entry(entries);
  if (idx === -1) {
    // Create a new rx580 entry with sensible defaults.
    entries.push({
      gpu: RX580_GPU,
      ollamaUrl: 'http://localhost:11434',
      model: 'qwen3-vl:8b-instruct',
      enabled: true,
    });
  } else {
    entries[idx].enabled = true;
  }
  writeRegistry(entries, env);
  return true;
}

function disableRx580(env) {
  const entries = readRegistry(env);
  const idx = findRx580Entry(entries);
  if (idx !== -1) {
    entries[idx].enabled = false;
    writeRegistry(entries, env);
    return true;
  }
  return false;
}

/**
 * Pure hysteresis state machine. Given the previous hysteresis state,
 * a candidate new status ('limited' | 'clear'), an injected clock,
 * and options (with default holdMs = HYSTERESIS_MS), returns the
 * updated state and the action to take ('none' | 'enable' | 'disable').
 *
 * Asymmetric accept rules:
 *   - ENABLE: only when cloud is limited AND rx580 is currently off
 *     AND there is no manualOverride.
 *   - DISABLE: only when cloud recovered AND lastChangeWasByAutomation
 *     is set (automation must have turned it on to be allowed to turn it off).
 *
 * Hysteresis: the current status must have held for `holdMs` before
 * the automation acts. The first call with a new status starts the
 * timer; subsequent calls (with the same status) check if hysteresis
 * has passed.
 *
 * @param {object} prevState      - Previous hysteresis state.
 *   Fields: lastStatus, statusSince, lastChangeWasByAutomation,
 *           manualOverride, actedForStatus, rx580Enabled.
 * @param {string} candidateStatus - 'limited' | 'clear'.
 * @param {number} now            - Injected timestamp (ms since epoch).
 * @param {object} [options]      - { holdMs } (defaults to HYSTERESIS_MS).
 * @returns {{ state: object, action: 'none' | 'enable' | 'disable' }}
 */
function computeRx580State(prevState, candidateStatus, now, options) {
  const holdMs = (options && options.holdMs != null) ? options.holdMs : HYSTERESIS_MS;

  // Validate candidate status; invalid input returns no action.
  if (candidateStatus !== 'limited' && candidateStatus !== 'clear') {
    return { state: prevState, action: 'none' };
  }

  // Copy state to avoid mutating the caller's input.
  const newState = {
    lastStatus: prevState.lastStatus,
    statusSince: prevState.statusSince,
    lastChangeWasByAutomation: prevState.lastChangeWasByAutomation,
    manualOverride: prevState.manualOverride,
    actedForStatus: prevState.actedForStatus,
    rx580Enabled: prevState.rx580Enabled,
  };

  // Update status if changed, and reset the hysteresis timer.
  if (candidateStatus !== newState.lastStatus) {
    newState.lastStatus = candidateStatus;
    newState.statusSince = now;
    newState.actedForStatus = null; // reset acted flag for new status
  }

  // Hysteresis: require the status to hold for holdMs.
  if (now - newState.statusSince < holdMs) {
    return { state: newState, action: 'none' };
  }

  // Hysteresis passed — but only act once per status (avoid repeated actions).
  if (newState.actedForStatus === candidateStatus) {
    return { state: newState, action: 'none' };
  }

  // Asymmetric decision.
  let action = 'none';
  if (candidateStatus === 'limited') {
    // Cloud is limited — enable rx580 as failover, but only if:
    // 1. rx580 is currently disabled, AND
    // 2. there's no manual override (owner flipped it off intentionally).
    if (!newState.rx580Enabled && !newState.manualOverride) {
      newState.lastChangeWasByAutomation = true;
      newState.manualOverride = false;
      action = 'enable';
    }
  } else {
    // Cloud recovered — disable rx580, but ONLY if automation turned it on
    // AND rx580 is currently enabled (otherwise it was already off).
    // If the owner manually left it on, respect their choice.
    if (newState.rx580Enabled && newState.lastChangeWasByAutomation) {
      newState.lastChangeWasByAutomation = false;
      action = 'disable';
    }
  }

  return { state: newState, action };
}

// Core state machine. Called whenever the cloud plan-limit status changes
// (or on a heartbeat). Returns true if the automation acted (toggled rx580),
// false otherwise.
function onLimitStatusChange(newStatus, env, now) {
  if (typeof newStatus !== 'string' || (newStatus !== 'limited' && newStatus !== 'clear')) {
    return false;
  }
  env = env || process.env;
  now = typeof now === 'number' ? now : Date.now();

  // Read current rx580 enabled state from the registry (file I/O).
  const rx580Enabled = isRx580Enabled(env);

  // Build the previous-state object to hand to the pure function.
  const prevState = {
    lastStatus: state.lastStatus,
    statusSince: state.statusSince,
    lastChangeWasByAutomation: state.lastChangeWasByAutomation,
    manualOverride: state.manualOverride,
    actedForStatus: state.actedForStatus,
    rx580Enabled,
  };

  // Delegate to the pure function.
  const { state: newState, action } = computeRx580State(prevState, newStatus, now);

  // Apply the requested action (file I/O happens here, in the wrapper).
  let acted = false;
  if (action === 'enable') {
    enableRx580(env);
    acted = true;
  } else if (action === 'disable') {
    disableRx580(env);
    acted = true;
  }

  // Update module-level state from the pure function's output.
  state.lastStatus = newState.lastStatus;
  state.statusSince = newState.statusSince;
  state.lastChangeWasByAutomation = newState.lastChangeWasByAutomation;
  state.manualOverride = newState.manualOverride;
  state.actedForStatus = newState.actedForStatus;
  state.rx580Enabled = newState.rx580Enabled;

  return acted;
}

// Call when the owner manually toggles the rx580 switch. This tells the
// automation to respect the manual choice and not override it.
function setManualOverride(flag) {
  state.manualOverride = !!flag;
}

// Exposed for testing: reset all state to initial values.
function resetState() {
  state = {
    lastStatus: null,
    statusSince: null,
    rx580Enabled: false,
    lastChangeWasByAutomation: false,
    manualOverride: false,
    actedForStatus: null,
  };
}

module.exports = {
  computeRx580State,
  onLimitStatusChange,
  enableRx580,
  disableRx580,
  isRx580Enabled,
  setManualOverride,
  resetState,
  HYSTERESIS_MS,
  RX580_GPU,
};
