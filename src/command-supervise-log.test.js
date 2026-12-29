'use strict';
require('./test-tmp-cleanup');

// The window log records real runs and never changes what is ended. Real processes in temp folders; no model, no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const childProcess = require('node:child_process');

const { supervise, windowLogger, ENDED_STATUS } = require('./command-supervise.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'supervise-log-'));
const rows = (file) => { try { return fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse); } catch { return []; } };
const sink = () => ({ write: () => {} });

// A script that watches a file and rewrites it with the same bytes whenever it changes: it never prints and never ends.
const LOOP = `const fs=require('fs');const path=require('path');const f=process.argv[1];const d=Buffer.alloc(65536,1);let due=false;
const write=()=>{due=false;fs.writeFileSync(f,d);};
fs.watch(path.dirname(f),()=>{if(!due){due=true;setTimeout(write,20);}});setTimeout(write,50);`;

test('a self-triggering loop is logged window by window, and is still not ended', async () => {
  const dir = tmp();
  const file = path.join(dir, 'w.jsonl');
  let child = null;
  const run = supervise({ command: process.execPath, args: ['-e', LOOP, path.join(tmp(), 'watched')], windowMs: 2000, out: sink(), err: sink(), log: windowLogger({ AGENT_MANAGER_SUPERVISE_LOG: file }), spawn: (...a) => { child = childProcess.spawn(...a); return child; } });
  for (let i = 0; i < 300 && rows(file).length < 4; i += 1) await new Promise((r) => setTimeout(r, 100));
  const seen = rows(file);
  child.kill('SIGKILL');
  await run;
  assert.ok(seen.length >= 4, `windows logged: ${seen.length}`);
  for (let i = 2; i < 4; i += 1) {
    assert.equal(seen[i].ended, false, `measurement only: the loop is not ended ${JSON.stringify(seen.map((r) => [r.written, r.pids.length, r.ended]))}`);
    assert.equal(seen[i].printed, 0);
    assert.deepEqual(seen[i].pids, seen[i - 1].pids);
    assert.ok(seen[i].written - seen[i - 1].written >= 65536, 'bytes written per window are recorded');
    assert.ok(seen[i].read >= seen[i - 1].read);
  }
});

test('a silent command is still ended, and the last row says so', async () => {
  const file = path.join(tmp(), 'w.jsonl');
  const status = await supervise({ command: 'sleep', args: ['30'], windowMs: 200, out: sink(), err: sink(), log: windowLogger({ AGENT_MANAGER_SUPERVISE_LOG: file }) });
  assert.equal(status, ENDED_STATUS);
  assert.deepEqual(rows(file).map((r) => r.ended), [false, true]);
});

test('a log that cannot be written, or that throws, changes nothing', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'plain'), '');
  for (const log of [windowLogger({ AGENT_MANAGER_SUPERVISE_LOG: path.join(dir, 'plain', 'w.jsonl') }), () => { throw new Error('disk full'); }, windowLogger({})]) {
    assert.equal(await supervise({ command: 'sleep', args: ['30'], windowMs: 200, out: sink(), err: sink(), log }), ENDED_STATUS);
  }
});

test('the log is bounded: at the cap it rolls over once and drops the older half', () => {
  const file = path.join(tmp(), 'w.jsonl');
  const log = windowLogger({ AGENT_MANAGER_SUPERVISE_LOG: file, AGENT_MANAGER_SUPERVISE_LOG_CAP_BYTES: '1000' });
  for (let i = 0; i < 200; i += 1) log({ i, pad: 'x'.repeat(90) });
  assert.ok(fs.statSync(file).size < 1200 && fs.statSync(`${file}.1`).size < 1200);
  assert.equal(rows(file).at(-1).i, 199);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), ['w.jsonl', 'w.jsonl.1']);
});

test('without a setting the log goes under the pipeline folder', () => {
  const dir = tmp();
  windowLogger({ AGENT_MANAGER_PIPELINE_DIR: dir })({ a: 1 });
  assert.equal(rows(path.join(dir, 'instances', 'command-supervise.jsonl')).length, 1);
});
