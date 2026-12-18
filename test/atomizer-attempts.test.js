'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const { foldAttempts, loadAttempts } = require('../src/atomizer-attempts.js');

const KEY = 'stalled/classify';
// The row shape of agent-manager-pipeline-ops src/worker-kit.js writeAhead.
const row = (phase, extra = {}) => ({
  at: '2026-11-15T10:00:00.000Z', mode: 'on', key: KEY, version: 'v:20', outcome: 'REPLAY-RUNG', reason: 'no score for rung 4 yet', evidence_keys: ['scores'], factsKey: 'f1',
  rung: 4, action: 'replay', phase, result: phase === 'intent' ? 'planned' : 'replayed: FAIL', ...extra,
});
const attemptsOf = (ledgerRows) => foldAttempts({ ledgerRows }).stages[0].attempts;

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomizer-attempts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ATOMIZER_LEDGER_PATH: path.join(dir, 'ledger.jsonl'), ATOMIZER_CASES_DIR: path.join(dir, 'cases') };
  const write = (file, lines) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n'));
  };
  return { dir, env, write };
}

test('an attempt killed before its result (no finish time, outcome, rung or result line) is unfinished and keeps its reasoning', () => {
  const [a, ...rest] = attemptsOf([row('intent', { outcome: undefined, rung: undefined })]);
  assert.strictEqual(rest.length, 0);
  assert.strictEqual(a.status, 'unfinished');
  assert.strictEqual(a.finishedAt, null);
  assert.strictEqual(a.decision, null);
  assert.strictEqual(a.rung, null);
  assert.strictEqual(a.reason, 'no score for rung 4 yet');
});

test('a killed run stays unfinished when the next identical run finishes', () => {
  const list = attemptsOf([row('intent', { at: '1' }), row('intent', { at: '2' }), row('result', { at: '3' })]);
  assert.deepStrictEqual(list.map((a) => [a.startedAt, a.finishedAt, a.status]), [['1', null, 'unfinished'], ['2', '3', 'done']]);
});

test('identical attempts are all returned, and a result without an intent is returned too', () => {
  const dry = { mode: 'dry-run', result: 'dry-run: not executed' };
  const list = attemptsOf([row('intent', dry), row('result', dry), row('intent', dry), row('result', dry), row('result', { factsKey: 'other' })]);
  assert.deepStrictEqual(list.map((a) => [a.attemptNo, a.status]), [[1, 'dry-run'], [2, 'dry-run'], [3, 'done']]);
  assert.strictEqual(list[2].startedAt, null);
  assert.strictEqual(list[0].calledRung, null);
});

test('rung, result, failure and the model asked are reported', () => {
  const capture = { action: 'capture', outcome: 'CAPTURE-CASES', factsKey: 'f2' };
  const [replay, failed] = attemptsOf([row('intent'), row('result'), row('intent', capture), row('result', { ...capture, result: 'failed: gateway down' })]);
  assert.deepStrictEqual([replay.rung, replay.rungName, replay.calledRung, replay.result], [4, 'qwen4b', 4, 'replayed: FAIL']);
  assert.deepStrictEqual([failed.status, failed.calledRung, failed.result], ['failed', 1, 'failed: gateway down']);
});

test('failing cases carry the rung-1 reasoning, also for retired cases', (t) => {
  const { env, write } = fixture(t);
  const theCase = (id, reason) => ({ id, reference: { outcome: 'HOLD-FOR-OWNER', reason }, referenceModel: 'claude-sonnet-5-5', input: { big: 'pack' } });
  write(env.ATOMIZER_LEDGER_PATH, [row('result', { score: { verdict: 'FAIL', n: 20, failures: [{ caseId: 'c-1', why: 'disagree' }, { caseId: 'c-2', why: 'invalid' }] } })]);
  write(path.join(env.ATOMIZER_CASES_DIR, 'stalled', 'classify', 'cases.jsonl'), [theCase('c-1', 'first')]);
  write(path.join(env.ATOMIZER_CASES_DIR, 'stalled', 'classify', 'cases-retired.jsonl'), [theCase('c-2', 'second')]);
  const [stage] = loadAttempts({ env }).stages;
  assert.deepStrictEqual(stage.attempts[0].score.failures.map((f) => f.referenceReason), ['first', 'second']);
  assert.deepStrictEqual(stage.cases.map((c) => [c.id, c.retired, 'input' in c]), [['c-1', false, false], ['c-2', true, false]]);
});

