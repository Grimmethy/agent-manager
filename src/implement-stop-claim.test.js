'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { stripBudgetClaim } = require('./implement-stop-reason.js');
const { resolveAgenticDraft } = require('./agentic-draft-common.js');

test('strip: the work left on the same line as the claim is kept', () => {
  assert.equal(stripBudgetClaim('I ran out of turns; remaining: wire the route.'), 'remaining: wire the route.');
  assert.equal(stripBudgetClaim('Added the helper. The turn budget is exhausted, still to do: its test.'), 'Added the helper. still to do: its test.');
  assert.equal(stripBudgetClaim('BLOCKER-TYPE: budget-exhausted -- add the test in src/a.test.js'), 'add the test in src/a.test.js');
  assert.equal(stripBudgetClaim('RESOLUTION: needs-human-decision. Left: docs\n**BLOCKER-TYPE:** budget-exhausted'), 'Left: docs');
});

test('strip: a line that is only the claim goes, other lines stay as written', () => {
  assert.equal(stripBudgetClaim('  - step 1 done\nI am out of turns.\n  - step 2, open:  wire it'), '- step 1 done\n  - step 2, open:  wire it');
});

function worktree(change) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stop-claim-'));
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, stdio: 'ignore' });
  git('init', '-q'); fs.writeFileSync(path.join(dir, 'a.js'), 'const a = 1;\n'); git('add', '-A'); git('commit', '-q', '-m', 'base');
  if (change) fs.writeFileSync(path.join(dir, 'a.js'), 'const a = 2;\n');
  return dir;
}
let n = 0;
function run({ response = '', change = true, cap = null, result = {} }) {
  const task = { id: `stop-claim-${++n}`, history: [], implementTurns: { turnsUsed: 9, cap } };
  const out = resolveAgenticDraft(task, { result: { response, turnsUsed: 9, toolCallLog: change ? [{ tool: 'edit_file' }] : [], ...result }, worktreeDir: worktree(change), modelLabel: 'm' });
  return { task, out };
}

const TAGGED = 'I ran out of turns; remaining: wire the route.\nRESOLUTION: needs-human-decision\nBLOCKER-TYPE: budget-exhausted';

test('tagged claim: a run with no limit hands on only the work left, a capped run keeps its words', () => {
  assert.equal(run({ response: TAGGED }).task.agenticContinuationNote, 'remaining: wire the route.');
  assert.match(run({ response: TAGGED, cap: 35 }).task.agenticContinuationNote, /ran out of turns/);
});

for (const [name, args, text] of [
  ['no edits', { change: false }, (r) => r.out.blockedReason],
  ['partial work, no resolution', {}, (r) => r.out.blockedReason],
  ['partial work note', {}, (r) => r.task.agenticContinuationNote],
  ['nothing captured, no summary', { change: false, result: { toolCallLog: [{ tool: 'edit_file' }] } }, (r) => r.out.blockedReason],
]) {
  test(`no turn limit: ${name} does not speak of turns; a capped run still does`, () => {
    const call = (cap) => text(run({ ...args, cap, result: { forcedSummary: true, ...args.result } }));
    assert.doesNotMatch(call(null), /turns|turn budget/);
    assert.match(call(35), /turns|turn budget/);
  });
}

test('no turn limit: the needs-human re-run messages do not speak of turns', () => {
  const asked = 'RESOLUTION: needs-human-decision\nPlease re-run this.';
  for (const change of [false, true]) {
    const call = (cap) => run({ response: asked, change, cap, result: change ? {} : { forcedSummary: true } }).out.blockedReason;
    assert.doesNotMatch(call(null), /turns|turn budget/, String(call(null)));
    assert.match(call(35), /turns|turn budget/, String(call(35)));
  }
});

test('the no-summary placeholder, in both wordings, is still known to the requeue sweep', () => {
  const src = fs.readFileSync(path.join(__dirname, 'known-fixed-failures.js'), 'utf8');
  const re = new RegExp(src.match(/return \/(\^\\\(the agentic implement pass .*?)\/\.test\(q\);/)[1]);
  for (const cap of [null, 35]) {
    const { task, out } = run({ change: false, cap, result: { forcedSummary: false } });
    const text = [out.blockedReason, out.implementResponse, task.needsClarificationQuestion, ...(task.needsClarificationQuestions || [])].filter((t) => /^\(the agentic/.test(String(t)));
    for (const t of text) { assert.match(t, re); assert.equal(/ran out of turns/.test(t), cap !== null, t); }
    assert.match('(the agentic implement pass stopped before reaching a conclusion; see its recorded tool activity for what it had investigated)', re);
  }
});
