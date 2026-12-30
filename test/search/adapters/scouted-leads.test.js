'use strict';
require('../../../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const { scoutedLeads, validateLead } = require('../../../src/search/adapters/scouted-leads');

// ---- helpers ----

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'scouted-leads-test-'));
}

function writeLeadsFile(dir, data) {
  const filePath = path.join(dir, 'leads.json');
  fs.writeFileSync(filePath, JSON.stringify(data), 'utf8');
  return filePath;
}

function makeStubFs(overrides) {
  const base = { readFileSync: fs.readFileSync };
  return Object.assign(Object.create(null), base, overrides);
}

// ---- tests ----

test('scoutedLeads returns ok with valid leads', () => {
  const tmp = makeTmpDir();
  try {
    const filePath = writeLeadsFile(tmp, [
      { name: 'repo-a', url: 'https://github.com/a' },
      { name: 'repo-b', url: 'https://github.com/b' },
    ]);
    const result = scoutedLeads(filePath);
    assert.equal(result.status, 'ok');
    assert.equal(result.results.length, 2);
    assert.equal(result.results[0].name, 'repo-a');
    assert.equal(result.results[0].url, 'https://github.com/a');
    assert.equal(result.results[1].name, 'repo-b');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('scoutedLeads returns failed when file is missing', () => {
  const result = scoutedLeads('/tmp/nonexistent-leads-xyz-12345.json');
  assert.equal(result.status, 'failed');
  assert.equal(result.error, 'Leads file not found');
});

test('scoutedLeads returns failed for invalid JSON', () => {
  const tmp = makeTmpDir();
  try {
    const filePath = path.join(tmp, 'bad.json');
    fs.writeFileSync(filePath, '{not valid json', 'utf8');
    const result = scoutedLeads(filePath);
    assert.equal(result.status, 'failed');
    assert.equal(result.error, 'Invalid leads format');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('scoutedLeads returns failed when JSON is not an array', () => {
  const tmp = makeTmpDir();
  try {
    const filePath = writeLeadsFile(tmp, { name: 'repo-a', url: 'https://github.com/a' });
    const result = scoutedLeads(filePath);
    assert.equal(result.status, 'failed');
    assert.equal(result.error, 'Invalid leads format');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('scoutedLeads returns failed when entries lack required fields', () => {
  const tmp = makeTmpDir();
  try {
    const filePath = writeLeadsFile(tmp, [{ name: 'repo-a' }]);
    const result = scoutedLeads(filePath);
    assert.equal(result.status, 'failed');
    assert.match(result.error, /missing string url/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('scoutedLeads returns failed for empty name', () => {
  const tmp = makeTmpDir();
  try {
    const filePath = writeLeadsFile(tmp, [{ name: '', url: 'https://x.com' }]);
    const result = scoutedLeads(filePath);
    assert.equal(result.status, 'failed');
    assert.match(result.error, /missing string name/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('scoutedLeads returns failed for non-object entry', () => {
  const tmp = makeTmpDir();
  try {
    const filePath = writeLeadsFile(tmp, ['just a string']);
    const result = scoutedLeads(filePath);
    assert.equal(result.status, 'failed');
    assert.match(result.error, /not an object/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('scoutedLeads returns failed when leadsPath is empty', () => {
  const result = scoutedLeads('');
  assert.equal(result.status, 'failed');
  assert.match(result.error, /leadsPath/);
});

test('scoutedLeads uses injected fs when provided', () => {
  const stubFs = makeStubFs({
    readFileSync: () => JSON.stringify([{ name: 'stubbed', url: 'https://stub' }]),
  });
  const result = scoutedLeads('/any/path', { fs: stubFs });
  assert.equal(result.status, 'ok');
  assert.equal(result.results[0].name, 'stubbed');
});

test('scoutedLeads returns failed for empty array', () => {
  const tmp = makeTmpDir();
  try {
    const filePath = writeLeadsFile(tmp, []);
    const result = scoutedLeads(filePath);
    assert.equal(result.status, 'ok');
    assert.equal(result.results.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---- validateLead unit tests ----

test('validateLead accepts a valid entry', () => {
  const out = validateLead({ name: 'a', url: 'https://x.com' }, 0);
  assert.equal(out.name, 'a');
  assert.equal(out.url, 'https://x.com');
});

test('validateLead rejects non-object', () => {
  assert.throws(() => validateLead('string', 0), /not an object/);
});

test('validateLead rejects entry missing url', () => {
  assert.throws(() => validateLead({ name: 'a' }, 0), /missing string url/);
});

test('validateLead rejects entry missing name', () => {
  assert.throws(() => validateLead({ url: 'https://x.com' }, 0), /missing string name/);
});
