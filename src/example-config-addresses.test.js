'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Guards the example config files against private network addresses. Reads local files only.
const ROOT = path.join(__dirname, '..');
const FILES = [
  'lanes.example.json',
  'agent-manager.env.example',
  'docs/PLUGIN_API.md',
  'docs/design-notes/managers-and-harness-contract.md',
];

const IPV4 = /\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g;

function read(rel) {
  const abs = path.join(ROOT, rel);
  assert.ok(fs.existsSync(abs), `missing file: ${rel}`);
  return fs.readFileSync(abs, 'utf8');
}

function isPrivateTarget(a, b) {
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10
  if (a === 192 && b === 168) return true;           // 192.168.0.0/16
  return false;
}

for (const rel of FILES) {
  test(`${rel} holds no address in 100.64.0.0/10 or 192.168.0.0/16`, () => {
    const text = read(rel);
    const hits = [];
    for (const m of text.matchAll(IPV4)) {
      if (isPrivateTarget(Number(m[1]), Number(m[2]))) hits.push(m[0]);
    }
    assert.deepEqual(hits, [], `private addresses in ${rel}`);
  });
}

test('lanes.example.json parses as JSON', () => {
  assert.doesNotThrow(() => JSON.parse(read('lanes.example.json')));
});

test('lanes.example.json uses the documentation address for the RX580 host, port kept', () => {
  assert.ok(read('lanes.example.json').includes('http://192.0.2.10:11434'));
});

test('agent-manager.env.example uses the documentation address for the P40 host, port kept', () => {
  assert.ok(read('agent-manager.env.example').includes('http://192.0.2.20:11434'));
});

test('docs/PLUGIN_API.md uses the documentation address for the P40 host, port kept', () => {
  assert.ok(read('docs/PLUGIN_API.md').includes('http://192.0.2.20:11434'));
});

test('the design note uses the documentation address for the mailroom host, port kept', () => {
  assert.ok(read('docs/design-notes/managers-and-harness-contract.md').includes('192.0.2.10:7464'));
});
