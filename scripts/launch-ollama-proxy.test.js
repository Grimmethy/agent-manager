'use strict';
// Checks the ollama-proxy entry in scripts/launch.sh as text: no process is started.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const launchPath = path.join(__dirname, 'launch.sh');

test('launch.sh starts ollama-proxy once, after queue-watchdog and before the plugin trigger pass', () => {
  const text = fs.readFileSync(launchPath, 'utf8');
  const lines = text.split('\n');
  const proxyLines = [];
  lines.forEach((l, i) => { if (l.includes('start_bg "ollama-proxy"')) proxyLines.push(i); });
  assert.equal(proxyLines.length, 1);
  const watchdog = lines.findIndex((l) => l.includes('watchdog-service.sh" start'));
  const trigger = lines.findIndex((l) => l.includes('# --- plugin trigger pass (begin) ---'));
  assert.ok(watchdog >= 0, 'queue-watchdog entry missing');
  assert.ok(trigger > watchdog, 'plugin trigger pass marker not after queue-watchdog');
  assert.ok(proxyLines[0] > watchdog && proxyLines[0] < trigger, 'ollama-proxy entry is not between queue-watchdog and the plugin trigger pass');
});

test('the ollama-proxy entry uses the pid-file start_bg guard, not pgrep', () => {
  const text = fs.readFileSync(launchPath, 'utf8');
  const idx = text.indexOf('start_bg "ollama-proxy"');
  assert.ok(idx >= 0, 'ollama-proxy entry missing');
  assert.ok(!text.slice(idx, idx + 300).includes('pgrep'), 'ollama-proxy entry uses pgrep');
});
