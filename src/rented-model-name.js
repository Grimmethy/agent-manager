'use strict';

// Says whether a model name is the rented escalation model (feature escalations-try-a-rented-large-model-before-claude, FF-2).
//
// Reads one file: $HOME/.config/agent-manager/rented-tier.json (fields enabled, model, url, until). `file` overrides the path (tests).
// isRentedModel(name) is true only when enabled is true and model equals name.
//
// It never throws and makes no network call. A missing, unreadable or malformed file, or a JSON value of null, all mean false,
// so the small-model rules apply. Each call is a synchronous read; there is no timer, watcher or poll.

const fs = require('fs');
const os = require('os');
const path = require('path');

function rentedTierPath(env = process.env) {
  return path.join(env.HOME || os.homedir(), '.config', 'agent-manager', 'rented-tier.json');
}

function isRentedModel(name, { env = process.env, file } = {}) {
  try {
    const p = file || rentedTierPath(env);
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    return typeof name === 'string' && parsed.enabled === true && parsed.model === name;
  } catch {
    return false;
  }
}

module.exports = { isRentedModel, rentedTierPath };
