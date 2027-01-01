'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  beginDraftAttempt, recordPlan, recordImplement, recordCritique, recordTier,
  finalizeDraftAttempt, collapseOldAttempts, summariseToolCalls, scrubPreview, PREVIEW_CAP, ERROR_TEXT_CAP,
  PLAN_TEXT_CAP, RESPONSE_TEXT_CAP, DIFF_TEXT_CAP, MAX_FULL_ATTEMPTS,
} = require('./draft-attempt-record.js');

test('beginDraftAttempt: attemptNo counts up over whatever is already on the task', () => {
  assert.equal(beginDraftAttempt({}).attemptNo, 1);
  assert.equal(beginDraftAttempt({ draftAttempts: [] }).attemptNo, 1);
  assert.equal(beginDraftAttempt({ draftAttempts: [{}, {}] }).attemptNo, 3);
  const a = beginDraftAttempt({ source: 'adhoc', localRejectCount: 2 });
  assert.equal(a.source, 'adhoc');
  assert.equal(a.localRejectCount, 2);
  assert.deepEqual(a.tiers, []);
  assert.ok(a.at);
});

test('recordPlan: full text under the cap is kept verbatim; a degenerate plan records the reason, not text', () => {
  const a = beginDraftAttempt({});
  recordPlan(a, { text: 'here is the plan', attempts: 2 });
  assert.equal(a.plan.text, 'here is the plan');
  assert.equal(a.plan.chars, 'here is the plan'.length);
  assert.equal(a.plan.attempts, 2);
  assert.equal(a.plan.degenerate, undefined);

  const b = beginDraftAttempt({});
  recordPlan(b, { degenerate: 'empty', attempts: 3 });
  assert.equal(b.plan.degenerate, 'empty');
  assert.equal(b.plan.chars, 0);
  assert.equal(b.plan.text, undefined);
});

test('recordPlan: an over-cap plan is truncated with a marker but chars reflects the TRUE length', () => {
  const a = beginDraftAttempt({});
  const huge = 'x'.repeat(PLAN_TEXT_CAP + 5000);
  recordPlan(a, { text: huge });
  assert.equal(a.plan.chars, huge.length);
  assert.ok(a.plan.text.length < huge.length);
  assert.match(a.plan.text, /truncated 5000 more chars/);
});

test('recordImplement: note and text can coexist; degenerate is recorded separately', () => {
  const a = beginDraftAttempt({});
  recordImplement(a, { text: 'the diff', note: 'split into 3 sub-candidate(s)', attempts: 1 });
  assert.equal(a.implement.text, 'the diff');
  assert.equal(a.implement.note, 'split into 3 sub-candidate(s)');
  assert.equal(a.implement.chars, 'the diff'.length);

  const b = beginDraftAttempt({});
  recordImplement(b, { degenerate: 'repetition-loop' });
  assert.equal(b.implement.degenerate, 'repetition-loop');
  assert.equal(b.implement.chars, 0);
});

test('recordImplement: promptVariant defaults to "default" when not supplied', () => {
  const a = beginDraftAttempt({});
  recordImplement(a, { text: 'hello' });
  assert.equal(a.implement.promptVariant, 'default');
});

test('recordImplement: records promptVariant "strict-cite" when supplied', () => {
  const a = beginDraftAttempt({});
  recordImplement(a, { text: 'hello', promptVariant: 'strict-cite' });
  assert.equal(a.implement.promptVariant, 'strict-cite');
});

test('recordCritique records the outcome enum and whether a revision was applied', () => {
  const a = beginDraftAttempt({});
  recordCritique(a, { outcome: 'issues-flagged', revised: true });
  assert.deepEqual(a.critique, { outcome: 'issues-flagged', revised: true });
});

