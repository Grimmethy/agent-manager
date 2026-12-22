'use strict';

const { describe, it, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runGitWithStall, STALL_MESSAGE_PREFIX } = require('../src/git-stall-deadline.js');

const startedAt = Date.now();
after(() => {
  console.log(`git-runner-stall tests: ${Date.now() - startedAt} ms total`);
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('runGitWithStall', () => {
  let dir;
  let savedPath;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-stall-'));
    savedPath = process.env.PATH;
    process.env.PATH = dir + path.delimiter + savedPath;
  });

  afterEach(() => {
    process.env.PATH = savedPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Writes a fake 'git' shell script first on PATH. No real repo or remote is used.
  function fakeGit(lines) {
    const file = path.join(dir, 'git');
    fs.writeFileSync(file, ['#!/bin/sh', ...lines, ''].join('\n'));
    fs.chmodSync(file, 0o755);
  }

  it('progress case: steady output for longer than stallMs completes unstalled', async () => {
    fakeGit([
      'i=0',
      'while [ $i -lt 10 ]; do echo "progress $i"; sleep 0.1; i=$((i+1)); done',
      'echo finished',
    ]);
    const result = await runGitWithStall(['status'], { stallMs: 300 });
    assert.equal(result.stalled, false);
    assert.equal(result.killedBy, null);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /progress 9/);
    assert.match(result.stdout, /finished/);
  });

  it('silent case: no output past stallMs is reported as stalled and the child is killed', async () => {
    const marker = path.join(dir, 'survived');
    fakeGit([`sleep 1`, `touch "${marker}"`]);
    const result = await runGitWithStall(['status'], { stallMs: 300 });
    assert.equal(result.stalled, true);
    assert.equal(result.killedBy, 'stall');
    assert.ok(result.message.startsWith(STALL_MESSAGE_PREFIX), result.message);
    // If the child had survived the kill, it would create the marker after its sleep.
    await sleep(1200);
    assert.equal(fs.existsSync(marker), false, 'child survived the stall kill');
  });

  it('silent wall-clock case: output that keeps coming is still killed at silentWallMs', async () => {
    const marker = path.join(dir, 'survived');
    fakeGit([
      'i=0',
      'while [ $i -lt 30 ]; do echo "tick $i"; sleep 0.1; i=$((i+1)); done',
      `touch "${marker}"`,
    ]);
    const result = await runGitWithStall(['status'], { stallMs: 300, silent: true, silentWallMs: 500 });
    assert.equal(result.killedBy, 'wall');
    assert.equal(result.stalled, false);
    assert.equal(result.code, null);
    await sleep(3000);
    assert.equal(fs.existsSync(marker), false, 'child survived the wall-clock kill');
  });

  it('rejects non-positive or non-finite limits with TypeError and never spawns git', async () => {
    const ranMarker = path.join(dir, 'ran');
    fakeGit([`touch "${ranMarker}"`]);
    const bad = [
      { stallMs: 0 },
      { stallMs: -1 },
      { stallMs: NaN },
      { stallMs: undefined },
      { stallMs: 300, silent: true, silentWallMs: 0 },
      { stallMs: 300, silent: true, silentWallMs: Infinity },
    ];
    for (const opts of bad) {
      await assert.rejects(() => runGitWithStall(['status'], opts), TypeError);
    }
    await sleep(200);
    assert.equal(fs.existsSync(ranMarker), false, 'fake git ran despite invalid options');
  });
});
