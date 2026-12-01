'use strict';

// Gateway lifecycle management: start/stop gateway services for worker lanes.
//
// Dependences:
//   src/lanes.js            laneById(id) / getLanes()
//   src/worker-switch.js    isDisabled(id)
//
// Contract:
//   - No setInterval / setTimeout re-arming / while-true sleep loops.
//   - Check gateway service status before acting (reads status.json).
//   - Log state transitions for observability.
//   - Handle errors gracefully (best-effort, never throw for gateway operations).
//   - Model access goes through src/local-client.js; this module never talks to Ollama directly.

const fs = require('fs');
const path = require('path');
const { laneById } = require('./lanes.js');
const { isDisabled } = require('./worker-switch.js');

// Resolve the gateway directory from environment or default to ./gateway.
// Mirrors the derivation used by scripts/launch.sh and scripts/stop.sh.
function resolveGatewayDir(env = process.env) {
  const repoRoot = env.AGENT_MANAGER_REPO_ROOT || process.cwd();
  return env.AGENT_MANAGER_GATEWAY_DIR || path.join(repoRoot, 'gateway');
}

// Check if a gateway is currently running for a lane.
// Returns true if status.json exists and reports running: true.
// Returns false if status.json doesn't exist or reports running: false.
function isGatewayRunning(laneId, env = process.env) {
  const gatewayDir = resolveGatewayDir(env);
  const statusPath = path.join(gatewayDir, laneId, 'status.json');

  try {
    const text = fs.readFileSync(statusPath, 'utf8');
    const status = JSON.parse(text);
    return status.running === true;
  } catch (e) {
    if (e.code === 'ENOENT') {
      return false; // No status file = not running
    }
    // Other errors (permission denied, etc.) = treat as not running
    return false;
  }
}

// Log a gateway state transition for observability.
function logGatewayTransition(laneId, fromState, toState, detail = '') {
  const timestamp = new Date().toISOString();
  const message = `[gateway-control] ${laneId}: ${fromState} -> ${toState}${detail ? ' ' + detail : ''}`;
  process.stdout.write(message + '\n');
}

// Start the gateway for a lane.
// Steps:
//   1. Validate the lane exists.
//   2. Check if gateway is already running (skip if so).
//   3. Ensure the gateway directory structure exists.
//   4. Start the gateway process (via launch.sh or direct execution).
//   5. Verify the gateway started successfully.
//
// Returns true if the gateway is now running, false otherwise.
async function startGateway(laneId, env = process.env) {
  // 1. Validate the lane.
  const lane = laneById(laneId, env);
  if (!lane) {
    logGatewayTransition(laneId, 'unknown', 'error', `lane ${laneId} not found`);
    return false;
  }

  // 2. Check if already running.
  if (isGatewayRunning(laneId, env)) {
    logGatewayTransition(laneId, 'running', 'skipped', 'already running');
    return true;
  }

  // 3. Ensure gateway directory exists.
  const gatewayDir = resolveGatewayDir(env);
  const laneGatewayDir = path.join(gatewayDir, laneId);
  try {
    fs.mkdirSync(laneGatewayDir, { recursive: true });
  } catch (e) {
    logGatewayTransition(laneId, 'unknown', 'error', `cannot create gateway dir: ${e.message}`);
    return false;
  }

  // 4. Start the gateway process.
  // Use the launch.sh script if available, otherwise fall back to direct execution.
  const repoRoot = env.AGENT_MANAGER_REPO_ROOT || process.cwd();
  const launchScript = path.join(repoRoot, 'scripts', 'launch.sh');

  try {
    // Check if launch.sh exists and is executable.
    if (fs.existsSync(launchScript) && fs.statSync(launchScript).mode & 0o111) {
      const { execSync } = require('child_process');
      const cmd = `${launchScript} start ${laneId}`;
      logGatewayTransition(laneId, 'stopped', 'starting', `running: ${cmd}`);

      // Run the launch script (synchronous, non-blocking from caller's perspective).
      execSync(cmd, {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30000, // 30 second timeout
        env: { ...env, PATH: env.PATH || process.env.PATH },
      });

      logGatewayTransition(laneId, 'starting', 'started', 'launch.sh completed');
    } else {
      // Fallback: log that launch.sh is not available.
      logGatewayTransition(laneId, 'stopped', 'error', 'launch.sh not available');
      return false;
    }
  } catch (e) {
    logGatewayTransition(laneId, 'starting', 'error', `launch failed: ${e.message}`);
    return false;
  }

  // 5. Verify the gateway started successfully.
  // Give it a moment to initialize, then check status.json.
  try {
    const statusPath = path.join(laneGatewayDir, 'status.json');
    const text = fs.readFileSync(statusPath, 'utf8');
    const status = JSON.parse(text);

    if (status.running === true) {
      logGatewayTransition(laneId, 'started', 'verified', `gateway running on port ${status.port || 'unknown'}`);
      return true;
    } else {
      logGatewayTransition(laneId, 'started', 'error', 'status.json reports not running');
      return false;
    }
  } catch (e) {
    logGatewayTransition(laneId, 'started', 'error', `cannot verify status: ${e.message}`);
    return false;
  }
}