test('recordTier: captures resolution/applied/reason + response + diff (all capped) + tool summary', () => {
  const a = beginDraftAttempt({});
  recordTier(a, {
    tier: 'local-agentic-write',
    resolution: 'implemented',
    reason: 'did the thing',
    response: 'y'.repeat(RESPONSE_TEXT_CAP + 100),
    rawDiff: 'd'.repeat(DIFF_TEXT_CAP + 100),
    turnsUsed: 12,
    toolCallLog: [
      { tool: 'read_file', args: { path: 'a.js' }, result: { content: 'abc' } },
      { tool: 'read_file', args: { path: 'b.js' }, result: { content: 'defgh' } },
      { tool: 'edit_file', args: { path: 'a.js', find: 'x', replace: 'brand new text' }, result: { error: 'not found' } },
    ],
  });
  const t = a.tiers[0];
  assert.equal(t.tier, 'local-agentic-write');
  assert.equal(t.resolution, 'implemented');
  assert.equal(t.reason, 'did the thing');
  assert.equal(t.turnsUsed, 12);
  assert.equal(t.responseChars, RESPONSE_TEXT_CAP + 100);
  assert.ok(t.response.length < RESPONSE_TEXT_CAP + 100);
  assert.equal(t.rawDiffChars, DIFF_TEXT_CAP + 100);
  assert.ok(t.rawDiff.length < DIFF_TEXT_CAP + 100);
  assert.equal(t.toolCalls.total, 3);
  assert.deepEqual(t.toolCalls.byTool, { read_file: 2, edit_file: 1 });
  assert.equal(t.toolCalls.errors, 1);
  // the arg KEYS stay; a short preview of the path and the find-snippet is kept too, but an edit's replace text never is.
  const edit = t.toolCalls.calls.find((c) => c.tool === 'edit_file');
  assert.deepEqual(edit.argKeys, ['path', 'find', 'replace']);
  assert.equal(edit.error, true);
  assert.equal(edit.preview, 'a.js :: x');
  assert.equal(edit.errorText, 'not found');
  assert.equal(JSON.stringify(t.toolCalls).includes('brand new text'), false);
});

test('recordTier: an empty response / empty diff / empty toolCallLog leaves those keys off entirely', () => {
  const a = beginDraftAttempt({});
  recordTier(a, { tier: 'harness-search', applied: false, reason: 'no matches', response: '', rawDiff: '', toolCallLog: [] });
  const t = a.tiers[0];
  assert.equal(t.applied, false);
  assert.equal(t.reason, 'no matches');
  assert.equal('response' in t, false);
  assert.equal('rawDiff' in t, false);
  assert.equal('toolCalls' in t, false);
});

test('summariseToolCalls returns undefined for a missing/empty log', () => {
  assert.equal(summariseToolCalls(undefined), undefined);
  assert.equal(summariseToolCalls([]), undefined);
});

test('summariseToolCalls caps the per-call list but keeps the true total', () => {
  const log = Array.from({ length: 60 }, (_, i) => ({ tool: 'grep_codebase', args: { q: `t${i}` }, result: { hits: [] } }));
  const s = summariseToolCalls(log);
  assert.equal(s.total, 60);
  assert.equal(s.calls.length, 40);
  assert.equal(s.listTruncated, true);
  assert.equal(s.byTool.grep_codebase, 60);
});

test('finalizeDraftAttempt: maps the draftTask result onto an outcome and appends the record', () => {
  const cases = [
    [{ succeeded: true, blocked: false }, 'succeeded'],
    [{ succeeded: true, blocked: true, blockedReason: 'nope' }, 'blocked'],
    [{ succeeded: true, blocked: false, needsClarification: true }, 'needs-clarification'],
    [{ succeeded: false, reason: 'infra boom' }, 'error'],
  ];
  for (const [result, expected] of cases) {
    const task = {};
    const a = beginDraftAttempt(task);
    finalizeDraftAttempt(task, a, result);
    assert.equal(task.draftAttempts.length, 1);
    assert.equal(task.draftAttempts[0].outcome, expected);
    assert.ok(task.draftAttempts[0].finishedAt);
  }
});

test('finalizeDraftAttempt: carries blockedReason / reason / adhocResolution through', () => {
  const task = { adhocResolution: 'decompose' };
  const a = beginDraftAttempt(task);
  finalizeDraftAttempt(task, a, { succeeded: true, blocked: true, blockedReason: 'too big' });
  assert.equal(task.draftAttempts[0].blockedReason, 'too big');
  assert.equal(task.draftAttempts[0].adhocResolution, 'decompose');
});

