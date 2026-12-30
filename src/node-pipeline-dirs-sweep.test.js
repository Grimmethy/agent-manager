'use strict';
// Sweep (P-24): AGENT_MANAGER_NODE_PIPELINE_DIRS is read only inside src/node-pipeline-dirs.js (resolveNodePipelineDirs). Every other non-test file under src/
// must reach the list through that resolver, so the claim side and the receive side can never read two different lists.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = __dirname;
const ALLOWED = 'node-pipeline-dirs.js';
const VAR = 'AGENT_MANAGER_NODE_PIPELINE_DIRS';
// A read is the name used as a property (env.NAME, process.env.NAME) or as a quoted key (env['NAME']); a comment that only mentions the name is not a read.
const READ = new RegExp(`(\\.|['"\`])${VAR}\\b`);

function sourceFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { out.push(...sourceFiles(full)); continue; }
    if (!/\.(c|m)?js$/.test(entry.name) || /\.test\.(c|m)?js$/.test(entry.name)) continue;
    out.push(full);
  }
  return out;
}

test('only src/node-pipeline-dirs.js names AGENT_MANAGER_NODE_PIPELINE_DIRS among the non-test files under src/', () => {
  const readers = sourceFiles(SRC)
    .filter((file) => path.relative(SRC, file) !== ALLOWED)
    .filter((file) => READ.test(fs.readFileSync(file, 'utf8')))
    .map((file) => path.relative(SRC, file));
  assert.deepEqual(readers, [], `these files read ${VAR} directly instead of resolveNodePipelineDirs: ${readers.join(', ')}`);
});

test('the sweep does see the resolver, so a clean result is not an empty scan', () => {
  const files = sourceFiles(SRC);
  assert.ok(files.includes(path.join(SRC, ALLOWED)));
  assert.ok(fs.readFileSync(path.join(SRC, ALLOWED), 'utf8').includes(VAR));
});
