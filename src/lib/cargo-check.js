'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { isRustRepo } = require('./rust-detect.js');

// FF-2/2a: on the first claim of a task in a Rust repo (a Cargo.toml at its root), look for
// the cargo binary on this host once and record that the check was done, so later claims in
// the same repo do not look again. Each draft is its own node process, so the record lives on
// disk in <pipelineDir>/toolchain-check.json, keyed by repoRoot. Nothing here polls or timers.

const MARKER_FILE = 'toolchain-check.json';

function defaultLookup() {
  try {
    execFileSync('which', ['cargo'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function readMarker(markerPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// Returns an array of task-log messages (empty when nothing needs saying). Never throws.
function checkCargoOnce({ repoRoot, pipelineDir, lookup = defaultLookup, hostname = os.hostname() }) {
  const messages = [];
  if (!repoRoot || !pipelineDir || !isRustRepo(repoRoot)) return messages;

  const markerPath = path.join(pipelineDir, MARKER_FILE);
  const marker = readMarker(markerPath);
  if (marker[repoRoot]) return messages;

  let found = false;
  try {
    found = lookup() === true;
  } catch {
    found = false;
  }
  if (!found) {
    messages.push(`not run: cargo is not installed on ${hostname}; install with rustup install stable`);
  }

  marker[repoRoot] = { checkedAt: new Date().toISOString(), cargoFound: found };
  try {
    fs.mkdirSync(pipelineDir, { recursive: true });
    fs.writeFileSync(markerPath, JSON.stringify(marker, null, 2));
  } catch (e) {
    messages.push(`toolchain check could not record its result in ${markerPath}: ${e && e.message ? e.message : e}`);
  }
  return messages;
}

module.exports = { checkCargoOnce, MARKER_FILE };