test('finalizeDraftAttempt: emitHistory is called so a persist hook can flush the record', () => {
  const task = {};
  const a = beginDraftAttempt(task);
  recordTier(a, { tier: 'harness-search', applied: false });
  recordTier(a, { tier: 'local-agentic-write', blocked: true });
  const seen = [];
  finalizeDraftAttempt(task, a, { succeeded: true, blocked: true, blockedReason: 'x' }, {
    emitHistory: (t, stage, detail) => seen.push([stage, detail]),
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0], 'draft-attempt');
  assert.match(seen[0][1], /attempt 1: blocked/);
  assert.match(seen[0][1], /harness-search=declined -> local-agentic-write=blocked/);
});

test('finalizeDraftAttempt: a throwing emitHistory never breaks the pass', () => {
  const task = {};
  const a = beginDraftAttempt(task);
  assert.doesNotThrow(() => finalizeDraftAttempt(task, a, { succeeded: true }, {
    emitHistory: () => { throw new Error('disk full'); },
  }));
  assert.equal(task.draftAttempts.length, 1);
});

test('append-only across requeues: every attempt survives, plans kept char-for-char', () => {
  const task = {};
  const plans = ['plan A (93 chars-ish)', 'plan B is completely different and much longer', 'plan C'];
  plans.forEach((p, i) => {
    const a = beginDraftAttempt(task);
    recordPlan(a, { text: p });
    finalizeDraftAttempt(task, a, { succeeded: true, blocked: true, blockedReason: `round ${i}` });
  });
  assert.equal(task.draftAttempts.length, 3);
  assert.deepEqual(task.draftAttempts.map((a) => a.plan.text), plans);
  assert.deepEqual(task.draftAttempts.map((a) => a.attemptNo), [1, 2, 3]);
});

test('collapseOldAttempts: keeps the newest MAX_FULL_ATTEMPTS in full, slims the rest, preserves order/attemptNo', () => {
  const task = {};
  for (let i = 0; i < MAX_FULL_ATTEMPTS + 3; i++) {
    const a = beginDraftAttempt(task);
    recordPlan(a, { text: `plan number ${i} with some real body text` });
    recordTier(a, { tier: 'local-agentic-write', blocked: true, response: 'a long transcript '.repeat(50) });
    finalizeDraftAttempt(task, a, { succeeded: true, blocked: true, blockedReason: `r${i}` });
  }
  const all = task.draftAttempts;
  assert.equal(all.length, MAX_FULL_ATTEMPTS + 3);
  // first 3 collapsed
  for (let i = 0; i < 3; i++) {
    assert.equal(all[i].collapsed, true, `#${i} should be collapsed`);
    assert.equal(all[i].attemptNo, i + 1);
    assert.equal(all[i].tiers[0].tier, 'local-agentic-write');
    assert.equal('response' in all[i].tiers[0], false, 'a collapsed tier drops the transcript body');
    assert.ok(all[i].planChars > 0);
    assert.equal('plan' in all[i], false);
  }
  // the rest still full
  for (let i = 3; i < all.length; i++) {
    assert.equal(all[i].collapsed, undefined);
    assert.ok(all[i].plan.text);
    assert.ok(all[i].tiers[0].response);
  }
});

test('collapseOldAttempts is idempotent and a no-op below the threshold', () => {
  const few = [{ attemptNo: 1, plan: { chars: 10, text: 'x' }, tiers: [] }];
  collapseOldAttempts(few);
  assert.equal(few[0].collapsed, undefined);

  const task = {};
  for (let i = 0; i < MAX_FULL_ATTEMPTS + 2; i++) {
    const a = beginDraftAttempt(task);
    recordPlan(a, { text: 'body' });
    finalizeDraftAttempt(task, a, { succeeded: true });
  }
  const snapshot = JSON.stringify(task.draftAttempts);
  collapseOldAttempts(task.draftAttempts);
  assert.equal(JSON.stringify(task.draftAttempts), snapshot, 're-collapsing changes nothing');
});


