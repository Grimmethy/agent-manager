'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeResearchOutputs } = require('./project-research-output.js');

const LENS_FILES = [
  'similar-open-projects.md',
  'commercial-products.md',
  'parts.md',
  'safety-regulatory.md',
  'reusable-software.md',
  'summary.md',
];

function tmpMaster() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pro-test-'));
}

test('writes the five lens files and summary.md under docs/research', () => {
  const master = tmpMaster();
  writeResearchOutputs(master, {});
  for (const f of LENS_FILES) {
    assert.ok(fs.existsSync(path.join(master, 'docs', 'research', f)), f + ' missing');
  }
});

test('proposed.yaml holds slot, part, why, link for each proposed candidate', () => {
  const master = tmpMaster();
  writeResearchOutputs(master, {
    parts: {
      candidates: [
        { proposed: true, slot: 'motor', part: 'NEMA 17', why: 'torque', link: 'https://example.com/a', price: '12.00' },
        { proposed: false, slot: 'frame', part: 'Skip', why: 'x', link: 'https://example.com/b' },
      ],
    },
  });
  const yaml = fs.readFileSync(path.join(master, 'options', 'proposed.yaml'), 'utf8');
  assert.match(yaml, /slot: "motor"/);
  assert.match(yaml, /part: "NEMA 17"/);
  assert.match(yaml, /why: "torque"/);
  assert.match(yaml, /link: "https:\/\/example\.com\/a"/);
  assert.match(yaml, /price: "12\.00"/);
  assert.doesNotMatch(yaml, /Skip/);
});

test('an existing options.yaml fixture is byte-identical after the call', () => {
  const master = tmpMaster();
  const optionsDir = path.join(master, 'options');
  fs.mkdirSync(optionsDir, { recursive: true });
  const fixture = path.join(optionsDir, 'options.yaml');
  const original = 'accepted:\n  - slot: frame\n    part: "keep me"\n';
  fs.writeFileSync(fixture, original);
  writeResearchOutputs(master, {
    parts: { candidates: [{ proposed: true, slot: 'motor', part: 'NEMA 17', why: 'torque', link: 'https://example.com/a' }] },
  });
  assert.strictEqual(fs.readFileSync(fixture, 'utf8'), original);
});

test('an unknown lens key throws before any write', () => {
  const master = tmpMaster();
  assert.throws(() => writeResearchOutputs(master, { bogus: {} }), /unknown lens key: bogus/);
  assert.strictEqual(fs.existsSync(path.join(master, 'docs')), false);
  assert.strictEqual(fs.existsSync(path.join(master, 'options')), false);
});

test('grill questions from strong findings are appended once, not duplicated', () => {
  const master = tmpMaster();
  const results = {
    'parts': { findings: [{ text: 'Is torque enough?', strong: true }, { text: 'weak one', strong: false }] },
  };
  writeResearchOutputs(master, results, { grillFile: 'docs/grill.md' });
  writeResearchOutputs(master, results, { grillFile: 'docs/grill.md' });
  const grill = fs.readFileSync(path.join(master, 'docs', 'grill.md'), 'utf8');
  const hits = grill.split('\n').filter(l => l === '- Is torque enough?');
  assert.strictEqual(hits.length, 1);
  assert.doesNotMatch(grill, /weak one/);
});
