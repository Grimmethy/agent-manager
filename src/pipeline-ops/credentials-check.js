// Push credentials check (FF-5, piece 5b).
//
// Validates GitHub push credentials before a merge attempt. The node stores
// credentials in its local config (typically $AGENT_MANAGER_NODE_CONFIG or a
// .env file in the node's working directory); this module checks for presence
// and format without touching the network.
//
// Returns a structured result: { valid: true } on success, or { valid: false,
// error: '<reason>' } with a specific message indicating which component is
// missing or invalid. The merge flow uses this result to decide whether to
// proceed or transition the task to blocked.
//
// No side effects. Safe to call from the merge flow.

const fs = require('fs');
const path = require('path');

// Default config paths to check, in order. The first file that exists wins.
const CONFIG_PATHS = [
  process.env.AGENT_MANAGER_NODE_CONFIG,
  path.join(process.cwd(), '.env'),
  path.join(process.env.HOME || '~', '.agent-manager', 'credentials'),
];

// Checks for the presence of GitHub push credentials in the node's local
// config. Returns { valid: true, token: '<token>' } on success, or { valid:
// false, error: '<reason>' } with a specific message.
function checkCredentials(env = process.env) {
  // Look for GITHUB_PAT or GH_TOKEN in the environment first (fast path).
  const token = env.GITHUB_PAT || env.GH_TOKEN;
  if (token) {
    if (typeof token !== 'string' || token.length < 10) {
      return { valid: false, error: 'GITHUB_PAT or GH_TOKEN is present but too short or not a string' };
    }
    return { valid: true, token };
  }

  // Fall back to config files.
  for (const configPath of CONFIG_PATHS) {
    if (!configPath) continue;
    try {
      if (!fs.existsSync(configPath)) continue;
      const content = fs.readFileSync(configPath, 'utf8');
      // Parse simple KEY=VALUE format (no quotes, no escaping).
      const match = content.match(/^GITHUB_PAT=(.+)$/m) || content.match(/^GH_TOKEN=(.+)$/m);
      if (match) {
        const tokenValue = match[1].trim();
        if (tokenValue.length < 10) {
          return { valid: false, error: `Credentials file ${configPath} contains a GITHUB_PAT/GH_TOKEN that is too short` };
        }
        return { valid: true, token: tokenValue };
      }
    } catch (err) {
      // Skip unreadable files.
    }
  }

  return { valid: false, error: 'No GITHUB_PAT or GH_TOKEN found in environment or config files' };
}

// Validates a token's format (non-empty, correct prefix). GitHub PATs typically
// start with "ghp_" or "github_pat_"; we accept either. Returns { valid: true }
// or { valid: false, error: '<reason>' }.
function validateTokenFormat(token) {
  if (!token || typeof token !== 'string') {
    return { valid: false, error: 'Token is empty or not a string' };
  }
  if (token.length < 20) {
    return { valid: false, error: `Token is too short (${token.length} chars)` };
  }
  if (!token.startsWith('ghp_') && !token.startsWith('github_pat_')) {
    return { valid: false, error: 'Token does not start with ghp_ or github_pat_ prefix' };
  }
  return { valid: true };
}

module.exports = {
  checkCredentials,
  validateTokenFormat,
};