test('beginDraftAttempt stamps the lane (AGENT_MANAGER_INSTANCE_ID) so a plan-degenerate block can steer the task away from it', () => {
  const { beginDraftAttempt } = require('./draft-attempt-record.js');
  const prev = process.env.AGENT_MANAGER_INSTANCE_ID;
  try {
    process.env.AGENT_MANAGER_INSTANCE_ID = 'worker-p40';
    assert.equal(beginDraftAttempt({ id: 't' }).lane, 'worker-p40');
    delete process.env.AGENT_MANAGER_INSTANCE_ID;
    assert.equal(beginDraftAttempt({ id: 't' }).lane, null);
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_INSTANCE_ID; else process.env.AGENT_MANAGER_INSTANCE_ID = prev;
  }
});

// HUB0136 3/3: the symbol-not-found-in-cited-file warning must reach the durable attempt record. checkDraft returns it in `symbolWarnings`, NOT in `flags`
// (it is warning-only and must never block), and it carries identifier / citedFile where other flags carry symbol / file. These tests feed a REAL checkDraft result.
const os = require('os');
const fs = require('fs');
const path = require('path');
const { checkDraft } = require('./fact-checker.js');
const { beginDraftAttempt: begin, recordFactCheck, factCheckRecordInput } = require('./draft-attempt-record.js');

function repoWithRealFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attempt-record-'));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'real-file.js'), '// real');
  return dir;
}
const GHOST_DRAFT = 'The `ghostSymbol` helper lives at src/real-file.js:1';
const GHOST_SOURCE = 'grounding: src/real-file.js:1';

test('a real checkDraft result: the symbol warning is in symbolWarnings, not flags, and factCheckRecordInput carries both', () => {
  const fc = checkDraft(GHOST_DRAFT, repoWithRealFile(), GHOST_SOURCE, ['src']);
  assert.equal(fc.symbolWarnings.length, 1);
  assert.ok(!fc.flags.some((f) => f.type === 'symbol-not-found-in-cited-file'), 'a warning-only entry must not become a blocking flag');
  const input = factCheckRecordInput(fc);
  assert.equal(input.filter((f) => f.type === 'symbol-not-found-in-cited-file').length, 1);
});

test('recording a real checkDraft result keeps the symbol warning with its symbol, file and a readable detail', () => {
  const fc = checkDraft(GHOST_DRAFT, repoWithRealFile(), GHOST_SOURCE, ['src']);
  const attempt = begin({});
  recordFactCheck(attempt, factCheckRecordInput(fc));
  const w = attempt.factCheckWarnings.find((x) => x.type === 'symbol-not-found-in-cited-file');
  assert.ok(w, 'the warning reached the attempt record');
  assert.equal(w.symbol, 'ghostSymbol');
  assert.equal(w.file, 'src/real-file.js');
  assert.match(w.detail, /ghostSymbol.*not found.*src\/real-file\.js/);
});

test('blocking flags and the warning are both recorded, and the other flag shapes are unchanged', () => {
  const attempt = begin({});
  recordFactCheck(attempt, factCheckRecordInput({
    flags: [{ type: 'ungrounded-url', detail: 'https://x.example/' }, { type: 'x', symbol: 's', file: 'f.js' }],
    symbolWarnings: [{ type: 'symbol-not-found-in-cited-file', identifier: 'foo', citedFile: 'a.js', severity: 'warning' }],
  }));
  assert.deepEqual(attempt.factCheckWarnings.map((w) => w.type), ['ungrounded-url', 'x', 'symbol-not-found-in-cited-file']);
  assert.deepEqual(attempt.factCheckWarnings[1], { type: 'x', symbol: 's', file: 'f.js' });
});

test('factCheckRecordInput tolerates missing or odd input', () => {
  assert.deepEqual(factCheckRecordInput(undefined), []);
  assert.deepEqual(factCheckRecordInput({ flags: 'no', symbolWarnings: null }), []);
  assert.deepEqual(factCheckRecordInput({ flags: [{ type: 'a' }] }), [{ type: 'a' }]);
});

test('the call shape local-draft really uses (checkDraft with NO sourceText) still produces the symbol warning, and nothing is stripped', () => {
  const fc = checkDraft(GHOST_DRAFT, repoWithRealFile(), undefined, ['src']);
  assert.equal(fc.symbolWarnings.length, 1, 'draft-context.js passes no sourceText; the warning must not depend on it');
  assert.equal(fc.symbolWarnings[0].identifier, 'ghostSymbol');
  assert.deepEqual(fc.strippedFileLineCitations, [], 'with no grounding material nothing may be stripped');
  assert.ok(!fc.flags.some((f) => f.type === 'symbol-not-found-in-cited-file'));
});

