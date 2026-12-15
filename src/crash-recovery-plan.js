'use strict';

// Pure recovery planner for the crash-recovery pass on wok.
//
// planRecovery(observed) decides, from a snapshot of what is alive, which recovery actions to take and which things were deliberately
// left alone (with a reason). It does no I/O: no fs, no network, no process spawning, no clock, no timers. The caller observes the
// machine, calls this, and acts on the result.
//
// Order of the plan: dashboard first; then, only once the dashboard answers, the pipeline resume, the registry, tailscaled, the
// gpu-broker, and finally one 'run trigger X once' per pending drain trigger, but only when the pipeline was resumed or is running.
//
// Rules:
//   - the pipeline resumes only when intent.state is 'running', the pipeline is down, and no forge-mode or pipeline-paused marker is set;
//   - a missing intent, a 'stopped' or 'paused' intent, or a marker is a skip with a reason, never a resume;
//   - a healthy system returns no actions (so the caller sends no notification);
//   - actions that need the LAN address are deferred with a reason while it is down.
//
// Missing or malformed fields are treated as false / empty, so missing data can never cause a resume.

const LAN_BOUND = ['registry'];
const WAITING_FOR_DASHBOARD = 'waiting for dashboard to answer';

function planRecovery(observed) {
  const o = observed && typeof observed === 'object' ? observed : {};
  const intent = o.intent && typeof o.intent === 'object' ? o.intent : null;
  const drainTriggers = Array.isArray(o.drainTriggers) ? o.drainTriggers.filter((n) => typeof n === 'string' && n !== '') : [];
  const actions = [];
  const skipped = [];

  // 1. Dashboard first.
  if (!o.dashboardActive) {
    actions.push({ action: 'start dashboard', reason: 'dashboard service is not active' });
  } else if (!o.dashboardAnswers) {
    actions.push({ action: 'restart dashboard', reason: 'dashboard is active but not answering' });
  }

  // 2. Gate: nothing else until the dashboard answers.
  if (!o.dashboardAnswers) {
    skipped.push({ what: 'pipeline', reason: WAITING_FOR_DASHBOARD });
    skipped.push({ what: 'registry', reason: WAITING_FOR_DASHBOARD });
    skipped.push({ what: 'tailscaled', reason: WAITING_FOR_DASHBOARD });
    skipped.push({ what: 'gpu-broker', reason: WAITING_FOR_DASHBOARD });
    if (drainTriggers.length > 0) skipped.push({ what: 'drain triggers', reason: WAITING_FOR_DASHBOARD });
    return { actions, skipped };
  }

  // 3. Pipeline: resume only when it was running at the crash and nothing forbids it.
  let resumed = false;
  if (!intent) {
    skipped.push({ what: 'pipeline', reason: 'no intent recorded; not resuming' });
  } else if (intent.state === 'stopped') {
    skipped.push({ what: 'pipeline', reason: 'stopped on purpose; not starting' });
  } else if (intent.state === 'paused') {
    skipped.push({ what: 'pipeline', reason: 'paused; not starting' });
  } else if (intent.state !== 'running') {
    skipped.push({ what: 'pipeline', reason: 'unknown intent state; not resuming' });
  } else if (o.pipelineRunning) {
    // Already up: nothing to do and nothing to report.
  } else if (o.forgeModeMarker) {
    skipped.push({ what: 'pipeline', reason: 'forge-mode marker set; not resuming' });
  } else if (o.pipelinePausedMarker) {
    skipped.push({ what: 'pipeline', reason: 'pipeline-paused marker set; not resuming' });
  } else {
    resumed = true;
    actions.push({ action: 'resume pipeline', reason: 'intent is running and the pipeline is down' });
  }

  // 4. Registry: it listens on the LAN address, so defer it while the LAN is down.
  if (!o.registryListening) {
    const needsLan = LAN_BOUND.includes('registry');
    if (needsLan && !o.lanAddressUp) {
      skipped.push({ what: 'registry', reason: 'LAN address down; deferred until it appears' });
    } else {
      actions.push({ action: 'start registry', reason: 'registry is not listening' });
    }
  }

  // 5. tailscaled needs a 100.x address.
  if (!o.tailscaleHas100Address) {
    actions.push({ action: 'ensure tailscaled up', reason: 'tailscale has no 100.x address' });
  }

  // 6. gpu-broker: only when its marker says it is wanted.
  if (o.gpuBrokerMarkerPresent) {
    if (!o.gpuBrokerRunning) {
      actions.push({ action: 'ensure gpu-broker started', reason: 'marker present but broker not running' });
    }
  } else {
    skipped.push({ what: 'gpu-broker', reason: 'no marker; broker not wanted' });
  }

  // 7. Drains: only once the pipeline is resumed or running.
  if (resumed || o.pipelineRunning) {
    for (const name of drainTriggers) {
      actions.push({ action: `run trigger ${name} once`, reason: 'pending drain trigger while the pipeline runs' });
    }
  } else if (drainTriggers.length > 0) {
    skipped.push({ what: 'drain triggers', reason: 'pipeline is not running; drains wait' });
  }

  return { actions, skipped };
}

module.exports = { planRecovery };
