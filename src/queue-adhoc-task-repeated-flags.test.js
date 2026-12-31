'use strict';
require('./test-tmp-cleanup');

// Repeated --depends-on and --blocks add up. The real CLI on a temp pipeline; no model, no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync, spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'queue-adhoc-task.js');

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repeat-flags-'));
  fs.writeFileSync(path.join(dir, 'p.json'), JSON.stringify({ rawText: 'do it' }));
  fs.writeFileSync(path.join(dir, 'task-domains.json'), JSON.stringify({ default: {}, adhoc: {} }));
  const env = { ...process.env, AGENT_MANAGER_REPO_ROOT: dir, AGENT_MANAGER_PIPELINE_DIR: dir, AGENT_MANAGER_DOMAINS_PATH: path.join(dir, 'task-domains.json') };
  const args = ['--title', 'x', '--prompt-context-file', path.join(dir, 'p.json'), '--domain', 'adhoc'];
  const records = () => { const q = path.join(dir, 'queue', 'adhoc'); try { return fs.readdirSync(q).map((n) => JSON.parse(fs.readFileSync(path.join(q, n), 'utf8'))); } catch { return []; } };
  return { dir, env, args, records };
}

test('every repeated --depends-on and --blocks value is kept, comma lists included', () => {
  const s = setup();
  execFileSync(process.execPath, [SCRIPT, ...s.args, '--depends-on', 'a-1', '--kind', 'friction', '--blocks', 'b-1', '--depends-on', 'a-2,a-3', '--blocks', 'b-2'], { env: s.env, cwd: s.dir });
  const [r] = s.records();
  assert.deepEqual(r.dependsOn, ['a-1', 'a-2', 'a-3']);
  assert.deepEqual(r.blocks, ['b-1', 'b-2']);
});

test('an empty --blocks among several is still refused and files nothing', () => {
  const s = setup();
  for (const pair of [['', 'b-2'], ['b-1', '']]) {
    const run = spawnSync(process.execPath, [SCRIPT, ...s.args, '--kind', 'friction', '--blocks', pair[0], '--blocks', pair[1]], { env: s.env, cwd: s.dir, encoding: 'utf8' });
    assert.notEqual(run.status, 0, `refused: ${JSON.stringify(pair)}`);
  }
  assert.equal(s.records().length, 0);
});

test('an empty --depends-on among several is refused and files nothing', () => {
  const s = setup();
  for (const pair of [['', 'a-2'], ['a-1', '']]) {
    const run = spawnSync(process.execPath, [SCRIPT, ...s.args, '--depends-on', pair[0], '--depends-on', pair[1]], { env: s.env, cwd: s.dir, encoding: 'utf8' });
    assert.notEqual(run.status, 0, `refused: ${JSON.stringify(pair)}`);
  }
  assert.equal(s.records().length, 0);
});

test('three or more repeated --blocks values are all kept, in order', () => {
  const s = setup();
  execFileSync(process.execPath, [SCRIPT, ...s.args, '--kind', 'friction', '--blocks', 'b-1', '--blocks', 'b-2', '--blocks', 'b-3', '--blocks', 'b-4'], { env: s.env, cwd: s.dir });
  const [r] = s.records();
  assert.deepEqual(r.blocks, ['b-1', 'b-2', 'b-3', 'b-4']);
});