test('collapseOldAttempts keeps factCheckWarnings and the truncated count on a collapsed attempt', () => {
  const task = {};
  for (let i = 0; i < MAX_FULL_ATTEMPTS + 1; i++) {
    const a = beginDraftAttempt(task);
    const flags = Array.from({ length: i === 0 ? 40 : 1 }, (_, k) => ({ type: 'ungrounded-url', detail: `u${k}` }));
    recordFactCheck(a, flags);
    finalizeDraftAttempt(task, a, { succeeded: true, blocked: true, blockedReason: `r${i}` });
  }
  const first = task.draftAttempts[0];
  assert.equal(first.collapsed, true);
  assert.equal(first.factCheckWarnings.length, 30, 'the per-attempt cap still applies');
  assert.equal(first.factCheckWarningsTruncated, 40);
  assert.equal(task.draftAttempts[1].collapsed, undefined);
  assert.equal(task.draftAttempts[1].factCheckWarnings.length, 1);
  assert.equal(task.draftAttempts[1].factCheckWarningsTruncated, undefined);
});

// n characters of short words (a run of 40 letters would itself be scrubbed as a possible key).
const words = (n) => `${Array.from({ length: n - 1 }, (_, i) => (i % 3 === 2 ? ' ' : 'a')).join('')}a`;
const one = (tool, args, result = {}) => summariseToolCalls([{ tool, args, result }]).calls[0];

test('summariseToolCalls previews what each tool was aimed at, from the argument names the tools use', () => {
  assert.equal(one('read_file', { path: 'src/a.js', offset: 3 }).preview, 'src/a.js');
  assert.equal(one('write_file', { path: 'src/new.js', content: 'file body text' }).preview, 'src/new.js');
  assert.equal(one('list_directory', { path: 'src', prefix: 'q' }).preview, 'src');
  assert.equal(one('run_bash', { command: 'node --test src/a.test.js' }).preview, 'node --test src/a.test.js');
  assert.equal(one('grep_codebase', { query: 'summariseToolCalls' }).preview, 'summariseToolCalls');
  assert.equal(one('grep_codebase', { query: 'two words', dir: 'src' }).preview, 'two words in src');
  assert.equal(one('edit_file', { path: 'src/a.js', find: 'const   x =\n  1', replace: 'const y = 2' }).preview, 'src/a.js :: const x = 1');
  assert.equal(one('list_directory', { prefix: 'q', path: 'src' }).preview, 'src');
  assert.equal(one('search_tasks', { query: 'cache' }).preview, 'cache');
  assert.equal(one('unknown_tool', { content: 'a body', replace: 'a body too', label: 'the label' }).preview, 'the label');
});

test('a file body or replace text never reaches the summary, whichever tool carries it', () => {
  const log = [
    { tool: 'write_file', args: { path: 'p.js', content: 'secret-looking file body' }, result: {} },
    { tool: 'edit_file', args: { path: 'p.js', find: 'old', replace: 'replacement body' }, result: {} },
    { tool: 'other', args: { content: 'only a body' }, result: {} },
  ];
  const json = JSON.stringify(summariseToolCalls(log));
  assert.equal(json.includes('file body'), false);
  assert.equal(json.includes('replacement body'), false);
  assert.equal(json.includes('only a body'), false);
  assert.equal('preview' in summariseToolCalls(log).calls[2], false);
});

