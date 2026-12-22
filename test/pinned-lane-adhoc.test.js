'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for the adhoc branch of pinTaskToLane in src/pinned-lane.js: an adhoc task moves to queue/pending/ when its dependsOn is merged,
// and stays in queue/adhoc/ (with the unmet id named in the error) when a dependency is not.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pl = require('../src/pinned-lane.js');

const LANE = 'worker-pintest';

function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-lane-adhoc-'));
  const d = (...p) => path.join(root, ...p);
  for (const sub of ['bin', 'units', 'state', 'switch', 'queue/pending', 'queue/adhoc', 'queue/done']) fs.mkdirSync(d(...sub.split('/')), { recursive: true });
  fs.mkdirSync(d('queue', 'drafting', LANE), { recursive: true });
  fs.writeFileSync(d('lanes.json'), JSON.stringify([
    { gpu: 'pintest', ollamaUrl: 'http://127.0.0.1:7999', model: 'claude-haiku-5-5', provider: 'cloud' },
  ]));
  fs.writeFileSync(d('units', 'cloud-providers-gw99.service'), '[Service]\nEnvironment=CLOUD_PROVIDERS_PORT=7999\n');
  // A fake systemctl written as a node script with an absolute shebang, so it does not depend on the child's PATH.
  fs.writeFileSync(d('bin', 'systemctl'), [
    `#!${process.execPath}`,
    "const fs = require('fs');",
    'const args = process.argv.slice(2);',
    "fs.appendFileSync(process.env.FAKE_LOG, args.join(' ') + '\\n');",
    'const verb = args[1]; const unit = args[2];',
    "const st = process.env.FAKE_STATE + '/' + unit;",
    "if (verb === 'start') fs.writeFileSync(st, '');",
    "else if (verb === 'stop') { try { fs.unlinkSync(st); } catch {} }",
    "else if (verb === 'is-active') { if (fs.existsSync(st)) console.log('active'); else { console.log('inactive'); process.exit(3); } }",
    '',
  ].join('\n'), { mode: 0o755 });
  const env = {
    HOME: '/nonexistent-home', PATH: `${d('bin')}:${process.env.PATH}`, AGENT_MANAGER_LANES_PATH: d('lanes.json'), AGENT_MANAGER_LOCAL_GPU: '3090',
    AGENT_MANAGER_SYSTEMD_USER_DIR: d('units'), AGENT_MANAGER_DISABLED_WORKERS_DIR: d('switch'), AGENT_MANAGER_PINNED_LANES_DIR: d('pins'),
    FAKE_LOG: d('systemctl.log'), FAKE_STATE: d('state'),
  };
  fs.writeFileSync(path.join(d('switch'), LANE), '{}\n'); // the cloud lane starts OFF
  const adhoc = (id, extra = {}) => {
    const p = d('queue', 'adhoc', `${id}.json`);
    fs.writeFileSync(p, JSON.stringify({ id, title: id, history: [], ...extra }));
    return p;
  };
  const done = (id, extra = {}) => fs.writeFileSync(d('queue', 'done', `${id}.json`), JSON.stringify({ id, title: id, ...extra }));
  return { root, d, env, queueDir: d('queue'), adhoc, done };
}
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

test('an adhoc task with every dependsOn merged moves to pending, is stamped, and leaves adhoc', () => {
  const w = world();
  w.done('dep-a', { mergedAt: '2026-11-01T00:00:00Z' });
  const adhocFile = w.adhoc('t-adhoc', { dependsOn: ['dep-a'] });
  const out = pl.pinTaskToLane('t-adhoc', LANE, { queueDir: w.queueDir, env: w.env });
  assert.equal(out.state, 'waiting');
  const pendingFile = w.d('queue', 'pending', 't-adhoc.json');
  assert.equal(fs.existsSync(adhocFile), false, 'the adhoc file is removed');
  const task = readJson(pendingFile);
  assert.equal(task.pinnedWorker, LANE);
  const entry = task.history.find((h) => h.stage === 'operator-assigned');
  assert.ok(entry, 'an operator-assigned history entry is written');
  assert.match(entry.detail, /pinned to cloud lane/);
});

test('an adhoc task with an unmerged dependsOn is refused, names the dependency, and stays in adhoc', () => {
  const w = world();
  const adhocFile = w.adhoc('t-blocked', { dependsOn: ['dep-missing'] });
  assert.throws(
    () => pl.pinTaskToLane('t-blocked', LANE, { queueDir: w.queueDir, env: w.env }),
    (err) => err instanceof Error && err.message.includes('dep-missing'),
  );
  assert.equal(fs.existsSync(adhocFile), true, 'the task stays in queue/adhoc/');
  assert.equal(fs.existsSync(w.d('queue', 'pending', 't-blocked.json')), false, 'nothing is written to queue/pending/');
  assert.equal(fs.existsSync(w.d('pins', `${LANE}.json`)), false, 'no pin record is written');
});
