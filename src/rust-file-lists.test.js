'use strict';
// Rust files must be visible to search and grounding: a lane that cannot find merged Rust work reports it as missing.
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// get-grounding-source.js reads the config when it loads.
process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || fs.mkdtempSync(path.join(os.tmpdir(), 'rust-lists-cfg-'));
const { grepCodebase } = require('./grep-codebase-tool.js');
const { runOrientStage } = require('./grill/facts-stage.js');
const { extractLiveRepoGrounding } = require('./get-grounding-source.js');
const { citedContextFiles, resolveCitedFile } = require('./candidate-path-grounding.js');
const { extractFilePaths, checkFileLineCitations } = require('./fact-checker.js');

const SOURCE = 'pub struct Record {\n    pub last_checked_at: u64,\n}\n';

function rustRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-lists-'));
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  // Build output sorts before wikilink/ here and holds more matching lines than one search returns.
  write('target/debug/build/gen.rs', 'let last_checked_at = 0;\n'.repeat(40));
  write('wikilink/target/gen.rs', 'let last_checked_at = 1;\n');
  write('wikilink/src/check_record.rs', SOURCE);
  write('src/check_record.rs', SOURCE);
  write('src/store.rs', 'mod check_record;\n');
  return root;
}

test('grepCodebase finds a line in a .rs file and skips target/', () => {
  const root = rustRepo();
  const hits = grepCodebase({ query: 'last_checked_at', root });
  assert.deepEqual(hits.map((h) => `${h.file}:${h.line}`).sort(), ['src/check_record.rs:2', 'wikilink/src/check_record.rs:2']);
});

test('the grill orient stage scans .rs files and skips target/', async () => {
  const repoRoot = rustRepo();
  const featuresRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-lists-ff-'));
  const dir = path.join(featuresRoot, 'records');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'request.md'), 'Records\n\nKeep `last_checked_at`.\n');
  const model = async () => JSON.stringify({ currentState: 'x', openUnknowns: [] });
  const { file } = await runOrientStage({ slug: 'records', featuresRoot, repoRoot, model });
  const facts = fs.readFileSync(file, 'utf8');
  assert.ok(facts.includes('wikilink/src/check_record.rs:2'), facts);
  assert.ok(!facts.includes('target/'), facts);
});

test('review grounding fetches a cited .rs file', () => {
  const files = extractLiveRepoGrounding('Already present in `src/check_record.rs:2`.', rustRepo());
  assert.ok(JSON.stringify(files).includes('pub last_checked_at'), JSON.stringify(files));
});

test('context files named in prose include .rs paths', () => {
  const repoRoot = rustRepo();
  assert.deepEqual(citedContextFiles({ section: 'see src/check_record.rs', repoRoot }), ['src/check_record.rs']);
  assert.deepEqual(citedContextFiles({ section: 'see wikilink/src/check_record.rs', repoRoot }), ['wikilink/src/check_record.rs']);
  // src/, python/, scripts/ and lib/ paths are taken before other paths.
  assert.deepEqual(citedContextFiles({ section: 'wikilink/target/gen.rs and src/check_record.rs', repoRoot, max: 1 }), ['src/check_record.rs']);
});

test('a cited Rust file is resolved without its extension', () => {
  assert.equal(resolveCitedFile(rustRepo(), 'src/store').relPath, 'src/store.rs');
});

test('the fact checker reads .rs paths and .rs line citations', () => {
  assert.deepEqual(extractFilePaths('edit src/check_record.rs today'), ['src/check_record.rs']);
  const result = checkFileLineCitations('see src/check_record.rs:2', 'nothing about it here', rustRepo());
  assert.ok(JSON.stringify(result).includes('src/check_record.rs:2'), JSON.stringify(result));
});

test('a backticked .rs file name is not reported as a missing symbol', () => {
  const result = checkFileLineCitations('`check_record.rs` holds it, see src/check_record.rs:2', 'nothing about it here', rustRepo());
  assert.ok(!result.warnings.some((w) => /identifier|symbol|`check_record\.rs`/i.test(typeof w === 'string' ? w : JSON.stringify(w))), JSON.stringify(result.warnings));
});