test('unreadable files, torn lines and records without a stage are counted and the rest still loads', (t) => {
  const { env, write } = fixture(t);
  write(env.ATOMIZER_LEDGER_PATH, [row('result'), '{"torn', { phase: 'result' }]);
  // A directory where the case file should be: reading it fails with something other than "not found".
  fs.mkdirSync(path.join(env.ATOMIZER_CASES_DIR, 'stalled', 'broken', 'cases.jsonl'), { recursive: true });
  write(path.join(env.ATOMIZER_CASES_DIR, 'stalled', 'classify', 'cases.jsonl'), ['nope', { id: 'c-1' }]);
  const out = loadAttempts({ env });
  assert.strictEqual(out.skipped.unreadableFiles.count, 1);
  assert.strictEqual(out.skipped.badLedgerLines, 1);
  assert.strictEqual(out.skipped.badCaseLines, 1);
  assert.strictEqual(out.skipped.invalidRecords, 1);
  assert.strictEqual(out.stages.find((s) => s.key === KEY).attempts.length, 1);
  assert.deepStrictEqual(loadAttempts({ env, stage: 'stalled/broken' }).stages.map((s) => s.key), ['stalled/broken']);
});

test('the CLI prints JSON, and exits 1 when the ledger cannot be read', (t) => {
  const { dir, env } = fixture(t);
  const cli = (extra) => spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'atomizer-attempts.js')], { encoding: 'utf8', env: { ...process.env, ...env, ...extra } });
  const empty = cli({});
  assert.strictEqual(empty.status, 0);
  assert.strictEqual(JSON.parse(empty.stdout).ledgerFound, false);
  const broken = cli({ ATOMIZER_LEDGER_PATH: dir });
  assert.strictEqual(broken.status, 1);
  assert.match(broken.stderr, /atomizer-attempts:/);
});

// Runs the page's own script against a minimal stand-in for the DOM and returns every piece of text it put on screen.
async function pageText(response) {
  const html = fs.readFileSync(path.join(__dirname, '..', 'python', 'dashboard', 'static', 'atomizer.html'), 'utf8');
  const node = () => ({
    textContent: '', children: [],
    appendChild(c) { this.children.push(c); }, replaceChildren(...c) { this.children = c; }, setAttribute() {},
  });
  const byId = {};
  const document = { createElement: node, getElementById: (id) => { byId[id] = byId[id] || node(); return byId[id]; } };
  vm.runInNewContext(/<script>([\s\S]*)<\/script>/.exec(html)[1], { document, fetch: async () => response });
  await new Promise((resolve) => setImmediate(resolve));
  const walk = (n) => [n.textContent, ...n.children.flatMap(walk)];
  return Object.values(byId).flatMap(walk).join('\n');
}

test('the page shows each attempt with rung, result and reasoning, and warns about skipped records', async () => {
  const body = {
    ledgerFound: true,
    stages: foldAttempts({ ledgerRows: [row('intent'), row('result', { score: { verdict: 'FAIL', n: 20, failures: [{ caseId: 'c-9', why: 'dangerous' }] } })] }).stages,
    skipped: { unreadableFiles: { count: 0, files: [] }, badLedgerLines: 2, badCaseLines: 0, invalidRecords: 0 },
  };
  const text = await pageText({ ok: true, json: async () => body });
  for (const expected of ['stalled/classify (1)', 'rung 4 (qwen4b)', 'Result: replayed: FAIL', 'Reasoning: no score for rung 4 yet', 'c-9 (dangerous)', '2 ledger line(s) that are not JSON']) {
    assert.ok(text.includes(expected), `missing on the page: ${expected}`);
  }
  assert.match(await pageText({ ok: false, status: 502, json: async () => ({ error: 'boom' }) }), /Could not load the attempts: boom/);
});
