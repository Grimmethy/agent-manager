/**
 * Tests for src/task-domains-registry.js
 *
 * Verifies:
 *   1. getStandardDomains() returns all standard domains (default, adhoc, plus every registered source).
 *   2. Each domain has a valid shape (workDirKind, successCheck).
 *   3. isStandardDomain() correctly identifies standard vs. non-standard domains.
 *   4. getDomainShape() returns null for non-standard domains.
 *   5. Adding a new source automatically adds its domain to the set.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { registerTaskSource, clearRegistry } = require('./task-source-registry.js');
const { getStandardDomains, isStandardDomain, getDomainShape, ALWAYS_PRESENT, DEFAULT_SHAPE } = require('./task-domains-registry.js');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const SRC_DIR = __dirname;

// Fresh process: nothing is registered until getStandardDomains() loads task-sources.js.
test('fresh process: getStandardDomains includes every source task-sources.js registers, plus default and adhoc', () => {
  const code = `
    const dir = ${JSON.stringify(SRC_DIR)};
    const { getStandardDomains } = require(dir + '/task-domains-registry.js');
    const domains = Object.keys(getStandardDomains());
    require(dir + '/task-sources.js');
    const sources = require(dir + '/task-source-registry.js').getRegisteredSources().map((s) => s.name);
    console.log(JSON.stringify({ domains, sources }));
  `;
  const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const { domains, sources } = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.ok(sources.length > 0, 'task-sources.js must register at least one source');
  for (const name of sources) assert.ok(domains.includes(name), `source ${name} must be a domain`);
  assert.ok(domains.includes('default'), 'default must be present');
  assert.ok(domains.includes('adhoc'), 'adhoc must be present');
});

// If task-sources.js cannot be loaded, the error must propagate: no short list is returned.
test('forced task-sources.js load failure: getStandardDomains throws and returns nothing', () => {
  const code = `
    const Module = require('module');
    const orig = Module._load;
    Module._load = function (request, ...rest) {
      if (String(request).endsWith('task-sources.js')) throw new Error('forced load failure');
      return orig.call(this, request, ...rest);
    };
    const dir = ${JSON.stringify(SRC_DIR)};
    try {
      const list = require(dir + '/task-domains-registry.js').getStandardDomains();
      console.log('RETURNED:' + Object.keys(list).length);
    } catch (e) {
      console.log('THREW:' + e.message);
    }
  `;
  const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('THREW:forced load failure'), r.stdout);
  assert.ok(!r.stdout.includes('RETURNED:'), r.stdout);
});

test.beforeEach(() => {
  clearRegistry();
});

test('getStandardDomains includes default and adhoc', () => {
  const domains = getStandardDomains();
  assert.ok('default' in domains, 'default domain must be present');
  assert.ok('adhoc' in domains, 'adhoc domain must be present');
});

test('getStandardDomains includes every registered source name', () => {
  registerTaskSource('test_source_a', { priority: 10 });
  registerTaskSource('test_source_b', { priority: 20 });
  const domains = getStandardDomains();
  assert.ok('test_source_a' in domains, 'registered source a must become a domain');
  assert.ok('test_source_b' in domains, 'registered source b must become a domain');
});

test('getStandardDomains returns domains with valid shapes', () => {
  registerTaskSource('shape_test', { priority: 5 });
  const domains = getStandardDomains();
  for (const [name, shape] of Object.entries(domains)) {
    assert.ok(typeof shape.workDirKind === 'string', `${name}: workDirKind must be a string`);
    assert.ok(typeof shape.successCheck === 'string', `${name}: successCheck must be a string`);
    assert.ok(
      shape.workDirKind === 'repoRoot' || shape.workDirKind === 'secondBrainDir' || shape.workDirKind === 'taxharvestRoot',
      `${name}: workDirKind must be one of repoRoot/secondBrainDir/taxharvestRoot (got ${shape.workDirKind})`,
    );
  }
});

test('isStandardDomain returns true for default, adhoc, and registered sources', () => {
  registerTaskSource('standard_test', { priority: 1 });
  assert.ok(isStandardDomain('default'), 'default is standard');
  assert.ok(isStandardDomain('adhoc'), 'adhoc is standard');
  assert.ok(isStandardDomain('standard_test'), 'registered source is standard');
});

test('isStandardDomain returns false for arbitrary strings', () => {
  assert.ok(!isStandardDomain('not_a_real_domain'), 'arbitrary string is not standard');
  assert.ok(!isStandardDomain(''), 'empty string is not standard');
});

test('getDomainShape returns shape for standard domains', () => {
  registerTaskSource('shape_query', { priority: 1 });
  const shape = getDomainShape('shape_query');
  assert.ok(shape, 'shape must exist for registered source');
  assert.ok(typeof shape.workDirKind === 'string');
  assert.ok(typeof shape.successCheck === 'string');
});

test('getDomainShape returns null for non-standard domains', () => {
  assert.equal(getDomainShape('not_a_real_domain'), null);
  assert.equal(getDomainShape(''), null);
});

test('new source is automatically added to the domain set', () => {
  // Initial set (no sources registered).
  const initial = getStandardDomains();
  assert.ok('default' in initial);
  assert.ok('adhoc' in initial);

  // Register a new source.
  registerTaskSource('brand_new_source', { priority: 100 });
  const updated = getStandardDomains();
  assert.ok('brand_new_source' in updated, 'new source must appear in domain set');
  assert.equal(Object.keys(updated).length, Object.keys(initial).length + 1, 'exactly one new domain');
});

test('DEFAULT_SHAPE is the fallback for sources without workDirKind', () => {
  registerTaskSource('no_workdir', { priority: 1 });
  const domains = getStandardDomains();
  assert.deepEqual(domains.no_workdir, DEFAULT_SHAPE, 'source without workDirKind uses DEFAULT_SHAPE');
});
