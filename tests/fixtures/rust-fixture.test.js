'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const fixtureRoot = path.join(__dirname, '..', '..', 'fixtures', 'rust-fixture');
const pipelineRoot = path.join(__dirname, '..', '..', 'fixtures', 'rust-fixture-pipeline');
const projectsPath = path.join(__dirname, '..', '..', 'projects.json');

test('Cargo.toml exists with required fields', () => {
  const cargoToml = path.join(fixtureRoot, 'Cargo.toml');
  assert.ok(fs.existsSync(cargoToml), 'Cargo.toml should exist');
  
  const content = fs.readFileSync(cargoToml, 'utf8');
  assert.match(content, /name = "rust-fixture"/, 'should contain package name');
  assert.match(content, /version = "0\.1\.0"/, 'should contain version');
  assert.match(content, /edition = "2021"/, 'should contain edition');
});

test('src/lib.rs exists with a public function', () => {
  const libRs = path.join(fixtureRoot, 'src', 'lib.rs');
  assert.ok(fs.existsSync(libRs), 'lib.rs should exist');
  
  const content = fs.readFileSync(libRs, 'utf8');
  assert.match(content, /pub fn add/, 'should contain public add function');
  assert.match(content, /#\[cfg\(test\)\]/, 'should contain test module');
});

test('README.md exists with usage instructions', () => {
  const readme = path.join(fixtureRoot, 'README.md');
  assert.ok(fs.existsSync(readme), 'README.md should exist');
  
  const content = fs.readFileSync(readme, 'utf8');
  assert.match(content, /cargo test/, 'should mention cargo test');
  assert.match(content, /cargo clippy/, 'should mention cargo clippy');
  assert.match(content, /cargo fmt/, 'should mention cargo fmt');
});

test('pipeline directory exists with task-domains.json', () => {
  const taskDomains = path.join(pipelineRoot, 'queue', 'task-domains.json');
  assert.ok(fs.existsSync(taskDomains), 'task-domains.json should exist');
  
  const content = JSON.parse(fs.readFileSync(taskDomains, 'utf8'));
  assert.ok(content['rust-acceptance'], 'should have rust-acceptance domain');
});

test('projects.json contains rust-fixture entry', () => {
  assert.ok(fs.existsSync(projectsPath), 'projects.json should exist');
  
  const projects = JSON.parse(fs.readFileSync(projectsPath, 'utf8'));
  const entry = projects.find(p => p.label === 'rust-fixture');
  assert.ok(entry, 'should have rust-fixture entry');
  assert.equal(entry.repoRoot, 'fixtures/rust-fixture', 'repoRoot should match');
  assert.equal(entry.pipelineDir, 'fixtures/rust-fixture-pipeline', 'pipelineDir should match');
  assert.equal(entry.domainsPath, 'fixtures/rust-fixture-pipeline/queue/task-domains.json', 'domainsPath should match');
});