test('previews are cut at PREVIEW_CAP with an ellipsis and error text at ERROR_TEXT_CAP, and only errors carry error text', () => {
  const long = `echo ${'word '.repeat(60)}`;
  const c = one('run_bash', { command: long });
  assert.equal(PREVIEW_CAP, 120);
  assert.equal(ERROR_TEXT_CAP, 160);
  assert.equal(c.preview.length, 120);
  assert.equal(one('run_bash', { command: words(120) }).preview, words(120));
  assert.equal(one('run_bash', { command: words(121) }).preview, `${words(119)}\u2026`);
  assert.equal(c.preview.endsWith('\u2026'), true);
  assert.equal(one('run_bash', { command: 'x'.repeat(10) }).preview, 'xxxxxxxxxx');
  const exact = one('run_bash', { command: `a${' b'.repeat(59)}` });
  assert.equal(exact.preview.length, PREVIEW_CAP - 1);
  assert.equal(exact.preview.endsWith('\u2026'), false);
  const e = one('read_file', { path: 'a.js' }, { error: `could not read: ${'why '.repeat(80)}` });
  assert.equal(e.errorText.length, 160);
  assert.equal(one('read_file', { path: 'a.js' }, { error: words(160) }).errorText, words(160));
  assert.equal(e.errorText.endsWith('\u2026'), true);
  assert.equal('errorText' in one('read_file', { path: 'a.js' }, { content: 'fine' }), false);
  assert.equal('error' in one('read_file', { path: 'a.js' }, { content: 'fine' }), false);
  assert.equal(one('read_file', { path: 'a.js' }, { error: { code: 1 } }).error, true);
  assert.equal('errorText' in one('read_file', { path: 'a.js' }, { error: { code: 1 } }), false);
});

test('scrubPreview redacts credentials, case-insensitively, and leaves ordinary text alone', () => {
  assert.equal(scrubPreview('curl -H "Authorization: Bearer abc.def" https://x'), 'curl -H "Authorization: [redacted]" https://x');
  assert.equal(scrubPreview('authorization=Basic dXNlcjpwYXNz'), 'authorization=[redacted]');
  assert.equal(scrubPreview('send Bearer zzz123 now'), 'send Bearer [redacted] now');
  assert.equal(scrubPreview('run --token abc123 --password=hunter2'), 'run --token [redacted] --password=[redacted]');
  assert.equal(scrubPreview('TOKEN=abc password: p4ss&other=1 api_key=k1 API-KEY=k2 secret=s passwd=q'), 'TOKEN=[redacted] password: [redacted]&other=1 api_key=[redacted] API-KEY=[redacted] secret=[redacted] passwd=[redacted]');
  assert.equal(scrubPreview('key sk-abcdefghijklmnop12 end'), 'key [redacted] end');
  assert.equal(scrubPreview('key sk-short end'), 'key sk-short end');
  assert.equal(scrubPreview(`hash ${'a1'.repeat(20)} end`), 'hash [redacted] end');
  assert.equal(scrubPreview(`hash ${'a1'.repeat(19)}a end`), `hash ${'a1'.repeat(19)}a end`);
  assert.equal(scrubPreview('node --test src/draft-attempt-record.test.js'), 'node --test src/draft-attempt-record.test.js');
  assert.equal(scrubPreview(undefined), '');
});

test('scrubbing happens before the cut, so a credential straddling the cut point does not survive as a fragment', () => {
  const secret = 'x'.repeat(50);
  const text = `${'a '.repeat(55)}password=${secret}`;
  const c = one('run_bash', { command: text });
  assert.equal(c.preview.includes('xxxxx'), false);
  assert.equal(c.preview.length <= PREVIEW_CAP, true);
  const e = one('run_bash', { command: 'ls' }, { error: `${'e '.repeat(75)}token=${secret}` });
  assert.equal(e.errorText.includes('xxxxx'), false);
});

test('a call with missing or non-text arguments still summarises without throwing and keeps the old fields', () => {
  const s = summariseToolCalls([
    { tool: 'run_bash', args: undefined, result: {} },
    { tool: 'read_file', args: { path: 42 }, result: { content: 'z' } },
    { tool: 'edit_file', args: { path: 'a.js' }, result: {} },
    { tool: 'grep_codebase', args: { dir: 'src' }, result: {} },
    { tool: 'read_file', args: { path: '   ' }, result: {} },
  ]);
  assert.equal(s.total, 5);
  assert.equal('preview' in s.calls[0], false);
  assert.equal('preview' in s.calls[1], false);
  assert.equal(s.calls[2].preview, 'a.js');
  assert.equal('preview' in s.calls[3], false);
  assert.equal('preview' in s.calls[4], false);
  assert.deepEqual(s.calls[0].argKeys, []);
  assert.deepEqual(s.calls[1].argKeys, ['path']);
  assert.equal(typeof s.calls[1].bytes, 'number');
});

