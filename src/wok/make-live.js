// Wok make-live handler (FF-5, piece 5e).
//
// Handles merge notices: listens for merge-notice events, checks if the live
// checkout is clean (no uncommitted changes) and not diverged, fast-forwards
// to the new head if clean, and skips with a warning if dirty or diverged.
//
// Identifies plugins needing restart based on the changed paths and only
// notifies for core pipeline and dashboard restarts (not all plugins).
//
// No side effects beyond checkout updates and plugin restart signals. Safe to
// call from the event bus.

const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const LIVE_CHECKOUT_DIR = process.env.AGENT_MANAGER_LIVE_CHECKOUT || path.join(process.cwd(), 'live');
const CORE_PIPELINE_PATHS = ['src/pipeline', 'src/dashboard'];

// Handles a merge notice event. Checks the live checkout state and takes
// action accordingly.
async function handleMergeNotice(event, env = process.env) {
  const { repo, newHead, changedPaths, restartNeeded } = event.payload;

  // Check if the live checkout is clean and not diverged.
  let checkoutState;
  try {
    checkoutState = await checkCheckoutState(LIVE_CHECKOUT_DIR, newHead, env);
  } catch (err) {
    logWarning(`Live checkout state check failed: ${err.message}`);
    return { action: 'skip', reason: 'checkout update failed', reasonDetail: err.message };
  }
  if (!checkoutState.clean) {
    logWarning(`Live checkout is dirty: ${checkoutState.reason}`);
    return { action: 'skip', reason: 'checkout dirty', reasonDetail: checkoutState.reason };
  }
  if (!checkoutState.notDiverged) {
    logWarning(`Live checkout is diverged from new head`);
    return { action: 'skip', reason: 'checkout diverged' };
  }

  // Fast-forward the live checkout to the new head.
  try {
    await fastForwardCheckout(LIVE_CHECKOUT_DIR, newHead, env);
  } catch (err) {
    logWarning(`Live checkout fast-forward failed: ${err.message}`);
    return { action: 'skip', reason: 'checkout update failed', reasonDetail: err.message };
  }

  // Identify plugins needing restart.
  const pluginsToRestart = identifyPluginsToRestart(changedPaths);
  if (restartNeeded && pluginsToRestart.length > 0) {
    await notifyPluginRestarts(pluginsToRestart, env);
    return { action: 'applied', pluginsToRestart };
  }

  return { action: 'applied', pluginsToRestart: [] };
}

// Checks if the live checkout is clean (no uncommitted changes) and not
// diverged from the target head. Returns { clean: boolean, notDiverged: boolean,
// reason?: string }.
async function checkCheckoutState(checkoutDir, targetHead, env) {
  // Cleanliness: any porcelain output means uncommitted changes.
  const status = await runGit(checkoutDir, ['status', '--porcelain'], env);
  if (status.trim() !== '') {
    const reason = status.trim().split('\n').slice(0, 5).join('; ').slice(0, 300);
    return { clean: false, notDiverged: false, reason };
  }

  // Fetch so targetHead is present locally, then check that the live HEAD is an
  // ancestor of targetHead (exit 0 = fast-forward possible, exit 1 = diverged).
  await runGit(checkoutDir, ['fetch'], env);
  try {
    await runGit(checkoutDir, ['merge-base', '--is-ancestor', 'HEAD', targetHead], env);
    return { clean: true, notDiverged: true };
  } catch (err) {
    if (err.code === 1) return { clean: true, notDiverged: false };
    throw err;
  }
}

// Fast-forwards the live checkout to the new head.
async function fastForwardCheckout(checkoutDir, newHead, env) {
  // --ff-only so this can never rewrite history; checkCheckoutState has already
  // confirmed the live HEAD is an ancestor of newHead.
  await runGit(checkoutDir, ['merge', '--ff-only', newHead], env);
}

// Runs a git command in dir with an argument array (no shell). Rejects on non-zero exit.
async function runGit(dir, args, env) {
  const { stdout } = await execFileAsync('git', args, { cwd: dir, env, maxBuffer: 10 * 1024 * 1024 });
  return stdout;
}

// Identifies which plugins need restarting based on the changed paths.
// Only returns plugins under src/pipeline or src/dashboard.
function identifyPluginsToRestart(changedPaths) {
  const plugins = new Set();
  for (const p of changedPaths) {
    for (const corePath of CORE_PIPELINE_PATHS) {
      if (p.startsWith(`${corePath}/`)) {
        const pluginName = p.split('/')[1];
        if (pluginName) plugins.add(pluginName);
      }
    }
  }
  return Array.from(plugins);
}

// Notifies affected plugins to restart. In a real implementation this would
// send signals to the plugin servers.
async function notifyPluginRestarts(plugins, env) {
  // TODO: implement plugin restart signaling.
  logInfo(`Notifying plugins to restart: ${plugins.join(', ')}`);
}

// Logger helpers.
function logWarning(msg) {
  console.warn(`[make-live] WARN: ${msg}`);
}

function logInfo(msg) {
  console.info(`[make-live] INFO: ${msg}`);
}

module.exports = {
  handleMergeNotice,
  identifyPluginsToRestart,
};
