'use strict';
// Implement-pass stop reason: an early stop is never tagged budget-exhausted, a full-budget stop is,
// and every requeue advances the continuation count with partial work kept.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

// Isolate state: HOME and every state path go to fresh temp dirs before any src module loads.
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'implement-stop-'));
process.env.HOME = path.join(tmpRoot, 'home');
fs.mkdirSync(process.env.HOME, { recursive: true });
process.env.AGENT_MANAGER_REPO_ROOT = path.join(tmpRoot, 'repo');
process.env.AGENT_MANAGER_PIPELINE_DIR = path.join(tmpRoot, 'pipeline');
fs.mkdirSync(process.env.AGENT_MANAGER_PIPELINE_DIR, { recursive: true });

// Stub the model client so nothing can reach 127.0.0.1:11434 from this test.
const localClientPath = require.resolve('../src/local-client.js');
require.cache[localClientPath] = {
  id: localClientPath, filename: localClientPath, loaded: true,
  exports: {
    KEEP_ALIVE: 0,
    call() { throw new Error('stub: model call attempted from implement-stop-reason test'); },
    callOnce() { throw new Error('stub: model call attempted from implement-stop-reason test'); },
  },
};

const { classifyImplementStop } = require('../src/implement-stop-reason.js');
const { resolveAgenticDraft } = require('../src/agentic-draft-common.js');

function withRealRepo(fn) {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'wt-'));
  const wt = path.join(dir, 'wt');
  const g = (args) => execFileSync('git', args, { cwd: wt, encoding: 'utf8' });
  fs.mkdirSync(wt);
  g(['init', '-q']);
  g(['config', 'user.email', 't@t']); g(['config', 'user.name', 't']);
  fs.writeFileSync(path.join(wt, 'a.txt'), 'original\n');
  g(['add', '-A']); g(['commit', '-qm', 'init']);
  return fn(wt);
}

// A pass that edited a file and then said it ran out of budget, after `turnsUsed` turns.
function stopAt(turnsUsed, wt, extra = {}) {
  fs.writeFileSync(path.join(wt, 'a.txt'), `partial work after ${turnsUsed} turns\n`);
  return resolveAgenticDraft(extra.task || { id: `stop-${turnsUsed}` }, {
    result: { response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: budget-exhausted\nout of budget', forcedSummary: false, turnsUsed, toolCallLog: [{ tool: 'edit_file' }] },
    worktreeDir: wt,
    maxTurns: 35,
  });
}

// --- classifier -------------------------------------------------------------

test('early stops with endClass stop return stop, never budget-exhausted', () => {
  assert.equal(classifyImplementStop({ turnsUsed: 13, maxTurns: 35, endClass: 'stop' }), 'stop');
  assert.equal(classifyImplementStop({ turnsUsed: 15, maxTurns: 35, endClass: 'stop' }), 'stop');
  assert.equal(classifyImplementStop({ turnsUsed: 17, maxTurns: 35, endClass: 'stop' }), 'stop');
});

test('full budget returns budget-exhausted', () => {
  assert.equal(classifyImplementStop({ turnsUsed: 35, maxTurns: 35, endClass: 'stop' }), 'budget-exhausted');
});

test('known endClasses under the limit pass through unchanged', () => {
  assert.equal(classifyImplementStop({ turnsUsed: 5, maxTurns: 35, endClass: 'length' }), 'length');
  assert.equal(classifyImplementStop({ turnsUsed: 5, maxTurns: 35, endClass: 'length-tool-call-suspected' }), 'length-tool-call-suspected');
  assert.equal(classifyImplementStop({ turnsUsed: 5, maxTurns: 35, endClass: 'tool-calls' }), 'tool-calls');
  assert.equal(classifyImplementStop({ turnsUsed: 5, maxTurns: 35, endClass: 'other' }), 'other');
});

test('missing endClass returns unknown', () => {
  assert.equal(classifyImplementStop({ turnsUsed: 5, maxTurns: 35 }), 'unknown');
});

test('unrecognised endClass returns unknown, never budget-exhausted', () => {
  assert.equal(classifyImplementStop({ turnsUsed: 35, maxTurns: 35, endClass: 'bogus' }), 'unknown');
  assert.equal(classifyImplementStop({ turnsUsed: 5, maxTurns: 35, endClass: 'bogus' }), 'unknown');
});

test('non-numeric turnsUsed does not return budget-exhausted', () => {
  assert.equal(classifyImplementStop({ turnsUsed: '35', maxTurns: 35, endClass: 'stop' }), 'stop');
});

// --- resolveAgenticDraft stop handling --------------------------------------

test('a stop at 15 of 35 turns is not tagged budget-exhausted', () => {
  withRealRepo((wt) => {
    const task = { id: 'early-15', agenticContinuationCount: 0 };
    const out = stopAt(15, wt, { task });
    assert.equal(out.blocked, true);
    assert.doesNotMatch(out.blockedReason, /BLOCKER-TYPE: budget-exhausted/);
    assert.match(out.blockedReason, /stopped early: stop, 15 of 35 turns|stopped early \(stop, 15 of 35 turns\)/);
    assert.equal(task.agenticContinuationCount, 1, 'an early stop still advances the counter');
  });
});

test('a stop at 35 of 35 turns is budget-exhausted and the count rises by exactly one', () => {
  withRealRepo((wt) => {
    const task = { id: 'full-35', agenticContinuationCount: 0 };
    const out = stopAt(35, wt, { task });
    assert.equal(out.blocked, true);
    assert.match(out.blockedReason, /BLOCKER-TYPE: budget-exhausted/);
    assert.equal(task.agenticContinuationCount, 1);
  });
});

test('a requeued task shows 1/2, not 0/2, and the early pass file survives', () => {
  withRealRepo((wt) => {
    const task = { id: 'requeue-1', agenticContinuationCount: 0 };
    const out = stopAt(15, wt, { task });
    assert.match(out.blockedReason, /continuation 1\/2/);
    assert.doesNotMatch(out.blockedReason, /0\/2/);
    assert.ok(String(task.priorPartialDiff).includes('a.txt'), 'the early pass diff is carried on the requeued task');
    assert.equal(fs.readFileSync(path.join(wt, 'a.txt'), 'utf8'), 'partial work after 15 turns\n');
  });
});

// The three sample stops from the stalled-task evidence (13, 15, 17 of 35).
for (const turns of [13, 15, 17]) {
  test(`replayed sample stop at ${turns} of 35: reason matches the turn count, not budget exhaustion`, () => {
    withRealRepo((wt) => {
      const task = { id: `replay-${turns}`, agenticContinuationCount: 0 };
      const out = stopAt(turns, wt, { task });
      assert.doesNotMatch(out.blockedReason, /BLOCKER-TYPE: budget-exhausted/);
      assert.match(out.blockedReason, new RegExp(`${turns} of 35 turns`));
      assert.equal(task.agenticContinuationCount, 1);
    });
  });
}

// --- grep check ----------------------------------------------------------------

test('no code file under src/ contains the premature budget tag string', () => {
  const hits = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (fs.statSync(full).isDirectory()) { walk(full); continue; }
      // Test files are excluded from this check by design; only code files count.
      if (name.endsWith('.test.js')) continue;
      if (!/\.(js|cjs|mjs)$/.test(name)) continue;
      if (fs.readFileSync(full, 'utf8').includes('premature budget tag')) hits.push(full);
    }
  };
  walk(path.join(__dirname, '..', 'src'));
  assert.deepEqual(hits, []);
});