// --- clarificationHistoryDetail (yield loop 2026-12-17: the model's question must outlive task.needsClarification) ---

test('clarificationHistoryDetail: a question comes back as its text', () => {
  const { clarificationHistoryDetail } = require('./draft-attempt-record.js');
  assert.equal(clarificationHistoryDetail('Which library?'), 'Which library?');
});

test('clarificationHistoryDetail: empty, blank and non-string give no detail', () => {
  const { clarificationHistoryDetail } = require('./draft-attempt-record.js');
  assert.equal(clarificationHistoryDetail(''), undefined);
  assert.equal(clarificationHistoryDetail('   \n '), undefined);
  assert.equal(clarificationHistoryDetail(undefined), undefined);
  assert.equal(clarificationHistoryDetail(['a']), undefined);
});

test('clarificationHistoryDetail: a long question is cut at the response cap and says how much was cut', () => {
  const { clarificationHistoryDetail, RESPONSE_TEXT_CAP } = require('./draft-attempt-record.js');
  const words = (n) => 'ab cd '.repeat(Math.ceil(n / 6)).slice(0, n);   // spaces keep the credential scrubber's long-run rule out of the way
  const exact = words(RESPONSE_TEXT_CAP);
  assert.equal(clarificationHistoryDetail(exact), exact);
  const out = clarificationHistoryDetail(words(RESPONSE_TEXT_CAP + 50));
  assert.ok(out.startsWith(exact));
  assert.match(out, /\[truncated 50 more chars\]$/);
});

test('clarificationHistoryDetail: a credential in the question is redacted before it is stored', () => {
  const { clarificationHistoryDetail } = require('./draft-attempt-record.js');
  const out = clarificationHistoryDetail('Use Authorization: Bearer abcdef1234567890 or token=hunter2secret?');
  assert.doesNotMatch(out, /abcdef1234567890/);
  assert.doesNotMatch(out, /hunter2secret/);
  assert.match(out, /redacted/i);
});

// 2026-12-24: a run_bash call saves the markers its FULL command prints as `prints`; no markers means no key.
test('summariseToolCalls saves prints from the FULL run_bash command, past the 120-char preview cut', () => {
  const command = 'printf "%s\\n" ' + 'a'.repeat(130) + ' ; echo GREP_EXIT=$?';
  const s = summariseToolCalls([{ tool: 'run_bash', args: { command }, result: {} }]);
  assert.ok(command.length > PREVIEW_CAP);
  assert.deepEqual(s.calls[0].prints, ['GREP_EXIT']);
});

test('a node -e label is saved only when the output has it as a line of its own', () => {
  const command = "node -e \"require('./x.js'); console.log('LOAD_OK')\"; echo \"EXIT_CODE:$?\"";
  const prints = (result) => summariseToolCalls([{ tool: 'run_bash', args: { command }, result }]).calls[0].prints;
  assert.deepEqual(prints({ stdout: 'LOAD_OK\nEXIT_CODE:0\n', stderr: '' }), ['LOAD_OK', 'EXIT_CODE']);
  assert.deepEqual(prints({ stdout: 'EXIT_CODE:1\n', stderr: "[eval]:1\nrequire('./x.js'); console.log('LOAD_OK')\n^\nError: Cannot find module './x.js'\n" }), ['EXIT_CODE']);
  assert.deepEqual(prints('LOAD_OK'), ['LOAD_OK', 'EXIT_CODE']);
  assert.deepEqual(prints({ error: 'timed out' }), ['EXIT_CODE']);
  assert.deepEqual(prints(null), ['EXIT_CODE']);
  assert.deepEqual(prints({ command: `${command}\nLOAD_OK\n`, stdout: '', stderr: '' }), ['EXIT_CODE']);
});

test('summariseToolCalls saves an empty prints list on a run_bash call that prints no markers', () => {
  const s = summariseToolCalls([{ tool: 'run_bash', args: { command: 'python3 x.py && grep -n foo bar.js' }, result: {} }]);
  assert.deepEqual(s.calls[0].prints, []);
});