// Stop the gateway for a lane.
// Steps:
//   1. Check if gateway is running (skip if not).
//   2. Stop the gateway process (via stop.sh or direct execution).
//   3. Verify the gateway stopped successfully.
//
// Returns true if the gateway is now stopped, false otherwise.
async function stopGateway(laneId, env = process.env) {
  // 1. Check if running.
  if (!isGatewayRunning(laneId, env)) {
    logGatewayTransition(laneId, 'stopped', 'skipped', 'not running');
    return true;
  }

  // 2. Stop the gateway process.
  const repoRoot = env.AGENT_MANAGER_REPO_ROOT || process.cwd();
  const stopScript = path.join(repoRoot, 'scripts', 'stop.sh');

  try {
    // Check if stop.sh exists and is executable.
    if (fs.existsSync(stopScript) && fs.statSync(stopScript).mode & 0o111) {
      const { execSync } = require('child_process');
      const cmd = `${stopScript} ${laneId}`;
      logGatewayTransition(laneId, 'running', 'stopping', `running: ${cmd}`);

      // Run the stop script (synchronous, non-blocking from caller's perspective).
      execSync(cmd, {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30000, // 30 second timeout
        env: { ...env, PATH: env.PATH || process.env.PATH },
      });

      logGatewayTransition(laneId, 'stopping', 'stopped', 'stop.sh completed');
    } else {
      // Fallback: log that stop.sh is not available.
      logGatewayTransition(laneId, 'running', 'error', 'stop.sh not available');
      return false;
    }
  } catch (e) {
    logGatewayTransition(laneId, 'stopping', 'error', `stop failed: ${e.message}`);
    return false;
  }

  // 3. Verify the gateway stopped successfully.
  try {
    const gatewayDir = resolveGatewayDir(env);
    const laneGatewayDir = path.join(gatewayDir, laneId);
    const statusPath = path.join(laneGatewayDir, 'status.json');
    const text = fs.readFileSync(statusPath, 'utf8');
    const status = JSON.parse(text);

    if (status.running === false) {
      logGatewayTransition(laneId, 'stopped', 'verified', 'gateway stopped');
      return true;
    } else {
      logGatewayTransition(laneId, 'stopped', 'error', 'status.json still reports running');
      return false;
    }
  } catch (e) {
    logGatewayTransition(laneId, 'stopped', 'error', `cannot verify status: ${e.message}`);
    return false;
  }
}

module.exports = {
  startGateway,
  stopGateway,
  isGatewayRunning,
  resolveGatewayDir,
  logGatewayTransition,
};
