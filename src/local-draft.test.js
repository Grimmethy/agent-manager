'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// No stats writes from stub drafts: each default recordCall starts model-stats-db.js and commits to sqlite, hundreds of times
// in this file, and on a busy disk that alone ran past the branch check's 300 s limit. Stubbed before local-draft.js takes it.
require('./model-stats-client.js').recordCall = () => 'stub-call-id';

// Focused tests for the real plan/implement lock split (2026-08-22, Grimmethy: "build it
// now" -- see single-flight-lock.js's own header for the full incident this fixes). NOT
// a full draftTask() test suite (no dedicated one exists yet for this file, a real gap
// unrelated to this change) -- this only verifies the NEW lock-usage behavior, using
// dependency injection (localCall + withLockFn are both injectable specifically so this
// never has to touch a real lockfile or make a real Ollama/Claude call). The stakes for
// getting this specific logic right are high: a wrong lock decision here risks a real
// deadlock (see local-worker.sh's own comment on why bash no longer locks around this
// call at all -- if it did, a real double-lock would deadlock the child node process).

const test = require('node:test');
const { afterEach } = require('node:test');
process.env.AGENT_MANAGER_PRINCIPLES = 'false'; // a principles skill installed on this machine must not gate the stub plans
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');

// Every scratch dir withFixtureRepo() creates is recorded here so one file-level hook
// removes them all after the run (test hygiene: no leftover local-draft-lock-test-* dirs).
const leakedDirs = new Set();
test.after(() => {
  for (const dir of leakedDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  leakedDirs.clear();
});
const path = require('path');
const { EventEmitter } = require('events');
const { clearModelProfileRegistry } = require('./model-profile-registry.js');

// Shared model-profile registry: clear it after every test so no profile leaks between tests.
afterEach(() => clearModelProfileRegistry());

// resolveShortNameFromPlan (local-draft.js): a short name with two tracked matches is
// resolved only when exactly one full path is named as an edit target and the file list
// agrees; otherwise the stage blocks as before. Each case runs runPlanPathStage on a real
// temp git repo holding two same-named files in two folders.
const PLAN_SHORT = ['gad', 'get', '.js'].join('');
const PLAN_A = ['pkg', 'a'].join('-') + '/' + PLAN_SHORT;
const PLAN_B = ['pkg', 'b'].join('-') + '/' + PLAN_SHORT;
function planPathRepo() {
  const { execFileSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-draft-plan-path-'));
  leakedDirs.add(dir);
  for (const f of [PLAN_A, PLAN_B]) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), 'x\n');
  }
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
  return dir;
}
function runPlanPathCase(planText, fileList) {
  // extractDeclaredTargets reads an explicit edit_file mention as an edit target, including for a
  // bare file name; the 'Edit'/'Update' wording used in the cases is not read that way, so it is
  // written as edit_file here. Negated 'Do not edit' lines are left unchanged.
  const text = planText.replace(/\b(?:Edit|Update) `/g, 'edit_file `');
  const repo = planPathRepo();
  const prevRoot = process.env.AGENT_MANAGER_REPO_ROOT;
  process.env.AGENT_MANAGER_REPO_ROOT = repo; // local-draft.js reads it at load time
  try {
    const { runPlanPathStage } = require('./local-draft.js');
    const task = { id: 'plan-path-test', promptContext: fileList ? { files: fileList } : {} };
    const result = runPlanPathStage(task, text, repo);
    return { result, task };
  } finally {
    if (prevRoot === undefined) delete process.env.AGENT_MANAGER_REPO_ROOT; else process.env.AGENT_MANAGER_REPO_ROOT = prevRoot;
  }
}
function assertPlanPathResolvesTo(out, full) {
  assert.equal(out.result, null);
  const hit = out.task.planPathResolutions.find((r) => r.action === 'corrected' && r.to === full);
  assert.ok(hit, 'the short name must resolve to ' + full);
}
function assertPlanPathBlocks(out) {
  assert.ok(out.result && out.result.blocked === true, 'the stage must block');
}

// Short-name cases for resolveShortNameFromPlan: a basename with two tracked matches resolves
// only when exactly one full path is an edit target. A line such as "Do not edit" never counts as named.
test('plan path: (a) plan and file list both name one full path -- resolves to it', () => {
  const out = runPlanPathCase(`Edit \`${PLAN_A}\`.\nUpdate \`${PLAN_SHORT}\`.`, [PLAN_A]);
  assertPlanPathResolvesTo(out, PLAN_A);
});

test('plan path: (b) both full paths named, no file list -- blocks', () => {
  const out = runPlanPathCase(`Edit \`${PLAN_A}\`.\nEdit \`${PLAN_B}\`.\nUpdate \`${PLAN_SHORT}\`.`, null);
  assertPlanPathBlocks(out);
});

test('plan path: (c) no full path anywhere -- blocks', () => {
  const out = runPlanPathCase(`Update \`${PLAN_SHORT}\`.`, null);
  assertPlanPathBlocks(out);
});

test('plan path: (d) one full path in the plan, no file list -- resolves to it', () => {
  const out = runPlanPathCase(`Edit \`${PLAN_A}\`.\nUpdate \`${PLAN_SHORT}\`.`, null);
  assertPlanPathResolvesTo(out, PLAN_A);
});

test('plan path: (e) both full paths named as edit targets, file list names one -- blocks', () => {
  const out = runPlanPathCase(`Edit \`${PLAN_A}\`.\nEdit \`${PLAN_B}\`.\nUpdate \`${PLAN_SHORT}\`.`, [PLAN_A]);
  assertPlanPathBlocks(out);
});

test('plan path: (f) one named only as not touched, the other as changed, no file list -- blocks', () => {
  const out = runPlanPathCase(`Do not edit \`${PLAN_A}\`.\nEdit \`${PLAN_B}\`.\nUpdate \`${PLAN_SHORT}\`.`, null);
  assertPlanPathBlocks(out);
});

test('plan path: (g) same as (f) with a file list naming the changed one -- resolves to that one', () => {
  const out = runPlanPathCase(`Do not edit \`${PLAN_A}\`.\nEdit \`${PLAN_B}\`.\nUpdate \`${PLAN_SHORT}\`.`, [PLAN_B]);
  assertPlanPathResolvesTo(out, PLAN_B);
});

test('plan path: (h) the only full path stands in a "do not edit" line, no file list -- blocks', () => {
  const out = runPlanPathCase(`Do not edit \`${PLAN_A}\`.\nUpdate \`${PLAN_SHORT}\`.`, null);
  assertPlanPathBlocks(out);
});
const { isValidDuplicateMatch } = require('./apply-group-a-brain-dump.js');

// The real decompose-pass primitive (prompt building + parsing) moved to the
// agent-manager-hub-tasks plugin (S4b of the hub-tasks extraction, 2026-09-25); core now
// calls it through decompose-pass-route.js's swap point. Many tests below exercise the
// preliminary decompose check via the ordinary `localCall` stub they already pass to
// draftTask, expecting the same prompt markers and one-call-per-attempt behaviour the real
// decompose-pass.js had -- so this file registers a faithful local double, globally, for
// the whole suite (reusing parseSubTaskProposals, which stays in core and is unchanged)
// rather than requiring each test to register its own. Individual tests that care about
// the split verdict itself, or about the no-runner-registered degrade path, override or
// clear this around their own body.
const { setDecomposePassRunner } = require('./decompose-pass-route.js');
const { parseSubTaskProposals: fakeParseSubTaskProposals } = require('./agentic-draft-common.js');
function fakeStripReasoningBlock(text) {
  let out = (text || '').replace(/<think>[\s\S]*?<\/think>/gi, '');
  const openIdx = out.search(/<think>/i);
  if (openIdx !== -1) out = out.slice(0, openIdx);
  return out.trim();
}
function fakeExtractSubTasks(text) {
  const raw = fakeStripReasoningBlock(text);
  const objMatch = raw.match(/\{[\s\S]*\}/);
  if (objMatch) {
    try {
      const obj = JSON.parse(objMatch[0]);
      if (obj && obj.one_pass === true) return null;
      if (obj && Array.isArray(obj.subtasks)) {
        const subs = fakeParseSubTaskProposals(JSON.stringify(obj.subtasks));
        return subs && subs.length >= 2 ? { subTasks: subs } : null;
      }
    } catch { /* fall through to array parse */ }
  }
  const subs = fakeParseSubTaskProposals(raw);
  return subs && subs.length >= 2 ? { subTasks: subs } : null;
}
const FAKE_DECOMPOSE_PASS = {
  async runDecomposePass(task, { mode = 'preliminary', call } = {}) {
    const prompt = (mode === 'post-exhaustion' || mode === 'repeated-decompose')
      ? 'Answer with ONLY a JSON array, nothing else:'
      : 'Answer with ONLY a JSON object, nothing else:';
    let result;
    try {
      result = await call({ prompt, think: false, temperature: 0.3, source: (task && task.source) || 'adhoc' });
    } catch {
      return null;
    }
    return fakeExtractSubTasks(result && result.response);
  },
};
test.before(() => setDecomposePassRunner(FAKE_DECOMPOSE_PASS));
test.after(() => setDecomposePassRunner(null));

// The hygiene sources -- observability/performance/function-length _review + _fix
// (2026-08-27) and arch_review/arch_import/arch_discovery/unused_export (2026-08-27,
// Phase 2) -- moved to the out-of-tree agent-manager-hygiene plugin, so requiring
// ./task-sources.js no longer registers them. Several tests below assert CORE draft
// behaviour (candidate-fulfillment retry, critique pass, split-response handling,
// tool-access gating, heartbeats, the arch_import zero-query skip) using those sources as
// the concrete example -- re-register a matching-shape stub so the assertions still
// exercise the real core path. Prompt builders are the real ones prompts.js still exports.
// 2026-09-18: on a machine where plugins.json (gitignored, machine-local) actually names a
// real, loadable agent-manager-hygiene checkout, config.js's ensureRegistered() -- called
// unconditionally at local-draft.js's own module top-level -- genuinely registers the REAL
// 'observability_review' etc. sources. Two failure modes came from this, both confirmed
// live on such a machine: (1) if this function's stub claims a name FIRST, the real
// registerTaskSource() call throws "already registered" the moment local-draft.js is
// required below; (2) even guarding against that by calling ensureRegistered() first so
// the real registration wins, the REAL plugin's actual behavior (e.g. arch_import's real
// harnessSearch/skipImplementWhenNoHarnessHits flags, observability_review's real
// deterministic-recheck rules instead of this file's simple fixture ones) then diverges
// from what tests below assert, since they were written against the STUB shape. Neither
// failure mode reproduces in an isolated clone with no plugins.json (the normal
// CI/scratchpad shape) -- ensureRegistered() there is a safe no-op, so this went unnoticed
// on any machine but one with a real, loadable plugin manifest.
//
// The robust fix is to make this suite's plugin-loading behavior the same on EVERY
// machine, not conditional on what happens to be installed locally: neutralize
// ensureRegistered() itself (once, idempotently) so the real plugin never loads during
// these tests regardless of ambient plugins.json/AGENT_MANAGER_REGISTER_PATH, and the
// fixture stubs below always win, matching what this file's tests were actually written
// against.
function neutralizeRealPluginLoading() {
  const configModule = require('./config.js');
  if (!configModule.__hygieneStubsOnly) {
    configModule.ensureRegistered = () => {};
    configModule.__hygieneStubsOnly = true;
  }
}

function registerHygieneStubs() {
  neutralizeRealPluginLoading();
  const { registerTaskSource, updateTaskSource, getRegisteredSource } = require('./task-source-registry.js');
  const p = require('./prompts.js');
  const stub = (name, cfg, plan = p.archReviewPlanPrompt, impl = p.archReviewImplementPrompt) => {
    if (getRegisteredSource(name)) return;
    registerTaskSource(name, { priority: 80, next: () => null, ...cfg });
    updateTaskSource(name, { buildPlanPrompt: plan, buildImplementPrompt: impl });
  };
  stub('observability_review', { apply: () => ({ skipped: true }), advisoryProse: true });
  stub('observability_fix', { emptyApproval: true, candidateFulfillment: true, candidatesPath: () => require('./config.js').getConfig().observabilityFixCandidatesPath, candidateDocTitle: '# Observability Fix Candidates' });
  stub('arch_review', { emptyApproval: true, candidateFulfillment: true, candidatesPath: () => require('./config.js').getConfig().archReviewCandidatesPath, candidateDocTitle: '# Architecture Review Candidates', reasoningTier: 'high' });
  stub('arch_import', { emptyApproval: true, apply: () => ({ skipped: true }), harnessSearch: 'archImport', skipImplementWhenNoHarnessHits: true }, p.archImportPlanPrompt, p.archImportImplementPrompt);
  // arch_discovery -- a GENERATOR: emptyApproval but NOT candidateFulfillment (it has no
  // specific candidate to implement -- "found nothing" is a valid outcome). Used by the
  // empty-plan tests below.
  stub('arch_discovery', { emptyApproval: true, apply: () => ({ skipped: true }) }, p.archDiscoveryPlanPrompt, p.archDiscoveryImplementPrompt);

  // ADR-0022 Stage B/C: staleness-fastpath.js's deterministic recheck consults the
  // deterministic-recheck-registry instead of a hardcoded rule map, and agent-manager-hygiene
  // owns both the wiring and the real scanners now. The two staleness_audit fast-path tests
  // below only need *a* detector that fires on their fixture content -- register a small
  // "empty catch block" matcher under silent-catch-block so they still exercise the
  // deterministic short-circuit without a dependency on the (moved-out) real scanner.
  const { registerDeterministicRecheck, getDeterministicRecheck } = require('./deterministic-recheck-registry.js');
  if (!getDeterministicRecheck('observability_review')) {
    registerDeterministicRecheck('observability_review', {
      perFileRules: {
        'silent-catch-block': (text, relPath) => text.split('\n').flatMap((ln, i) => (
          /catch\s*(\([^)]*\))?\s*\{\s*\}/.test(ln) ? [{ file: relPath, line: i + 1, detail: 'empty catch block' }] : []
        )),
      },
    });
  }
}

function withFixtureRepo(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-draft-lock-test-'));
  leakedDirs.add(dir);
  process.env.AGENT_MANAGER_REPO_ROOT = dir;
  process.env.AGENT_MANAGER_PIPELINE_DIR = dir;
  process.env.LOCAL_MODEL = 'test-local-model';
  delete process.env.AGENT_MANAGER_FORCE_PROVIDER;
  const { clearRegistry } = require('./task-source-registry.js');
  clearRegistry();
  require('./deterministic-recheck-registry.js').clearDeterministicRecheckRegistry();
  const { clearModelProfileRegistry } = require('./model-profile-registry.js');
  clearModelProfileRegistry();
  delete require.cache[require.resolve('./task-sources.js')];
  delete require.cache[require.resolve('./prompts.js')];
  delete require.cache[require.resolve('./local-draft.js')];
  require('./task-sources.js'); // registers 'adhoc' and friends' base config
  require('./prompts.js'); // re-attaches buildPlanPrompt/buildImplementPrompt on top --
  // both are needed after clearRegistry(): prompts.js wires its builders onto the
  // registry as a module-load side effect, so if it stayed cached from an earlier test
  // its updateTaskSource() calls never re-run, and every source ends up registered but
  // missing its prompt builder (buildPlanPrompt() then throws "no prompt template for
  // domain=...").
  registerHygieneStubs();
  const { draftTask } = require('./local-draft.js');
  try {
    return fn(draftTask, dir);
  } finally {
    delete process.env.AGENT_MANAGER_FORCE_PROVIDER;
  }
}

function fakeLocalCall(response) {
  return async () => ({ response, degenerate: null, attempts: 1 });
}

// Records the prompt sent on the implement call (stage 'implement'); every other call gets a plan-like reply.
function implementCapturingCall(captured) {
  return async (opts) => {
    if (opts && opts.stage === 'implement') captured.prompt = opts.prompt;
    return { response: BINDING_PLAN_ONE_STEP, degenerate: null, attempts: 1 };
  };
}

test('implement task text: task.implementTaskText is a non-empty string equal to the exact prompt sent to the implement model (no prompt field on the task)', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = { id: 'impl-text-set', domain: 'default', source: 'secondbrain', title: 't', promptContext: { rawText: 'do the thing' } };
    const captured = {};
    await draftTask(task, { localCall: implementCapturingCall(captured), withLockFn: async (d, fn) => fn(), ...declineLocalTiers() });
    assert.equal(typeof captured.prompt, 'string', 'the implement call must have been made');
    assert.ok(task.implementTaskText && typeof task.implementTaskText === 'string', 'implementTaskText must be a non-empty string');
    assert.equal(task.implementTaskText, captured.prompt, 'implementTaskText must equal the exact prompt sent to the model');
    assert.equal(task.prompt, undefined, 'the task has no prompt field');
  });
});

test('implement task text: the prompt sent to the implement model is still the buildImplementPrompt output (model-facing prompt unchanged)', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = { id: 'impl-text-same', domain: 'default', source: 'secondbrain', title: 't', promptContext: { rawText: 'do the thing' } };
    const captured = {};
    await draftTask(task, { localCall: implementCapturingCall(captured), withLockFn: async (d, fn) => fn(), ...declineLocalTiers() });
    const { buildImplementPrompt } = require('./prompts.js');
    assert.equal(captured.prompt, buildImplementPrompt(task, task.planResponse), 'the model-facing implement prompt must match buildImplementPrompt');
  });
});

// A plan string with enough substance (>=200 chars, >=2 numbered steps) to clear
// runPlanPass's adhoc thin-plan gate, so a test exercising downstream tier/lock/history
// behaviour doesn't also trip the one-time plan re-roll.
const PLAN_STUB = [
  '1. Read the files the task names and confirm the current behaviour before changing anything.',
  '2. Make the smallest change that satisfies the request, staying inside the files the task names.',
  '3. Run a targeted check on what changed and hand back the resulting diff for review.',
].join('\n');

// Generation grounding persisted on the draft record (generationGroundingText/Source).
// buildPlanGrounding is stubbed on its module export before draftTask loads local-draft.js,
// so the real runPlanPass path runs and the fields are asserted on the task after draftTask.
function withStubbedPlanGrounding(result, fn) {
  const planGrounding = require('./plan-grounding.js');
  const orig = planGrounding.buildPlanGrounding;
  planGrounding.buildPlanGrounding = () => result;
  process.env.AGENT_MANAGER_ADHOC_ORIENT = 'false';
  return Promise.resolve().then(fn).finally(() => {
    planGrounding.buildPlanGrounding = orig;
    delete process.env.AGENT_MANAGER_ADHOC_ORIENT;
  });
}

const GROUNDING_TASK_TEXT = 'Change renderWidgetStore in src/a.js so it handles the empty case, then run the targeted check on that file.';

test('generation grounding: a grounded plan pass persists the grounding text and source on the task', async () => {
  await withStubbedPlanGrounding({ text: 'GROUNDED-TEXT', anchorPaths: ['src/a.js'], grepHits: [], mapPaths: [], mapStats: {} }, () =>
    withFixtureRepo(async (draftTask) => {
      const task = { id: 'adhoc-gg-1', domain: 'adhoc', source: 'manual', title: 'test', promptContext: { rawText: GROUNDING_TASK_TEXT } };
      await draftTask(task, { localCall: fakeLocalCall(PLAN_STUB), withLockFn: async (d, fn) => fn(), ...declineLocalTiers() });
      assert.equal(task.generationGroundingText, 'GROUNDED-TEXT');
      assert.equal(task.generationGroundingSource, 'src/a.js');
    }));
});

test('generation grounding: when buildPlanGrounding returns null, neither field is set and the plan pass still completes', async () => {
  await withStubbedPlanGrounding(null, () =>
    withFixtureRepo(async (draftTask) => {
      const task = { id: 'adhoc-gg-2', domain: 'adhoc', source: 'manual', title: 'test', promptContext: { rawText: GROUNDING_TASK_TEXT } };
      const result = await draftTask(task, { localCall: fakeLocalCall(PLAN_STUB), withLockFn: async (d, fn) => fn(), ...declineLocalTiers() });
      assert.equal(task.generationGroundingText, undefined);
      assert.equal(task.generationGroundingSource, undefined);
      assert.ok(result && typeof result === 'object', 'draftTask returned a result');
    }));
});

function spyLock() {
  const calls = [];
  const withLockFn = async (dir, fn) => {
    calls.push('start');
    try { return await fn(); } finally { calls.push('end'); }
  };
  return { calls, withLockFn };
}

// The single LOCAL adhoc write-agentic pass (see local-draft.js's dispatch comment) is
// injectable. `declineLocalTiers()` makes it block-for-human, matching the real "local
// couldn't do this" outcome for tests not specifically exercising its behavior.
// (2026-09-01: there is no Claude tier. 2026-09-06: there is no harness-search/read-only
// escalation ladder any more either -- see local-draft.js's draftAdhocBranch header for
// why it was removed. Name kept plural for a smaller test diff.)
function declineLocalTiers() {
  return {
    draftAdhocViaLocalAgenticWriteFn: async () => ({ succeeded: true, blocked: true, blockedReason: 'local adhoc draft declined (test stub)' }),
  };
}

test('adhoc: plan is lock-wrapped, the write-agentic tier locks per model call (not as a whole); nothing ever calls claude-client', async () => {
  await withFixtureRepo(async (draftTask) => {
    const { calls, withLockFn } = spyLock();
    const task = { id: 'adhoc-test-1', domain: 'adhoc', source: 'manual', title: 'test', promptContext: { rawText: 'do the thing' } };

    await draftTask(task, {
      localCall: fakeLocalCall(PLAN_STUB),
      withLockFn,
      draftAdhocViaLocalAgenticWriteFn: async (t) => {
        t.adhocResolution = 'no-changes-needed';
        t.implementResponse = 'RESOLUTION: no-changes-needed\n\nnothing to do';
        return { succeeded: true, blocked: false };
      },
    });

    // plan + preliminary decompose-check = 2 lock cycles, all local. The write agentic tier
    // takes no whole-pass lock (2026-12-08, the 600 s local-turn wait): each of its model
    // calls takes its own 'draft' ticket inside runPlanWithTools, so an interactive turn
    // gets the GPU between them. (The decompose-check returns non-JSON here so the task
    // falls through to the write tier.)
    assert.deepEqual(calls, ['start', 'end', 'start', 'end']);
  });
});

// 2026-09-06: root-caused live -- 19 brain_dump_sort-spawned adhoc tasks ("implement
// this research finding") ALL blocked "Plan pass degenerate: truncated" with EXACTLY
// 3/3 internal retries and 0 visible chars every time, regardless of rawText length --
// ruling out "input too large." A higher plan-pass numPredict, keyed on the real
// structured field brainDumpEntryId (not a text heuristic), gives the model enough
// budget to actually finish reasoning and emit visible text for this genuinely more
// open-ended task genre.
test('an adhoc task spawned by brain_dump_sort (promptContext.brainDumpEntryId) gets a higher plan-pass numPredict', async () => {
  await withFixtureRepo(async (draftTask) => {
    let planNumPredict = null;
    const localCall = async (opts) => {
      if (opts.stage === 'plan' && planNumPredict === null) planNumPredict = opts.numPredict;
      return { response: PLAN_STUB, degenerate: null, attempts: 1 };
    };
    const task = {
      id: 'adhoc-bd-test-1', domain: 'adhoc', source: 'manual', title: 'test',
      promptContext: { rawText: 'design option: do X', brainDumpEntryId: 'bd-123' },
    };
    await draftTask(task, {
      localCall,
      draftAdhocViaLocalAgenticWriteFn: async (t) => {
        t.adhocResolution = 'no-changes-needed';
        t.implementResponse = 'RESOLUTION: no-changes-needed\n\nnothing to do';
        return { succeeded: true, blocked: false };
      },
    });
    assert.equal(planNumPredict, 2800);
  });
});

test('an ordinary adhoc task with no brainDumpEntryId keeps the standard plan-pass numPredict', async () => {
  await withFixtureRepo(async (draftTask) => {
    let planNumPredict = null;
    const localCall = async (opts) => {
      if (opts.stage === 'plan' && planNumPredict === null) planNumPredict = opts.numPredict;
      return { response: PLAN_STUB, degenerate: null, attempts: 1 };
    };
    const task = { id: 'adhoc-ordinary-test-1', domain: 'adhoc', source: 'manual', title: 'test', promptContext: { rawText: 'fix the bug in foo.js' } };
    await draftTask(task, {
      localCall,
      draftAdhocViaLocalAgenticWriteFn: async (t) => {
        t.adhocResolution = 'no-changes-needed';
        t.implementResponse = 'RESOLUTION: no-changes-needed\n\nnothing to do';
        return { succeeded: true, blocked: false };
      },
    });
    assert.equal(planNumPredict, 1400);
  });
});

// 2026-09-02: the preliminary decompose check. A fresh adhoc task, after its blind plan
// and BEFORE any agentic tier, gets one cheap model call that can split it. A split routes
// straight to needs-review with adhocResolution: 'decompose' -- no tier ever runs.
// The actual decompose-pass primitive (prompt building + parsing) moved to the
// agent-manager-hub-tasks plugin (S4b of the hub-tasks extraction, 2026-09-25); FAKE_DECOMPOSE_PASS
// above (registered globally for this file) mirrors its real prompt markers and parsing, so
// splittingLocalCall's prompt-sniffing keeps working unchanged.
const DECOMPOSE_JSON = JSON.stringify({
  one_pass: false,
  subtasks: [
    { title: 'Add catalog schema module', rawText: 'Create a new self-contained catalog schema module.' },
    { title: 'Add GET /api/plugins', rawText: 'Add a GET /api/plugins endpoint reading the catalog.', after: 0 },
    { title: 'Add plugins UI tab', rawText: 'Add a dashboard Plugins tab listing entries.', after: 1 },
  ],
});
// localCall that answers the decompose-check prompt with a split and everything else with a plan.
function splittingLocalCall() {
  return async ({ prompt }) => ({
    response: /ONLY a JSON object/.test(prompt || '') ? DECOMPOSE_JSON : PLAN_STUB,
    degenerate: null, attempts: 1,
  });
}

test('adhoc: the preliminary check splits a fresh task straight to decompose, no tier runs', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = { id: 'adhoc-predecomp', domain: 'adhoc', source: 'manual', title: 'big thing', promptContext: { rawText: 'build the plugin catalog, endpoints and UI' } };
    let tierRan = false;
    const markTier = async () => { tierRan = true; return { applied: false, succeeded: true, reason: 'should not be reached' }; };

    const result = await draftTask(task, {
      localCall: splittingLocalCall(),
      withLockFn: async (d, fn) => fn(),
      draftAdhocViaLocalAgenticWriteFn: markTier,
    });

    assert.equal(result.succeeded, true);
    assert.equal(result.blocked, false);
    assert.equal(tierRan, false, 'no agentic tier is invoked once the task is split up front');
    assert.equal(task.adhocResolution, 'decompose');
    assert.equal(task.subTaskProposals.length, 3);
    assert.equal(task.status, 'needs-review');
    assert.ok((task.history || []).some((e) => /preliminary size check -> decompose/.test(e.detail || '')));
  });
});

test('adhoc: a coordinator piece (promptContext.decomposedFrom) is NOT split again by the preliminary size check', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = { id: 'adhoc-piece-noresplit', domain: 'adhoc', source: 'manual', title: 'one piece', promptContext: { rawText: 'build the plugin catalog, endpoints and UI', decomposedFrom: 'adhoc-parent-1' } };
    let decomposeCheckCalls = 0;
    const localCall = async ({ prompt }) => {
      if (/ONLY a JSON object/.test(prompt || '')) { decomposeCheckCalls += 1; return { response: DECOMPOSE_JSON, degenerate: null, attempts: 1 }; }
      return { response: PLAN_STUB, degenerate: null, attempts: 1 };
    };
    let tierRan = false;
    const markTier = async () => { tierRan = true; return { applied: false, succeeded: true, reason: 'stub tier' }; };

    await draftTask(task, {
      localCall,
      withLockFn: async (d, fn) => fn(),
      draftAdhocViaLocalAgenticWriteFn: markTier,
    });

    assert.equal(decomposeCheckCalls, 0, 'the decompose pass is never called for a leaf piece');
    assert.equal(tierRan, true, 'the piece proceeds to the normal write tier');
    assert.notEqual(task.adhocResolution, 'decompose');
    assert.equal((task.history || []).some((e) => /preliminary size check -> decompose/.test(e.detail || '')), false);
  });
});

// 2026-12-03: the shape is stamped at the preliminary gate itself, so the one-file rule (task-shape.js one-file-fix) applies to a FRESH
// task there. Before, task.shape was written only later inside the agentic pass and six one-file cloud tasks were split in one night.
test('adhoc: a fresh one-file task (one source file plus its test) is NOT split by the preliminary size check', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = { id: 'adhoc-onefile-noprelim', domain: 'adhoc', source: 'manual', title: 'fix the dependency check',
      promptContext: { rawText: 'In src/task-sources.js make isDependencySatisfied honour a merged replacement. Add the cases to src/task-sources.test.js.' } };
    let decomposeCheckCalls = 0;
    const localCall = async ({ prompt }) => {
      if (/ONLY a JSON object/.test(prompt || '')) { decomposeCheckCalls += 1; return { response: DECOMPOSE_JSON, degenerate: null, attempts: 1 }; }
      return { response: PLAN_STUB, degenerate: null, attempts: 1 };
    };
    let tierRan = false;
    const markTier = async () => { tierRan = true; return { applied: false, succeeded: true, reason: 'stub tier' }; };

    await draftTask(task, { localCall, withLockFn: async (d, fn) => fn(), draftAdhocViaLocalAgenticWriteFn: markTier });

    assert.equal(task.shape && task.shape.class, 'one-file-fix', 'the shape is stamped before the preliminary gate decides');
    assert.equal(decomposeCheckCalls, 0, 'the decompose pass is never called for a one-file task');
    assert.equal(tierRan, true, 'the task proceeds to the normal write tier');
    assert.notEqual(task.adhocResolution, 'decompose');
  });
});

test('adhoc: a fresh task naming three source files is still offered to the preliminary size check', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = { id: 'adhoc-threefile-prelim', domain: 'adhoc', source: 'manual', title: 'three modules',
      promptContext: { rawText: 'Change src/alpha.js, src/beta.js and src/gamma.js to share one helper.' } };
    let decomposeCheckCalls = 0;
    const localCall = async ({ prompt }) => {
      if (/ONLY a JSON object/.test(prompt || '')) { decomposeCheckCalls += 1; return { response: DECOMPOSE_JSON, degenerate: null, attempts: 1 }; }
      return { response: PLAN_STUB, degenerate: null, attempts: 1 };
    };
    const markTier = async () => ({ applied: false, succeeded: true, reason: 'stub tier' });

    await draftTask(task, { localCall, withLockFn: async (d, fn) => fn(), draftAdhocViaLocalAgenticWriteFn: markTier });

    assert.equal(task.shape && task.shape.class, 'multi-file');
    assert.equal(decomposeCheckCalls, 1, 'a multi-file task still gets the preliminary size check');
    assert.equal(task.adhocResolution, 'decompose');
  });
});

test('adhoc: the preliminary check is a no-op when no decompose-pass runner is registered (plugin not loaded) -- falls through to the normal tier, does not block', async () => {
  setDecomposePassRunner(null); // this file's test.before default -- restored below, not left null for later tests
  try {
    await withFixtureRepo(async (draftTask) => {
      const task = { id: 'adhoc-nodegrade', domain: 'adhoc', source: 'manual', title: 'big thing', promptContext: { rawText: 'build the plugin catalog, endpoints and UI' } };
      let tierRan = false;
      const markTier = async () => { tierRan = true; return { applied: false, succeeded: true, reason: 'stub tier' }; };

      await draftTask(task, {
        localCall: async () => ({ response: PLAN_STUB, degenerate: null, attempts: 1 }),
        withLockFn: async (d, fn) => fn(),
        draftAdhocViaLocalAgenticWriteFn: markTier,
      });

      assert.equal(tierRan, true, 'with no decompose-pass runner registered, the preliminary check is skipped and the normal tier runs');
      assert.notEqual(task.adhocResolution, 'decompose');
    });
  } finally {
    setDecomposePassRunner(FAKE_DECOMPOSE_PASS);
  }
});

// Root-caused live 2026-09-14 (pidfile-gate acceptance test task, 4 straight review
// rejections before a human manually re-specified the task): task.implementResponse used
// to be a content-free templated sentence with no trace of the actual subTaskProposals, so
// review-task.js's buildVerdictPrompt -- which never reads subTaskProposals directly --
// showed the reviewer nothing to check coverage against, even though task-sources.js's own
// ADHOC_DECOMPOSE_GUIDANCE explicitly instructs it to "judge ONLY the actual DECOMPOSITION
// in the IMPLEMENT draft below." A genuinely good split and a genuinely empty one looked
// identical from the review prompt's point of view. This locks down that implementResponse
// now actually carries every piece's title + rawText, so the guidance's coverage-check
// instructions have real content to judge.
test('adhoc: the preliminary check writes the real sub-task titles/rawText into implementResponse, not just a content-free sentence', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = { id: 'adhoc-predecomp-review-content', domain: 'adhoc', source: 'manual', title: 'big thing', promptContext: { rawText: 'build the plugin catalog, endpoints and UI' } };
    await draftTask(task, {
      localCall: splittingLocalCall(),
      withLockFn: async (d, fn) => fn(),
      draftAdhocViaLocalAgenticWriteFn: async () => ({ applied: false, succeeded: true, reason: 'should not be reached' }),
    });

    assert.equal(task.adhocResolution, 'decompose');
    for (const st of task.subTaskProposals) {
      assert.ok(task.implementResponse.includes(st.title), `implementResponse must include sub-task title "${st.title}"`);
      assert.ok(task.implementResponse.includes(st.rawText), `implementResponse must include sub-task rawText for "${st.title}"`);
    }
  });
});

test('adhoc: a leaf (promptContext.decomposedFrom) is not split and records exactly one leaf-lock skip event carrying its task id', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = { id: 'adhoc-leaf-skip-event', domain: 'adhoc', source: 'manual', title: 'one piece', promptContext: { rawText: 'build the plugin catalog, endpoints and UI', decomposedFrom: 'adhoc-parent-x' } };
    let decomposeCheckCalls = 0;
    const localCall = async ({ prompt }) => {
      if (/ONLY a JSON object/.test(prompt || '')) { decomposeCheckCalls += 1; return { response: DECOMPOSE_JSON, degenerate: null, attempts: 1 }; }
      return { response: PLAN_STUB, degenerate: null, attempts: 1 };
    };
    await draftTask(task, {
      localCall,
      withLockFn: async (d, fn) => fn(),
      draftAdhocViaLocalAgenticWriteFn: async () => ({ applied: false, succeeded: true, reason: 'stub tier' }),
    });
    assert.equal(decomposeCheckCalls, 0, 'the decompose pass is never called for a leaf');
    assert.notEqual(task.adhocResolution, 'decompose');
    const skips = (task.history || []).filter((e) => /leaf-lock/.test(e.detail || '') && (e.detail || '').includes('adhoc-leaf-skip-event'));
    assert.equal(skips.length, 1, 'exactly one leaf-lock skip event carrying the task id');
  });
});

test('adhoc: a leaf on a turn-budget-exhausted run still completes its drafting path (not dropped)', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = { id: 'adhoc-leaf-budget', domain: 'adhoc', source: 'manual', title: 'one piece', turnBudgetExhaustedBefore: true, promptContext: { rawText: 'build the plugin catalog, endpoints and UI', decomposedFrom: 'adhoc-parent-y' } };
    let decomposeCheckCalls = 0;
    let tierRan = false;
    const localCall = async ({ prompt }) => {
      if (/ONLY a JSON object/.test(prompt || '')) { decomposeCheckCalls += 1; return { response: DECOMPOSE_JSON, degenerate: null, attempts: 1 }; }
      return { response: PLAN_STUB, degenerate: null, attempts: 1 };
    };
    await draftTask(task, {
      localCall,
      withLockFn: async (d, fn) => fn(),
      draftAdhocViaLocalAgenticWriteFn: async () => { tierRan = true; return { applied: false, succeeded: true, reason: 'stub tier' }; },
    });
    assert.equal(decomposeCheckCalls, 0, 'a leaf is never preliminarily split, even on a budget-exhausted run');
    assert.equal(tierRan, true, 'the leaf proceeds to the normal write tier and is not dropped');
    assert.notEqual(task.adhocResolution, 'decompose');
  });
});

test('adhoc: the preliminary check is skipped on a retry (localRejectCount set)', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = { id: 'adhoc-predecomp-retry', domain: 'adhoc', source: 'manual', title: 'big thing', localRejectCount: 1, promptContext: { rawText: 'build the plugin catalog, endpoints and UI' } };
    let decomposeAsked = false;

    await draftTask(task, {
      localCall: async ({ prompt }) => {
        if (/ONLY a JSON object/.test(prompt || '')) decomposeAsked = true;
        return { response: PLAN_STUB, degenerate: null, attempts: 1 };
      },
      withLockFn: async (d, fn) => fn(),
      ...declineLocalTiers(),
    });

    assert.equal(decomposeAsked, false, 'a retry goes straight back down the tier ladder');
    assert.notEqual(task.adhocResolution, 'decompose');
  });
});

// 2026-08-24 (adhoc-agentic-draft.js's RESOLUTION: needs-human-decision, Grimmethy: "We
// already have a 'needs clarification' tab... we need a 'discuss' button here"): a real
// open product/design question skips review-task.js/apply-task.js entirely -- there's
// nothing for an automatic reviewer to verify -- and goes straight to queue/needs-
// clarification/ (local-worker.sh's own move-destination branch) via a distinct
// needsClarification flag on both the task object and draftTask()'s own return value.
test('an adhoc task whose agentic draft needs a human decision skips needs-review and sets task.needsClarification', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = { id: 'adhoc-test-needs-decision', domain: 'adhoc', source: 'manual', title: 'test', promptContext: { rawText: 'build something with real open questions' } };

    const draftAdhocViaLocalAgenticWriteFn = async (t) => {
      t.adhocResolution = 'needs-human-decision';
      t.implementResponse = 'Which charting library should this use?';
      return { succeeded: true, blocked: false, needsClarification: true };
    };

    const { withLockFn } = spyLock();
    const result = await draftTask(task, {
      localCall: fakeLocalCall('no real match -- nothing plausible'),
      withLockFn,
      draftAdhocViaLocalAgenticWriteFn,
    });

    assert.equal(result.succeeded, true);
    assert.equal(result.blocked, false);
    assert.equal(result.needsClarification, true);
    assert.equal(task.status, undefined, 'must NOT be routed into the normal needs-review flow');
    assert.deepEqual(task.needsClarification, { reason: 'design-decision', openQuestions: 'Which charting library should this use?' });
    // The question also lands on the history event: every answer/requeue path clears task.needsClarification, history survives.
    const ncEvent = task.history.filter((h) => h.stage === 'needs-clarification').pop();
    assert.equal(ncEvent.detail, 'Which charting library should this use?');
  });
});

function seedWidget(dir) {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'widget.js'), 'function updateWidgetCache() { return WIDGET_CACHE; }\n');
  process.env.AGENT_MANAGER_GREP_DIRS = 'src';
}

test('adhoc: the orient pass runs, stamps orientNotes + oriented + orient-done history, and feeds the write-agentic pass', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    seedWidget(dir);
    const { withLockFn } = spyLock();
    const task = { id: 'adhoc-orient', domain: 'adhoc', source: 'manual', title: 'test', promptContext: { rawText: 'change updateWidgetCache in src/widget.js' } };
    let seenAtWriteTier;
    await draftTask(task, {
      localCall: fakeLocalCall(PLAN_STUB),
      withLockFn,
      runOrientPassFn: async () => ({ notes: 'CURRENT STATE: widget.js has a cache\nEDIT LOCATION: src/widget.js:40', turnsUsed: 4, skipped: false }),
      draftAdhocViaLocalAgenticWriteFn: async (t) => { seenAtWriteTier = t._priorInvestigation; t.adhocResolution = 'implemented'; t.implementResponse = 'RESOLUTION: implemented\ndone'; return { succeeded: true, blocked: false }; },
    });
    assert.equal(task.oriented, true);
    assert.match(task.orientNotes, /CURRENT STATE: widget\.js has a cache/);
    assert.ok((task.history || []).some((h) => h.stage === 'orient-done'));
    assert.match(seenAtWriteTier, /Pre-plan orientation report/);
    assert.match(seenAtWriteTier, /EDIT LOCATION: src\/widget\.js:40/);
  });
});

test('adhoc: orient notes that still hold are reused: the orient pass is not run, the history says so, and the notes still feed the write pass', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    seedWidget(dir);
    const { withLockFn } = spyLock();
    const task = { id: 'adhoc-orient-reuse', domain: 'adhoc', source: 'manual', title: 'test', promptContext: { rawText: 'change updateWidgetCache in src/widget.js' },
      orientNotes: 'CURRENT STATE: widget.js has a cache\nEDIT LOCATION: src/widget.js:40', orientBaseSha: 'a'.repeat(40), orientTextHash: 'h' };
    let ran = 0; let asked = null; let seenAtWriteTier;
    await draftTask(task, {
      localCall: fakeLocalCall(PLAN_STUB),
      withLockFn,
      orientReuseFn: (t, opts) => { asked = { id: t.id, repoRoot: opts.repoRoot }; return { reuse: true, why: 'reused notes from aaaaaaa', baseSha: 'b'.repeat(40), textHash: 'h' }; },
      runOrientPassFn: async () => { ran += 1; return { notes: 'NEW NOTES', turnsUsed: 4, skipped: false }; },
      draftAdhocViaLocalAgenticWriteFn: async (t) => { seenAtWriteTier = t._priorInvestigation; t.adhocResolution = 'implemented'; t.implementResponse = 'RESOLUTION: implemented\ndone'; return { succeeded: true }; },
    });
    assert.equal(ran, 0, 'the orient pass must not run');
    assert.equal(asked.id, 'adhoc-orient-reuse');
    assert.ok(asked.repoRoot);
    assert.match(task.orientNotes, /CURRENT STATE: widget\.js has a cache/);
    assert.equal(task.orientBaseSha, 'a'.repeat(40), 'reused notes keep the commit they were written against');
    assert.ok((task.history || []).some((h) => h.stage === 'orient-done' && h.detail === 'reused notes from aaaaaaa'));
    assert.match(seenAtWriteTier, /EDIT LOCATION: src\/widget\.js:40/);
  });
});

test('adhoc: when reuse is refused the orient pass runs and the new notes are stamped with the commit and text hash they were written against', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    seedWidget(dir);
    const { withLockFn } = spyLock();
    const task = { id: 'adhoc-orient-again', domain: 'adhoc', source: 'manual', title: 'test', promptContext: { rawText: 'change updateWidgetCache in src/widget.js' },
      orientNotes: 'OLD NOTES about src/widget.js', orientBaseSha: 'a'.repeat(40), orientTextHash: 'old' };
    let ran = 0;
    await draftTask(task, {
      localCall: fakeLocalCall(PLAN_STUB),
      withLockFn,
      orientReuseFn: () => ({ reuse: false, why: '1 cited file(s) changed on the base (src/widget.js)', baseSha: 'c'.repeat(40), textHash: 'new' }),
      runOrientPassFn: async () => { ran += 1; return { notes: 'NEW NOTES: src/widget.js:41', turnsUsed: 3, skipped: false }; },
      draftAdhocViaLocalAgenticWriteFn: async (t) => { t.adhocResolution = 'implemented'; t.implementResponse = 'RESOLUTION: implemented\ndone'; return { succeeded: true }; },
    });
    assert.equal(ran, 1);
    assert.match(task.orientNotes, /^NEW NOTES/);
    assert.deepEqual([task.orientBaseSha, task.orientTextHash], ['c'.repeat(40), 'new']);
    assert.ok((task.history || []).some((h) => h.stage === 'orient-done' && h.detail === '3 turn(s)'));
  });
});

test('adhoc: a skipped orient pass records orient-done "skipped" and does NOT set oriented/orientNotes', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    seedWidget(dir);
    const { withLockFn } = spyLock();
    const task = { id: 'adhoc-orient-skip', domain: 'adhoc', source: 'manual', title: 'test', promptContext: { rawText: 'tweak updateWidgetCache in src/widget.js' } };
    await draftTask(task, {
      localCall: fakeLocalCall(PLAN_STUB), withLockFn,
      runOrientPassFn: async () => ({ notes: 'grep text', turnsUsed: 0, skipped: true }),
      ...declineLocalTiers(),
    });
    assert.notEqual(task.oriented, true);
    assert.equal(task.orientNotes, undefined);
    assert.ok((task.history || []).some((h) => h.stage === 'orient-done' && /skipped/.test(h.detail || '')));
  });
});

test('adhoc: AGENT_MANAGER_ADHOC_ORIENT=false disables the orient pass entirely', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    seedWidget(dir);
    process.env.AGENT_MANAGER_ADHOC_ORIENT = 'false';
    try {
      const { withLockFn } = spyLock();
      const task = { id: 'adhoc-orient-off', domain: 'adhoc', source: 'manual', title: 'test', promptContext: { rawText: 'edit updateWidgetCache in src/widget.js' } };
      let ran = false;
      await draftTask(task, {
        localCall: fakeLocalCall(PLAN_STUB), withLockFn,
        runOrientPassFn: async () => { ran = true; return { notes: '', turnsUsed: 0, skipped: true }; },
        ...declineLocalTiers(),
      });
      assert.equal(ran, false);
      assert.ok(!(task.history || []).some((h) => h.stage === 'orient-done'));
    } finally { delete process.env.AGENT_MANAGER_ADHOC_ORIENT; }
  });
});

test('adhoc: plan-critique (flag on) runs once, a "gaps" verdict triggers exactly one bounded re-plan', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    seedWidget(dir);
    process.env.AGENT_MANAGER_ADHOC_PLAN_CRITIQUE = 'true';
    try {
      let planCalls = 0; let critiqueCalls = 0;
      const task = { id: 'adhoc-critique', domain: 'adhoc', source: 'manual', title: 'test', promptContext: { rawText: 'change updateWidgetCache in src/widget.js' } };
      await draftTask(task, {
        localCall: async ({ prompt }) => { if (/numbered, actionable PLAN/.test(prompt)) planCalls += 1; return { response: PLAN_STUB, degenerate: null, attempts: 1 }; },
        ...spyLock(),
        runOrientPassFn: async () => ({ notes: '', turnsUsed: 0, skipped: true }),
        runPlanCritiqueFn: async () => { critiqueCalls += 1; return { verdict: 'gaps', gaps: ['MISSING_REQUIREMENT no widget', 'SCOPE_TOO_BIG spans many files'], viaModel: true }; },
        ...declineLocalTiers(),
      });
      assert.equal(critiqueCalls, 1, 'critique runs once');
      assert.equal(planCalls, 2, 'one initial plan + one re-plan');
      assert.ok((task.history || []).some((h) => h.stage === 'plan-critique-done'));
      assert.equal(task._planCritiqueFeedback, undefined, 'transient feedback cleared');
    } finally { delete process.env.AGENT_MANAGER_ADHOC_PLAN_CRITIQUE; }
  });
});

test('adhoc: plan-critique is OFF by default (no flag) -- runPlanCritiqueFn never called', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    seedWidget(dir);
    let called = false;
    const task = { id: 'adhoc-nocritique', domain: 'adhoc', source: 'manual', title: 'test', promptContext: { rawText: 'change updateWidgetCache in src/widget.js' } };
    await draftTask(task, {
      localCall: fakeLocalCall(PLAN_STUB), ...spyLock(),
      runOrientPassFn: async () => ({ notes: '', turnsUsed: 0, skipped: true }),
      runPlanCritiqueFn: async () => { called = true; return { verdict: 'ok', gaps: [] }; },
      ...declineLocalTiers(),
    });
    assert.equal(called, false);
  });
});

test('adhoc: the write-agentic pass gets no _priorInvestigation when there is no orient/plan grounding to seed it', async () => {
  await withFixtureRepo(async (draftTask) => {
    const { withLockFn } = spyLock();
    const task = { id: 'adhoc-fwd-none', domain: 'adhoc', source: 'manual', title: 'test', promptContext: { rawText: 'do the thing' } };
    let seenAtWriteTier = 'SENTINEL';

    await draftTask(task, {
      localCall: fakeLocalCall('no confident match'),
      withLockFn,
      draftAdhocViaLocalAgenticWriteFn: async (t) => {
        seenAtWriteTier = t._priorInvestigation;
        t.adhocResolution = 'no-changes-needed';
        t.implementResponse = 'nothing';
        return { succeeded: true, blocked: false };
      },
    });

    assert.equal(seenAtWriteTier, undefined);
  });
});

test('adhoc: every lock-cycle (plan, decompose-check) is fully closed in turn, and the write-agentic tier runs with none held', async () => {
  await withFixtureRepo(async (draftTask) => {
    const { calls, withLockFn } = spyLock();
    const task = { id: 'adhoc-test-2', domain: 'adhoc', source: 'manual', title: 'test', promptContext: { rawText: 'do the thing' } };
    let callsAtWriteTier = null;

    const draftAdhocViaLocalAgenticWriteFn = async (t) => {
      callsAtWriteTier = calls.slice();
      t.adhocResolution = 'no-changes-needed';
      t.implementResponse = 'RESOLUTION: no-changes-needed\n\nnothing to do';
      return { succeeded: true, blocked: false };
    };

    const result = await draftTask(task, {
      localCall: fakeLocalCall('confident match: none -- no real match'),
      withLockFn,
      draftAdhocViaLocalAgenticWriteFn,
    });

    assert.equal(result.succeeded, true);
    assert.equal(calls.length % 2, 0, 'all lock cycles closed by the end');
    assert.ok(calls.length >= 2, 'plan locked');
    // The write tier holds NO lock of its own (2026-12-08, the 600 s local-turn wait: its
    // model calls each take a per-call ticket inside runPlanWithTools) and the plan /
    // decompose-check locks are already released, so no `start` is unmatched at that point.
    const starts = callsAtWriteTier.filter((c) => c === 'start').length;
    const ends = callsAtWriteTier.filter((c) => c === 'end').length;
    assert.equal(starts - ends, 0, 'nothing locked while the write tier runs');
    assert.deepEqual(calls, callsAtWriteTier, 'the write tier takes no whole-pass lock cycle');
  });
});

// draft-done (2026-08-31, brain dump #6): the draft phase now bookends itself with an
// explicit 'draft-done' history checkpoint before the terminal 'needs-review', so the
// dashboard's Pipeline History shows drafting finishing -- not just the next state opening.
test('a successful draft appends draft-done immediately before needs-review, after implement-done', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = { id: 'adhoc-dd-1', domain: 'adhoc', source: 'manual', title: 'test', promptContext: { rawText: 'do the thing' } };
    const draftAdhocViaLocalAgenticWriteFn = async (t) => {
      t.implementResponse = 'x';
      t.adhocResolution = 'implemented';
      t.draftModel = 'test-local-model';
      return { succeeded: true, blocked: false };
    };
    await draftTask(task, {
      localCall: fakeLocalCall('confident match: none'),
      withLockFn: async (d, fn) => fn(),
      draftAdhocViaLocalAgenticWriteFn,
    });
    const stages = (task.history || []).map((e) => e.stage);
    const dd = stages.indexOf('draft-done');
    const nr = stages.indexOf('needs-review');
    assert.ok(dd !== -1, 'a draft-done event was appended');
    assert.equal(nr, dd + 1, 'draft-done sits immediately before needs-review');
    assert.ok(stages.indexOf('implement-done') !== -1 && stages.indexOf('implement-done') < dd, 'implement-done still precedes draft-done');
    const ev = task.history[dd];
    assert.ok(!Number.isNaN(Date.parse(ev.at)), 'draft-done.at is an ISO timestamp');
    assert.match(ev.detail, /resolution=implemented/);
    assert.match(ev.detail, /test-local-model/);
  });
});

test('a persist hook registered around a draft is flushed on every checkpoint, seeing history grow (not just once at the end)', async () => {
  const { setHistoryPersistHook } = require('./task-history.js');
  await withFixtureRepo(async (draftTask) => {
    const snapshots = [];
    // main() registers exactly this shape of hook (there it rewrites the task JSON).
    setHistoryPersistHook((t) => snapshots.push((t.history || []).map((e) => e.stage)));
    try {
      const task = { id: 'adhoc-flush-1', domain: 'adhoc', source: 'manual', title: 'test', promptContext: { rawText: 'do the thing' } };
      await draftTask(task, {
        localCall: fakeLocalCall('confident match: none'),
        withLockFn: async (d, fn) => fn(),
        draftAdhocViaLocalAgenticWriteFn: async (t) => {
          t.implementResponse = 'x'; t.adhocResolution = 'implemented'; t.draftModel = 'test-local-model';
          return { succeeded: true, blocked: false };
        },
      });
      assert.ok(snapshots.length >= 3, `hook fired for each checkpoint mid-draft, not once at the end (got ${snapshots.length})`);
      assert.deepEqual(snapshots[0], ['draft-started'], 'first flush happens as soon as the draft starts, before any model work');
      for (let i = 1; i < snapshots.length; i += 1) {
        assert.ok(snapshots[i].length >= snapshots[i - 1].length, 'each flush sees history at least as long as the previous');
      }
      const last = snapshots[snapshots.length - 1];
      assert.ok(last.includes('draft-done') && last.includes('needs-review'), 'the final flush carries the terminal checkpoints');
    } finally {
      setHistoryPersistHook(null);
    }
  });
});

test('draftDoneDetail summarises whatever the branch stamped, and is undefined when there is nothing', () => {
  const { draftDoneDetail } = require('./local-draft.js');
  assert.equal(draftDoneDetail({}), undefined);
  assert.equal(draftDoneDetail({ adhocResolution: 'no-changes-needed' }), 'resolution=no-changes-needed');
  assert.equal(
    draftDoneDetail({ adhocResolution: 'implemented', localRejectCount: 2, draftModelDisplay: 'claude:sonnet' }),
    'resolution=implemented, retry 2, claude:sonnet',
  );
  assert.equal(draftDoneDetail({ draftModel: 'qwen' }), 'qwen');
});

// 2026-09-08, Grimmethy: "fix worker-1" -- localOllamaLockKey resolves to the real Ollama
// endpoint this process's own calls actually target (same OLLAMA_URL default local-client.js
// itself uses), which is what maybeLocked/maybeLockedOn now pass as gpu-arbiter.js's
// lockKey so two DIFFERENT models sharing the same physical GPU serialize against each
// other again (see gpu-arbiter.js's own header for the full incident).
test('localOllamaLockKey resolves to the default localhost endpoint when OLLAMA_URL is unset', () => {
  const prev = process.env.OLLAMA_URL;
  delete process.env.OLLAMA_URL;
  try {
    const { localOllamaLockKey } = require('./local-draft.js');
    assert.equal(localOllamaLockKey(), 'ollama-localhost-11434');
  } finally {
    if (prev !== undefined) process.env.OLLAMA_URL = prev; else delete process.env.OLLAMA_URL;
  }
});

test('localOllamaLockKey resolves a real OLLAMA_URL override to its own host:port', () => {
  const prev = process.env.OLLAMA_URL;
  process.env.OLLAMA_URL = 'http://10.0.0.5:11500';
  try {
    const { localOllamaLockKey } = require('./local-draft.js');
    assert.equal(localOllamaLockKey(), 'ollama-10.0.0.5-11500');
  } finally {
    if (prev !== undefined) process.env.OLLAMA_URL = prev; else delete process.env.OLLAMA_URL;
  }
});

test('localOllamaLockKey gives the P40 VM lane its own distinct key from the default local endpoint', () => {
  const prev = process.env.OLLAMA_URL;
  process.env.OLLAMA_URL = 'http://p40-vm.internal:11434';
  try {
    const { localOllamaLockKey } = require('./local-draft.js');
    assert.equal(localOllamaLockKey(), 'ollama-p40-vm.internal-11434');
    assert.notEqual(localOllamaLockKey(), 'ollama-localhost-11434');
  } finally {
    if (prev !== undefined) process.env.OLLAMA_URL = prev; else delete process.env.OLLAMA_URL;
  }
});

test('localOllamaLockKey never throws on a malformed OLLAMA_URL, falling back to a raw-string key', () => {
  const prev = process.env.OLLAMA_URL;
  process.env.OLLAMA_URL = 'not a url';
  try {
    const { localOllamaLockKey } = require('./local-draft.js');
    assert.equal(localOllamaLockKey(), 'ollama-not a url');
  } finally {
    if (prev !== undefined) process.env.OLLAMA_URL = prev; else delete process.env.OLLAMA_URL;
  }
});

// 2026-08-31: implNumCtx used to vary per-prompt (usually landing on an 8192 floor), so a
// draft's implement pass flipped num_ctx away from the plan pass's PINNED_NUM_CTX and
// Ollama fully reloaded the model (~55-100s) while holding the single-flight GPU lock ->
// `flock -w 600` lock-acquisition timeouts under lane contention. The floor is now
// PINNED_NUM_CTX so the normal case is one stable value shared with every other call.
test('computeImplementBudget floors implNumCtx at PINNED_NUM_CTX for a normal-sized prompt (no per-draft model reload)', () => {
  const { computeImplementBudget } = require('./local-draft.js');
  const { PINNED_NUM_CTX } = require('./gpu-capacity.js');
  const task = { source: 'manual', planResponse: 'x'.repeat(1500) };
  const b = computeImplementBudget(task, 'a normal implement prompt '.repeat(120)); // ~3KB
  assert.equal(b.implNumCtx, PINNED_NUM_CTX, 'a normal prompt gets exactly the pinned value, not the old 8192 floor');
});

test('computeImplementBudget exposes evalTokCap and latencyMsCap caps', () => {
  const { computeImplementBudget } = require('./local-draft.js');
  const task = { source: 'manual', planResponse: 'x'.repeat(1500) };
  const b = computeImplementBudget(task, 'a normal implement prompt '.repeat(120));
  assert.equal(b.evalTokCap, 1000, 'evalTokCap is 1000');
  assert.equal(b.latencyMsCap, 20000, 'latencyMsCap is 20000');
});

// 2026-09-20: one pinned context for every call. The old "extended" tier (a bigger num_ctx for whole-document sources, bought by evicting the
// small utility model) is gone with the small model; a num_ctx that differs between calls makes Ollama reload the 27B (~55-100s).
test('computeImplementBudget always returns the one pinned implNumCtx, even for a whole-document source with a huge prompt', () => {
  const { computeImplementBudget } = require('./local-draft.js');
  const { PINNED_NUM_CTX } = require('./gpu-capacity.js');
  const big = computeImplementBudget({ source: 'product_spec', planResponse: 'y'.repeat(9000) }, 'z'.repeat(80000));
  const small = computeImplementBudget({ source: 'manual', planResponse: 'x'.repeat(1500) }, 'a normal implement prompt '.repeat(120));
  assert.equal(big.implNumCtx, PINNED_NUM_CTX);
  assert.equal(small.implNumCtx, PINNED_NUM_CTX);
});

test('computeImplementBudget gives pipeline_forensics a large implement budget despite a tiny plan', () => {
  const { computeImplementBudget } = require('./local-draft.js');
  const tinyPlan = { source: 'pipeline_forensics', planResponse: 'QUERY: a\nQUERY: b', promptContext: { evidenceText: 'x'.repeat(24000) } };
  const b = computeImplementBudget(tinyPlan, 'z'.repeat(20000));
  assert.ok(b.implNumPredict >= 6000, `floor should clear the report length, got ${b.implNumPredict}`);
  assert.ok(b.implNumPredict <= 16000, 'capped at the whole-document ceiling');
  assert.equal(b.allowEmptyImplement, false, 'an empty forensic report is a failure, not a valid answer');

  // think is disabled for the forensic report -- the prompt's METHOD section already
  // structures the reasoning into the output, and think:true otherwise spends the whole
  // num_predict budget on a redundant reasoning trace and emits nothing (live 2026-09-01).
  assert.equal(b.implNoThink, true);

  // contrast: a normal source with the same tiny plan stays at the 2800 floor, think on
  const normal = computeImplementBudget({ source: 'manual', planResponse: 'QUERY: a\nQUERY: b' }, 'z'.repeat(20000));
  assert.equal(normal.implNumPredict, 2800);
  assert.equal(normal.implNoThink, false);
});

// 2026-09-06: root-caused live -- 2 real pipeline_debrief tasks blocked "degenerate:
// truncated" (doneReason 'length'), one at plan, one at implement -- the exact same
// "whole-document report, think:true burns the budget on reasoning" shape
// pipeline_forensics was fixed for. pipeline_debrief belongs in the identical class.
test('computeImplementBudget gives pipeline_debrief the same large implement budget and disabled think as pipeline_forensics', () => {
  const { computeImplementBudget } = require('./local-draft.js');
  const tinyPlan = { source: 'pipeline_debrief', planResponse: 'QUERY: a\nQUERY: b', promptContext: { evidenceText: 'x'.repeat(24000) } };
  const b = computeImplementBudget(tinyPlan, 'z'.repeat(20000));
  assert.ok(b.implNumPredict >= 6000, `floor should clear the report length, got ${b.implNumPredict}`);
  assert.ok(b.implNumPredict <= 16000, 'capped at the whole-document ceiling');
  assert.equal(b.implNoThink, true, 'think must be disabled the same way it is for pipeline_forensics');
});

// 2026-09-19, ghost-in-the-machine retroactive audit of the blocked/ bucket: change-review-
// 7eecbfa (15057-char diff) and change-review-b8a6f21 (12202-char diff) both got a 0-char
// PLAN and a "truncated mid-sentence" implement pass on every attempt, exhausting all
// retries -- the flat 2800 "large prompt context" floor the test right below this one covers
// (proven fine for a 9000-char diff) was NOT enough once the diff itself passed ~10KB.
test('computeImplementBudget gives change_review a wide implement budget for a genuinely large diff, unchanged for a moderate one', () => {
  const { computeImplementBudget } = require('./local-draft.js');
  const bigDiffTinyPlan = { source: 'change_review', planResponse: '', promptContext: { unitDiff: 'x'.repeat(15057) } };
  const b = computeImplementBudget(bigDiffTinyPlan, 'z'.repeat(20000));
  assert.ok(b.implNumPredict >= 6000, `floor should clear the empty-plan starvation, got ${b.implNumPredict}`);
  assert.ok(b.implNumPredict <= 16000, 'capped at the change_review ceiling');

  // A moderate diff (already covered by the generic planChars*2 / 2800 floor) is untouched.
  const moderateDiff = { source: 'change_review', planResponse: 'x'.repeat(2000), promptContext: { unitDiff: 'x'.repeat(9000) } };
  const m = computeImplementBudget(moderateDiff, 'z'.repeat(9000));
  assert.equal(m.implNumPredict, 4000, 'stays on the ordinary planChars*2 floor below the 10000-char diff threshold');
});

test('computePlanNumPredict gives a large evidence-bundle task (e.g. pipeline_debrief) the higher plan budget', () => {
  const { computePlanNumPredict } = require('./local-draft.js');
  const bigEvidence = { source: 'pipeline_debrief', promptContext: { evidenceText: 'x'.repeat(28000) } };
  assert.equal(computePlanNumPredict(bigEvidence), 2800);

  // Below the threshold -- confirmed live: a 22KB debrief window's plan call succeeded
  // fine at the standard budget, only the one AT the 28000-char cap failed.
  const smallEvidence = { source: 'pipeline_debrief', promptContext: { evidenceText: 'x'.repeat(5000) } };
  assert.equal(computePlanNumPredict(smallEvidence), 1400);

  // Keyed on evidence SIZE, not source identity -- a future evidence-bundling source gets
  // this for free.
  const otherSourceBigEvidence = { source: 'some_future_source', promptContext: { evidenceText: 'y'.repeat(15000) } };
  assert.equal(computePlanNumPredict(otherSourceBigEvidence), 2800);

  // No promptContext at all must never throw.
  assert.equal(computePlanNumPredict({ source: 'manual' }), 1400);
});

// 2026-09-11, root-caused live from the biggest blocked-task cluster (21 of ~99 blocked
// tasks): change_review/observability_fix/performance_fix/arch_discovery hit the exact
// same "truncated, 0 visible chars, doneReason length" failure as the evidenceText case
// above, but via other large promptContext fields (change_review's own diff/file-content
// blob), so the evidenceText-only check above never gave them the higher budget. Sized
// off promptContext.length in aggregate rather than a specific field name.
test('computePlanNumPredict gives ANY large promptContext the higher plan budget, not just evidenceText', () => {
  const { computePlanNumPredict } = require('./local-draft.js');
  const bigDiff = { source: 'change_review', promptContext: { unitDiff: 'x'.repeat(9000), files: ['a.js'] } };
  assert.equal(computePlanNumPredict(bigDiff), 2800);

  const smallDiff = { source: 'change_review', promptContext: { unitDiff: 'x'.repeat(500), files: ['a.js'] } };
  assert.equal(computePlanNumPredict(smallDiff), 1400);

  // Real observed sizes from the live blocked cluster (observability_fix, performance_fix,
  // arch_discovery) all clear the threshold too, regardless of field name.
  const observabilityFix = { source: 'observability_fix', promptContext: { candidateText: 'y'.repeat(7200) } };
  assert.equal(computePlanNumPredict(observabilityFix), 2800);
});

// 2026-09-19, ghost-in-the-machine retroactive audit: the flat 2800 the test above confirms
// is fine for a 9000-char diff was NOT enough for change-review-7eecbfa's 15057-char diff or
// change-review-b8a6f21's 12202-char diff -- both got a genuine 0-char PLAN on every attempt
// (think:true's reasoning trace alone exhausted the budget), which then starved the implement
// pass's own floor too (see computeImplementBudget's matching test). Scales past the flat
// 2800 only once a diff clears 10000 chars, so the proven-good moderate-diff case above is
// untouched.
test('computePlanNumPredict scales past the flat 2800 floor for a genuinely large change_review diff', () => {
  const { computePlanNumPredict } = require('./local-draft.js');
  const realWorldDiff1 = { source: 'change_review', promptContext: { unitDiff: 'x'.repeat(15057) } };
  assert.equal(computePlanNumPredict(realWorldDiff1), 6000);

  const realWorldDiff2 = { source: 'change_review', promptContext: { unitDiff: 'x'.repeat(12202) } };
  assert.equal(computePlanNumPredict(realWorldDiff2), 6000);

  // Right at the threshold -- still the old flat value.
  const atThreshold = { source: 'change_review', promptContext: { unitDiff: 'x'.repeat(10000) } };
  assert.equal(computePlanNumPredict(atThreshold), 2800);

  // Capped at the same 8000 ceiling every other source shares, for a pathologically large diff.
  const huge = { source: 'change_review', promptContext: { unitDiff: 'x'.repeat(30000) } };
  assert.equal(computePlanNumPredict(huge), 8000);
});

test('computeImplementBudget never returns implNumCtx below PINNED_NUM_CTX, even for a tiny fixed-literals task', () => {
  const { computeImplementBudget } = require('./local-draft.js');
  const { PINNED_NUM_CTX } = require('./gpu-capacity.js');
  const task = { source: 'manual', planResponse: 'p', promptContext: { fixedLiterals: [{ content: 'tiny block' }] } };
  const b = computeImplementBudget(task, 'short');
  assert.equal(b.hasFixedLiterals, true);
  assert.ok(b.implNumCtx >= PINNED_NUM_CTX);
});

// 2026-09-01: adhoc has no Claude tier. When the local write-agentic pass declines/can't
// do it, the task BLOCKS for a human -- it never reaches out to claude-client, and
// Claude's paused state is irrelevant.
test('an adhoc task blocks for a human (no Claude) when the local write-agentic pass declines', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = { id: 'adhoc-test-all-decline', domain: 'adhoc', source: 'manual', title: 'test', promptContext: { rawText: 'do the thing' } };

    const result = await draftTask(task, {
      localCall: fakeLocalCall('confident match: none -- no real match'),
      withLockFn: async (dir2, fn) => fn(),
      ...declineLocalTiers(),
    });

    assert.equal(result.succeeded, true);
    assert.equal(result.blocked, true);
    assert.match(result.blockedReason, /local adhoc draft declined/);
    assert.equal(task.status, undefined, 'not routed into needs-review');
  });
});

// 2026-08-31 ("the task log gets cut short"): the adhoc draft pass used to emit no
// history between 'plan-done' and its terminal event, so a draft killed mid-way (or
// looping in the multi-minute agentic pass) showed only '...-> plan-done'. The pass now
// emits an 'implement-started' breadcrumb as it's entered.
test('the adhoc write-agentic pass emits an implement-started checkpoint before it runs', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = { id: 'adhoc-tier-crumbs', domain: 'adhoc', source: 'manual', title: 'test', promptContext: { rawText: 'do the thing' } };

    await draftTask(task, {
      localCall: fakeLocalCall('confident match: none -- no real match'),
      withLockFn: async (d, fn) => fn(),
      ...declineLocalTiers(), // write-agentic pass blocks for a human
    });

    const started = (task.history || []).filter((e) => e.stage === 'implement-started').map((e) => e.detail);
    assert.equal(started.length, 1, 'one implement-started checkpoint for the single write-agentic pass');
    assert.match(started[0], /adhoc: local-agentic-write/);

    const stages = (task.history || []).map((e) => e.stage);
    // the breadcrumb lands BEFORE the terminal 'blocked' -- so a draft killed inside the
    // agentic pass still shows it got that far.
    assert.ok(stages.lastIndexOf('implement-started') < stages.indexOf('blocked'));
  });
});

// 2026-09-01: research_task has no local implementation (WebSearch/WebFetch are Claude-
// only). With no AGENT_MANAGER_CLAUDE_SOURCES it blocks CLEANLY, before the plan pass,
// with a legible reason -- it does NOT wedge or call Claude.
test('a research task blocks cleanly with a "needs Claude" reason when not opted into AGENT_MANAGER_CLAUDE_SOURCES', async () => {
  await withFixtureRepo(async (draftTask) => {
    delete process.env.AGENT_MANAGER_CLAUDE_SOURCES;
    const task = {
      id: 'research-test-noclaude', domain: 'research', source: 'research_task', title: 'test',
      promptContext: { rawText: 'investigate something', tags: [] },
    };

    let planCalled = false;
    const localCall = async () => { planCalled = true; return { response: 'plan', degenerate: null, attempts: 1 }; };
    const draftResearchImplementFn = async () => { throw new Error('must not call Claude'); };

    const result = await draftTask(task, { localCall, withLockFn: async (dir2, fn) => fn(), draftResearchImplementFn });

    assert.equal(result.succeeded, true);
    assert.equal(result.blocked, true);
    assert.match(result.blockedReason, /Claude Code CLI \(WebSearch\/WebFetch\)/);
    assert.equal(planCalled, false, 'blocked before the plan pass even ran');
  });
});

// research still works when explicitly opted in + a token is set + not paused.
test('a research task runs its Claude implement pass when research_task IS in AGENT_MANAGER_CLAUDE_SOURCES (token set, not paused)', async () => {
  await withFixtureRepo(async (draftTask) => {
    process.env.AGENT_MANAGER_CLAUDE_SOURCES = 'research_task';
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'test-token';
    const task = {
      id: 'research-test-optedin', domain: 'research', source: 'research_task', title: 'test',
      promptContext: { rawText: 'investigate something', tags: [] },
    };
    let claudeCalled = false;
    const draftResearchImplementFn = async (t) => {
      claudeCalled = true;
      t.implementResponse = 'research write-up';
      return { succeeded: true, blocked: false };
    };
    try {
      await draftTask(task, {
        localCall: async () => ({ response: 'plan', degenerate: null, attempts: 1 }),
        withLockFn: async (dir2, fn) => fn(), draftResearchImplementFn,
      });
      assert.equal(claudeCalled, true);
    } finally {
      delete process.env.AGENT_MANAGER_CLAUDE_SOURCES;
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    }
  });
});

// 2026-09-16: truncation regression for the possible-duplicate gate. existingQueuedTaskTitles()
// cuts titles to 140 chars, so a "Research: ..." title can lose the literal words a free-text
// match needs. The research-domain branch must still match it via the structured domain/prefix.
test('isValidDuplicateMatch: truncated Research: title matches a research-domain candidate with no "web research" substring', () => {
  const title = 'Research: Open WebUI opt-in context compa';
  assert.ok(title.length <= 140);
  assert.equal(
    isValidDuplicateMatch('web research on Open WebUI context compression', [title], { title, domain: 'research' }),
    true,
  );
});

// 2026-09: routing regression tests for isResearchDomainTask (local-draft.js) -- the
// title-prefix guard that decides whether a task enters draftResearchBranch BEFORE the
// plan-stage localCall ever runs. Covers: a "Research: ..." title routes to
// draftResearchImplementFn exactly once with the plan-stage localCall NEVER called; a
// non-research title ("Fix: ...") does NOT route to it; and the match is trim +
// case-insensitive.
function makeResearchCounters() {
  const counters = { researchCalls: 0, localCallCount: 0 };
  counters.draftResearchImplementFn = async (t) => {
    counters.researchCalls++;
    t.implementResponse = 'research write-up';
    return { succeeded: true, blocked: false };
  };
  counters.localCall = async () => {
    counters.localCallCount++;
    return { response: PLAN_STUB, degenerate: null, attempts: 1 };
  };
  return counters;
}

test('routing: "Research: current state of X" routes to draftResearchImplementFn (1 call), adhoc plan-stage localCall NOT called', async () => {
  await withFixtureRepo(async (draftTask) => {
    process.env.AGENT_MANAGER_CLAUDE_SOURCES = 'research_task';
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'test-token';
    const c = makeResearchCounters();
    const task = {
      id: 'research-route-1', domain: 'research', source: 'research_task',
      title: 'Research: current state of X',
      promptContext: { rawText: 'x', tags: [] },
    };
    try {
      await draftTask(task, {
        localCall: c.localCall,
        withLockFn: async (dir2, fn) => fn(),
        draftResearchImplementFn: c.draftResearchImplementFn,
      });
      assert.equal(c.researchCalls, 1, 'draftResearchImplementFn should be called exactly once');
      assert.equal(c.localCallCount, 0, 'the plan-stage localCall must NOT be called for a research-routed task');
    } finally {
      delete process.env.AGENT_MANAGER_CLAUDE_SOURCES;
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    }
  });
});

test('routing: "Fix: truncated plan handling" does NOT route to draftResearchImplementFn', async () => {
  await withFixtureRepo(async (draftTask) => {
    const c = makeResearchCounters();
    const task = {
      id: 'research-route-2', domain: 'adhoc', source: 'manual',
      title: 'Fix: truncated plan handling',
      promptContext: { rawText: 'handle truncated plans in local-draft.js' },
    };
    await draftTask(task, {
      localCall: c.localCall,
      withLockFn: async (dir2, fn) => fn(),
      draftResearchImplementFn: c.draftResearchImplementFn,
      draftAdhocViaLocalAgenticWriteFn: async (t) => {
        t.adhocResolution = 'no-changes-needed';
        t.implementResponse = 'RESOLUTION: no-changes-needed\n\nnothing to do';
        return { succeeded: true, blocked: false };
      },
    });
    assert.equal(c.researchCalls, 0, 'a non-research title must not enter the research branch');
    assert.ok(c.localCallCount >= 1, `expected the plan path to call localCall at least once, got ${c.localCallCount}`);
  });
});

test('routing: "  research: something  " (padded, lowercase) still routes to draftResearchImplementFn', async () => {
  await withFixtureRepo(async (draftTask) => {
    process.env.AGENT_MANAGER_CLAUDE_SOURCES = 'research_task';
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'test-token';
    const c = makeResearchCounters();
    const task = {
      id: 'research-route-3', domain: 'research', source: 'research_task',
      title: '  research: something  ',
      promptContext: { rawText: 'something', tags: [] },
    };
    try {
      await draftTask(task, {
        localCall: c.localCall,
        withLockFn: async (dir2, fn) => fn(),
        draftResearchImplementFn: c.draftResearchImplementFn,
      });
      assert.equal(c.researchCalls, 1, 'trimmed + lowercased "research:" title should still match');
      assert.equal(c.localCallCount, 0, 'the plan-stage localCall must NOT be called');
    } finally {
      delete process.env.AGENT_MANAGER_CLAUDE_SOURCES;
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    }
  });
});

test('an adhoc task with a real implemented resolution reaches the local write-agentic pass and lands in needs-review', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = { id: 'adhoc-test-write-tier', domain: 'adhoc', source: 'manual', title: 'test', promptContext: { rawText: 'do the thing' } };

    let writeTierCalled = false;
    const draftAdhocViaLocalAgenticWriteFn = async (t) => {
      writeTierCalled = true;
      t.adhocResolution = 'implemented';
      t.rawDiff = 'diff --git a/x b/x';
      t.implementResponse = 'RESOLUTION: implemented\n\ndid the thing';
      return { succeeded: true, blocked: false };
    };

    const result = await draftTask(task, {
      localCall: fakeLocalCall('confident match: none -- no real match'),
      withLockFn: async (dir2, fn) => fn(),
      draftAdhocViaLocalAgenticWriteFn,
    });

    assert.equal(writeTierCalled, true);
    assert.equal(result.succeeded, true);
    assert.equal(result.blocked, false);
    assert.equal(task.status, 'needs-review');
  });
});

test('a non-adhoc/research task locks around EVERY real call (plan, implement, critique) since all of them share the same resolved local backend', async () => {
  await withFixtureRepo(async (draftTask) => {
    const { calls, withLockFn } = spyLock();
    const task = { id: 'default-test-1', domain: 'default', source: 'secondbrain', title: 'test', promptContext: { rawText: 'a note to classify', tags: [] } };

    let callCount = 0;
    const localCall = async () => {
      callCount++;
      if (callCount === 1) return { response: 'confident match: none', degenerate: null, attempts: 1 }; // plan
      if (callCount === 2) return { response: JSON.stringify({ category: 'idea', secondBrainPath: 'x.md', tags: [], actionable: false, rationale: 'r' }), degenerate: null, attempts: 1 }; // implement
      return { response: 'NO ISSUES FOUND', degenerate: null, attempts: 1 }; // critique
    };

    await draftTask(task, { localCall, withLockFn });

    // secondbrain is low-tier by default (no override needed) -- one lock-start/
    // lock-end pair per real call this task actually reaches (plan, implement, critique
    // -- no revision since critique found no issues).
    assert.equal(calls.filter((c) => c === 'start').length, 3);
    assert.equal(calls.filter((c) => c === 'end').length, 3);
  });
});

// 2026-09-08, brain-dump bd-1788725054994 ("cap the implement-pass token/latency budget
// per draft and route oversized drafts to strict-cite retry"): computeImplementBudget's
// evalTokCap (1000) sat inert since 2026-09-10 -- nothing ever read it. An implement call
// that reports eval_count over that cap must trigger exactly one retry with the
// strict-cite prompt variant (prompts.js's strictCiteConstraintBlock), and the retried
// response must be what the task actually keeps.
test('an oversized implement response (eval_count over the cap) gets exactly one strict-cite retry, and the retry result wins', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = { id: 'oversized-test-1', domain: 'default', source: 'secondbrain', title: 'test', promptContext: { rawText: 'a note to classify', tags: [] } };

    const prompts = [];
    let callCount = 0;
    const localCall = async (opts) => {
      callCount++;
      prompts.push(opts && opts.prompt);
      if (callCount === 1) return { response: 'confident match: none', degenerate: null, attempts: 1 }; // plan
      if (callCount === 2) return { response: 'x'.repeat(50), degenerate: null, attempts: 1, eval_count: 1500 }; // implement, oversized
      if (callCount === 3) return { response: JSON.stringify({ category: 'idea', secondBrainPath: 'x.md', tags: [], actionable: false, rationale: 'r' }), degenerate: null, attempts: 1, eval_count: 300 }; // implement retry, under cap
      return { response: 'NO ISSUES FOUND', degenerate: null, attempts: 1 }; // critique
    };

    await draftTask(task, { localCall });

    assert.equal(callCount, 4, 'exactly one extra call for the retry -- plan, implement, implement-retry, critique');
    assert.equal(task.oversizedImplementRetried, true);
    assert.match(task.implementResponse, /"secondBrainPath":"x\.md"/, 'the task keeps the RETRY response, not the original oversized one');
    assert.match(prompts[2], /STRICT-CITE CONSTRAINT/, 'the retry prompt (3rd real call) must carry the strict-cite constraint block');
    assert.doesNotMatch(prompts[1], /STRICT-CITE CONSTRAINT/, 'the original (2nd) call must NOT already have it');
  });
});

test('a normal-sized implement response (eval_count under the cap) never triggers a retry', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = { id: 'oversized-test-2', domain: 'default', source: 'secondbrain', title: 'test', promptContext: { rawText: 'a note to classify', tags: [] } };

    let callCount = 0;
    const localCall = async () => {
      callCount++;
      if (callCount === 1) return { response: 'confident match: none', degenerate: null, attempts: 1 };
      if (callCount === 2) return { response: JSON.stringify({ category: 'idea', secondBrainPath: 'x.md', tags: [], actionable: false, rationale: 'r' }), degenerate: null, attempts: 1, eval_count: 300 };
      return { response: 'NO ISSUES FOUND', degenerate: null, attempts: 1 };
    };

    await draftTask(task, { localCall });

    assert.equal(callCount, 3, 'no retry call made -- plan, implement, critique only');
    assert.ok(!task.oversizedImplementRetried);
  });
});

// 2026-09-06, Grimmethy: "We need to fix cost tracking before we can even begin to
// properly work on this problem" -- an efficiency analysis found recordModelCall was
// ONLY ever invoked from the implement stage: model-stats.db (every cost/degenerate-
// rate/token stat this pipeline computes) was blind to plan, critique, and revise calls
// entirely -- 98.6% of all real rows were stage="implement" regardless of what call
// actually produced them. Proves all three real calls this task shape reaches (plan,
// implement, critique -- no revision, since critique found no issues) now get recorded,
// each with its own correct stage and the task's real source (also previously dropped:
// callImplementModel's own recordModelCall call never passed `source` either).
test('recordModelCall is invoked for the plan and critique stages too, not just implement (the cost-tracking blind spot)', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = { id: 'default-test-2', domain: 'default', source: 'secondbrain', title: 'test', promptContext: { rawText: 'a note to classify', tags: [] } };

    let callCount = 0;
    const localCall = async () => {
      callCount++;
      if (callCount === 1) return { response: 'confident match: none', degenerate: null, attempts: 1 }; // plan
      if (callCount === 2) return { response: JSON.stringify({ category: 'idea', secondBrainPath: 'x.md', tags: [], actionable: false, rationale: 'r' }), degenerate: null, attempts: 1 }; // implement
      return { response: 'NO ISSUES FOUND', degenerate: null, attempts: 1 }; // critique
    };
    const recorded = [];
    const recordModelCall = (call) => { recorded.push(call); return 'fake-call-id'; };

    await draftTask(task, { localCall, withLockFn: async (d, fn) => fn(), recordModelCall });

    const stages = recorded.map((c) => c.stage);
    assert.deepEqual(stages, ['plan', 'implement', 'critique'], 'each real call recorded, in order, with its own real stage');
    for (const call of recorded) {
      assert.equal(call.source, 'secondbrain', `${call.stage} call must carry the task's real source, not null`);
      assert.equal(call.taskId, 'default-test-2');
      assert.ok(call.result, `${call.stage} call must carry its real result`);
    }
  });
});

// Regression, 2026-08-23: caught live -- arch_import drafts routinely fabricated
// plausible-looking file paths/APIs even when archImportImplementPrompt explicitly told
// the model to output the empty string on a genuine zero-hit search. Since queries with
// no "QUERY:" lines in the plan response never even call archImportFetch (harnessHits
// stays the default []), this test triggers the deterministic skip without needing to
// mock the real grep-based fetch at all.
test('arch_import skips the implement call entirely (deterministic empty, not left to the model) when the plan proposes zero search queries', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = {
      id: 'arch-import-test-1', domain: 'default', source: 'arch_import',
      title: 'test', promptContext: { sourceProject: 'other-repo', rating: 'Strong', itemTitle: 'x', itemRationale: 'y' },
    };

    let callCount = 0;
    const localCall = async () => {
      callCount += 1;
      if (callCount > 1) throw new Error('implement must never be called when harnessHits is empty -- the whole point of the deterministic skip');
      return { response: 'no useful search terms come to mind for this one', degenerate: null, attempts: 1 }; // plan -- deliberately zero QUERY: lines
    };

    const result = await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });

    assert.equal(result.succeeded, true);
    assert.equal(result.blocked, false);
    assert.equal(task.implementResponse, '');
    assert.equal(callCount, 1, 'only the plan call should have happened');
    assert.equal(task.status, 'needs-review');
  });
});

// ADR-0022 Stage A4: the between-plan-and-implement harness-search step is driven by the
// source's `harnessSearch` registry field, not a per-source `if` chain in draftTask. Guard
// both the dispatch (a 'projectSearch' source runs projectSearchFetch and stashes
// searchResults) and the negative case (a source with no field runs no search).
test('draftTask runs harness search iff the source declares harnessSearch, and picks the fetch by its value', async () => {
  await withFixtureRepo(async (draftTask) => {
    const { registerTaskSource, updateTaskSource } = require('./task-source-registry.js');
    const p = require('./prompts.js');
    // Prompt builders are irrelevant here (localCall is injected) -- reuse two the registry
    // exports so buildPlanPrompt/buildImplementPrompt don't throw before the harness step.
    registerTaskSource('sa4_probe_psearch', { priority: 80, next: () => null, emptyApproval: true, harnessSearch: 'projectSearch' });
    updateTaskSource('sa4_probe_psearch', { buildPlanPrompt: p.archImportPlanPrompt, buildImplementPrompt: p.archImportImplementPrompt });

    let fetchArgs = null;
    const projectSearchFetch = async (queries) => { fetchArgs = queries; return [{ name: 'real/result', url: 'u' }]; };
    const localCall = async () => ({ response: 'QUERY: some real query\nQUERY: another', degenerate: null, attempts: 1 });

    const task = { id: 'sa4-psearch', domain: 'default', source: 'sa4_probe_psearch', title: 't', promptContext: {} };
    await draftTask(task, { localCall, projectSearchFetch, withLockFn: async (d, fn) => fn() });

    assert.deepEqual(fetchArgs, ['some real query', 'another'], 'QUERY: lines parsed and passed to the declared fetch');
    assert.equal(task.promptContext.searchResults.length, 1);
    assert.ok((task.history || []).some((e) => e.stage === 'harness-search'), 'a harness-search history event was appended');
  });
});

// Brain dump #1663: a project search where EVERY query errored with a transient failure (DNS down, timeouts) did not run. It must stop as network_unavailable --
// no implement/critique/review spent on a fake "0 results", and no draft attempt consumed -- not carry on. (runHarnessSearch's offline gate uses the real connectivity
// probe, so this skips on a machine with no network, like the harness-search test above relies on one.)
const { isOnline: __isOnlineForSearchTest } = require('./connectivity-check.js');
test('draftTask: a project search where every query errored is blocked as network_unavailable, never implemented, and uses no draft attempt', { skip: !__isOnlineForSearchTest({ forceRefresh: true }) && 'no network for the connectivity probe' }, async () => {
  await withFixtureRepo(async (draftTask) => {
    const { registerTaskSource, updateTaskSource } = require('./task-source-registry.js');
    const p = require('./prompts.js');
    registerTaskSource('psearch_down_probe', { priority: 80, next: () => null, emptyApproval: true, harnessSearch: 'projectSearch' });
    updateTaskSource('psearch_down_probe', { buildPlanPrompt: p.archImportPlanPrompt, buildImplementPrompt: p.archImportImplementPrompt });
    const projectSearchFetch = async () => [{ query: 'a', source: 'github', error: 'getaddrinfo ENOTFOUND api.github.com' }, { query: 'a', source: 'huggingface', error: 'request timed out' }];
    let calls = 0;
    const localCall = async () => {
      calls += 1;
      if (calls > 1) throw new Error('implement must never run when the search did not run');
      return { response: 'QUERY: some query\nQUERY: another', degenerate: null, attempts: 1 };
    };
    const task = { id: 'psearch-down', domain: 'default', source: 'psearch_down_probe', title: 't', promptContext: {} };
    const result = await draftTask(task, { localCall, projectSearchFetch, withLockFn: async (d, fn) => fn() });
    assert.equal(result.blocked, true);
    assert.equal(result.blockedReason, 'network_unavailable');
    assert.equal(calls, 1, 'only the plan call happened');
    assert.equal(task.draftAttempts, undefined, 'a network_unavailable block does not consume a draft attempt');
    assert.deepEqual(task.promptContext.searchResults, []);
    assert.match((task.history || []).find((e) => e.stage === 'harness-search').detail, /the search did not run \(2 of 2 results errored/);
  });
});

// Cross-repo (2026-09-04): an 'archImport'-kind source's harness search must ALSO reach a
// loaded plugin repo -- root-caused via a stuck adhoc task whose real fix site lived
// entirely in agent-manager-hygiene. Real fetch (not faked, unlike projectSearchFetch
// above) so this actually exercises resolveAccessibleRoots() -> archImportFetch wiring.
test('draftTask (archImport-kind source) also finds a real match in a loaded plugin repo', async () => {
  // The plugins.json manifest must be in place BEFORE local-draft.js (and the
  // accessible-roots.js it requires) load fresh inside withFixtureRepo -- plugins-
  // manifest.js resolves its path from AGENT_MANAGER_PLUGINS_MANIFEST at module load, so
  // setting the env var / clearing caches AFTER local-draft.js is already loaded would
  // leave it holding a stale resolveAccessibleRoots reference.
  const pluginRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'local-draft-plugin-'));
  fs.mkdirSync(path.join(pluginRepo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(pluginRepo, 'src', 'function-length-review.js'), 'function registerFunctionLengthFix() {}\n');
  const manifestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-draft-manifest-'));
  const manifestPath = path.join(manifestDir, 'plugins.json');
  fs.writeFileSync(manifestPath, JSON.stringify([{ name: 'plugin', registerPath: path.join(pluginRepo, 'register.js'), enabled: true }]));
  process.env.AGENT_MANAGER_PLUGINS_MANIFEST = manifestPath;
  delete require.cache[require.resolve('./plugins-manifest.js')];
  delete require.cache[require.resolve('./accessible-roots.js')];

  const prevCoreRoot = process.env.AGENT_MANAGER_CORE_REPO_ROOT;
  try {
    await withFixtureRepo(async (draftTask, dir) => {
      process.env.AGENT_MANAGER_CORE_REPO_ROOT = dir; // plugin repos are only grounded for the core repo
      const { registerTaskSource, updateTaskSource } = require('./task-source-registry.js');
      const p = require('./prompts.js');
      registerTaskSource('sa4_probe_archimport', { priority: 80, next: () => null, emptyApproval: true, harnessSearch: 'archImport' });
      updateTaskSource('sa4_probe_archimport', { buildPlanPrompt: p.archImportPlanPrompt, buildImplementPrompt: p.archImportImplementPrompt });

      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'unrelated.js'), 'const nothing = 1;\n');
      process.env.AGENT_MANAGER_GREP_DIRS = 'src';

      const localCall = async () => ({ response: 'QUERY: registerFunctionLengthFix', degenerate: null, attempts: 1 });
      const task = { id: 'sa4-archimport', domain: 'default', source: 'sa4_probe_archimport', title: 't', promptContext: {} };
      await draftTask(task, { localCall, withLockFn: async (d, fn) => fn() }).catch(() => {});

      assert.ok(task.promptContext.harnessHits.some((h) => h.file === 'src/function-length-review.js' && h.root === fs.realpathSync(pluginRepo)));
      assert.ok(task.promptContext.harnessFiles.some((f) => f.path === 'src/function-length-review.js' && f.root === fs.realpathSync(pluginRepo)));
    });
  } finally {
    if (prevCoreRoot === undefined) delete process.env.AGENT_MANAGER_CORE_REPO_ROOT; else process.env.AGENT_MANAGER_CORE_REPO_ROOT = prevCoreRoot;
    delete process.env.AGENT_MANAGER_PLUGINS_MANIFEST;
    delete require.cache[require.resolve('./plugins-manifest.js')];
    delete require.cache[require.resolve('./accessible-roots.js')];
    delete require.cache[require.resolve('./local-draft.js')]; // undo the plugin-aware local-draft.js this test forced -- later tests must get a fresh, non-plugin-aware one
  }
});

test('draftTask runs NO harness search for a source without harnessSearch (searchResults/harnessHits stay unset)', async () => {
  await withFixtureRepo(async (draftTask) => {
    const localCall = async () => ({ response: 'QUERY: this must be ignored', degenerate: null, attempts: 1 });
    // trouble_log: an ordinary local source with no harnessSearch field.
    const task = { id: 'sa4-none', domain: 'default', source: 'trouble_log', title: 't', promptContext: {} };
    await draftTask(task, { localCall, withLockFn: async (d, fn) => fn() }).catch(() => {});
    assert.equal(task.promptContext.searchResults, undefined);
    assert.equal(task.promptContext.harnessHits, undefined);
    assert.ok(!(task.history || []).some((e) => e.stage === 'harness-search'));
  });
});

// Regression, 2026-08-23: caught live -- a Grill-skills adhoc task exhausted both
// retries because the model couldn't reliably reproduce a 4362-char fixedLiterals block
// character-for-character, even though file/find/replace were all already fully given
// in the task. This test proves the plan call (the only real model call this path
// should ever need) is bypassed for the construction itself -- the exact JSON edit
// directive is built directly from the task's own promptContext.
test('a task with file+find+one fixedLiterals block fully specified skips the model entirely and constructs the exact edit directive', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = {
      id: 'literal-edit-test-1', domain: 'default', source: 'manual', title: 'test',
      promptContext: {
        file: 'python/dashboard/templates/index.html',
        find: 'async function loadSecondBrainFile(filePath) {\n  ...\n}',
        fixedLiterals: [{ name: 'loadSecondBrainFile + grill session functions', content: 'async function loadSecondBrainFile(filePath) {\n  ...\n}\n\nasync function grillStartSession() { /* new */ }' }],
      },
    };

    let callCount = 0;
    const localCall = async () => { callCount += 1; return { response: PLAN_STUB, degenerate: null, attempts: 1 }; };

    const result = await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });

    assert.equal(result.succeeded, true);
    assert.equal(result.blocked, false);
    assert.equal(callCount, 1, 'only the plan call should have happened -- implement must never be called when the edit is already fully determined');
    const parsed = JSON.parse(task.implementResponse);
    assert.equal(parsed.mode, 'edit');
    assert.equal(parsed.file, 'python/dashboard/templates/index.html');
    assert.equal(parsed.find, task.promptContext.find);
    assert.equal(parsed.replace, task.promptContext.fixedLiterals[0].content);
    assert.equal(task.status, 'needs-review');
  });
});

test('a task with fixedLiterals but NO file field falls through to the normal implement path, not the deterministic short-circuit', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = {
      id: 'literal-edit-test-2', domain: 'default', source: 'manual', title: 'test',
      promptContext: {
        find: 'old text',
        fixedLiterals: [{ name: 'x', content: 'new text' }],
        // no `file` field -- must NOT trigger the deterministic path
      },
    };

    const localCall = async () => ({ response: 'plan text', degenerate: null, attempts: 1 });

    // Only asserting the short-circuit did NOT fire here -- not exercising the full real
    // implement path (needs a real git repo/registered source this fixture doesn't set
    // up), same scope every other test in this file keeps to per its own header comment.
    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() }).catch(() => {});

    const deterministicEvent = (task.history || []).find((h) => (h.detail || '').includes('deterministic find/replace'));
    assert.equal(deterministicEvent, undefined, 'without a `file` field, the deterministic short-circuit must never fire -- the edit is not fully unambiguous without it');
  });
});

// --- Deterministic script-extract move short-circuit (2026-09-07, "Ghost in the
// Machine" concept) -- real incident: a script-extract decompose move-child was left to
// the model as text generation even though the extraction is 100% mechanical; the model
// reinvented a worse hand-rolled scanner and got most of it wrong. These prove the
// short-circuit fires with ZERO model calls (not even the plan pass, unlike the literal-
// edit short-circuit above, since there is no judgment call left at all for this move
// kind), and correctly falls through when the file has drifted since plan-validation.

function writeHtmlWithFunctions(dir, relPath, scriptBody) {
  const abs = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `<html><body>\n<script>\n${scriptBody}\n</script>\n</body></html>\n`);
}

// captureGroupBDiffInWorktree (group-b-worktree-diff.js) does REAL git worktree
// operations against origin/<main> -- turns withFixtureRepo's plain tmp dir into a real
// git repo with a real origin remote, same pattern group-b-worktree-diff.test.js's own
// makeRepoWithOrigin() already establishes, just targeting an EXISTING directory (the
// one withFixtureRepo already set AGENT_MANAGER_REPO_ROOT to) instead of a fresh one.
function makeGitOriginFor(dir) {
  const { execFileSync } = require('child_process');
  const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
  const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-draft-script-extract-origin-'));
  git(['init', '--bare', '-b', 'master', bareDir]);
  git(['init', '-b', 'master'], dir);
  git(['config', 'user.email', 'test@example.com'], dir);
  git(['config', 'user.name', 'Test'], dir);
  git(['remote', 'add', 'origin', bareDir], dir);
  git(['add', '-A'], dir);
  git(['commit', '-m', 'init'], dir);
  git(['push', 'origin', 'master'], dir);
}

test('a script-extract move task with every symbol resolvable is applied deterministically -- zero model calls', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    writeHtmlWithFunctions(dir, 'python/dashboard/templates/index.html', 'function renderHardwareTab() {\n  return 1;\n}\nfunction other() {\n  return 2;\n}\n');
    makeGitOriginFor(dir);
    const task = {
      id: 'script-extract-test-1', domain: 'adhoc', source: 'manual', title: 'test',
      promptContext: {
        deterministicApply: 'script-extract',
        sourceFile: 'python/dashboard/templates/index.html',
        newFile: 'python/dashboard/static/js/hardware.js',
        symbols: ['renderHardwareTab'],
      },
    };
    let callCount = 0;
    const localCall = async () => { callCount += 1; return { response: PLAN_STUB, degenerate: null, attempts: 1 }; };

    const result = await draftTask(task, { localCall, withLockFn: async (d, fn) => fn() });

    assert.equal(result.succeeded, true);
    assert.equal(result.blocked, false);
    assert.equal(callCount, 0, 'no model call at all -- not even the plan pass -- for a fully deterministic move');
    const parsed = JSON.parse(task.implementResponse);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].mode, 'create');
    assert.equal(parsed[0].file, 'python/dashboard/static/js/hardware.js');
    assert.match(parsed[0].content, /function renderHardwareTab/);
    assert.equal(parsed[1].mode, 'edit');
    assert.equal(parsed[1].file, 'python/dashboard/templates/index.html');
    assert.doesNotMatch(parsed[1].replace, /function renderHardwareTab/, 'the symbol must be removed from the source in the replacement');
    assert.match(parsed[1].replace, /function other/, 'an un-named symbol must stay behind');
    assert.equal(task.status, 'needs-review');
    // Real incident, 2026-09-07: implementResponse alone used to be treated as "the
    // change" -- but adhoc tasks apply via task.rawDiff (applyAdhocDiff), which was
    // never set, so review approved a change apply then silently did nothing with.
    assert.ok(task.rawDiff, 'task.rawDiff must be set -- this is the field adhoc apply actually reads');
    assert.match(task.rawDiff, /diff --git/);
    assert.match(task.rawDiff, /hardware\.js/);
    assert.equal(task.adhocResolution, 'implemented');
  });
});

// 2026-09-08, Grimmethy: "Yes, please build it" -- a plain .js source now ALSO gets this
// deterministic short-circuit (was model-driven agentic-write only, no deterministic
// apply path at all -- see script-extract.js's own header for the review-task.js
// incident this fixes).
function writeJsWithFunctions(dir, relPath, content) {
  const abs = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

test('a script-extract move task on a PLAIN .js source is applied deterministically -- zero model calls', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    writeJsWithFunctions(dir, 'src/review-task.js',
      "'use strict';\n\nfunction isEmptyApprovalSource() {\n  return true;\n}\n\nfunction keepMe() {\n  return 2;\n}\n\nmodule.exports = { isEmptyApprovalSource, keepMe };\n");
    makeGitOriginFor(dir);
    const task = {
      id: 'script-extract-js-test-1', domain: 'adhoc', source: 'manual', title: 'test',
      promptContext: {
        deterministicApply: 'script-extract',
        sourceFile: 'src/review-task.js',
        newFile: 'src/lib/review-validation.js',
        symbols: ['isEmptyApprovalSource'],
      },
    };
    let callCount = 0;
    const localCall = async () => { callCount += 1; return { response: PLAN_STUB, degenerate: null, attempts: 1 }; };

    const result = await draftTask(task, { localCall, withLockFn: async (d, fn) => fn() });

    assert.equal(result.succeeded, true);
    assert.equal(result.blocked, false);
    assert.equal(callCount, 0, 'no model call at all for a fully deterministic plain-.js move either');
    const parsed = JSON.parse(task.implementResponse);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].mode, 'create');
    assert.equal(parsed[0].file, 'src/lib/review-validation.js');
    assert.match(parsed[0].content, /function isEmptyApprovalSource/);
    assert.equal(parsed[1].mode, 'edit');
    assert.equal(parsed[1].file, 'src/review-task.js');
    assert.doesNotMatch(parsed[1].replace, /function isEmptyApprovalSource/, 'the symbol must be removed from the source in the replacement');
    assert.match(parsed[1].replace, /function keepMe/, 'an un-named symbol must stay behind');
    assert.match(parsed[1].replace, /^'use strict';/, 'content before the moved function must be preserved');
    assert.ok(task.rawDiff, 'task.rawDiff must be set -- this is the field adhoc apply actually reads');
    assert.match(task.rawDiff, /diff --git/);
    assert.match(task.rawDiff, /review-validation\.js/);
    assert.equal(task.adhocResolution, 'implemented');
  });
});

test('a script-extract move task falls through to the normal path when the file has drifted since plan-validation (symbol no longer resolvable)', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    // The symbol named in promptContext is no longer there -- simulates an earlier
    // stacked move on the same branch already having removed/renamed it.
    writeHtmlWithFunctions(dir, 'python/dashboard/templates/index.html', 'function somethingElseEntirely() {}\n');
    const task = {
      id: 'script-extract-test-2', domain: 'adhoc', source: 'manual', title: 'test',
      promptContext: {
        deterministicApply: 'script-extract',
        sourceFile: 'python/dashboard/templates/index.html',
        newFile: 'python/dashboard/static/js/hardware.js',
        symbols: ['renderHardwareTab'],
      },
    };
    let callCount = 0;
    const localCall = async () => { callCount += 1; return { response: PLAN_STUB, degenerate: null, attempts: 1 }; };

    await draftTask(task, {
      localCall, withLockFn: async (d, fn) => fn(),
      draftAdhocViaLocalAgenticWriteFn: async () => ({ succeeded: true, blocked: true, blockedReason: 'test stub' }),
    });

    assert.ok(callCount > 0, 'must fall through to the real drafting path, not silently do nothing');
    const advisory = (task.history || []).find((h) => h.stage === 'advisory' && (h.detail || '').includes('deterministic script-extract check no longer holds'));
    assert.ok(advisory, 'must record why the deterministic short-circuit declined to fire');
  });
});

// 2026-09-09, root-caused live (file-decompose-hub-autodecomp-adhoc-add-job-stage-
// groups-...): tryDeterministicScriptExtractEdit used to always read the plain repoRoot
// working tree (main's content), so a stacked sub-task's create/edit pair got built from
// the WRONG base -- missing an earlier sibling move already committed only to the shared
// (not-yet-merged) stacked branch. Verified clean against itself, then failed a real
// `git apply` once actually applied to the real branch.
test('a stacked script-extract move reads the shared stacked branch, not main, for its source content', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    writeHtmlWithFunctions(dir, 'python/dashboard/templates/index.html', 'function renderHardwareTab() { return 1; }\n');
    makeGitOriginFor(dir);
    const { execFileSync } = require('child_process');
    const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
    // The stacked branch has a sibling move already applied -- a real, different function
    // that only exists there, not on main.
    git(['checkout', '-b', 'agent/decompose-stacked-test'], dir);
    writeHtmlWithFunctions(dir, 'python/dashboard/templates/index.html', 'function renderHardwareTab() { return 1; }\nfunction siblingAlreadyMoved() { return 2; }\n');
    git(['add', '-A'], dir);
    git(['commit', '-m', 'sibling move already landed here'], dir);
    git(['push', 'origin', 'agent/decompose-stacked-test'], dir);
    git(['checkout', 'master'], dir);

    const task = {
      id: 'script-extract-stacked-test-1', domain: 'adhoc', source: 'manual', title: 'test',
      stacked: { branch: 'agent/decompose-stacked-test', seq: 2, total: 3 },
      promptContext: {
        deterministicApply: 'script-extract',
        sourceFile: 'python/dashboard/templates/index.html',
        newFile: 'python/dashboard/static/js/hardware.js',
        symbols: ['renderHardwareTab'],
      },
    };
    let callCount = 0;
    const localCall = async () => { callCount += 1; return { response: PLAN_STUB, degenerate: null, attempts: 1 }; };

    const result = await draftTask(task, { localCall, withLockFn: async (d, fn) => fn() });

    assert.equal(result.succeeded, true);
    assert.equal(callCount, 0);
    const parsed = JSON.parse(task.implementResponse);
    // The edit's `replace` (what stays behind in index.html) must still carry the
    // sibling's already-landed function -- proof the extraction read the STACKED branch's
    // content, not main's (which never had siblingAlreadyMoved at all).
    assert.match(parsed[1].replace, /function siblingAlreadyMoved/, 'must read the stacked branch, not main');
    assert.ok(task.rawDiff);
  });
});

test('a task without the deterministicApply marker never triggers the script-extract short-circuit', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    writeHtmlWithFunctions(dir, 'python/dashboard/templates/index.html', 'function renderHardwareTab() {}\n');
    const task = {
      id: 'script-extract-test-3', domain: 'adhoc', source: 'manual', title: 'test',
      promptContext: { rawText: 'ordinary adhoc task, nothing special' },
    };
    const localCall = async () => ({ response: PLAN_STUB, degenerate: null, attempts: 1 });
    await draftTask(task, {
      localCall, withLockFn: async (d, fn) => fn(),
      draftAdhocViaLocalAgenticWriteFn: async () => ({ succeeded: true, blocked: true, blockedReason: 'test stub' }),
    });
    assert.equal(task.implementResponse, undefined);
  });
});

test('silent-catch plan cap: a dismissed plan over the cap is truncated, a genuine finding is never capped', () => {
  const { capPlanStageOutput, SILENT_CATCH_PLAN_MAX_CHARS } = require('./silent-catch-plan-cap');
  const long = 'a'.repeat(SILENT_CATCH_PLAN_MAX_CHARS + 500);
  assert.equal(capPlanStageOutput(long, 'silent-catch-block', 'dismiss').length, SILENT_CATCH_PLAN_MAX_CHARS);
  assert.equal(capPlanStageOutput(long, 'silent-catch-block', null), long, 'a genuine silent-catch finding must never be capped');
  assert.equal(capPlanStageOutput('short plan', 'silent-catch-block', 'dismiss'), 'short plan');
});

// The require.main CLI-guard regression test that used to live here (2026-09-14,
// screaminggoatclubmt) moved to agent-manager-hygiene/src/decompose-node-module.test.js
// with decompose-node-module.js itself (S4a of the hub-tasks extraction, 2026-09-24) --
// it tests buildNodeModuleOnePassChanges's own parsing directly there now, which this
// file's local-draft.js integration path (blocked from loading the real hygiene plugin by
// neutralizeRealPluginLoading() above, deliberately, to keep this suite hermetic) can no
// longer exercise end to end without depending on the plugin being installed.

// Regression, 2026-08-23: caught live -- a staleness_audit task auditing a scanner-
// originated finding burned all 3 infra-requeue rounds on real local-model timeouts and
// permanently blocked, needing a human to manually re-derive an answer a regex could give
// with certainty (see staleness-fastpath.js's own header). This proves the plan+implement
// calls are bypassed entirely for a staleness_audit task whose original finding names a
// rule this pipeline can re-run deterministically.
test('a staleness_audit task for a still-live scanner finding skips the model entirely and reports "worth a fresh investigation"', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    fs.writeFileSync(path.join(dir, 'worker.js'), 'try {\n  risky();\n} catch {}\n');
    const task = {
      id: 'staleness-audit-test-1', domain: 'default', source: 'staleness_audit', title: 'test',
      promptContext: {
        originalTaskId: 'observability-x-silent-catch-block-worker-js-1',
        originalSource: 'observability_review',
        originalRule: 'silent-catch-block',
        originalFile: 'worker.js',
        reasons: ['possibly-resolved'],
        evidenceText: 'test evidence',
      },
    };

    let callCount = 0;
    const localCall = async () => { callCount += 1; return { response: 'plan text', degenerate: null, attempts: 1 }; };

    const result = await draftTask(task, { localCall, withLockFn: async (d, fn) => fn() });

    assert.equal(result.succeeded, true);
    assert.equal(result.blocked, false);
    assert.equal(callCount, 0, 'no model call should have happened at all -- the rescan is fully deterministic');
    assert.match(task.implementResponse, /RECOMMENDATION: worth a fresh investigation/);
    assert.equal(task.promptContext.harnessHits.length, 1);
    assert.equal(task.status, 'needs-review');
  });
});

test('a staleness_audit task for a resolved scanner finding skips the model entirely and reports "archive"', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    fs.writeFileSync(path.join(dir, 'worker.js'), 'try {\n  risky();\n} catch (e) {\n  logger.error(e);\n}\n');
    const task = {
      id: 'staleness-audit-test-2', domain: 'default', source: 'staleness_audit', title: 'test',
      promptContext: {
        originalTaskId: 'observability-x-silent-catch-block-worker-js-1',
        originalSource: 'observability_review',
        originalRule: 'silent-catch-block',
        originalFile: 'worker.js',
        reasons: ['possibly-resolved'],
        evidenceText: 'test evidence',
      },
    };

    let callCount = 0;
    const localCall = async () => { callCount += 1; return { response: 'plan text', degenerate: null, attempts: 1 }; };

    const result = await draftTask(task, { localCall, withLockFn: async (d, fn) => fn() });

    assert.equal(result.succeeded, true);
    assert.match(task.implementResponse, /RECOMMENDATION: archive/);
    assert.equal(callCount, 0);
  });
});

test('a staleness_audit task for an unsupported original source (e.g. adhoc) falls through to the normal harness-grounded path, not the deterministic short-circuit', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = {
      id: 'staleness-audit-test-3', domain: 'default', source: 'staleness_audit', title: 'test',
      promptContext: {
        originalTaskId: 'adhoc-x-1',
        originalSource: 'adhoc',
        originalRule: null,
        originalFile: null,
        reasons: ['stale-age'],
        evidenceText: 'test evidence',
      },
    };

    const localCall = async () => ({ response: 'QUERY: something', degenerate: null, attempts: 1 });

    // Only asserting the short-circuit did NOT fire -- not exercising the full harness
    // path (needs real registered prompt builders/harness fetch this fixture doesn't set
    // up), same scope every other test in this file keeps to.
    await draftTask(task, { localCall, withLockFn: async (d, fn) => fn() }).catch(() => {});

    const deterministicEvent = (task.history || []).find((h) => (h.detail || '').includes('deterministic recheck'));
    assert.equal(deterministicEvent, undefined, 'an unsupported originalSource must never trigger the deterministic short-circuit');
  });
});

// Regression, 2026-08-23: caught live -- observability-fix-ac-27's implement pass wrote
// a plausible-but-fabricated `find` string that matched nothing in the real fetched file
// content it was given, and this only surfaced downstream at apply time after a full
// review cycle had already been spent on a draft that was never going to apply.
test('findUnverifiedEdit catches a find string that does not appear in the fetched file content', () => {
  const { findUnverifiedEdit } = require('./local-draft.js');
  const fetchedFiles = [{ path: 'src/task-sources.js', content: 'function real() {\n  return 1;\n}\n' }];

  const bad = JSON.stringify({ mode: 'edit', file: 'src/task-sources.js', find: 'this text is not in the file', replace: 'x' });
  assert.deepEqual(findUnverifiedEdit(bad, fetchedFiles), { file: 'src/task-sources.js', find: 'this text is not in the file', problem: 'find-missing' });

  const good = JSON.stringify({ mode: 'edit', file: 'src/task-sources.js', find: 'return 1;', replace: 'return 2;' });
  assert.equal(findUnverifiedEdit(good, fetchedFiles), null);
});

test('findUnverifiedEdit: wrong-block -- find is real but far from the flagged snippet', () => {
  const { findUnverifiedEdit } = require('./local-draft.js');
  const content = [
    'def a():', '    try:', '        x()', '    except OSError:', '        pass   # block A',
    ...Array(30).fill('    filler_line_that_is_long_enough_to_push_offset()'),
    'def b():', '    try:', '        y()', '    except Exception:', '        return None   # block B (the flagged one)',
  ].join('\n');
  const files = [{ path: 'm.py', content }];
  const snippet = '    except Exception:\n        return None   # block B (the flagged one)';
  const wrong = JSON.stringify({ mode: 'edit', file: 'm.py', find: '    except OSError:\n        pass   # block A', replace: 'x' });
  const r = findUnverifiedEdit(wrong, files, { anchorSnippet: snippet });
  assert.equal(r.problem, 'wrong-block');
  assert.equal(r.anchorSnippet, snippet.trim());

  const right = JSON.stringify({ mode: 'edit', file: 'm.py', find: '        return None   # block B (the flagged one)', replace: 'x' });
  assert.equal(findUnverifiedEdit(right, files, { anchorSnippet: snippet }), null);
});

// PropertyForager function-length-fix-ac-3: the flagged block is a whole ~180-line function (the Snippet). The old rule measured the
// edit's distance from ONE line of it (the longest), so an extraction's edit at the function header -- inserting the new components
// above it -- read as "a different block" and was rejected on every redraft.
test('findUnverifiedEdit: wrong-block -- an edit anywhere on the flagged FUNCTION (its header, or deep inside) is on the flagged block', () => {
  const { findUnverifiedEdit } = require('./local-draft.js');
  const body = Array.from({ length: 120 }, (_, i) => `  const step${i} = compute(${i}, someLongArgumentName${i}); // a reasonably long body line`);
  const fn = ['// Full detail card for the expanded row -- the complete gated feature set:', '// hotlist save, owner-info request flow, legal warnings.',
    'function ExpandedDetail({ detail }) {', ...body, '  return null;', '}'].join('\n');
  const other = ['function Unrelated() {', '  const z = 1; // an unrelated helper far above', '  return z;', '}'].join('\n');
  const content = [other, ...Array(40).fill('const filler = "padding padding padding padding padding padding padding";'), fn].join('\n');
  // the harness snippet: 2 lines of lead-in dropped (SNIPPET_BEFORE), then the whole function
  const snippet = fn.split('\n').slice(1).join('\n');
  const files = [{ path: 'src/P.tsx', content }];
  const edit = (find) => JSON.stringify({ mode: 'edit', file: 'src/P.tsx', find, replace: 'x' });

  // header + its full lead-in comment (one line ABOVE the snippet): on the flagged block
  assert.equal(findUnverifiedEdit(edit(fn.split('\n').slice(0, 3).join('\n')), files, { anchorSnippet: snippet }), null);
  // deep inside the function, thousands of chars from the longest line: on the flagged block
  assert.equal(findUnverifiedEdit(edit(body[3]), files, { anchorSnippet: snippet }), null);
  assert.equal(findUnverifiedEdit(edit(body[110]), files, { anchorSnippet: snippet }), null);
  // a genuinely different block (an unrelated function far above the flagged one) is still caught
  const r = findUnverifiedEdit(edit('  const z = 1; // an unrelated helper far above'), files, { anchorSnippet: snippet });
  assert.equal(r && r.problem, 'wrong-block');
});

test('findUnverifiedEdit: wrong-block check is skipped when the snippet cannot be located (no false positive)', () => {
  const { findUnverifiedEdit } = require('./local-draft.js');
  const files = [{ path: 'm.py', content: 'def a():\n    try:\n        x()\n    except OSError:\n        pass\n' }];
  const wrong = JSON.stringify({ mode: 'edit', file: 'm.py', find: '    except OSError:\n        pass', replace: 'x' });
  assert.equal(findUnverifiedEdit(wrong, files, { anchorSnippet: 'some paraphrased snippet not literally in the file at all' }), null);
});

test('findUnverifiedEdit: duplicate-import -- edit re-adds an import the file already has', () => {
  const { findUnverifiedEdit } = require('./local-draft.js');
  const files = [{ path: 'm.py', content: 'import os\nimport logging\n\ndef f():\n    try:\n        g()\n    except Exception:\n        pass\n' }];
  const dup = JSON.stringify({ mode: 'edit', file: 'm.py', find: '        pass', replace: 'import logging\n        logging.getLogger(__name__).warning("x")' });
  assert.equal(findUnverifiedEdit(dup, files).problem, 'duplicate-import');

  // rewriting the existing import line is fine (not a second copy)
  const rewrite = JSON.stringify({ mode: 'edit', file: 'm.py', find: 'import logging', replace: 'import logging  # noqa' });
  assert.equal(findUnverifiedEdit(rewrite, files), null);
});

test('findUnverifiedEdit: helper-not-wired -- diff defines a function nothing calls', () => {
  const { findUnverifiedEdit } = require('./local-draft.js');
  const files = [{ path: 'src/w.js', content: 'function draftAdhocViaLocalAgenticWrite() {\n  const r = run();\n  return r;\n}\n' }];
  // adds finalizeResolution but never calls it (pipeline-forensics-fix-ac-6 shape)
  const bad = JSON.stringify({ mode: 'edit', file: 'src/w.js', find: 'return r;\n}', replace: 'return r;\n}\n\nfunction finalizeResolution(s) {\n  return s.includes("RESOLUTION:") ? s : s + "\\nRESOLUTION: implemented";\n}' });
  assert.deepEqual(findUnverifiedEdit(bad, files), { problem: 'helper-not-wired', helper: 'finalizeResolution', file: 'src/w.js' });

  // wired in a second edit -> fine
  const wired = JSON.stringify([
    { mode: 'edit', file: 'src/w.js', find: 'return r;\n}', replace: 'return finalizeResolution(r);\n}\n\nfunction finalizeResolution(s) {\n  return s;\n}' },
  ]);
  assert.equal(findUnverifiedEdit(wired, files), null);
});

test('findUnverifiedEdit: files-incomplete -- a 2-file candidate whose diff only touches one', () => {
  const { findUnverifiedEdit } = require('./local-draft.js');
  const files = [
    { path: 'src/a.js', content: 'const a = 1;\n' },
    { path: 'src/b.js', content: 'const b = 2;\n' },
  ];
  const onlyA = JSON.stringify({ mode: 'edit', file: 'src/a.js', find: 'const a = 1;', replace: 'const a = 10;' });
  const r = findUnverifiedEdit(onlyA, files, { declaredFiles: ['src/a.js', 'src/b.js'] });
  assert.equal(r.problem, 'files-incomplete');
  assert.deepEqual(r.missing, ['src/b.js']);

  const both = JSON.stringify([
    { mode: 'edit', file: 'src/a.js', find: 'const a = 1;', replace: 'const a = 10;' },
    { mode: 'edit', file: 'src/b.js', find: 'const b = 2;', replace: 'const b = 20;' },
  ]);
  assert.equal(findUnverifiedEdit(both, files, { declaredFiles: ['src/a.js', 'src/b.js'] }), null);
});

test('extractCandidateSnippet pulls the Snippet: fenced block from a candidate body', () => {
  const { extractCandidateSnippet } = require('./local-draft.js');
  const body = '### AC-9 · Title\nStrength: Strong\nFiles: m.py\nSnippet:\n```python\n    except Exception:\n        pass\n```\n\nProblem:\n...';
  assert.equal(extractCandidateSnippet(body), '    except Exception:\n        pass');
  assert.equal(extractCandidateSnippet('no snippet here'), '');
});

test('findUnverifiedEdit does not flag effectively-empty, malformed JSON, create-mode, or files with no fetched content', () => {
  const { findUnverifiedEdit } = require('./local-draft.js');
  const fetchedFiles = [{ path: 'x.js', content: 'real content' }];
  assert.equal(findUnverifiedEdit('', fetchedFiles), null);
  assert.equal(findUnverifiedEdit('""', fetchedFiles), null);
  assert.equal(findUnverifiedEdit('not json at all', fetchedFiles), null, 'malformed JSON is a separate, pre-existing failure mode');
  assert.equal(findUnverifiedEdit(JSON.stringify({ mode: 'create', file: 'new.js', content: 'x' }), fetchedFiles), null);
  assert.equal(findUnverifiedEdit(JSON.stringify({ mode: 'edit', file: 'unfetched.js', find: 'anything', replace: 'x' }), fetchedFiles), null, 'no fetched content for this file -- not this checks job');
});

// Regression, 2026-08-26 -- see prompts.js's candidateSplitInstructions for the full
// incident (arch-review-ac-4: a real candidate that genuinely didn't fit one atomic
// JSON edit, and had no escape hatch other than under-delivering or exhausting).
test('parseCandidateSplit recognizes a well-formed split and returns its sub-candidates', () => {
  const { parseCandidateSplit } = require('./local-draft.js');
  const response = JSON.stringify({
    mode: 'split',
    candidates: [
      { title: 'Extract git apply path', files: 'src/apply-task.js', problem: 'p1', solution: 's1', benefits: 'b1' },
      { title: 'Extract direct-write apply path', files: 'src/apply-task.js', problem: 'p2', solution: 's2', benefits: 'b2' },
    ],
  });
  const result = parseCandidateSplit(response);
  assert.equal(result.invalid, undefined);
  assert.equal(result.candidates.length, 2);
  assert.equal(result.candidates[0].title, 'Extract git apply path');
  assert.equal(result.candidates[0].dependsOn, null, 'no dependsOn given -> defaults to null, not undefined');
  assert.equal(result.candidates[1].dependsOn, null);
});

// --- dependsOn (2026-09-05, see prompts.js's candidateSplitInstructions for the incident:
// two sibling split candidates, one structurally depending on the other, both offered for
// drafting the same tick because nothing tracked the relationship) --------------------

test('parseCandidateSplit passes through a valid dependsOn index unchanged when nothing was filtered out', () => {
  const { parseCandidateSplit } = require('./local-draft.js');
  const response = JSON.stringify({
    mode: 'split',
    candidates: [
      { title: 'gate', files: 'a.js', problem: 'p1', solution: 's1', benefits: 'b1', dependsOn: null },
      { title: 'guard', files: 'b.js', problem: 'p2', solution: 's2', benefits: 'b2', dependsOn: 0 },
    ],
  });
  const result = parseCandidateSplit(response);
  assert.equal(result.candidates[0].dependsOn, null);
  assert.equal(result.candidates[1].dependsOn, 0);
});

test('parseCandidateSplit remaps a dependsOn index when an earlier malformed candidate gets filtered out', () => {
  const { parseCandidateSplit } = require('./local-draft.js');
  const response = JSON.stringify({
    mode: 'split',
    candidates: [
      { title: 'malformed, no solution', problem: 'p0' }, // raw index 0 -- dropped
      { title: 'gate', files: 'a.js', problem: 'p1', solution: 's1', benefits: 'b1', dependsOn: null }, // raw index 1 -> final index 0
      { title: 'guard', files: 'b.js', problem: 'p2', solution: 's2', benefits: 'b2', dependsOn: 1 }, // raw index 2 -> final index 1, depends on raw index 1 (final index 0)
    ],
  });
  const result = parseCandidateSplit(response);
  assert.equal(result.candidates.length, 2);
  assert.equal(result.candidates[0].title, 'gate');
  assert.equal(result.candidates[1].title, 'guard');
  assert.equal(result.candidates[1].dependsOn, 0, 'must be remapped to the POST-filter index, not the raw one');
});

test('parseCandidateSplit drops a dependsOn that points at a filtered-out (invalid) sibling instead of leaving a dangling index', () => {
  const { parseCandidateSplit } = require('./local-draft.js');
  const response = JSON.stringify({
    mode: 'split',
    candidates: [
      { title: 'malformed', problem: 'p0' }, // raw index 0 -- dropped
      { title: 'a', files: 'a.js', problem: 'p1', solution: 's1', benefits: 'b1', dependsOn: 0 }, // depends on the DROPPED one
      { title: 'b', files: 'b.js', problem: 'p2', solution: 's2', benefits: 'b2' },
    ],
  });
  const result = parseCandidateSplit(response);
  assert.equal(result.candidates.length, 2);
  assert.equal(result.candidates[0].dependsOn, null, 'a dependency on a dropped sibling must not survive as a dangling index');
});

test('parseCandidateSplit ignores a self-reference or forward-reference dependsOn (only an EARLIER sibling is a valid dependency)', () => {
  const { parseCandidateSplit } = require('./local-draft.js');
  const selfRef = JSON.stringify({
    mode: 'split',
    candidates: [
      { title: 'a', files: 'a.js', problem: 'p1', solution: 's1', benefits: 'b1', dependsOn: 0 },
      { title: 'b', files: 'b.js', problem: 'p2', solution: 's2', benefits: 'b2' },
    ],
  });
  assert.equal(parseCandidateSplit(selfRef).candidates[0].dependsOn, null);

  const forwardRef = JSON.stringify({
    mode: 'split',
    candidates: [
      { title: 'a', files: 'a.js', problem: 'p1', solution: 's1', benefits: 'b1', dependsOn: 1 },
      { title: 'b', files: 'b.js', problem: 'p2', solution: 's2', benefits: 'b2' },
    ],
  });
  assert.equal(parseCandidateSplit(forwardRef).candidates[0].dependsOn, null);
});

test('parseCandidateSplit treats a non-integer/out-of-range dependsOn as null rather than throwing', () => {
  const { parseCandidateSplit } = require('./local-draft.js');
  const response = JSON.stringify({
    mode: 'split',
    candidates: [
      { title: 'a', files: 'a.js', problem: 'p1', solution: 's1', benefits: 'b1' },
      { title: 'b', files: 'b.js', problem: 'p2', solution: 's2', benefits: 'b2', dependsOn: 'zero' },
      { title: 'c', files: 'c.js', problem: 'p3', solution: 's3', benefits: 'b3', dependsOn: 99 },
    ],
  });
  const result = parseCandidateSplit(response);
  assert.equal(result.candidates[1].dependsOn, null);
  assert.equal(result.candidates[2].dependsOn, null);
});

test('parseCandidateSplit returns invalid:true when mode is "split" but fewer than 2 sub-candidates are well-formed', () => {
  const { parseCandidateSplit } = require('./local-draft.js');
  const oneReal = JSON.stringify({ mode: 'split', candidates: [{ title: 'Only one', problem: 'p', solution: 's' }] });
  const result1 = parseCandidateSplit(oneReal);
  assert.equal(result1.invalid, true);
  assert.match(result1.reason, /at least 2/);

  const missingFields = JSON.stringify({ mode: 'split', candidates: [{ title: 'a' }, { title: 'b' }] });
  const result2 = parseCandidateSplit(missingFields);
  assert.equal(result2.invalid, true);

  const noCandidatesArray = JSON.stringify({ mode: 'split' });
  assert.equal(parseCandidateSplit(noCandidatesArray).invalid, true);
});

// 2026-09-08, root-caused live via the real arch-import-review-ac-4 response: a genuine
// split attempt whose JSON got truncated mid-response (numPredict exhausted) used to
// silently return null here -- indistinguishable from "never attempted a split at all" --
// and fall through as ordinary prose, which fact-checker.js's unrelated ALL-CAPS-field
// heuristic then flagged as hallucination. See [[dspy-signatures]] Second Brain note.
test('parseCandidateSplit returns truncated:true (not null) for a genuine split attempt truncated mid-JSON with at least one recoverable candidate', () => {
  const { parseCandidateSplit } = require('./local-draft.js');
  // The real shape: valid JSON up through the first candidate, cut off mid-second-candidate.
  // With recovery, the one complete candidate is recovered and the response is flagged truncated.
  const truncated = '{"mode":"split","candidates":[{"title":"Add ENDPOINT_MAP","files":"src/model-provider.js","problem":"p","solution":"s","benefits":"b"},{"title":"Add getEndpoint","files":"src/model-provider.js","problem":"p2","solution":"s2","benefits';
  const result = parseCandidateSplit(truncated);
  assert.equal(result.truncated, true, 'a recognizable split attempt with broken JSON must be flagged truncated, not null');
  assert.equal(result.candidates.length, 1, 'must recover the one complete candidate');
  assert.equal(result.candidates[0].title, 'Add ENDPOINT_MAP');
  assert.match(result.reason, /truncated mid-JSON/);
  assert.match(result.reason, /1 complete/);
});

test('parseCandidateSplit still returns null for malformed JSON that is NOT a split attempt (no false positive from the truncation carve-out)', () => {
  const { parseCandidateSplit } = require('./local-draft.js');
  assert.equal(parseCandidateSplit('{"mode":"edit","file":"x.js","find":"a truncated'), null);
  assert.equal(parseCandidateSplit('not json at all, and not truncated JSON either'), null);
});

// 2026-11-04: test the new truncated-split recovery path (arch-review-ac-70, arch-review-ac-395).
test('parseCandidateSplit returns truncated:true with recovered candidates when a split response has at least 2 complete sub-candidates before the cut', () => {
  const { parseCandidateSplit } = require('./local-draft.js');
  // Two complete sub-candidates followed by a cut-off third.
  const truncated = '{"mode":"split","candidates":[{"title":"First","problem":"p1","solution":"s1","benefits":"b1"},{"title":"Second","problem":"p2","solution":"s2","benefits":"b2"},{"title":"Third","problem":"p3","solution":"s3","benefits"';
  const result = parseCandidateSplit(truncated);
  assert.equal(result.truncated, true, 'must flag truncated');
  assert.equal(result.candidates.length, 2, 'must recover the two complete candidates');
  assert.equal(result.candidates[0].title, 'First');
  assert.equal(result.candidates[1].title, 'Second');
  assert.match(result.reason, /truncated mid-JSON/);
  assert.match(result.reason, /2 complete/);
});

test('parseCandidateSplit returns truncated:true with one recovered candidate when exactly one complete sub-candidate precedes the cut', () => {
  const { parseCandidateSplit } = require('./local-draft.js');
  // One complete sub-candidate followed by a cut-off second.
  const truncated = '{"mode":"split","candidates":[{"title":"Only one","problem":"p1","solution":"s1","benefits":"b1"},{"title":"Incomplete","problem":"p2","solution"';
  const result = parseCandidateSplit(truncated);
  assert.equal(result.truncated, true, 'must flag truncated');
  assert.equal(result.candidates.length, 1, 'must recover the one complete candidate');
  assert.equal(result.candidates[0].title, 'Only one');
  assert.match(result.reason, /truncated mid-JSON/);
  assert.match(result.reason, /1 complete/);
});

test('parseCandidateSplit returns invalid:true (not truncated) when a split response has zero complete sub-candidates', () => {
  const { parseCandidateSplit } = require('./local-draft.js');
  const truncated = '{"mode":"split","candidates":[{"title"';
  const result = parseCandidateSplit(truncated);
  assert.equal(result.invalid, true);
  assert.equal(result.truncated, undefined);
});

test('parseCandidateSplit returns null for anything that is not a split attempt (normal edit/create/delete/empty responses pass through untouched)', () => {
  const { parseCandidateSplit } = require('./local-draft.js');
  assert.equal(parseCandidateSplit(''), null);
  assert.equal(parseCandidateSplit('""'), null);
  assert.equal(parseCandidateSplit('not json at all'), null);
  assert.equal(parseCandidateSplit(JSON.stringify({ mode: 'edit', file: 'x.js', find: 'a', replace: 'b' })), null);
  assert.equal(parseCandidateSplit(JSON.stringify([{ mode: 'edit', file: 'x.js', find: 'a', replace: 'b' }])), null, 'a plain array (multi-file edit) is not a split object');
});

test('draftTask recognizes a split implement response, skips critique, and goes straight to needs-review', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = {
      id: 'arch-review-split-test-1', domain: 'default', source: 'arch_review', title: 'test',
      promptContext: {
        candidateId: 'AC-4', title: 'x', files: ['src/apply-task.js'],
        fetchedFiles: [{ path: 'src/apply-task.js', content: 'function applyTask() {}\n' }],
        body: 'Files: src/apply-task.js',
      },
    };

    let callCount = 0;
    const localCall = async () => {
      callCount += 1;
      if (callCount === 1) return { response: 'plan text', degenerate: null, attempts: 1 }; // plan
      if (callCount === 2) {
        return {
          response: JSON.stringify({
            mode: 'split',
            candidates: [
              { title: 'Extract git path', problem: 'p1', solution: 's1', benefits: 'b1' },
              { title: 'Extract direct-write path', problem: 'p2', solution: 's2', benefits: 'b2' },
            ],
          }),
          degenerate: null, attempts: 1,
        }; // implement, split
      }
      throw new Error('critique should never be called for a split response');
    };

    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });

    assert.equal(callCount, 2, 'plan + implement only -- critique must be skipped');
    assert.equal(task.candidateSplitProposals.length, 2);
    assert.equal(task.candidateSplitProposals[0].title, 'Extract git path');
    assert.equal(task.status, 'needs-review');
    assert.equal(task.history.some((h) => h.stage === 'critique-done'), false);
    assert.match(task.history.find((h) => h.stage === 'implement-done').detail, /split into 2 sub-candidate/);
  });
});

test('draftTask accepts a split from a noCandidateSplit source when the pre-split gate marked it mustPreSplit, and stamps children Split-Depth 1', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = {
      id: 'pipeline-forensics-fix-presplit-1', domain: 'default', source: 'pipeline_forensics_fix', title: 'test',
      promptContext: {
        candidateId: 'AC-9', title: 'x', files: ['src/a.js', 'src/b.js'],
        fetchedFiles: [{ path: 'src/a.js', content: 'const a=1;\n' }, { path: 'src/b.js', content: 'const b=2;\n' }],
        body: 'Files: src/a.js, src/b.js', splitDepth: 0, mustPreSplit: true,
      },
    };
    let n = 0;
    const localCall = async () => {
      n += 1;
      if (n === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      return { response: JSON.stringify({ mode: 'split', candidates: [
        { title: 'edit a', problem: 'p1', solution: 's1', benefits: 'b1', files: 'src/a.js' },
        { title: 'edit b', problem: 'p2', solution: 's2', benefits: 'b2', files: 'src/b.js' },
      ] }), degenerate: null, attempts: 1 };
    };
    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });
    assert.equal(task.candidateSplitProposals.length, 2);
    assert.equal(task.candidateSplitProposals[0].splitDepth, 1);
    assert.equal(task.status, 'needs-review');
  });
});

const SPLIT_JSON = JSON.stringify({ mode: 'split', candidates: [
  { title: 'Extract the tile grid', problem: 'p1', solution: 's1', benefits: 'b1', files: 'src/a.js' },
  { title: 'Extract the boundary projection', problem: 'p2', solution: 's2', benefits: 'b2', files: 'src/a.js' },
] });
const splitCall = (json) => { let n = 0; return async () => { n += 1; return n === 1 ? { response: 'plan', degenerate: null, attempts: 1 } : { response: json, degenerate: null, attempts: 1 }; }; };
const forensicsTask = (id, promptContext) => ({
  id, domain: 'default', source: 'pipeline_forensics_fix', title: 'test',
  promptContext: { candidateId: 'AC-10', title: 'x', files: ['src/a.js'], fetchedFiles: [{ path: 'src/a.js', content: 'const a=1;\n' }], body: 'Files: src/a.js', splitDepth: 0, mustPreSplit: false, ...promptContext },
});

// 2026-09-20 (PF function-length-fix-ac-2, arch-review-ac-6): a split that used to BLOCK "for a human to narrow the fix" -- a
// Split-Depth >= 1 sub-candidate still too big, or a noCandidateSplit source's candidate proposing several extractions -- is routed
// to the coordinator-hub system agent-manager already has for work that is too big for one pass.
test('draftTask routes a split at the recursion cap (Split-Depth 1) to a coordinator hub instead of blocking', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = forensicsTask('forensics-fix-depthcap-hub-1', { body: 'Split-Depth: 1\nFiles: src/a.js', splitDepth: 1 });
    const result = await draftTask(task, { localCall: splitCall(SPLIT_JSON), withLockFn: async (dir, fn) => fn() });
    assert.notEqual(result.blocked, true);
    assert.equal(task.candidateSplitRoute, 'hub');
    assert.equal(task.candidateSplitProposals.length, 2);
    assert.equal(task.candidateSplitProposals[0].splitDepth, 2);
    assert.equal(task.status, 'needs-review');
    assert.equal(task.history.some((h) => h.stage === 'blocked'), false);
    assert.match(task.history.find((h) => h.stage === 'implement-done' && /coordinator hub/.test(h.detail || '')).detail, /Split-Depth >= 1 sub-candidate/);
  });
});

test('draftTask routes a noCandidateSplit source\'s split (not pre-split) to a coordinator hub instead of blocking', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = forensicsTask('forensics-fix-nosplit-hub-1', {});
    const result = await draftTask(task, { localCall: splitCall(SPLIT_JSON), withLockFn: async (dir, fn) => fn() });
    assert.notEqual(result.blocked, true);
    assert.equal(task.candidateSplitRoute, 'hub');
    assert.match(task.history.find((h) => h.stage === 'implement-done' && /coordinator hub/.test(h.detail || '')).detail, /already decompositions/);
  });
});

// The whole path for the incident shape: an over-scoped candidate -> the implement pass proposes a split -> routed to the hub at draft
// -> apply queues ordered adhoc children and hands back a coordinating parent (nothing blocks for a human at any step).
// applyCandidateSplitAsHub's real prose-formatting logic moved to the agent-manager-hub-tasks plugin (S4b of the hub-tasks
// extraction, 2026-09-25; see candidate-split-hub-route.js) -- core never imports it back, so this test registers a local fake
// filer, exactly the "local fake registration to test THIS file's own dispatch" pattern S4a already used elsewhere in this file
// for the moved file-decompose kinds. The fake reuses queueSubTasks (the real kernel primitive, still core) so the hub-serial
// labeling and stacked-branch/dependsOn wiring under test are the real thing, not a mock.
test('end to end: an oversized candidate is drafted as a hub-routed split and applied as ordered sub-tasks', async () => {
  const { setCandidateSplitHubFiler } = require('./candidate-split-hub-route.js');
  const { queueSubTasks } = require('./apply-adhoc-diff.js');
  setCandidateSplitHubFiler({
    applyCandidateSplitAsHub(task, pipelineDir) {
      const proposals = task.candidateSplitProposals || [];
      const subTasks = proposals.map((c, i) => {
        const sub = { title: c.title, rawText: `Part ${i + 1} of ${proposals.length}: ${c.title}` };
        if (i > 0) sub.after = i - 1;
        return sub;
      });
      const queued = queueSubTasks(subTasks, pipelineDir, task.id, task);
      return {
        coordinating: true,
        subTasks: queued.map((t) => ({ id: t.id, title: t.title, status: 'pending' })),
        hubSerial: queued.hubSerial,
        hubLabel: queued.hubLabel,
      };
    },
  });
  try {
    await withFixtureRepo(async (draftTask, dir) => {
      const task = forensicsTask('forensics-fix-e2e-hub-1', {});
      const result = await draftTask(task, { localCall: splitCall(SPLIT_JSON), withLockFn: async (d, fn) => fn() });
      assert.notEqual(result.blocked, true);
      assert.equal(task.status, 'needs-review');

      const { writeArtifact } = require('./lib/apply-core.js');
      const artifact = writeArtifact(task, dir, dir);
      assert.equal(artifact.coordinating, true);
      assert.deepEqual(artifact.subTasks.map((t) => t.title), ['HUB0001 · 1/2 · Extract the tile grid', 'HUB0001 · 2/2 · Extract the boundary projection']);

      const queued = fs.readdirSync(path.join(dir, 'queue', 'adhoc')).map((f) => JSON.parse(fs.readFileSync(path.join(dir, 'queue', 'adhoc', f), 'utf8')));
      assert.equal(queued.length, 2);
      assert.ok(queued.every((k) => k.promptContext.decomposedFrom === 'forensics-fix-e2e-hub-1'));
      assert.ok(queued.every((k) => k.stacked === undefined), 'separate tasks, no shared branch');
      const second = queued.find((k) => k.dependsOn);
      assert.match(second.promptContext.rawText, /Part 2 of 2/);
      assert.ok(second.dependsOn && second.dependsOn.length === 1);
    });
  } finally {
    setCandidateSplitHubFiler(null);
  }
});

test('draftTask does NOT route to the hub when the split is malformed -- it still blocks with the invalid-split reason', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = forensicsTask('forensics-fix-invalid-split-1', { splitDepth: 1, body: 'Split-Depth: 1\nFiles: src/a.js' });
    const oneOnly = JSON.stringify({ mode: 'split', candidates: [{ title: 'only one', problem: 'p', solution: 's', benefits: 'b' }] });
    await draftTask(task, { localCall: splitCall(oneOnly), withLockFn: async (dir, fn) => fn() });
    assert.equal(task.candidateSplitRoute, undefined);
    assert.equal(task.candidateSplitProposals, undefined);
    assert.ok(task.history.some((h) => h.stage === 'blocked'));
  });
});

test('AGENT_MANAGER_CANDIDATE_SPLIT_TO_HUB=false restores the old block for a split the recursion cap forbids', async () => {
  const prev = process.env.AGENT_MANAGER_CANDIDATE_SPLIT_TO_HUB;
  process.env.AGENT_MANAGER_CANDIDATE_SPLIT_TO_HUB = 'false';
  try {
    await withFixtureRepo(async (draftTask) => {
      const task = forensicsTask('forensics-fix-killswitch-1', { splitDepth: 1, body: 'Split-Depth: 1\nFiles: src/a.js' });
      await draftTask(task, { localCall: splitCall(SPLIT_JSON), withLockFn: async (dir, fn) => fn() });
      assert.equal(task.candidateSplitProposals, undefined);
      assert.match(task.history.find((h) => h.stage === 'blocked').detail, /already a one-level decomposition/);
    });
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_CANDIDATE_SPLIT_TO_HUB; else process.env.AGENT_MANAGER_CANDIDATE_SPLIT_TO_HUB = prev;
  }
});

test('draftTask: a stale split from a PRIOR attempt does not survive a redraft that produces a normal fix', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = forensicsTask('forensics-fix-stale-split-1', {});
    task.candidateSplitProposals = [{ title: 'old a', problem: 'p', solution: 's' }, { title: 'old b', problem: 'p', solution: 's' }];
    task.candidateSplitRoute = 'hub';
    await draftTask(task, { localCall: async () => ({ response: '[{"file":"src/a.js","find":"const a=1;","replace":"const a=2;"}]', degenerate: null, attempts: 1 }), withLockFn: async (dir, fn) => fn() });
    assert.equal(task.candidateSplitProposals, undefined);
    assert.equal(task.candidateSplitRoute, undefined);
  });
});

// --- generic premiseCheck hook (arch-import-premise-check.js's call site) --------------

test('draftTask blocks a split when the source\'s premiseCheck returns invalid-premise, and never sets candidateSplitProposals', async () => {
  await withFixtureRepo(async (draftTask) => {
    const { registerTaskSource, updateTaskSource, getRegisteredSource } = require('./task-source-registry.js');
    const p = require('./prompts.js');
    if (!getRegisteredSource('premise_check_test_source')) {
      registerTaskSource('premise_check_test_source', {
        priority: 80, next: () => null, candidateFulfillment: true,
        candidatesPath: () => require('./config.js').getConfig().archReviewCandidatesPath,
        candidateDocTitle: '# Test Candidates',
        premiseCheck: async () => ({ verdict: 'invalid-premise', reason: 'the named function returns one uniform shape everywhere' }),
      });
      updateTaskSource('premise_check_test_source', { buildPlanPrompt: p.archReviewPlanPrompt, buildImplementPrompt: p.archReviewImplementPrompt });
    }
    const task = {
      id: 'premise-check-split-1', domain: 'default', source: 'premise_check_test_source', title: 'test',
      promptContext: {
        candidateId: 'AC-8', title: 'x', files: ['src/review-task.js'],
        fetchedFiles: [{ path: 'src/review-task.js', content: 'function f(){ return {a:1}; }\n' }],
        body: 'Files: src/review-task.js',
      },
    };
    let n = 0;
    const localCall = async () => {
      n += 1;
      if (n === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      return { response: JSON.stringify({ mode: 'split', candidates: [
        { title: 'child a', problem: 'p1', solution: 's1', benefits: 'b1' },
        { title: 'child b', problem: 'p2', solution: 's2', benefits: 'b2' },
      ] }), degenerate: null, attempts: 1 };
    };
    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });
    assert.equal(task.candidateSplitProposals, undefined, 'no children created');
    assert.match(task.history.find((h) => h.stage === 'blocked').detail, /Invalid premise: the named function returns one uniform shape/);
  });
});

test('draftTask honors a split unchanged when the source has no premiseCheck registered (regression guard)', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = {
      id: 'arch-review-split-nopremise-1', domain: 'default', source: 'arch_review', title: 'test',
      promptContext: {
        candidateId: 'AC-6', title: 'x', files: ['src/apply-task.js'],
        fetchedFiles: [{ path: 'src/apply-task.js', content: 'function applyTask() {}\n' }],
        body: 'Files: src/apply-task.js',
      },
    };
    let n = 0;
    const localCall = async () => {
      n += 1;
      if (n === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      return { response: JSON.stringify({ mode: 'split', candidates: [
        { title: 'a', problem: 'p1', solution: 's1', benefits: 'b1' },
        { title: 'b', problem: 'p2', solution: 's2', benefits: 'b2' },
      ] }), degenerate: null, attempts: 1 };
    };
    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });
    assert.equal(task.candidateSplitProposals.length, 2);
    assert.equal(task.status, 'needs-review');
  });
});

test('draftTask honors a split when the source\'s premiseCheck returns ok', async () => {
  await withFixtureRepo(async (draftTask) => {
    const { registerTaskSource, updateTaskSource, getRegisteredSource } = require('./task-source-registry.js');
    const p = require('./prompts.js');
    if (!getRegisteredSource('premise_check_ok_source')) {
      registerTaskSource('premise_check_ok_source', {
        priority: 80, next: () => null, candidateFulfillment: true,
        candidatesPath: () => require('./config.js').getConfig().archReviewCandidatesPath,
        candidateDocTitle: '# Test Candidates',
        premiseCheck: async () => ({ verdict: 'ok' }),
      });
      updateTaskSource('premise_check_ok_source', { buildPlanPrompt: p.archReviewPlanPrompt, buildImplementPrompt: p.archReviewImplementPrompt });
    }
    const task = {
      id: 'premise-check-ok-split-1', domain: 'default', source: 'premise_check_ok_source', title: 'test',
      promptContext: {
        candidateId: 'AC-7', title: 'x', files: ['src/apply-task.js'],
        fetchedFiles: [{ path: 'src/apply-task.js', content: 'function applyTask() {}\n' }],
        body: 'Files: src/apply-task.js',
      },
    };
    let n = 0;
    const localCall = async () => {
      n += 1;
      if (n === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      return { response: JSON.stringify({ mode: 'split', candidates: [
        { title: 'a', problem: 'p1', solution: 's1', benefits: 'b1' },
        { title: 'b', problem: 'p2', solution: 's2', benefits: 'b2' },
      ] }), degenerate: null, attempts: 1 };
    };
    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });
    assert.equal(task.candidateSplitProposals.length, 2);
    assert.equal(task.status, 'needs-review');
  });
});

test('draftTask never calls premiseCheck when the split is already blocked by the recursion cap (cheapest check first)', async () => {
  await withFixtureRepo(async (draftTask) => {
    const { registerTaskSource, updateTaskSource, getRegisteredSource } = require('./task-source-registry.js');
    const p = require('./prompts.js');
    let premiseCheckCalls = 0;
    if (!getRegisteredSource('premise_check_depthcap_source')) {
      registerTaskSource('premise_check_depthcap_source', {
        priority: 80, next: () => null, candidateFulfillment: true,
        candidatesPath: () => require('./config.js').getConfig().archReviewCandidatesPath,
        candidateDocTitle: '# Test Candidates',
        premiseCheck: async () => { premiseCheckCalls += 1; return { verdict: 'invalid-premise', reason: 'should never run' }; },
      });
      updateTaskSource('premise_check_depthcap_source', { buildPlanPrompt: p.archReviewPlanPrompt, buildImplementPrompt: p.archReviewImplementPrompt });
    }
    const task = {
      id: 'premise-check-depthcap-1', domain: 'default', source: 'premise_check_depthcap_source', title: 'test',
      promptContext: {
        candidateId: 'AC-8', title: 'x', files: ['src/a.js'],
        fetchedFiles: [{ path: 'src/a.js', content: 'const a=1;\n' }],
        body: 'Split-Depth: 1\nFiles: src/a.js', splitDepth: 1,
      },
    };
    let n = 0;
    const localCall = async () => {
      n += 1;
      if (n === 1) return { response: 'plan', degenerate: null, attempts: 1 };
      return { response: JSON.stringify({ mode: 'split', candidates: [
        { title: 'a', problem: 'p', solution: 's', benefits: 'b' }, { title: 'b', problem: 'p', solution: 's', benefits: 'b' },
      ] }), degenerate: null, attempts: 1 };
    };
    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });
    assert.equal(premiseCheckCalls, 0, 'a split the recursion cap forbids is routed to the hub -- premiseCheck must not run (cheapest check first)');
    assert.equal(task.candidateSplitRoute, 'hub');
  });
});

test('draftTask honors a split when the source\'s premiseCheck throws (advisory -- never blocks a real split on its own failure)', async () => {
  await withFixtureRepo(async (draftTask) => {
    const { registerTaskSource, updateTaskSource, getRegisteredSource } = require('./task-source-registry.js');
    const p = require('./prompts.js');
    if (!getRegisteredSource('premise_check_throws_source')) {
      registerTaskSource('premise_check_throws_source', {
        priority: 80, next: () => null, candidateFulfillment: true,
        candidatesPath: () => require('./config.js').getConfig().archReviewCandidatesPath,
        candidateDocTitle: '# Test Candidates',
        premiseCheck: async () => { throw new Error('model call timed out'); },
      });
      updateTaskSource('premise_check_throws_source', { buildPlanPrompt: p.archReviewPlanPrompt, buildImplementPrompt: p.archReviewImplementPrompt });
    }
    const task = {
      id: 'premise-check-throws-1', domain: 'default', source: 'premise_check_throws_source', title: 'test',
      promptContext: {
        candidateId: 'AC-9', title: 'x', files: ['src/apply-task.js'],
        fetchedFiles: [{ path: 'src/apply-task.js', content: 'function applyTask() {}\n' }],
        body: 'Files: src/apply-task.js',
      },
    };
    let n = 0;
    const localCall = async () => {
      n += 1;
      if (n === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      return { response: JSON.stringify({ mode: 'split', candidates: [
        { title: 'a', problem: 'p1', solution: 's1', benefits: 'b1' },
        { title: 'b', problem: 'p2', solution: 's2', benefits: 'b2' },
      ] }), degenerate: null, attempts: 1 };
    };
    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });
    assert.equal(task.candidateSplitProposals.length, 2);
    assert.equal(task.status, 'needs-review');
  });
});

// --- generic postImplementCheck hook (function-length-grounding-check.js's call site) --
// A non-candidate-fulfillment source: postImplementCheck runs for ANY source that
// registers it, not just the five candidate-fulfillment ones premiseCheck is scoped to.

test('draftTask blocks a draft as a review rejection when the source\'s postImplementCheck returns ungrounded', async () => {
  await withFixtureRepo(async (draftTask) => {
    const { registerTaskSource, updateTaskSource, getRegisteredSource } = require('./task-source-registry.js');
    const p = require('./prompts.js');
    if (!getRegisteredSource('post_implement_check_ungrounded_source')) {
      registerTaskSource('post_implement_check_ungrounded_source', {
        priority: 80, next: () => null,
        postImplementCheck: async () => ({ verdict: 'ungrounded', reason: 'the real function never calls finalizePlanPass' }),
      });
      updateTaskSource('post_implement_check_ungrounded_source', { buildPlanPrompt: p.archReviewPlanPrompt, buildImplementPrompt: p.archReviewImplementPrompt });
    }
    const task = {
      id: 'post-implement-ungrounded-1', domain: 'default', source: 'post_implement_check_ungrounded_source', title: 'test',
      promptContext: { candidateId: 'AC-1', title: 'x', files: ['src/x.js'], fetchedFiles: [{ path: 'src/x.js', content: 'function f(){}\n' }], body: 'Files: src/x.js' },
    };
    let n = 0;
    const localCall = async () => {
      n += 1;
      if (n === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      return { response: 'a genuine-looking but ungrounded candidate', degenerate: null, attempts: 1 };
    };
    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });
    assert.equal(task.blockedStage, 'review');
    assert.match(task.blockedReason, /Ungrounded draft: the real function never calls finalizePlanPass/);
    assert.deepEqual(task.priorRejectionFeedback, [task.blockedReason]);
    assert.match(task.history.find((h) => h.stage === 'blocked').detail, /Ungrounded draft/);
  });
});

// 2026-09-06: postImplementCheck also accepts verdict:'invalid-premise' (src/candidate-
// premise-check.js), producing a DISTINCT blockedReason prefix from 'ungrounded' -- so
// blocked-task-classifiers.js can tell "the draft fabricated something" (model-side,
// worth a feedback-driven retry) apart from "the CANDIDATE's own premise is false"
// (retrying redrafts against the same false premise every time).
test('draftTask blocks a draft with an "Invalid premise:" prefix when the source\'s postImplementCheck returns invalid-premise', async () => {
  await withFixtureRepo(async (draftTask) => {
    const { registerTaskSource, updateTaskSource, getRegisteredSource } = require('./task-source-registry.js');
    const p = require('./prompts.js');
    if (!getRegisteredSource('post_implement_check_invalid_premise_source')) {
      registerTaskSource('post_implement_check_invalid_premise_source', {
        priority: 80, next: () => null,
        postImplementCheck: async () => ({ verdict: 'invalid-premise', reason: 'the AC-13a gate was never actually built' }),
      });
      updateTaskSource('post_implement_check_invalid_premise_source', { buildPlanPrompt: p.archReviewPlanPrompt, buildImplementPrompt: p.archReviewImplementPrompt });
    }
    const task = {
      id: 'post-implement-invalid-premise-1', domain: 'default', source: 'post_implement_check_invalid_premise_source', title: 'test',
      promptContext: { candidateId: 'AC-16', title: 'x', files: ['src/x.js'], fetchedFiles: [{ path: 'src/x.js', content: 'function f(){}\n' }], body: 'Files: src/x.js' },
    };
    let n = 0;
    const localCall = async () => {
      n += 1;
      if (n === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      return { response: 'a well-implemented guard against a nonexistent prerequisite', degenerate: null, attempts: 1 };
    };
    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });
    assert.equal(task.blockedStage, 'review');
    assert.match(task.blockedReason, /Invalid premise: the AC-13a gate was never actually built/);
    assert.doesNotMatch(task.blockedReason, /Ungrounded draft/);
    assert.deepEqual(task.priorRejectionFeedback, [task.blockedReason]);
  });
});

test('draftTask proceeds normally when the source\'s postImplementCheck returns ok', async () => {
  await withFixtureRepo(async (draftTask) => {
    const { registerTaskSource, updateTaskSource, getRegisteredSource } = require('./task-source-registry.js');
    const p = require('./prompts.js');
    if (!getRegisteredSource('post_implement_check_ok_source')) {
      registerTaskSource('post_implement_check_ok_source', {
        priority: 80, next: () => null,
        postImplementCheck: async () => ({ verdict: 'ok' }),
      });
      updateTaskSource('post_implement_check_ok_source', { buildPlanPrompt: p.archReviewPlanPrompt, buildImplementPrompt: p.archReviewImplementPrompt });
    }
    const task = {
      id: 'post-implement-ok-1', domain: 'default', source: 'post_implement_check_ok_source', title: 'test',
      promptContext: { candidateId: 'AC-1', title: 'x', files: ['src/x.js'], fetchedFiles: [{ path: 'src/x.js', content: 'function f(){}\n' }], body: 'Files: src/x.js' },
    };
    let n = 0;
    const localCall = async () => {
      n += 1;
      if (n === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      return { response: 'a well-grounded candidate', degenerate: null, attempts: 1 };
    };
    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });
    assert.equal(task.blockedStage, undefined);
    assert.equal(task.status, 'needs-review');
  });
});

// 2026-09-20, change-review-8c6fe80 (PF): attempt 1 blocked at the plan pass (blockedStage:'plan'); reject-retry-check requeued it
// with blockedStage/blockedReason deliberately left on the record (for the history). Attempts 2 and 3 then produced a good plan
// AND a good implement, but the post-critique `if (task.blockedStage)` check took the STALE stamp for a gate that fired in THIS run
// and returned the draft as blocked with attempt 1's reason -- burning both retries and escalating a healthy task to a human.
test('draftTask: a stale blockedStage/blockedReason from a PRIOR attempt does not block a draft whose passes all succeeded', async () => {
  await withFixtureRepo(async (draftTask) => {
    const { registerTaskSource, updateTaskSource, getRegisteredSource } = require('./task-source-registry.js');
    const p = require('./prompts.js');
    if (!getRegisteredSource('stale_blocked_state_source')) {
      registerTaskSource('stale_blocked_state_source', { priority: 80, next: () => null, postImplementCheck: async () => ({ verdict: 'ok' }) });
      updateTaskSource('stale_blocked_state_source', { buildPlanPrompt: p.archReviewPlanPrompt, buildImplementPrompt: p.archReviewImplementPrompt });
    }
    const task = {
      id: 'stale-blocked-state-1', domain: 'default', source: 'stale_blocked_state_source', title: 'test',
      promptContext: { candidateId: 'AC-1', title: 'x', files: ['src/x.js'], fetchedFiles: [{ path: 'src/x.js', content: 'function f(){}\n' }], body: 'Files: src/x.js' },
      blockedStage: 'plan', blockedReason: 'Plan pass degenerate: truncated', localRejectCount: 1,
      priorRejectionFeedback: ['A prior plan pass produced a degenerate (truncated or empty) plan ...'],
    };
    let n = 0;
    const localCall = async () => {
      n += 1;
      return n === 1 ? { response: 'a complete plan', degenerate: null, attempts: 1 } : { response: 'a well-grounded candidate', degenerate: null, attempts: 1 };
    };
    const result = await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });
    assert.notEqual(result.blocked, true, 'a fully successful draft must not come back blocked by a previous attempt\'s stamp');
    assert.equal(task.blockedStage, undefined);
    assert.equal(task.blockedReason, undefined);
    assert.equal(task.status, 'needs-review');
    assert.deepEqual(task.priorRejectionFeedback, ['A prior plan pass produced a degenerate (truncated or empty) plan ...'], 'the prior feedback the requeue captured is untouched');
    assert.equal(task.draftAttempts.at(-1).outcome, 'succeeded');
  });
});

test('draftTask keeps postImplementCheck warnings on the task (not blocked) and clears them on the next pass', async () => {
  await withFixtureRepo(async (draftTask) => {
    const { registerTaskSource, updateTaskSource, getRegisteredSource } = require('./task-source-registry.js');
    const p = require('./prompts.js');
    let warn = true;
    if (!getRegisteredSource('post_implement_check_warn_source')) {
      registerTaskSource('post_implement_check_warn_source', {
        priority: 80, next: () => null,
        postImplementCheck: async () => (warn ? { verdict: 'ok', warnings: ['symbol `resetResults` not found in the cited file(s)'] } : { verdict: 'ok' }),
      });
      updateTaskSource('post_implement_check_warn_source', { buildPlanPrompt: p.archReviewPlanPrompt, buildImplementPrompt: p.archReviewImplementPrompt });
    }
    const mk = (id) => ({
      id, domain: 'default', source: 'post_implement_check_warn_source', title: 'test',
      promptContext: { candidateId: 'AC-1', title: 'x', files: ['src/x.js'], fetchedFiles: [{ path: 'src/x.js', content: 'function f(){}\n' }], body: 'Files: src/x.js' },
    });
    const localCall = async () => ({ response: 'a candidate', degenerate: null, attempts: 1 });
    const task = mk('post-implement-warn-1');
    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });
    assert.equal(task.blockedStage, undefined);
    assert.equal(task.status, 'needs-review');
    assert.deepEqual(task.groundingWarnings, ['symbol `resetResults` not found in the cited file(s)']);
    assert.ok(task.history.some((e) => e.stage === 'grounding-warning'));
    warn = false;
    const redraft = mk('post-implement-warn-2');
    redraft.groundingWarnings = ['stale'];
    await draftTask(redraft, { localCall, withLockFn: async (dir, fn) => fn() });
    assert.equal(redraft.groundingWarnings, undefined);
  });
});

// 2026-09-19: the critique-time generic grounding check (deep-dive-grounding-check.js) flags a
// backticked filename (`legalContent.tsx`) whose extension never appears in any file's content.
// For candidateDocFormat sources (arch_discovery/arch_import) that is now a WARNING, not a block.
async function draftWithCitation(sourceName, extraReg, id) {
  let out;
  await withFixtureRepo(async (draftTask) => {
    const { registerTaskSource, updateTaskSource, getRegisteredSource } = require('./task-source-registry.js');
    const p = require('./prompts.js');
    if (!getRegisteredSource(sourceName)) {
      registerTaskSource(sourceName, { priority: 80, next: () => null, postImplementCheck: async () => ({ verdict: 'ok' }), ...extraReg });
      updateTaskSource(sourceName, { buildPlanPrompt: p.archReviewPlanPrompt, buildImplementPrompt: p.archReviewImplementPrompt });
    }
    const task = {
      id, domain: 'default', source: sourceName, title: 'test',
      promptContext: { candidateId: 'AC-1', title: 'x', files: [{ path: 'src/legalContent.tsx', degree: 1, content: "import { a } from './other';\nexport const B = 1;\n" }], fetchedFiles: [{ path: 'src/x.js', content: 'function f(){}\n' }], body: 'Files: src/x.js' },
    };
    let n = 0;
    const localCall = async () => {
      n += 1;
      if (n === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      return { response: 'Problem: `legalContent.tsx` duplicates the label list.', degenerate: null, attempts: 1 };
    };
    const saved = process.env.AGENT_MANAGER_SYMBOL_CHECK_BLOCKING;
    delete process.env.AGENT_MANAGER_SYMBOL_CHECK_BLOCKING;
    try { await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() }); } finally {
      if (saved !== undefined) process.env.AGENT_MANAGER_SYMBOL_CHECK_BLOCKING = saved;
    }
    out = task;
  });
  return out;
}

test('critique-time grounding: an arch-style (candidateDocFormat) draft citing a filename is WARNED, not blocked', async () => {
  const task = await draftWithCitation('critique_warn_arch_like', { candidateDocFormat: true }, 'critique-warn-1');
  assert.equal(task.blockedStage, undefined);
  assert.notEqual(task.critiqueOutcome, 'grounding-failed');
  assert.ok((task.groundingWarnings || []).some((w) => /critique-time grounding check/.test(w) && /legalContent\.tsx/.test(w)), JSON.stringify(task.groundingWarnings));
  assert.ok(task.history.some((e) => e.stage === 'grounding-warning'));
});

test('critique-time grounding: a NON-candidateDocFormat source with the same draft is still blocked (unchanged)', async () => {
  const task = await draftWithCitation('critique_block_non_arch', {}, 'critique-block-1');
  assert.equal(task.critiqueOutcome, 'grounding-failed');
  assert.equal(task.blockedStage, 'review');
  assert.match(task.blockedReason, /legalContent\.tsx/);
});

// 2026-12-20: one correction attempt before an ungrounded deep-dive draft is blocked (src/lib/grounding-correction.js).
async function draftWithCorrection(id, implementResponses) {
  let out; const prompts = [];
  await withFixtureRepo(async (draftTask) => {
    const { registerTaskSource, updateTaskSource, getRegisteredSource } = require('./task-source-registry.js');
    const p = require('./prompts.js');
    if (!getRegisteredSource('correction_source')) {
      registerTaskSource('correction_source', { priority: 80, next: () => null, apply: () => {}, postImplementCheck: async () => ({ verdict: 'ok' }) });
      updateTaskSource('correction_source', { buildPlanPrompt: p.archReviewPlanPrompt, buildImplementPrompt: p.archReviewImplementPrompt });
    }
    const task = { id, domain: 'default', source: 'correction_source', title: 'test',
      promptContext: { candidateId: 'AC-1', title: 'x', files: [{ path: 'src/a.js', degree: 1, content: 'const x = 1;\n' }], fetchedFiles: [{ path: 'src/a.js', content: 'const x = 1;\n' }], body: 'Files: src/a.js' } };
    let n = 0;
    const localCall = async ({ prompt }) => {
      prompts.push(prompt); n += 1;
      if (n === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      if (/NOT in it/.test(prompt)) return { response: implementResponses.shift(), degenerate: null, attempts: 1 };
      return { response: 'Problem: `mock.timers` is misused.', degenerate: null, attempts: 1 };
    };
    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });
    out = task;
  });
  return { task: out, prompts };
}

test('ungrounded citations get ONE correction attempt naming the names; a clean revision is kept and not blocked', async () => {
  const { task, prompts } = await draftWithCorrection('correct-1', ['Problem: the timer is misused.']);
  assert.notEqual(task.critiqueOutcome, 'grounding-failed', task.blockedReason);
  assert.equal(task.blockedStage, undefined);
  assert.equal(prompts.filter((p) => /NOT in it/.test(p) && /`mock\.timers`/.test(p)).length, 1);
  assert.ok(task.history.some((e) => /grounding correction.*recheck passed/.test(String(e.detail || e.message || e.note || ''))), JSON.stringify(task.history.map((e) => e.stage)));
});

test('a revision that still cites an ungrounded name is blocked with a single Ungrounded draft message and no second attempt', async () => {
  const { task, prompts } = await draftWithCorrection('correct-2', ['Problem: still `mock.timers`.']);
  assert.equal(task.critiqueOutcome, 'grounding-failed');
  assert.equal(task.blockedStage, 'review');
  assert.match(task.blockedReason, /^Ungrounded draft: .*mock\.timers/);
  assert.equal(prompts.filter((p) => /NOT in it/.test(p)).length, 1);
});

test('draftTask proceeds normally when the source has no postImplementCheck registered (regression guard)', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = {
      id: 'post-implement-none-1', domain: 'default', source: 'observability_review', title: 'test',
      promptContext: { candidateId: 'AC-1', title: 'x', files: ['src/x.js'], fetchedFiles: [{ path: 'src/x.js', content: 'function f(){}\n' }], body: 'Files: src/x.js' },
    };
    let n = 0;
    const localCall = async () => {
      n += 1;
      if (n === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      return { response: 'a candidate', degenerate: null, attempts: 1 };
    };
    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });
    assert.equal(task.blockedStage, undefined);
    assert.equal(task.status, 'needs-review');
  });
});

test('draftTask proceeds normally when the source\'s postImplementCheck throws (advisory -- never blocks a real draft on its own failure)', async () => {
  await withFixtureRepo(async (draftTask) => {
    const { registerTaskSource, updateTaskSource, getRegisteredSource } = require('./task-source-registry.js');
    const p = require('./prompts.js');
    if (!getRegisteredSource('post_implement_check_throws_source')) {
      registerTaskSource('post_implement_check_throws_source', {
        priority: 80, next: () => null,
        postImplementCheck: async () => { throw new Error('model call timed out'); },
      });
      updateTaskSource('post_implement_check_throws_source', { buildPlanPrompt: p.archReviewPlanPrompt, buildImplementPrompt: p.archReviewImplementPrompt });
    }
    const task = {
      id: 'post-implement-throws-1', domain: 'default', source: 'post_implement_check_throws_source', title: 'test',
      promptContext: { candidateId: 'AC-1', title: 'x', files: ['src/x.js'], fetchedFiles: [{ path: 'src/x.js', content: 'function f(){}\n' }], body: 'Files: src/x.js' },
    };
    let n = 0;
    const localCall = async () => {
      n += 1;
      if (n === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      return { response: 'a candidate', degenerate: null, attempts: 1 };
    };
    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });
    assert.equal(task.blockedStage, undefined);
    assert.equal(task.status, 'needs-review');
  });
});

// --- deep_dive's real, wired postImplementCheck (deep-dive-grounding-check.js) ---------
// Unlike the synthetic test sources above, deep_dive is registered for real by
// task-sources.js (required directly in withFixtureRepo, not a hygiene stub) -- this
// proves the actual production wiring, not just the generic hook mechanism in isolation.

test('draftTask blocks deep_dive as a review rejection when the write-up cites a class name absent from the real community files', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = {
      id: 'deep-dive-wiring-test-1', domain: 'default', source: 'deep_dive', title: 'test',
      promptContext: {
        projectName: 'deepset-ai/haystack', communityId: 'c1', communityName: 'converters',
        files: [{ path: 'haystack/components/converters/txt.py', degree: 3, content: 'class TextFileToDocument:\n    pass\n' }],
      },
    };
    let n = 0;
    const localCall = async () => {
      n += 1;
      if (n === 1) return { response: '1. Use `TextFileToDocument` as-is.', degenerate: null, attempts: 1 };
      return {
        response: '### ITEM: reuse the converter\nCommunity: converters\nFiles: haystack/components/converters/txt.py\nRating: Use\nRationale: The `TextFileConverter` class converts text files into Documents.',
        degenerate: null, attempts: 1,
      };
    };
    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });
    assert.equal(task.blockedStage, 'review');
    assert.match(task.blockedReason, /Ungrounded draft:.*TextFileConverter/);
  });
});

test('draftTask proceeds normally for a deep_dive write-up that is genuinely grounded in the real community files', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = {
      id: 'deep-dive-wiring-test-2', domain: 'default', source: 'deep_dive', title: 'test',
      promptContext: {
        projectName: 'deepset-ai/haystack', communityId: 'c1', communityName: 'converters',
        files: [{ path: 'haystack/components/converters/txt.py', degree: 3, content: 'class TextFileToDocument:\n    pass\n' }],
      },
    };
    let n = 0;
    const localCall = async () => {
      n += 1;
      if (n === 1) return { response: '1. Use `TextFileToDocument` as-is.', degenerate: null, attempts: 1 };
      return {
        response: '### ITEM: reuse the converter\nCommunity: converters\nFiles: haystack/components/converters/txt.py\nRating: Use\nRationale: The `TextFileToDocument` class converts text files into Documents.',
        degenerate: null, attempts: 1,
      };
    };
    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });
    assert.equal(task.blockedStage, undefined);
    assert.equal(task.status, 'needs-review');
  });
});

test('draftTask blocks a candidate-fulfillment source that says mode "split" but does not follow through with well-formed sub-candidates', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = {
      id: 'arch-review-split-test-2', domain: 'default', source: 'arch_review', title: 'test',
      promptContext: {
        candidateId: 'AC-5', title: 'x', files: ['src/apply-task.js'],
        fetchedFiles: [{ path: 'src/apply-task.js', content: 'function applyTask() {}\n' }],
        body: 'Files: src/apply-task.js',
      },
    };

    let callCount = 0;
    const localCall = async () => {
      callCount += 1;
      if (callCount === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      return { response: JSON.stringify({ mode: 'split', candidates: [{ title: 'Only one' }] }), degenerate: null, attempts: 1 };
    };

    const result = await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });

    assert.equal(result.blocked, true);
    assert.match(result.blockedReason, /at least 2/);
  });
});

test('parseCandidateSplit tags a too-few split with tooFew and the counts, but not a truncated-JSON one', () => {
  const { parseCandidateSplit } = require('./local-draft.js');
  const one = parseCandidateSplit(JSON.stringify({ mode: 'split', candidates: [{ title: 'Only one', problem: 'p', solution: 's' }] }));
  assert.equal(one.tooFew, true);
  assert.equal(one.usable, 1);
  assert.equal(one.proposed, 1);
  const none = parseCandidateSplit(JSON.stringify({ mode: 'split', candidates: [{ title: 'a' }, { title: 'b' }] }));
  assert.equal(none.tooFew, true);
  assert.equal(none.usable, 0);
  assert.equal(none.proposed, 2);
  const truncated = parseCandidateSplit('{"mode": "split", "candidates": [{"title": "cut off');
  assert.equal(truncated.invalid, true);
  assert.equal(truncated.tooFew, undefined, 'a truncated split is a different failure and keeps its own reason');
});

function splitTooFewTask(id, extra = {}) {
  return {
    id, domain: 'default', source: 'arch_review', title: 'test',
    promptContext: { candidateId: 'AC-180', title: 'x', files: ['src/apply-task.js'], fetchedFiles: [{ path: 'src/apply-task.js', content: 'function applyTask() {}\n' }], body: 'Files: src/apply-task.js' },
    ...extra,
  };
}
const ONE_CHILD = JSON.stringify({ mode: 'split', candidates: [{ title: 'Only one', files: 'a.js, b.js', problem: 'p', solution: 's' }] });
const TWO_CHILDREN = JSON.stringify({ mode: 'split', candidates: [
  { title: 'Create the module', files: 'src/new.js', problem: 'p1', solution: 's1' },
  { title: 'Rewire the original', files: 'src/apply-task.js', problem: 'p2', solution: 's2', dependsOn: 0 },
] });

test('draftTask retries a one-child candidate split once with the one-file-per-piece rule and accepts a real 2-piece answer', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = splitTooFewTask('split-too-few-1');
    const prompts = [];
    let n = 0;
    const localCall = async ({ prompt } = {}) => { n += 1; prompts.push(String(prompt)); return n === 1 ? { response: 'plan text', degenerate: null, attempts: 1 } : { response: n === 2 ? ONE_CHILD : TWO_CHILDREN, degenerate: null, attempts: 1 }; };
    const result = await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });
    assert.notEqual(result.blocked, true);
    assert.equal(task.candidateSplitProposals.length, 2);
    assert.equal(task.splitTooFewRetried, true);
    assert.equal(task.history.filter((h) => h.stage === 'implement-retry').length, 1);
    assert.match(prompts[prompts.length - 1], /AT LEAST 2 sub-candidates.*exactly ONE file/s);
    assert.ok(task.priorRejectionFeedback.some((f) => /only 1 of 1 sub-candidate/.test(f)));
  });
});

test('draftTask retries the too-few split only ONCE and then blocks as before; an already-retried task is not retried again', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = splitTooFewTask('split-too-few-2');
    let n = 0;
    const localCall = async () => { n += 1; return n === 1 ? { response: 'plan text', degenerate: null, attempts: 1 } : { response: ONE_CHILD, degenerate: null, attempts: 1 }; };
    const result = await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });
    assert.equal(result.blocked, true);
    assert.match(result.blockedReason, /at least 2/);
    assert.equal(task.history.filter((h) => h.stage === 'implement-retry').length, 1, 'exactly one retry');
    const again = splitTooFewTask('split-too-few-3', { splitTooFewRetried: true });
    let m = 0;
    const localCall2 = async () => { m += 1; return m === 1 ? { response: 'plan text', degenerate: null, attempts: 1 } : { response: ONE_CHILD, degenerate: null, attempts: 1 }; };
    const r2 = await draftTask(again, { localCall: localCall2, withLockFn: async (dir, fn) => fn() });
    assert.equal(r2.blocked, true);
    assert.equal((again.history || []).filter((h) => h.stage === 'implement-retry').length, 0, 'the flag stops a second retry');
  });
});

test('draftTask retries the implement call once when a candidate-fulfillment source writes an unverifiable find, and accepts the corrected retry', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'x.js'), 'function real() {\n  return 1;\n}\n');
    const task = {
      id: 'obs-fix-test-1', domain: 'default', source: 'observability_fix', title: 'test',
      promptContext: {
        candidateId: 'AC-1', title: 'x', files: ['src/x.js'],
        fetchedFiles: [{ path: 'src/x.js', content: 'function real() {\n  return 1;\n}\n' }],
        body: 'Files: src/x.js',
      },
    };

    let callCount = 0;
    const localCall = async () => {
      callCount += 1;
      if (callCount === 1) return { response: 'plan text', degenerate: null, attempts: 1 }; // plan
      if (callCount === 2) return { response: JSON.stringify({ mode: 'edit', file: 'src/x.js', find: 'fabricated text not in file', replace: 'x' }), degenerate: null, attempts: 1 }; // implement, bad find
      if (callCount === 3) return { response: JSON.stringify({ mode: 'edit', file: 'src/x.js', find: 'return 1;', replace: 'return 2;' }), degenerate: null, attempts: 1 }; // retry, good find
      return { response: 'NO ISSUES FOUND', degenerate: null, attempts: 1 }; // critique
    };

    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });

    assert.equal(callCount, 4, 'plan, bad implement, retried implement, critique -- no infinite loop');
    const parsed = JSON.parse(task.implementResponse);
    assert.equal(parsed.find, 'return 1;', 'the corrected retry response must win, not the original fabricated one');
    assert.match(task.history.find((h) => h.stage === 'implement-done').detail, /retried once/);
  });
});

// 2026-09-10, brain-dump bd-1788748625403 ("before spending a second implement attempt
// on an observability_fix requeue, feed the prior rejection reason"): the correction text
// built for the inline find-string retry above used to be discarded once that retry
// succeeded -- if THIS candidate is later rejected by critique/review and
// reject-retry-check.js redrafts it from scratch, the fresh attempt had no memory of the
// mistake it already made once. It must survive onto task.priorRejectionFeedback so
// prompts.js's priorRejectionBlock() folds it into the next attempt as a hard constraint.
test('draftTask pushes the find-string correction onto task.priorRejectionFeedback so it survives a later full redraft', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = {
      id: 'obs-fix-test-feedback', domain: 'default', source: 'observability_fix', title: 'test',
      promptContext: {
        candidateId: 'AC-1', title: 'x', files: ['src/x.js'],
        fetchedFiles: [{ path: 'src/x.js', content: 'function real() {\n  return 1;\n}\n' }],
        body: 'Files: src/x.js',
      },
    };

    let callCount = 0;
    const localCall = async () => {
      callCount += 1;
      if (callCount === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      if (callCount === 2) return { response: JSON.stringify({ mode: 'edit', file: 'src/x.js', find: 'fabricated text not in file', replace: 'x' }), degenerate: null, attempts: 1 };
      if (callCount === 3) return { response: JSON.stringify({ mode: 'edit', file: 'src/x.js', find: 'return 1;', replace: 'return 2;' }), degenerate: null, attempts: 1 };
      return { response: 'NO ISSUES FOUND', degenerate: null, attempts: 1 };
    };

    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });

    assert.equal(task.priorRejectionFeedback.length, 1, 'exactly one correction pushed, for the one inline retry');
    assert.match(task.priorRejectionFeedback[0], /ALREADY EXISTS in the file's real content|does not appear verbatim/, 'the pushed text is the real find-string correction message');
  });
});

// Second Brain [[dspy-refine]] research, 2026-09-08: same diversify-on-retry principle as
// the plan re-roll above, applied to the implement-retry call site (local-draft.js's own
// explicitly-named retry path).
test('draftTask samples the implement-retry call at RETRY_TEMPERATURE, not the first implement attempt\'s temperature', async () => {
  await withFixtureRepo(async (draftTask) => {
    const { RETRY_TEMPERATURE } = require('./local-draft.js');
    const task = {
      id: 'obs-fix-test-temp', domain: 'default', source: 'observability_fix', title: 'test',
      promptContext: {
        candidateId: 'AC-1', title: 'x', files: ['src/x.js'],
        fetchedFiles: [{ path: 'src/x.js', content: 'function real() {\n  return 1;\n}\n' }],
        body: 'Files: src/x.js',
      },
    };

    const temps = [];
    let callCount = 0;
    const localCall = async (opts) => {
      callCount += 1;
      temps.push(opts.temperature);
      if (callCount === 1) return { response: 'plan text', degenerate: null, attempts: 1 }; // plan
      if (callCount === 2) return { response: JSON.stringify({ mode: 'edit', file: 'src/x.js', find: 'fabricated text not in file', replace: 'x' }), degenerate: null, attempts: 1 }; // implement, bad find
      if (callCount === 3) return { response: JSON.stringify({ mode: 'edit', file: 'src/x.js', find: 'return 1;', replace: 'return 2;' }), degenerate: null, attempts: 1 }; // retry, good find
      return { response: 'NO ISSUES FOUND', degenerate: null, attempts: 1 }; // critique
    };

    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });

    assert.equal(temps[1], 0.4, 'the first (bad) implement attempt stays at the normal temperature');
    assert.equal(temps[2], RETRY_TEMPERATURE, 'the implement-retry (a genuine same-input retry) must diversify');
  });
});

test('draftTask does not retry a candidate-fulfillment source whose find string verifies correctly the first time', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'x.js'), 'function real() {\n  return 1;\n}\n');
    const task = {
      id: 'obs-fix-test-2', domain: 'default', source: 'observability_fix', title: 'test',
      promptContext: {
        candidateId: 'AC-2', title: 'x', files: ['src/x.js'],
        fetchedFiles: [{ path: 'src/x.js', content: 'function real() {\n  return 1;\n}\n' }],
        body: 'Files: src/x.js',
      },
    };

    let callCount = 0;
    const localCall = async () => {
      callCount += 1;
      if (callCount === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      if (callCount === 2) return { response: JSON.stringify({ mode: 'edit', file: 'src/x.js', find: 'return 1;', replace: 'return 2;' }), degenerate: null, attempts: 1 };
      return { response: 'NO ISSUES FOUND', degenerate: null, attempts: 1 }; // critique
    };

    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });

    assert.equal(callCount, 3, 'plan, implement, critique -- correct on the first try, no retry burned');
  });
});

// 2026-09-16: recovering a real approved-but-lost fix -- see draft-file-guard.js's own
// header and local-draft.js's own inline comment on this guard for the incident (a
// prior approved branch wiring this exact guard was applied but never merged, and the
// branch was later lost -- the standalone src/draft-file-guard.js module survived, this
// wiring did not).
test('draftTask blocks BEFORE critique when a candidate-fulfillment implement response names a file that does not exist in the repo', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'x.js'), 'function real() {\n  return 1;\n}\n');
    const task = {
      id: 'obs-fix-guard-phantom-file', domain: 'default', source: 'observability_fix', title: 'test',
      promptContext: {
        candidateId: 'AC-9', title: 'x', files: ['src/x.js'],
        fetchedFiles: [{ path: 'src/x.js', content: 'function real() {\n  return 1;\n}\n' }],
        body: 'Files: src/x.js',
      },
    };

    let callCount = 0;
    const localCall = async () => {
      callCount += 1;
      if (callCount === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      // implement cites a phantom file, not src/x.js -- must never reach critique
      return { response: JSON.stringify({ mode: 'edit', file: 'src/phantom-does-not-exist.js', find: 'x', replace: 'y' }), degenerate: null, attempts: 1 };
    };

    const result = await draftTask(task, { localCall, withLockFn: async (d, fn) => fn() });

    assert.equal(callCount, 2, 'plan + implement only -- the guard must block before a third (critique) call');
    assert.equal(result.blocked, true);
    assert.match(result.blockedReason, /missing-file: src\/phantom-does-not-exist\.js/);
  });
});

test('draftTask does NOT run the phantom-file guard for a non-candidateFulfillment source (deep_dive) even when its Files: line cites an external path', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = {
      id: 'deep-dive-guard-scope-test', domain: 'default', source: 'deep_dive', title: 'test',
      promptContext: {
        projectName: 'external/project', communityId: 'c1', communityName: 'stuff',
        files: [{ path: 'lib/real.py', degree: 1, content: 'def real():\n    pass\n' }],
      },
    };
    let n = 0;
    const localCall = async () => {
      n += 1;
      if (n === 1) return { response: '1. Use `real`.', degenerate: null, attempts: 1 };
      // cites an external-project path that will never exist under agent-manager's own
      // repoRoot -- must not be treated as a fabrication for a recommendation-stage source
      return {
        response: '### ITEM: reuse it\nCommunity: stuff\nFiles: lib/real.py\nRating: Use\nRationale: it works.',
        degenerate: null, attempts: 1,
      };
    };
    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });
    assert.equal(task.blockedStage, undefined, 'deep_dive is not a candidateFulfillment source -- the guard must not apply to it at all');
    assert.equal(task.status, 'needs-review');
  });
});

// AC-20 (pipeline_forensics_fix): a candidate-fulfillment implement response that is
// neither a real JSON diff nor a FALSE POSITIVE line is prose/hedging that would
// otherwise sail into critique and a full review-vote cycle before finally being
// rejected there for the same reason. One bounded retry, same shape as the other
// implement-stage retries in this file.
test('draftTask retries once when a candidate-fulfillment implement response is neither JSON nor a FALSE POSITIVE line', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = {
      id: 'obs-fix-noncompliant-1', domain: 'default', source: 'observability_fix', title: 'test',
      promptContext: {
        candidateId: 'AC-1', title: 'x', files: ['src/x.js'],
        fetchedFiles: [{ path: 'src/x.js', content: 'function real() {\n  return 1;\n}\n' }],
        body: 'Files: src/x.js',
      },
    };

    let callCount = 0;
    const localCall = async () => {
      callCount += 1;
      if (callCount === 1) return { response: 'plan text', degenerate: null, attempts: 1 }; // plan
      if (callCount === 2) return { response: 'I think this line might be a problem but I am not fully sure how to fix it.', degenerate: null, attempts: 1 }; // implement, non-compliant prose
      if (callCount === 3) return { response: 'FALSE POSITIVE -- the code is already correct.', degenerate: null, attempts: 1 }; // retry, compliant
      return { response: 'NO ISSUES FOUND', degenerate: null, attempts: 1 }; // critique
    };

    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });

    assert.equal(callCount, 4, 'plan, non-compliant implement, retried implement, critique -- no infinite loop');
    assert.equal(task.implementResponse, 'FALSE POSITIVE -- the code is already correct.', 'the compliant retry response must win');
    assert.match(task.history.find((h) => h.stage === 'implement-retry').detail, /non-compliant output/);
  });
});

test('draftTask does NOT retry when a candidate-fulfillment implement response is non-compliant twice in a row (bounded to one retry)', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = {
      id: 'obs-fix-noncompliant-2', domain: 'default', source: 'observability_fix', title: 'test',
      promptContext: {
        candidateId: 'AC-1', title: 'x', files: ['src/x.js'],
        fetchedFiles: [{ path: 'src/x.js', content: 'function real() {\n  return 1;\n}\n' }],
        body: 'Files: src/x.js',
      },
    };

    let callCount = 0;
    const localCall = async () => {
      callCount += 1;
      if (callCount === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      if (callCount === 2) return { response: 'still just prose, no JSON here', degenerate: null, attempts: 1 };
      if (callCount === 3) return { response: 'still prose on the retry too', degenerate: null, attempts: 1 };
      return { response: 'NO ISSUES FOUND', degenerate: null, attempts: 1 };
    };

    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });

    assert.equal(callCount, 4, 'plan, implement, one retry, critique -- never a second retry');
    assert.equal(task.implementResponse, 'still prose on the retry too');
  });
});

test('draftTask does NOT retry an advisoryProse source\'s normal candidate write-up (not a JSON/FALSE-POSITIVE shape by design)', async () => {
  await withFixtureRepo(async (draftTask) => {
    const { updateTaskSource } = require('./task-source-registry.js');
    updateTaskSource('observability_review', { advisoryProse: true });
    const task = {
      id: 'obs-review-prose-1', domain: 'default', source: 'observability_review', title: 'test',
      promptContext: { candidateId: 'AC-1', title: 'x', files: ['src/x.js'], body: 'Files: src/x.js' },
    };

    let callCount = 0;
    const localCall = async () => {
      callCount += 1;
      if (callCount === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      // A normal advisoryProse candidate write-up -- neither JSON nor 'FALSE POSITIVE'.
      return { response: '### AC-1\nProblem: x\nSolution: y', degenerate: null, attempts: 1 };
    };

    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });

    assert.equal(callCount, 2, 'plan + implement only -- no spurious retry, and no critique call for an advisoryProse source');
    assert.equal(task.implementResponse, '### AC-1\nProblem: x\nSolution: y');
  });
});

test('labelFor(task) returning undefined (LOCAL_MODEL unset) is treated as local, not a crash', async () => {
  await withFixtureRepo(async (draftTask) => {
    delete process.env.LOCAL_MODEL; // the exact edge case local-client.js's own fallback-removal fix made newly possible
    const { calls, withLockFn } = spyLock();
    const task = { id: 'default-test-2', domain: 'default', source: 'brain_dump_sort', title: 'test', promptContext: { rawText: 'x', tags: [] } };

    await assert.doesNotReject(draftTask(task, {
      localCall: fakeLocalCall(JSON.stringify({ category: 'idea', secondBrainPath: 'x.md', tags: [], actionable: false, rationale: 'r' })),
      withLockFn,
    }));

    assert.ok(calls.length > 0, 'an unresolved (undefined) label must default to "treat as local, lock" -- not silently skip locking');
  });
});

// 2026-08-24 (pipeline hardening): root-caused live -- EVERY brain_dump_sort draft
// failed outright with "Ollama HTTP 400: \"qwen2.5:3b\" does not support thinking" for
// as long as the brain-dump-cheap-local model profile existed, because every call site
// in draftTask() unconditionally passed think:true (or think:!hasFixedLiterals) with no
// way for a profile's model choice to override it.
test('a task whose model profile sets think:false never requests thinking, even though the call sites default to true', async () => {
  await withFixtureRepo(async (draftTask) => {
    const seenThinkValues = [];
    const localCall = async (opts) => {
      seenThinkValues.push(opts.think);
      if (seenThinkValues.length === 1) return { response: '1. about x\n2. reference\n3. Ideas\n4. Ideas/x.md\n5. none apply\n6. no', degenerate: null, attempts: 1 };
      return { response: JSON.stringify({ category: 'idea', secondBrainPath: 'Ideas/x.md', tags: [], actionable: false, rationale: 'r' }), degenerate: null, attempts: 1 };
    };
    const task = { id: 'brain-dump-think-test', domain: 'default', source: 'brain_dump_sort', title: 'test', promptContext: { rawText: 'x', tags: [] } };

    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });

    assert.ok(seenThinkValues.length >= 2, 'expected at least a plan and an implement call');
    assert.ok(seenThinkValues.every((v) => v === false), `every call for a think:false-profiled task must request think:false, got: ${JSON.stringify(seenThinkValues)}`);
  });
});

test('a task with NO model profile still defaults to think:true, unaffected by the brain-dump-cheap-local fix', async () => {
  await withFixtureRepo(async (draftTask) => {
    const seenThinkValues = [];
    const localCall = async (opts) => {
      seenThinkValues.push(opts.think);
      return { response: JSON.stringify({ category: 'idea', secondBrainPath: 'Ideas/x.md', tags: [], actionable: false, rationale: 'r' }), degenerate: null, attempts: 1 };
    };
    // trouble_log has no registered modelProfile -- ordinary default-tier local source.
    const task = { id: 'no-profile-think-test', domain: 'default', source: 'trouble_log', title: 'test', promptContext: {} };

    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() }).catch(() => {});

    assert.ok(seenThinkValues.length > 0, 'expected at least one real call');
    assert.ok(seenThinkValues.every((v) => v === true), `a task with no model profile must keep the existing think:true default, got: ${JSON.stringify(seenThinkValues)}`);
  });
});

// 2026-08-25 ("look for other opportunities" to shave draft-side time): critique+revision
// is skipped entirely for an advisoryProse source -- measured against real historical
// data first (observability_review/performance_review: critique was a no-op, either "NO
// ISSUES FOUND" or the critique call itself degenerating, 90.9%/94.9% of the time,
// 12.2 combined hours of real wall-clock time for a self-review pass whose own output
// almost never mattered). staleness_audit is also advisoryProse:true and, unlike
// observability_review/performance_review, is already registered in task-sources.js's own
// base set this fixture loads -- no custom source registration needed.
// 2026-09 (HUB0016 2/2): the pre-dispatch gate (deterministic-recheck-registry.js's
// sequential-await-in-loop detector, fan-out = 'archive') is wired into draftTask BEFORE
// the plan/implement cycle starts -- an 'archive' verdict must skip every model call.
// Uses staleness_audit (already in task-sources.js's base set this fixture loads) rather
// than performance_review, so no "Cannot update unregistered task source" crash at
// task-source-registry.js:114 (the prior attempt's failure).
// 2026-10-07: the gate's archive verdict used to return {status:'archived'}, which scripts/local-worker.sh does not route, so the
// task reached review/ with an EMPTY draft and looped to needs-clarification (39 TaxHarvest tasks). It is now a model-free FALSE
// POSITIVE draft concluded like any other, so it flows to review and the source's own apply() records the suppression.
const GATE_FANOUT_CODE = 'const results = await Promise.all(items.map(async (item) => process(item)));';
const GATE_NO_AWAIT_CODE = 'for (const row of rows) {\n  total += row.amount;\n}';
const GATE_SYNC_IO_CODE = 'function init() {\n  for (let i = 0; i < 3; i++) {\n    const t = fs.readFileSync(paths[i]);\n  }\n}';

test('draftTask turns a pre-dispatch gate archive verdict into a model-free FALSE POSITIVE draft ready for review', async () => {
  await withFixtureRepo(async (draftTask) => {
    let callCount = 0;
    const localCall = async () => { callCount += 1; return { response: 'must never be called', degenerate: null, attempts: 1 }; };
    const task = {
      id: 'pre-dispatch-gate-test', domain: 'default', source: 'staleness_audit', title: 'test',
      promptContext: { ruleId: 'sequential-await-in-loop', flaggedCode: GATE_FANOUT_CODE },
    };

    const result = await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });

    assert.equal(result.succeeded, true);
    assert.notEqual(result.blocked, true);
    assert.equal(result.gateVerdict, 'false-positive');
    assert.match(result.reason, /fan-out \(parallel\)/, "the reason must be the detector's own");
    assert.equal(callCount, 0, 'a gate verdict must skip the entire plan/implement/critique cycle -- zero model calls');
    assert.equal(task.status, 'needs-review', 'concluded like any draft so the worker files it to review/');
    assert.match(task.implementResponse, /^FALSE POSITIVE\n\n/);
    assert.match(task.implementResponse, /sequential-await-in-loop/);
    assert.match(task.implementResponse, /fan-out \(parallel\)/);
    assert.match(task.implementResponse, /Promise\.all/, 'quotes the flagged code it examined');
    assert.equal(task.critiqueOutcome, 'no-issues');
    assert.equal(task.preDispatchGate.verdict, 'archive');
    for (const stage of ['pre-dispatch-gate', 'plan-done', 'implement-done', 'critique-done', 'draft-done', 'needs-review']) {
      assert.ok(task.history.some((h) => h.stage === stage), `${stage} history event`);
    }
  });
});

test('the gate draft covers a snippet with no await, the sync-io-in-loop gate, and a task with no snippet text', async () => {
  await withFixtureRepo(async (draftTask) => {
    const cases = [
      ['sequential-await-in-loop', GATE_NO_AWAIT_CODE, /No await expression found/],
      ['sync-io-in-loop', GATE_SYNC_IO_CODE, /Bounded \(<=10\) loop in startup/],
    ];
    for (const [ruleId, code, reasonRe] of cases) {
      const task = { id: `gate-${ruleId}`, domain: 'default', source: 'staleness_audit', title: 't', promptContext: { ruleId, flaggedCode: code } };
      const result = await draftTask(task, { localCall: async () => { throw new Error('no model call expected'); }, withLockFn: async (dir, fn) => fn() });
      assert.equal(result.gateVerdict, 'false-positive', ruleId);
      assert.match(task.implementResponse, reasonRe, ruleId);
      assert.ok(!/\n\s*\n\s*\n/.test(task.implementResponse), 'one short paragraph after the verdict line');
    }
  });
});

test('gate-verdict: the draft is built only from the detector reason and the snippet, flattened and bounded', () => {
  const { buildGateFalsePositiveDraft } = require('./lib/gate-verdict.js');
  const long = `for (const a of b) {\n${'  x += 1; // a very long line to test excerpt bounds\n'.repeat(40)}}`;
  const d = buildGateFalsePositiveDraft({ ruleId: 'r-1', reason: 'No await expression found in flagged snippet.' }, { promptContext: { snippet: long } });
  assert.match(d.implementResponse, /^FALSE POSITIVE\n\nThe deterministic pre-dispatch check for rule "r-1" found no real instance/);
  assert.ok(!/found in flagged snippet\.\./.test(d.implementResponse), 'a trailing period on the reason is not doubled');
  assert.ok(!d.implementResponse.slice(d.implementResponse.indexOf('\n\n') + 2).includes('\n'), 'a single paragraph, no newlines');
  assert.ok(d.implementResponse.length < 700, `bounded (${d.implementResponse.length})`);
  const bare = buildGateFalsePositiveDraft({ ruleId: 'r-2', reason: 'why' }, { promptContext: {} });
  assert.ok(!/flagged code window/.test(bare.implementResponse), 'no quote when there is no snippet');
  assert.match(bare.plan, /Rule: r-2\nDetector reason: why\nVerdict: FALSE POSITIVE\./);
});

test('draftTask skips the critique+revision pass entirely for an advisoryProse source', async () => {
  await withFixtureRepo(async (draftTask) => {
    let callCount = 0;
    const localCall = async () => {
      callCount += 1;
      if (callCount === 1) {
        // plan pass: staleness_audit's harness-search branch reads QUERY: lines.
        return { response: 'QUERY: nothing to find here', degenerate: null, attempts: 1 };
      }
      // implement pass: a plain advisory report, no RESOLUTION/DIFF machinery involved.
      return { response: 'The original concern still appears to hold.', degenerate: null, attempts: 1 };
    };
    const task = {
      id: 'advisory-prose-skip-test', domain: 'default', source: 'staleness_audit', title: 'test',
      promptContext: { evidenceText: 'some prior finding' },
    };

    const result = await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });

    assert.equal(result.succeeded, true);
    assert.equal(callCount, 2, 'only plan + implement -- no third (critique) call for an advisoryProse source');
    assert.equal(task.critiqueOutcome, undefined, 'advisory-prose source: no critique bookkeeping at all, outcome stays unset');
    assert.ok(!(task.history || []).some((h) => h.stage === 'critique-done'), 'no critique-done history entry recorded for an advisory-prose source');
    assert.equal(task.revisionApplied, undefined, 'no revision pass ran, so this must stay unset, not falsely imply one ran and found nothing');
  });
});

test('draftTask still runs the critique+revision pass for a non-advisoryProse source (observability_fix, unaffected)', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'x.js'), 'function real() {\n  return 1;\n}\n');
    const task = {
      id: 'obs-fix-critique-still-runs', domain: 'default', source: 'observability_fix', title: 'test',
      promptContext: {
        candidateId: 'AC-3', title: 'x', files: ['src/x.js'],
        fetchedFiles: [{ path: 'src/x.js', content: 'function real() {\n  return 1;\n}\n' }],
        body: 'Files: src/x.js',
      },
    };

    let callCount = 0;
    const localCall = async () => {
      callCount += 1;
      if (callCount === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      if (callCount === 2) return { response: JSON.stringify({ mode: 'edit', file: 'src/x.js', find: 'return 1;', replace: 'return 2;' }), degenerate: null, attempts: 1 };
      return { response: 'NO ISSUES FOUND', degenerate: null, attempts: 1 };
    };

    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });

    assert.equal(callCount, 3, 'plan, implement, AND critique -- a real code-diff source must be unaffected by the advisoryProse skip');
  });
});

// 2026-09-20 (PF function-length-fix-ac-3): the file has a curly-quoted “Owner” inside a 1,000+ char JSX block; the model wrote straight
// quotes in its `find`, so the verbatim check (and Group B apply) rejected every attempt on two characters.
const CURLY_FILE = 'function Card() {\n  return (\n    <p>\n      Mark it as “Owner” and we follow up — within a day.\n    </p>\n  );\n}\n';
const curlyTask = (id) => ({
  id, domain: 'default', source: 'observability_fix', title: 'test',
  promptContext: { candidateId: 'AC-3', title: 'x', files: ['src/Card.tsx'], fetchedFiles: [{ path: 'src/Card.tsx', content: CURLY_FILE }], body: 'Files: src/Card.tsx' },
});
function writeCurly(dir) { fs.mkdirSync(path.join(dir, 'src'), { recursive: true }); fs.writeFileSync(path.join(dir, 'src', 'Card.tsx'), CURLY_FILE); }
const STRAIGHT_FIND = '    <p>\n      Mark it as "Owner" and we follow up - within a day.\n    </p>';

test('draftTask canonicalizes a find that differs from the file only by curly quotes / dashes -- no find-missing retry, replacement keeps the typography', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    writeCurly(dir);
    const task = curlyTask('typo-find-1');
    const calls = [];
    const localCall = async (opts) => {
      calls.push(opts && opts.stage);
      if (calls.length === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      if (calls.length === 2) return { response: JSON.stringify([{ mode: 'edit', file: 'src/Card.tsx', find: STRAIGHT_FIND, replace: '    <Tag>\n' + STRAIGHT_FIND.trim() + '\n    </Tag>' }]), degenerate: null, attempts: 1 };
      return { response: 'NO ISSUES FOUND', degenerate: null, attempts: 1 };
    };
    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });
    assert.equal(calls.length, 3, 'plan, implement, critique -- the verbatim check passed first time, so there is NO extra strict-cite implement retry');
    const [e] = JSON.parse(task.implementResponse);
    assert.ok(CURLY_FILE.includes(e.find), 'the find is now an exact substring of the real file');
    assert.match(e.find, /“Owner”.*—/s);
    assert.match(e.replace, /“Owner”.*—/s, 'moved text keeps its curly quotes and dash');
    assert.ok(task.history.some((h) => h.stage === 'advisory' && /canonicalized 1 find string/.test(h.detail || '')));
    assert.ok(!task.history.some((h) => /retried once \(find-missing\)/.test(h.detail || '')));
    assert.equal(task.status, 'needs-review');
  });
});

test('draftTask still retries (find-missing) when the find is genuinely not in the file -- canonicalization does not paper over a real mismatch', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    writeCurly(dir);
    const task = curlyTask('typo-find-2');
    let n = 0;
    const localCall = async () => {
      n += 1;
      if (n === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      if (n <= 3) return { response: JSON.stringify([{ mode: 'edit', file: 'src/Card.tsx', find: 'text that is nowhere in this file', replace: 'x' }]), degenerate: null, attempts: 1 };
      return { response: 'NO ISSUES FOUND', degenerate: null, attempts: 1 };
    };
    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });
    assert.ok(task.history.some((h) => /retried once \(find-missing\)/.test(h.detail || '')));
    assert.ok(!task.history.some((h) => h.stage === 'advisory' && /canonicalized/.test(h.detail || '')));
  });
});

// PF function-length-fix-ac-3, second half: the critique spotted the mismatch, the revise call answered with COMMENTARY about it, and that
// prose replaced the draft (then died at review's meta-commentary gate, three drafts running).
function critiqueRevisionScenario(reviseResponse) {
  return async (draftTask, dir) => {
    writeCurly(dir);
    const task = curlyTask('revision-guard');
    const original = JSON.stringify([{ mode: 'edit', file: 'src/Card.tsx', find: '  return (', replace: '  return ( // wrapped' }]);
    let n = 0;
    const localCall = async () => {
      n += 1;
      if (n === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      if (n === 2) return { response: original, degenerate: null, attempts: 1 };
      if (n === 3) return { response: 'The find string uses straight quotes but the file has curly ones.', degenerate: null, attempts: 1 }; // critique: issues flagged
      return { response: reviseResponse, degenerate: null, attempts: 1 };                                                                   // revise
    };
    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });
    return { task, original };
  };
}

test('draftTask: a revision that is commentary, not edits, is discarded -- the original draft survives', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    const { task, original } = await critiqueRevisionScenario('The critique flags a mismatch between the find string and the file. However, looking at the original draft...')(draftTask, dir);
    assert.equal(task.critiqueOutcome, 'issues-flagged');
    assert.equal(task.implementResponse, original, 'the original valid edits are kept');
    assert.equal(task.revisionApplied, undefined);
    assert.equal(task.revisionDiscarded, true);
    assert.ok(task.history.some((h) => h.stage === 'advisory' && /critique revision discarded: not valid edits/.test(h.detail || '')));
  });
});

test('draftTask: a revision that IS valid edits replaces the draft as before (and a FALSE POSITIVE line counts as valid)', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    const revised = JSON.stringify([{ mode: 'edit', file: 'src/Card.tsx', find: '  return (', replace: '  return ( // revised' }]);
    const { task } = await critiqueRevisionScenario(revised)(draftTask, dir);
    assert.equal(task.implementResponse, revised);
    assert.equal(task.revisionApplied, true);
    assert.equal(task.revisionDiscarded, undefined);
  });
  await withFixtureRepo(async (draftTask, dir) => {
    const { task } = await critiqueRevisionScenario('FALSE POSITIVE -- the code already does this.')(draftTask, dir);
    assert.equal(task.revisionApplied, true);
  });
});

test('revisionKeepsAnswerShape: only Group B sources are held to the JSON / FALSE POSITIVE shape', async () => {
  await withFixtureRepo(async () => {
    const { registerTaskSource, getRegisteredSource } = require('./task-source-registry.js');
    const { revisionKeepsAnswerShape } = require('./lib/implement-critique.js');
    if (!getRegisteredSource('freeform_apply_source')) registerTaskSource('freeform_apply_source', { priority: 80, next: () => null, apply: () => ({ skipped: true }) });
    assert.equal(revisionKeepsAnswerShape({ id: 't', domain: 'default', source: 'freeform_apply_source' }, 'plain prose is fine here'), true);
    const groupB = { id: 't', domain: 'default', source: 'observability_fix' };
    assert.equal(revisionKeepsAnswerShape(groupB, 'plain prose is not'), false);
    assert.equal(revisionKeepsAnswerShape(groupB, ''), false);
    assert.equal(revisionKeepsAnswerShape(groupB, '```json\n[{"mode":"edit","file":"a","find":"b","replace":"c"}]\n```'), true);
    assert.equal(revisionKeepsAnswerShape(groupB, '[]'), true);
  });
});

// 2026-09 (degenerate-as-skip, twin of the local-worker.ps1 fix): a degenerate critique
// call is a FAILURE of the critic, not a completed pass -- runCritiqueAndRevision (now in
// src/lib/implement-critique.js) must skip (critique-skipped + return) rather than fall
// through to recordCritique() / 'critique-done', which downstream read as a pass signal.
test('draftTask skips (not passes) the critique pass when the critique call is degenerate', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'x.js'), 'function real() {\n  return 1;\n}\n');
    const task = {
      id: 'obs-fix-critique-degenerate', domain: 'default', source: 'observability_fix', title: 'test',
      promptContext: {
        candidateId: 'AC-3', title: 'x', files: ['src/x.js'],
        fetchedFiles: [{ path: 'src/x.js', content: 'function real() {\n  return 1;\n}\n' }],
        body: 'Files: src/x.js',
      },
    };

    let callCount = 0;
    const localCall = async () => {
      callCount += 1;
      if (callCount === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      if (callCount === 2) return { response: JSON.stringify({ mode: 'edit', file: 'src/x.js', find: 'return 1;', replace: 'return 2;' }), degenerate: null, attempts: 1 };
      return { response: '', degenerate: 'truncated', attempts: 1 }; // 3rd call = degenerate critique
    };

    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });

    assert.equal(callCount, 3, 'plan + implement + critique; no revise call after a degenerate critique');
    assert.equal(task.critiqueOutcome, 'critique-degenerate', 'degenerate critique must be marked as a skip, not a pass');
    assert.ok((task.history || []).some((h) => h.stage === 'critique-skipped'), 'a critique-skipped history entry must be recorded');
    assert.ok(!(task.history || []).some((h) => h.stage === 'critique-done'), 'no critique-done entry for a degenerate critique');
    const last = (task.draftAttempts || [])[ (task.draftAttempts || []).length - 1 ];
    assert.equal(last && last.critique, undefined, 'recordCritique must not run for a degenerate critique');
  });
});

// 2026-09-16 (degenerate-as-block, supersedes the skip test above): a degenerate
// critique response used to be SKIPPED -- the draft then reached the review vote
// un-critiqued, a rubber-stamp (the flagged COMPLETED 5/6/8/11/12/14/20/22 cohort).
// runCritiqueAndRevision (src/lib/implement-critique.js) must instead stamp
// blockedStage/blockedReason (same contract as the grounding-failed branch), so
// local-draft.js's post-critique blockedStage disposal returns blocked:true BEFORE
// concludeDraft and the draft never enters the review vote.
test('draftTask BLOCKS (not rubber-stamps) the draft when the critique call is degenerate', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'x.js'), 'function real() {\n  return 1;\n}\n');
    const task = {
      id: 'obs-fix-critique-degenerate-block', domain: 'default', source: 'observability_fix', title: 'test',
      promptContext: {
        candidateId: 'AC-3', title: 'x', files: ['src/x.js'],
        fetchedFiles: [{ path: 'src/x.js', content: 'function real() {\n  return 1;\n}\n' }],
        body: 'Files: src/x.js',
      },
    };

    let callCount = 0;
    const localCall = async () => {
      callCount += 1;
      if (callCount === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      if (callCount === 2) return { response: JSON.stringify({ mode: 'edit', file: 'src/x.js', find: 'return 1;', replace: 'return 2;' }), degenerate: null, attempts: 1 };
      return { response: '', degenerate: 'truncated', attempts: 1 }; // 3rd call = degenerate critique
    };

    const result = await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });

    assert.equal(task.critiqueOutcome, 'critique-degenerate');
    assert.ok(task.blockedStage, 'a degenerate critique must set a truthy blockedStage so the draft cannot reach the review vote');
    assert.equal(typeof task.blockedReason, 'string');
    assert.ok(task.blockedReason.length > 0, 'blockedReason must be a non-empty human-readable string');
    assert.ok(result && result.blocked === true, 'draftTask must dispose the task as blocked, not a review-ready success');
    assert.ok(!(task.history || []).some((h) => h.stage === 'critique-done'), 'no critique-done entry for a degenerate critique');
    assert.ok((task.history || []).some((h) => h.stage === 'blocked'), 'a blocked history entry must be recorded');
    assert.ok(!task.revisionApplied, 'no revision may be applied after a degenerate critique');
  });
});

// The loop closes (2026-10-01): a draft blocked because its critique came back degenerate is re-admitted by reject-retry-check.js and, once the critique works, goes on to
// review. Without the re-admission the new block would strand the task in queue/blocked/ for good.
test('a draft blocked on a degenerate critique is requeued by reject-retry-check and then drafts through to review', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    const { rejectRetryCheck } = require('./reject-retry-check.js');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'x.js'), 'function real() {\n  return 1;\n}\n');
    const mkTask = () => ({
      id: 'obs-fix-critique-roundtrip', domain: 'default', source: 'observability_fix', title: 'test', localRejectCount: 0, history: [],
      promptContext: { candidateId: 'AC-3', title: 'x', files: ['src/x.js'], fetchedFiles: [{ path: 'src/x.js', content: 'function real() {\n  return 1;\n}\n' }], body: 'Files: src/x.js' },
    });
    const script = (critique) => {
      let n = 0;
      return async () => {
        n += 1;
        if (n === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
        if (n === 2) return { response: JSON.stringify({ mode: 'edit', file: 'src/x.js', find: 'return 1;', replace: 'return 2;' }), degenerate: null, attempts: 1 };
        return critique;
      };
    };

    // attempt 1: the critique call is degenerate -> blocked at the critique stage
    const task = mkTask();
    const first = await draftTask(task, { localCall: script({ response: '', degenerate: 'truncated', attempts: 1 }), withLockFn: async (d, fn) => fn() });
    assert.equal(first.blocked, true);
    assert.equal(task.blockedStage, 'critique');

    // the worker would move it to blocked/; the sweep must take it back
    const blockedDir = path.join(dir, 'queue', 'blocked');
    const pendingDir = path.join(dir, 'queue', 'pending');
    fs.mkdirSync(blockedDir, { recursive: true });
    fs.mkdirSync(pendingDir, { recursive: true });
    task.status = 'blocked';
    fs.writeFileSync(path.join(blockedDir, `${task.id}.json`), JSON.stringify(task));
    const summary = rejectRetryCheck({ blockedDir, pendingDir, recordModelOutcome: () => {} });
    assert.equal(summary.requeued, 1, 'a critique-degenerate block is not a dead end');
    const requeued = JSON.parse(fs.readFileSync(path.join(pendingDir, `${task.id}.json`), 'utf8'));
    assert.equal(requeued.localRejectCount, 1);

    // attempt 2: same task, the critique now works -> no stale block, on to review
    const second = await draftTask(requeued, { localCall: script({ response: 'NO ISSUES FOUND', degenerate: null, attempts: 1 }), withLockFn: async (d, fn) => fn() });
    assert.ok(!second.blocked, 'the retry must not be re-blocked by the stale critique stage');
    assert.equal(requeued.blockedStage, undefined);
    assert.equal(requeued.critiqueOutcome, 'no-issues');
    assert.equal(requeued.status, 'needs-review');
  });
});

// Plan-grounding fix, 2026-08-25: research_task's plan pass now gets real WebSearch/
// WebFetch tool access (see prompts.js's researchPlanPrompt for the incident this
// fixes -- an ungrounded plan pass fabricated a fake clinical trial registry ID/site,
// and review then held every implement attempt to it as if it were verified). This test
// covers the wiring half: local-draft.js must actually pass allowedTools/maxTurns
// through to the plan call for domain==='research', and must NOT do so for any other
// domain (a plain no-tool completion is correct everywhere else).
test('draftTask grants the plan call real WebSearch/WebFetch tool access for a research-domain task (opted into Claude)', async () => {
  await withFixtureRepo(async (draftTask) => {
    process.env.AGENT_MANAGER_CLAUDE_SOURCES = 'research_task';
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'test-token';
    const task = {
      id: 'research-test-1', domain: 'research', source: 'research_task', title: 'test',
      promptContext: { rawText: 'investigate something', tags: [] },
    };

    let capturedOpts = null;
    const localCall = async (opts) => {
      capturedOpts = opts;
      return { response: 'grounded plan text', degenerate: null, attempts: 1 };
    };
    const draftResearchImplementFn = async (t) => {
      t.researchDoc = '# write-up';
      t.implementResponse = t.researchDoc;
      return { succeeded: true, blocked: false };
    };

    try {
      await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn(), draftResearchImplementFn });
      assert.equal(capturedOpts.allowedTools, 'WebSearch,WebFetch');
      assert.equal(capturedOpts.maxTurns, 8);
    } finally {
      delete process.env.AGENT_MANAGER_CLAUDE_SOURCES;
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    }
  });
});

test('draftTask does NOT grant tool access to the plan call for a non-research domain', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = {
      id: 'obs-fix-no-tools', domain: 'default', source: 'observability_fix', title: 'test',
      promptContext: {
        candidateId: 'AC-4', title: 'x', files: ['src/x.js'],
        fetchedFiles: [{ path: 'src/x.js', content: 'function real() {\n  return 1;\n}\n' }],
        body: 'Files: src/x.js',
      },
    };

    let capturedOpts = null;
    let callCount = 0;
    const localCall = async (opts) => {
      callCount += 1;
      if (callCount === 1) capturedOpts = opts;
      if (callCount === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      if (callCount === 2) return { response: JSON.stringify({ mode: 'edit', file: 'src/x.js', find: 'return 1;', replace: 'return 2;' }), degenerate: null, attempts: 1 };
      return { response: 'NO ISSUES FOUND', degenerate: null, attempts: 1 };
    };

    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });

    assert.equal(capturedOpts.allowedTools, undefined);
    assert.equal(capturedOpts.maxTurns, undefined);
  });
});

// Restores the 2026-08-19 queued/working heartbeat distinction the 2026-08-22 lock
// split had made bash unable to report (2026-08-25, Grimmethy: "Is there a way we can
// maintain the improved speed but get that extra status differentiation back?"). The
// real wait now happens inside this node process (single-flight-lock.js's withLock), so
// maybeLocked() writes "queued" right before blocking on the lock and "working" (with
// the real currentPass) the instant it's actually acquired -- see heartbeat.js's own
// tests for the write shape itself; this covers the transition actually firing at the
// right moments during a real draftTask() call.
test('draftTask writes a queued heartbeat before the lock is held and a working one (with the real pass) once acquired', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    process.env.AGENT_MANAGER_INSTANCE_ID = 'worker-test';
    const task = { id: 'hb-test-1', domain: 'default', source: 'observability_fix', title: 'test', promptContext: { candidateId: 'AC-9', title: 'x', files: [], fetchedFiles: [], body: '' } };
    const instancesDir = path.join(dir, 'instances');
    const hbPath = path.join(instancesDir, 'worker-test.json');
    const readHb = () => JSON.parse(fs.readFileSync(hbPath, 'utf8'));

    const seen = [];
    const withLockFn = async (instancesDir2, fn) => {
      seen.push(readHb()); // must already be "queued" -- fn() (which writes "working") hasn't run yet
      const result = await fn();
      seen.push(readHb()); // must now be "working"
      return result;
    };

    const localCall = async () => ({ response: 'plan text (no real change needed)', degenerate: null, attempts: 1 });
    await draftTask(task, { localCall, withLockFn });

    assert.equal(seen[0].status, 'queued');
    assert.equal(seen[0].currentPass, 'plan');
    assert.equal(seen[0].currentTaskId, 'hb-test-1');
    assert.equal(seen[1].status, 'working');
    assert.equal(seen[1].currentPass, 'plan');
    delete process.env.AGENT_MANAGER_INSTANCE_ID;
  });
});

test('draftTask writes no queued/working heartbeat at all when AGENT_MANAGER_INSTANCE_ID is unset', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    delete process.env.AGENT_MANAGER_INSTANCE_ID;
    const task = { id: 'hb-test-2', domain: 'default', source: 'observability_fix', title: 'test', promptContext: { candidateId: 'AC-9', title: 'x', files: [], fetchedFiles: [], body: '' } };
    const localCall = async () => ({ response: 'plan text', degenerate: null, attempts: 1 });

    await draftTask(task, { localCall, withLockFn: async (instancesDir2, fn) => fn() });

    assert.equal(fs.existsSync(path.join(dir, 'instances', 'undefined.json')), false, 'must not write a heartbeat keyed on a missing instance id');
  });
});

// --- arch_discovery / arch_import empty-plan handling ---------------------------
// 2026-08-29, root-caused live: arch-discovery-community-11 (src/gpu-guard.js + its test,
// a clean well-documented utility with no real architectural friction) blocked TWICE on
// "Plan pass degenerate: empty". arch_discovery is a GENERATOR registered emptyApproval:
// true -- its own plan prompt explicitly invites "found nothing" as the right answer, and
// an empty implement already auto-approves. But the plan call never passed allowEmpty, so
// a terse honest "nothing here" plan blocked instead of flowing to that path. community-10
// (same no-friction outcome) only passed because its model happened to write a 646-char
// paragraph first.

test('arch_discovery: the plan call is made with allowEmpty:true, so an empty "nothing found" plan does not block', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    fs.writeFileSync(path.join(dir, 'util.js'), '// a small clean utility\nmodule.exports.noop = () => {};\n');
    const task = {
      id: 'arch-discovery-empty-plan-1', domain: 'default', source: 'arch_discovery', title: 'test',
      promptContext: {
        communityId: 99, communityName: 'src',
        files: [{ path: 'util.js', degree: 1, content: '// a small clean utility\n' }],
        existingCandidatesTail: '(none yet)',
      },
    };
    const planOpts = [];
    const localCall = async (opts) => {
      planOpts.push(opts);
      return { response: '', degenerate: null, attempts: 1 }; // model looked, found nothing, said nothing
    };

    const result = await draftTask(task, { localCall, withLockFn: async (d, fn) => fn(), ...declineLocalTiers() });

    assert.equal(planOpts[0].allowEmpty, true, 'arch_discovery plan call must allow an empty result');
    assert.notEqual(result.blocked, true, 'an empty arch_discovery plan is "nothing found", not a failure');
    assert.equal(task.planResponse, '');
    assert.equal((task.history || []).some((h) => (h.detail || '').includes('Plan pass degenerate')), false);
  });
});

test('arch_review (candidate-fulfillment): the plan call is NOT allowed to be empty -- an empty plan still blocks', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = {
      id: 'arch-review-empty-plan-1', domain: 'default', source: 'arch_review', title: 'test',
      promptContext: { candidateId: 'AC-1', title: 'a real queued change', body: 'Problem/Solution/Benefits', files: ['src/x.js'], fetchedFiles: [] },
    };
    const planOpts = [];
    const localCall = async (opts) => {
      planOpts.push(opts);
      return { response: '', degenerate: 'empty', attempts: 3 };
    };

    const result = await draftTask(task, { localCall, withLockFn: async (d, fn) => fn(), ...declineLocalTiers() });

    assert.notEqual(planOpts[0].allowEmpty, true, 'arch_review has a specific candidate to implement -- an empty plan there is a real model failure');
    assert.equal(result.blocked, true);
    assert.match(result.blockedReason, /Plan pass degenerate: empty/);
    // 2026-09-17: this used to carry NO blockedStage at all -- invisible to reject-
    // retry-check.js's entry gate, so a task landing here sat in queue/blocked/ forever
    // with zero automated retry. See reject-retry-check.js's isPlanDegenerateBlock.
    assert.equal(result.blockedStage, 'plan');
  });
});

// 2026-11 (HUB0822 3/3): a degenerate plan pass on an adhoc task must route back to
// plan stage, NOT get requeued for implement retry. The prior bug (HUB0822 1/3) was that
// the blocked result carried no blockedStage, so reject-retry-check.js's entry gate
// missed it and the task sat in queue/blocked/ forever. The fix (HUB0822 2/3) added
// blockedStage: 'plan' to the degenerate-plan return value. This test pins that routing:
// a degenerate plan response must yield blockedStage 'plan' and must NOT have triggered
// the implement tier (proving the task was not requeued for implement retry).
test('degenerate plan pass on an adhoc task routes to blockedStage "plan" (not implement retry)', async () => {
  await withFixtureRepo(async (draftTask) => {
    let implementTierRan = false;
    let planCalls = 0;
    const localCall = async () => {
      planCalls += 1;
      return { response: '', degenerate: 'truncated', attempts: 3 };
    };
    const result = await draftTask(
      { id: 'degenerate-plan-route-1', domain: 'adhoc', source: 'manual', title: 'test', promptContext: { rawText: 'do the thing' } },
      {
        localCall,
        withLockFn: async (d, fn) => fn(),
        draftAdhocViaLocalAgenticWriteFn: async (t) => {
          implementTierRan = true;
          t.adhocResolution = 'no-changes-needed';
          t.implementResponse = 'RESOLUTION: no-changes-needed\n\nnothing to do';
          return { succeeded: true, blocked: false };
        },
      },
    );
    assert.equal(result.blocked, true, 'a degenerate plan must block the draft');
    assert.match(result.blockedReason, /Plan pass degenerate: truncated/);
    // The fix: blockedStage is set so reject-retry-check.js can recognize and act on it.
    assert.equal(result.blockedStage, 'plan', 'degenerate plan must route to plan stage, not implement retry');
    assert.equal(implementTierRan, false, 'the implement tier must NOT run after a degenerate plan');
    assert.ok(planCalls >= 1, `plan pass was invoked at least once (got ${planCalls})`);
  });
});

test('an implement pass that comes back degenerate blocks with blockedStage "implement" (it used to carry none: invisible to reject-retry-check, stuck forever)', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = {
      id: 'arch-review-empty-implement-1', domain: 'default', source: 'arch_review', title: 'test',
      promptContext: { candidateId: 'AC-1', title: 'a real queued change', body: 'Problem/Solution/Benefits', files: ['src/x.js'], fetchedFiles: [] },
    };
    let calls = 0;
    const localCall = async () => {
      calls += 1;
      if (calls === 1) return { response: 'QUERY: x\n\nA complete, usable plan that names src/x.js and what to change.', degenerate: null, attempts: 1 };
      return { response: '', degenerate: 'empty', attempts: 3 }; // the implement pass
    };
    const result = await draftTask(task, { localCall, withLockFn: async (d, fn) => fn(), ...declineLocalTiers() });
    assert.equal(result.blocked, true);
    assert.match(result.blockedReason, /Implement pass degenerate: empty/);
    assert.equal(result.blockedStage, 'implement');
  });
});

// --- product_spec brownfield: local decompose -> fulfill (2026-08-30 redesign) --------
// Brownfield product_spec no longer has any special routing or subscription-agent path.
// The brownfield request goes to product_spec_outline, which is an ordinary local
// harnessSearch source -- normal runPlanPass (proposes QUERY: lines) -> harness grep ->
// runImplementPass. Greenfield product_spec is byte-for-byte unchanged.

test('brownfield lane: a product_spec_outline task runs the normal local plan+implement path (harness search, no Claude), lands needs-review', async () => {
  await withFixtureRepo(async (draftTask) => {
    let callCount = 0;
    const seenPrompts = [];
    const localCall = async (opts) => {
      seenPrompts.push(opts.prompt || '');
      callCount += 1;
      if (callCount === 1) return { response: 'QUERY: generate endpoint\n\n1. Data model section', degenerate: null, attempts: 1 };
      if (callCount === 2) {
        return {
          response: [
            '### AC-001 · Data Model',
            'Strength: Strong',
            'Files: server/app.py',
            '',
            'Problem:', 'The entities the request concerns.',
            'Solution:', 'Document the fields from server/app.py.',
            'Benefits:', 'Downstream tasks can rely on the shape.',
          ].join('\n'),
          degenerate: null, attempts: 1,
        };
      }
      return { response: 'NO ISSUES FOUND', degenerate: null, attempts: 1 }; // critique
    };
    const task = {
      id: 'product-spec-outline-bootstrap-1', domain: 'default', source: 'product_spec_outline', title: 'seed',
      promptContext: { requestText: 'document the generate endpoint', currentSpec: '', specExists: false, specRelPath: 'Docs/PRODUCT_SPEC.md', specMode: 'brownfield' },
    };

    const result = await draftTask(task, { localCall, withLockFn: async (d, fn) => fn() });

    assert.equal(result.succeeded, true);
    assert.equal(result.blocked, false);
    assert.equal(task.status, 'needs-review');
    assert.match(seenPrompts[0], /scoping the SECTIONS/, 'the outline plan prompt was used');
    assert.ok((task.history || []).some((e) => e.stage === 'harness-search'), 'the harness-search step ran for this harnessSearch source');
    assert.match(task.implementResponse, /### AC-001 · Data Model/);
  });
});

test('greenfield product_spec: unchanged -- runs the normal local plan+implement path', async () => {
  await withFixtureRepo(async (draftTask) => {
    let sawPlanPrompt = false;
    const localCall = async (opts) => {
      if ((opts.prompt || '').includes('product specification document')) sawPlanPrompt = true;
      return { response: '{"mode":"create","file":"Docs/PRODUCT_SPEC.md","content":"# Spec"}', degenerate: null, attempts: 1 };
    };
    const task = {
      id: 'product-spec-bootstrap-1', domain: 'default', source: 'product_spec', title: 'seed',
      promptContext: { requestText: 'seed the spec', currentSpec: '', specExists: false, specRelPath: 'Docs/PRODUCT_SPEC.md', specMode: 'greenfield' },
    };
    const result = await draftTask(task, { localCall, withLockFn: async (d, fn) => fn() });
    assert.equal(result.succeeded, true);
    assert.equal(sawPlanPrompt, true, 'greenfield must still run the local plan pass');
  });
});

// ---------------------------------------------------------------------------
// Draft attempt records (src/draft-attempt-record.js): every draftTask() run
// appends one entry to task.draftAttempts capturing that run's plan + each
// implement tier's outcome/response, so a task that failed N times is no longer
// a black box (the bra-1788142124203 incident -- 19 attempts, only the last
// plan survived). See src/draft-attempt-record.test.js for the unit-level cap /
// collapse / tool-summary coverage; these are the local-draft.js integration.
// ---------------------------------------------------------------------------

test('draft attempt record: a blocked adhoc run captures the plan text + the declining write-agentic tier', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = { id: 'da-adhoc-blocked', domain: 'adhoc', source: 'manual', title: 't', promptContext: { rawText: 'do the thing' } };

    const draftAdhocViaLocalAgenticWriteFn = async () => ({
      succeeded: true, blocked: true, blockedReason: 'Agentic implement pass did not end with a RESOLUTION: line -- cannot determine outcome',
      response: 'ran out of turns', turnsUsed: 20, resolution: null,
      capturedDiff: 'diff --git a/x.js b/x.js\n+partial edit',
      toolCallLog: [{ tool: 'edit_file', args: { path: 'x.js', find: 'a', replace: 'b' }, result: { edited: true } }],
    });

    const result = await draftTask(task, {
      localCall: fakeLocalCall('QUERY: something\n\nThe plan is to investigate the widget subsystem carefully.'),
      withLockFn: async (d, fn) => fn(),
      draftAdhocViaLocalAgenticWriteFn,
    });

    assert.equal(result.blocked, true);
    assert.equal(task.draftAttempts.length, 1);
    const a = task.draftAttempts[0];
    assert.equal(a.attemptNo, 1);
    assert.equal(a.outcome, 'blocked');
    assert.match(a.plan.text, /investigate the widget subsystem/);
    assert.equal(a.tiers.length, 1);
    assert.deepEqual(a.tiers.map((t) => t.tier), ['local-agentic-write']);
    assert.equal(a.tiers[0].turnsUsed, 20);
    assert.match(a.tiers[0].rawDiff, /partial edit/);
    // a 'draft-attempt' history event is emitted so the persist hook flushes it
    assert.ok((task.history || []).some((e) => e.stage === 'draft-attempt'));
  });
});

test('draft attempt record: requeued attempts accumulate -- every plan survives char-for-char', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = { id: 'da-accumulate', domain: 'adhoc', source: 'manual', title: 't', promptContext: { rawText: 'do it' } };
    const plans = [
      'First plan: short.',
      'Second plan: this one is considerably more detailed and goes on about the subsystem at length.',
      'Third plan: back to short.',
    ];
    for (let i = 0; i < plans.length; i++) {
      task.localRejectCount = i;
      await draftTask(task, {
        localCall: fakeLocalCall(plans[i]),
        withLockFn: async (d, fn) => fn(),
        ...declineLocalTiers(),
      });
    }
    assert.equal(task.draftAttempts.length, 3);
    assert.deepEqual(task.draftAttempts.map((a) => a.attemptNo), [1, 2, 3]);
    assert.deepEqual(task.draftAttempts.map((a) => a.plan.text), plans);
    assert.deepEqual(task.draftAttempts.map((a) => a.localRejectCount), [0, 1, 2]);
  });
});

test('draft attempt record: a plain successful non-adhoc draft records plan + implement + critique', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = {
      id: 'da-standard-ok', domain: 'default', source: 'product_spec', title: 'seed',
      promptContext: { requestText: 'seed the spec', currentSpec: '', specExists: false, specRelPath: 'Docs/PRODUCT_SPEC.md', specMode: 'greenfield' },
    };
    const result = await draftTask(task, {
      localCall: async () => ({ response: '{"mode":"create","file":"Docs/PRODUCT_SPEC.md","content":"# Spec"}', degenerate: null, attempts: 1 }),
      withLockFn: async (d, fn) => fn(),
    });
    assert.equal(result.succeeded, true);
    assert.equal(task.draftAttempts.length, 1);
    const a = task.draftAttempts[0];
    assert.equal(a.outcome, 'succeeded');
    assert.ok(a.plan.text.length > 0);
    assert.ok(a.implement.text.length > 0);
    assert.ok(a.critique);
  });
});

test('draft attempt record: a degenerate plan pass records the reason instead of stale text, and still blocks', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = {
      id: 'da-degen-plan', domain: 'default', source: 'product_spec', title: 'seed',
      promptContext: { requestText: 'seed', currentSpec: '', specExists: false, specRelPath: 'Docs/PRODUCT_SPEC.md', specMode: 'greenfield' },
    };
    const result = await draftTask(task, {
      localCall: async () => ({ response: '', degenerate: 'empty', attempts: 3 }),
      withLockFn: async (d, fn) => fn(),
    });
    assert.equal(result.blocked, true);
    const a = task.draftAttempts[0];
    assert.equal(a.outcome, 'blocked');
    assert.equal(a.plan.degenerate, 'empty');
    assert.equal(a.plan.text, undefined);
    assert.equal(a.plan.attempts, 3);
  });
});

test('lane escalation: a degenerate attempt on a small-tier lane stamps avoidLanes so a bigger lane takes the retry', async () => {
  const lanesFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'esc-lanes-')), 'lanes.json');
  fs.writeFileSync(lanesFile, JSON.stringify([{ gpu: 'rx580', ollamaUrl: 'http://g:11434', model: 'small:8b' }]));
  const saved = {};
  const set = { AGENT_MANAGER_LANES_PATH: lanesFile, AGENT_MANAGER_LOCAL_GPU: '3090', AGENT_MANAGER_HOST_LOCAL_MODEL: 'big:27b', AGENT_MANAGER_INSTANCE_ID: 'worker-rx580' };
  for (const k of Object.keys(set)) { saved[k] = process.env[k]; process.env[k] = set[k]; }
  try {
    await withFixtureRepo(async (draftTask) => {
      const task = {
        id: 'esc-degen', domain: 'default', source: 'product_spec', title: 'seed',
        promptContext: { requestText: 'seed', currentSpec: '', specExists: false, specRelPath: 'Docs/PRODUCT_SPEC.md', specMode: 'greenfield' },
      };
      await draftTask(task, { localCall: async () => ({ response: '', degenerate: 'empty', attempts: 3 }), withLockFn: async (d, fn) => fn() });
      assert.deepEqual(task.avoidLanes, ['worker-rx580']);
      assert.ok(task.history.some((h) => h.stage === 'lane-escalated'));
    });
  } finally {
    for (const k of Object.keys(set)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
});

// --- Escalation gate (gateStoppedAttempt in local-draft.js): acceptance tests. Each drives draftTask with a model stub that throws the stop text. ---
const GATE_CONFLICT = 'the acceptance criteria conflicts with the spec; a human decision is needed before this can be drafted';
const GATE_MISSING = 'the data source is not in this checkout; someone needs to supply it before this can run';

test('escalation gate: a draft stopped for a missing data source ends needsClarification with no further tier attempt', async () => {
  await withOneLaneEscalation(() => withFixtureRepo(async (draftTask, dir) => {
    gitFixture(dir);
    const task = gateTask('gate-clarify', 'Read the nightly export.');
    const r = await draftTask(task, { localCall: stoppingCall(GATE_MISSING), withLockFn: async (d, fn) => fn(), ...declineLocalTiers() });
    assert.equal(r.needsClarification, true);
    assert.equal(task.blockerCategory, 'missing-data-source');
    assert.ok(task.needsClarification, 'one open clarification request is on the task');
    assert.equal(task.draftAttempts.length, 1, 'no further tier attempt starts');
  }));
});

function gateLog(dir) {
  const file = path.join(dir, 'instances', 'pipeline-history.log');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === 'escalation-gate');
}

function gitFixture(dir) {
  const { execFileSync } = require('child_process');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), 'x\n');
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init'], { cwd: dir });
}

function stoppingCall(text) {
  return async () => { throw new Error(text); };
}

function gateTask(id, rawText) {
  return { id, domain: 'adhoc', source: 'manual', title: 'gate', promptContext: { rawText } };
}

async function withOneLaneEscalation(fn) {
  const lanesFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'esc-lanes-')), 'lanes.json');
  fs.writeFileSync(lanesFile, JSON.stringify([{ gpu: 'rx580', ollamaUrl: 'http://g:11434', model: 'small:8b' }]));
  const saved = {};
  const set = { AGENT_MANAGER_LANES_PATH: lanesFile, AGENT_MANAGER_LOCAL_GPU: '3090', AGENT_MANAGER_HOST_LOCAL_MODEL: 'big:27b', AGENT_MANAGER_INSTANCE_ID: 'worker-rx580' };
  for (const k of Object.keys(set)) { saved[k] = process.env[k]; process.env[k] = set[k]; }
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(set)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

test('escalation gate: a stopped attempt writes one escalation-gate entry with tier, fingerprint, outcome, category and message', async () => {
  await withOneLaneEscalation(() => withFixtureRepo(async (draftTask, dir) => {
    gitFixture(dir);
    const task = gateTask('gate-one', 'Make the widget match the spec.');
    await draftTask(task, { localCall: stoppingCall(GATE_CONFLICT), withLockFn: async (d, fn) => fn(), ...declineLocalTiers() });
    const entries = gateLog(dir);
    assert.ok(task.draftAttempts.length >= 1, 'the stop must produce a draft attempt');
    assert.equal(entries.length, task.draftAttempts.length, 'one escalation-gate entry per stopped attempt');
    const e = entries[0];
    assert.equal(e.taskId, 'gate-one');
    assert.equal(typeof e.tier, 'number');
    assert.match(e.fingerprint, /^[0-9a-f]{64}$/);
    assert.equal(e.outcome, 'progress');
    assert.equal(e.category, 'unresolved-design');
    assert.equal(typeof e.message, 'string');
    assert.ok(e.message.length > 0);
  }));
});

test('escalation gate: a repeat of the same spec conflict on the same spec and HEAD is repeat-blocker and adds no avoidLanes entry; the first one does', async () => {
  await withOneLaneEscalation(() => withFixtureRepo(async (draftTask, dir) => {
    gitFixture(dir);
    const task = gateTask('gate-repeat', 'Make the widget match the spec.');
    const deps = () => ({ localCall: stoppingCall(GATE_CONFLICT), withLockFn: async (d, fn) => fn(), ...declineLocalTiers() });
    await draftTask(task, deps());
    assert.deepEqual(task.avoidLanes, ['worker-rx580'], 'the first stopped attempt escalates off its lane');
    const before = task.avoidLanes.slice();
    await draftTask(task, deps());
    const entries = gateLog(dir);
    assert.equal(entries[entries.length - 1].outcome, 'repeat-blocker');
    assert.deepEqual(task.avoidLanes, before, 'a repeat adds no avoidLanes entry');
  }));
});

test('escalation gate: a missing-data-source stop adds no lane and is logged clarification-request then awaiting-clarification', async () => {
  await withOneLaneEscalation(() => withFixtureRepo(async (draftTask, dir) => {
    gitFixture(dir);
    const task = gateTask('gate-missing', 'Read the nightly export.');
    const deps = () => ({ localCall: stoppingCall(GATE_MISSING), withLockFn: async (d, fn) => fn(), ...declineLocalTiers() });
    await draftTask(task, deps());
    await draftTask(task, deps());
    const entries = gateLog(dir);
    assert.equal(entries[0].outcome, 'clarification-request');
    assert.equal(entries[entries.length - 1].outcome, 'awaiting-clarification');
    assert.equal(entries.filter((e) => e.outcome === 'clarification-request').length, 1, 'the request is logged once');
    assert.ok(!task.avoidLanes || task.avoidLanes.length === 0, 'a missing data source adds no lane');
  }));
});

test('escalation gate: an unreadable HEAD gives a fingerprint that differs from the prior one, so the retry still moves up a tier', async () => {
  await withOneLaneEscalation(() => withFixtureRepo(async (draftTask, dir) => {
    // no git init: the repo HEAD cannot be read
    const task = gateTask('gate-nohead', 'Make the widget match the spec.');
    const deps = () => ({ localCall: stoppingCall(GATE_CONFLICT), withLockFn: async (d, fn) => fn(), ...declineLocalTiers() });
    await draftTask(task, deps());
    await draftTask(task, deps());
    const entries = gateLog(dir);
    const first = entries[0];
    const last = entries[entries.length - 1];
    assert.notEqual(last.fingerprint, first.fingerprint, 'a null HEAD never matches the prior fingerprint');
    assert.equal(last.outcome, 'progress', 'the retry is not held as a repeat');
    assert.ok(task.avoidLanes && task.avoidLanes.includes('worker-rx580'), 'the lane is avoided so the retry moves up a tier');
  }));
});

// --- Fix (2026-08-31, bra-1788142124203): plan-pass substance gate + prior-plan reuse ---

test('runPlanPass (adhoc): a thin first plan is re-rolled once, and a substantive re-roll is kept', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = { id: 'adhoc-reroll', domain: 'adhoc', source: 'manual', title: 't', promptContext: { rawText: 'do the thing' } };
    let n = 0;
    const localCall = async () => {
      n += 1;
      return { response: n === 1 ? '1. lone stub' : PLAN_STUB, degenerate: null, attempts: 1 };
    };
    await draftTask(task, { localCall, withLockFn: async (d, fn) => fn(), ...declineLocalTiers() });
    // call 1 = thin first plan, call 2 = the one re-roll, call 3 = the preliminary
    // decompose check (returns PLAN_STUB, not JSON, so it parses to null and the task
    // falls through to the -- stubbed/declining -- tier ladder).
    assert.equal(n, 3, 'thin first plan + exactly one re-roll + the preliminary decompose check');
    assert.equal(task.planResponse, PLAN_STUB);
    assert.equal(task.lastGoodPlan, PLAN_STUB);
    const planDone = (task.history || []).find((e) => e.stage === 'plan-done');
    assert.match(planDone.detail, /re-rolled once/);
  });
});

// Second Brain [[dspy-refine]] research, 2026-09-08: dspy.Refine deliberately samples every
// retry at temperature=1.0 to avoid attempts collapsing into near-identical repeats. The
// plan re-roll above is a genuine same-prompt retry (identical planPrompt, second call) --
// it must diversify, unlike the first attempt.
test('runPlanPass (adhoc): the plan re-roll samples at RETRY_TEMPERATURE, not the first attempt\'s temperature', async () => {
  await withFixtureRepo(async (draftTask) => {
    const { RETRY_TEMPERATURE } = require('./local-draft.js');
    const task = { id: 'adhoc-reroll-temp', domain: 'adhoc', source: 'manual', title: 't', promptContext: { rawText: 'do the thing' } };
    const temps = [];
    const localCall = async (opts) => {
      temps.push(opts.temperature);
      return { response: temps.length === 1 ? '1. lone stub' : PLAN_STUB, degenerate: null, attempts: 1 };
    };
    await draftTask(task, { localCall, withLockFn: async (d, fn) => fn(), ...declineLocalTiers() });
    // temps[0] = thin first plan, temps[1] = the re-roll, temps[2] = the preliminary decompose check.
    assert.equal(temps[0], 0.4, 'the first attempt stays at the normal temperature');
    assert.equal(temps[1], RETRY_TEMPERATURE, 'the re-roll (a genuine same-prompt retry) must diversify');
  });
});

// --- HUB0159 · 3/3: plan-pass import-binding cap (planImportBindingProblem) acceptance tests ---
// The heuristic (src/adhoc-diff-sanity.js's planImportBindingProblem) counts import-binding
// steps ONLY inside fenced code blocks; >=2 such steps is 'too-many-import-binding-steps',
// and one step without a verbatim require('...') / import ... from '...' anchor is
// 'missing-verbatim-find-anchor'. runPlanPass (src/local-draft.js) re-plans ONCE at
// RETRY_TEMPERATURE on a flagged plan, then always accepts the second roll (emitting
// 'plan-accepted-after-rejection' when that roll ALSO trips the cap) -- a legitimate plan
// is never dropped forever. Both plans below are substantive (>=2 numbered steps, >=200
// chars) so the ordinary thin-plan gate stays out of the way.
const BINDING_PLAN_TWO_STEPS = [
  '1. Add the new module src/lib/import-binding-check.js holding the check logic:',
  '   ```js',
  "   const { planImportBindingProblem } = require('./adhoc-diff-sanity.js');",
  '   ```',
  '2. Wire it into runPlanPass in src/local-draft.js:',
  '   ```js',
  "   const { appendHistoryEvent } = require('./task-history.js');",
  '   ```',
  '3. Run a targeted check on the two changed files and hand back the resulting diff for review.',
].join('\n');
const BINDING_PLAN_ONE_STEP = [
  '1. Add the single binding the feature needs in src/local-draft.js:',
  '   ```js',
  "   const { planImportBindingProblem } = require('./adhoc-diff-sanity.js');",
  '   ```',
  '2. Use it in runPlanPass to flag wiring plans and re-roll exactly once at retry temperature.',
  '3. Run a targeted check on the changed files and hand back the resulting diff for review.',
].join('\n');

test('runPlanPass (adhoc): an over-cap plan is rejected, and the re-planned one-step plan is kept', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = { id: 'adhoc-binding-rej', domain: 'adhoc', source: 'manual', title: 't', promptContext: { rawText: 'do the thing' } };
    let n = 0;
    const localCall = async () => {
      n += 1;
      return { response: n === 1 ? BINDING_PLAN_TWO_STEPS : BINDING_PLAN_ONE_STEP, degenerate: null, attempts: 1 };
    };
    const res = await draftTask(task, { localCall, withLockFn: async (d, fn) => fn(), ...declineLocalTiers() });
    // call 1 = over-cap first plan, call 2 = the one binding re-roll, call 3 = the
    // preliminary decompose check (non-JSON -> null -> falls to the declined tier).
    assert.equal(n, 3, 'over-cap first plan + exactly one binding re-roll + the preliminary decompose check');
    const rejected = (task.history || []).find((e) => e.stage === 'plan-rejected');
    assert.ok(rejected, 'a plan-rejected history event must exist for the over-cap plan');
    assert.match(rejected.detail, /too-many-import-binding-steps/);
    assert.equal(task.planResponse, BINDING_PLAN_ONE_STEP, 'the accepted plan must be the re-planned one');
    // The re-planned plan passes the cap, so NO acceptance-after-rejection may fire.
    assert.ok(!(task.history || []).some((e) => e.stage === 'plan-accepted-after-rejection'));
    // Rejection must be re-plan, not a plan-level hard fail: the block (if any) comes from
    // the deliberately-declined tier stub, never from the import-binding cap.
    assert.ok(!(res && res.blockedReason && /import-binding/.test(String(res.blockedReason))));
  });
});

test('runPlanPass (adhoc): a single-binding plan with a verbatim anchor passes with no rejection', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = { id: 'adhoc-binding-ok', domain: 'adhoc', source: 'manual', title: 't', promptContext: { rawText: 'do the thing' } };
    let n = 0;
    const localCall = async () => {
      n += 1;
      return { response: BINDING_PLAN_ONE_STEP, degenerate: null, attempts: 1 };
    };
    await draftTask(task, { localCall, withLockFn: async (d, fn) => fn(), ...declineLocalTiers() });
    assert.ok(!(task.history || []).some((e) => e.stage === 'plan-rejected'), 'no plan-rejected event for a compliant plan');
    assert.ok(!(task.history || []).some((e) => e.stage === 'plan-accepted-after-rejection'));
    assert.equal(n, 2, 'first plan (accepted on the spot) + the preliminary decompose check -- no re-roll');
    assert.equal(task.planResponse, BINDING_PLAN_ONE_STEP, 'the compliant single-binding plan is accepted as-is');
  });
});

test('runPlanPass (adhoc): a legitimate multi-binding plan is accepted on the second attempt, never dropped', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = { id: 'adhoc-binding-acc', domain: 'adhoc', source: 'manual', title: 't', promptContext: { rawText: 'do the thing' } };
    let n = 0;
    const localCall = async () => {
      n += 1;
      return { response: BINDING_PLAN_TWO_STEPS, degenerate: null, attempts: 1 };
    };
    const res = await draftTask(task, { localCall, withLockFn: async (d, fn) => fn(), ...declineLocalTiers() });
    // The SAME over-cap plan comes back on the re-roll: the guard must ACCEPT it (recorded)
    // rather than loop or drop the task -- the wrongly-dropped legitimate-plan case this
    // history event exists to make findable.
    assert.equal(n, 3, 'over-cap first plan + exactly one binding re-roll + the preliminary decompose check');
    const rejected = (task.history || []).find((e) => e.stage === 'plan-rejected');
    assert.ok(rejected && /too-many-import-binding-steps/.test(rejected.detail));
    const accepted = (task.history || []).find((e) => e.stage === 'plan-accepted-after-rejection');
    assert.ok(accepted, 'a plan-accepted-after-rejection event must record the second-attempt acceptance');
    assert.equal(task.planResponse, BINDING_PLAN_TWO_STEPS, 'the second-attempt plan is the accepted plan, not dropped');
    // The cap must be re-plan-once + accept, never a plan-level hard block.
    assert.ok(!(res && res.blockedReason && /import-binding/.test(String(res.blockedReason))));
  });
});

test('runPlanPass (adhoc): two thin rolls fall back to a prior attempt\'s plan verbatim', async () => {
  await withFixtureRepo(async (draftTask) => {
    const priorPlan = [
      '1. Open python/dashboard/templates/index.html and locate renderTaskDetailModal / the actionHeader row.',
      '2. Add a "Send to chat" button there and wire it to a new POST endpoint in python/dashboard/app.py.',
      '3. Rename the Brain Dump "Discuss" button to "Send to Chat" and remove the provider toggle.',
      '4. Run a targeted check on the changed files and hand back the diff.',
    ].join('\n');
    const task = {
      id: 'adhoc-seed', domain: 'adhoc', source: 'manual', title: 't',
      promptContext: { rawText: 'do the thing' },
      draftAttempts: [{ attemptNo: 1, plan: { chars: priorPlan.length, text: priorPlan }, outcome: 'needs-clarification' }],
    };
    await draftTask(task, { localCall: fakeLocalCall('1. stub'), withLockFn: async (d, fn) => fn(), ...declineLocalTiers() });
    assert.equal(task.planResponse, priorPlan);
    assert.equal(task.lastGoodPlan, priorPlan);
    const planDone = (task.history || []).find((e) => e.stage === 'plan-done');
    assert.match(planDone.detail, /reused a prior attempt's plan/);
    assert.equal(task.draftAttempts[1].plan.seededFromPrior, true);
    assert.equal(task._seedPlan, undefined, 'the transient seed is not left on the task');
  });
});

// Refused-seed and exact-P-n tests (step 2 of 3). A plan the principles gate refused for a
// failing P-4 must not seed the next plan with that line; a passing plan seeds whole; an exact
// P-4 line in the task text must reach the planner prompt verbatim.
// local-draft.js reads AGENT_MANAGER_REPO_ROOT at load time; set a temp root when no earlier test has.
function loadBestPriorPlan() {
  if (!process.env.AGENT_MANAGER_REPO_ROOT) process.env.AGENT_MANAGER_REPO_ROOT = os.tmpdir();
  return require('./local-draft.js').bestPriorPlan;
}
const REFUSED_SEED_PLAN = [
  '1. Read src/a.js and confirm the current empty-case behaviour before changing anything in it.',
  '2. Add the empty-case branch to renderWidgetStore and keep the rest of the function unchanged.',
  '3. Run the targeted check on src/a.js and hand back the diff for review.',
  '',
  '## Principles',
  'P-4: a failing refused seed passes into the next plan -> caught by test 1, goes to the implementer',
].join('\n');

test('refused seed: a lastGoodPlan refused for a failing P-4 is seeded without that line but keeps its steps', () => {
  const bestPriorPlan = loadBestPriorPlan();
  const task = { lastGoodPlan: REFUSED_SEED_PLAN, needsClarification: { reason: 'missing P-4 failure-state answer' } };
  const seed = bestPriorPlan(task);
  assert.ok(seed, 'a seed is returned');
  assert.ok(!seed.includes('P-4: a failing refused seed'), 'the refused P-4 line is stripped from the seed');
  assert.ok(!seed.includes('## Principles'), 'the Principles section is stripped from the refused seed');
  assert.ok(seed.includes('2. Add the empty-case branch to renderWidgetStore'), 'the plan step text is kept');
});

test('seed: a plan that passes the principles check with no refusal reason is seeded whole, Principles section included', () => {
  const bestPriorPlan = loadBestPriorPlan();
  const passing = REFUSED_SEED_PLAN.replace('P-4: a failing refused seed', 'P-4: a passing seed');
  const seed = bestPriorPlan({ lastGoodPlan: passing });
  assert.equal(seed, passing, 'the whole plan is seeded unchanged');
  assert.ok(seed.includes('## Principles'), 'the Principles section stays in a non-refused seed');
});

test('exact P-4 line: a P-4 line in the task text reaches the planner prompt verbatim under the principle-lines heading', () => {
  withFixtureRepo(() => {
    const { buildPlanPrompt } = require('./prompts.js');
    const exact = 'P-4: the refused seed keeps its failing line -> caught by test 3, goes to the implementer';
    const prompt = buildPlanPrompt({
      id: 'adhoc-exact-p4-1', domain: 'adhoc', source: 'manual', title: 'test',
      promptContext: { rawText: 'Strip refused principles from the seed.\n' + exact + '\n' },
    });
    assert.ok(prompt.includes('PRINCIPLE LINES (keep these verbatim in your plan):\n\n' + exact), 'the exact P-4 line is passed to the planner under the principle-lines heading');
  });
});

test('bestPriorPlan: newest usable plan wins; degenerate and thin records are skipped; lastGoodPlan is the fallback', () => {
  const { bestPriorPlan } = require('./local-draft.js');
  const good = Array.from({ length: 6 }, (_, i) => `${i + 1}. a reasonably detailed step that describes some real work to carry out`).join('\n');
  assert.equal(bestPriorPlan({ draftAttempts: [
    { plan: { text: good, chars: good.length } },
    { plan: { degenerate: 'empty', chars: 0 } },
    { plan: { text: '1. too short', chars: 12 } },
  ] }), good, 'skips the newer degenerate + thin records');
  assert.equal(bestPriorPlan({ draftAttempts: [{ plan: { text: '1. too short' } }], lastGoodPlan: good }), good);
  assert.equal(bestPriorPlan({ draftAttempts: [] }), null);
  assert.equal(bestPriorPlan({ draftAttempts: [{ collapsed: true, planChars: 999 }] }), null, 'a collapsed record carries no plan.text');
});

test('planIsThin: fewer than 2 numbered steps or under the char floor is thin; a real multi-step plan is not', () => {
  const { planIsThin } = require('./local-draft.js');
  assert.equal(planIsThin('1. **Inspect the current code before changing anything**'), true);
  assert.equal(planIsThin('1. a\n2. b'), true, 'two steps but far too short');
  assert.equal(planIsThin(''), true);
  assert.equal(planIsThin(undefined), true);
  assert.equal(planIsThin(PLAN_STUB), false);
});

test('planIsThin: a real plan whose steps are markdown headings ("## 1.") is not thin', () => {
  const { planIsThin } = require('./local-draft.js');
  const headingPlan = [
    '## 1. Locate the detail modal',
    'The modal is rendered in src/ui.js; find the component that owns tailModal and actionHeader.',
    '',
    '## 2. Adjust the header layout',
    'Update the flex container so the action buttons align right without wrapping on narrow widths.',
    '',
    '### 3. Verify',
    'Run the dashboard and confirm the header renders correctly at 320px and 1280px.',
  ].join('\n');
  assert.ok(headingPlan.length >= 200);
  assert.equal(planIsThin(headingPlan), false);
});

// 2026-09-02: promptContext.fetchedFiles is frozen at candidate-creation; a sibling AC on
// the same file merging in the meantime left blocked observability_fix tasks re-drafting a
// stale view (duplicate `import logging`). refreshCandidateFetchedFiles re-reads from disk.
test('refreshCandidateFetchedFiles re-reads each fetched path from the current repoRoot, re-windowed', () => {
  const { refreshCandidateFetchedFiles } = require('./local-draft.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-refresh-'));
  fs.writeFileSync(path.join(dir, 'a.py'), 'import logging\nlog = logging.getLogger(__name__)\n\ndef f():\n    return 1\n');
  const prev = process.env.AGENT_MANAGER_REPO_ROOT;
  process.env.AGENT_MANAGER_REPO_ROOT = dir;
  delete require.cache[require.resolve('./config.js')];
  try {
    const task = {
      source: 'observability_fix',
      promptContext: {
        body: '### AC-1\nSnippet:\n```\ndef f():\n    return 1\n```\n',
        fetchedFiles: [
          { path: 'a.py', content: 'def f():\n    return 1\n' }, // STALE: no import
          { path: 'gone.py', content: 'frozen fallback' },        // deleted -> keep frozen
        ],
      },
    };
    refreshCandidateFetchedFiles(task);
    const a = task.promptContext.fetchedFiles.find((f) => f.path === 'a.py');
    assert.match(a.content, /import logging/, 'refreshed from disk -- now shows the real import');
    const gone = task.promptContext.fetchedFiles.find((f) => f.path === 'gone.py');
    assert.equal(gone.content, 'frozen fallback', 'a missing path keeps its frozen snapshot');
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_REPO_ROOT;
    else process.env.AGENT_MANAGER_REPO_ROOT = prev;
    delete require.cache[require.resolve('./config.js')];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 2026-09-19 (PropertyForager arch-review-ac-1): a task created before the shared Files: resolver kept
// files ['SearchView'] + an EMPTY fetchedFiles, and a requeue keeps that stored promptContext, so it re-drafted
// with no code. The refresh now fetches declared files missing from the snapshot.
test('refreshCandidateFetchedFiles heals a stale snapshot: fetches a declared file that resolves to a real file, rewrites the entry, and is idempotent', () => {
  const { refreshCandidateFetchedFiles } = require('./local-draft.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-heal-'));
  fs.mkdirSync(path.join(dir, 'src', 'components'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'components', 'SearchView.tsx'), 'export function SearchView() { return null; }\n');
  const prev = process.env.AGENT_MANAGER_REPO_ROOT;
  process.env.AGENT_MANAGER_REPO_ROOT = dir;
  delete require.cache[require.resolve('./config.js')];
  try {
    const task = { source: 'arch_review', history: [], promptContext: { body: '### AC-1\nFiles: SearchView\n', files: ['SearchView', 'Ghost.ts'], fetchedFiles: [] } };
    refreshCandidateFetchedFiles(task);
    assert.deepEqual(task.promptContext.files, ['src/components/SearchView.tsx', 'Ghost.ts'], 'real entry rewritten, unresolvable one untouched');
    assert.deepEqual(task.promptContext.fetchedFiles.map((f) => f.path), ['src/components/SearchView.tsx']);
    assert.match(task.promptContext.fetchedFiles[0].content, /SearchView/);
    assert.ok(task.history.some((e) => e.stage === 'context-refreshed'));
    const events = task.history.length;
    refreshCandidateFetchedFiles(task); // idempotent: no duplicate fetch, no new event
    assert.equal(task.promptContext.fetchedFiles.length, 1);
    assert.equal(task.history.length, events);
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_REPO_ROOT; else process.env.AGENT_MANAGER_REPO_ROOT = prev;
    delete require.cache[require.resolve('./config.js')];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('refreshCandidateFetchedFiles is a no-op when there are no fetchedFiles / no path-jail escape', () => {
  const { refreshCandidateFetchedFiles } = require('./local-draft.js');
  const t1 = { source: 'observability_fix', promptContext: {} };
  refreshCandidateFetchedFiles(t1); // must not throw
  const t2 = { source: 'observability_fix', promptContext: { fetchedFiles: [{ path: '../../etc/passwd', content: 'x' }] } };
  refreshCandidateFetchedFiles(t2);
  assert.equal(t2.promptContext.fetchedFiles[0].content, 'x', 'a path outside repoRoot is left untouched');
});

// --- side-finding capture: strictOutputOnly opt-out (2026-09-05) --------------------

test('a source registered strictOutputOnly:true (e.g. brain_dump_sort) gets allowSideFindings:false on every real call', async () => {
  await withFixtureRepo(async (draftTask) => {
    const { getRegisteredSource } = require('./task-source-registry.js');
    assert.equal(getRegisteredSource('brain_dump_sort').strictOutputOnly, true, 'sanity check on the real registration this test depends on');

    const task = { id: 'strict-test-1', domain: 'default', source: 'brain_dump_sort', title: 'test', promptContext: { rawText: 'a note to classify', tags: [] } };
    const capturedOpts = [];
    let callCount = 0;
    const localCall = async (opts) => {
      capturedOpts.push(opts);
      callCount++;
      if (callCount === 1) return { response: 'confident match: none', degenerate: null, attempts: 1 };
      if (callCount === 2) return { response: JSON.stringify({ category: 'idea', secondBrainPath: 'x.md', tags: [], actionable: false, rationale: 'r' }), degenerate: null, attempts: 1 };
      return { response: 'NO ISSUES FOUND', degenerate: null, attempts: 1 };
    };

    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });

    assert.ok(capturedOpts.length >= 2, 'plan + implement at least');
    for (const opts of capturedOpts) {
      assert.equal(opts.allowSideFindings, false);
    }
  });
});

test('a normal source (no strictOutputOnly) does not get allowSideFindings forced at all -- side-finding.js keeps its own true default', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = {
      id: 'arch-review-nonstrict-1', domain: 'default', source: 'arch_review', title: 'test',
      promptContext: { candidateId: 'AC-1', title: 'x', files: ['src/apply-task.js'], fetchedFiles: [{ path: 'src/apply-task.js', content: 'function f() {}\n' }], body: 'Files: src/apply-task.js' },
    };
    const capturedOpts = [];
    let n = 0;
    const localCall = async (opts) => {
      capturedOpts.push(opts);
      n++;
      if (n === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      return { response: 'RESOLUTION: implemented\ndid it', degenerate: null, attempts: 1 };
    };
    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });
    assert.ok(capturedOpts.length >= 1);
    for (const opts of capturedOpts) {
      assert.equal('allowSideFindings' in opts, false, 'left unset -- the callee (local-client.js/runPlanWithTools) applies its own default of true');
    }
  });
});

test('every real call site threads task.id and its own stage name into opts, so side-finding.js can trace a finding back to its source task', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = {
      id: 'arch-review-taskid-1', domain: 'default', source: 'arch_review', title: 'test',
      promptContext: { candidateId: 'AC-1', title: 'x', files: ['src/apply-task.js'], fetchedFiles: [{ path: 'src/apply-task.js', content: 'function f() {}\n' }], body: 'Files: src/apply-task.js' },
    };
    const capturedOpts = [];
    let n = 0;
    const localCall = async (opts) => {
      capturedOpts.push(opts);
      n++;
      if (n === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      return { response: 'NO ISSUES FOUND', degenerate: null, attempts: 1 };
    };
    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });

    assert.ok(capturedOpts.length >= 1);
    for (const opts of capturedOpts) {
      assert.equal(opts.taskId, 'arch-review-taskid-1');
      assert.ok(opts.stage, 'every real call site names its own stage');
    }
    // Spot-check the exact stage names on the two calls this run actually reaches.
    assert.equal(capturedOpts[0].stage, 'plan');
  });
});

// 2026-09-17, pipeline hardening: installStdoutEpipeGuard() -- a broken pipe on
// process.stdout is an async 'error' event, not a thrown exception, so nothing already
// wrapping main()/draftTask() in a try/catch can ever catch it; with no listener, Node's
// default behavior is to crash the whole process. Confirmed live: exactly this shape (a
// downstream Python reader crashing mid-stream and closing its read end) killed a worker
// lane outright with no self-recovery signal. Tests drive the listener directly by
// emitting a real 'error' event on process.stdout in-process, rather than spawning a
// subprocess and simulating an OS-level broken pipe -- the risky, novel part is the
// listener's own logic (does it swallow EPIPE and exit clean, does it still surface a
// genuinely different error), not the OS plumbing around it.
test('installStdoutEpipeGuard: an EPIPE on stdout is swallowed -- exitCode set to 0, not crashed, and the lost result is reported on stderr', () => {
  const { installStdoutEpipeGuard } = require('./local-draft.js');
  const originalExitCode = process.exitCode;
  const stderrWrites = [];
  const originalStderrWrite = process.stderr.write;
  process.stderr.write = (chunk) => { stderrWrites.push(chunk); return true; };
  const fakeStream = new EventEmitter();
  try {
    process.exitCode = undefined;
    installStdoutEpipeGuard('test-label', fakeStream);
    const err = new Error('write EPIPE');
    err.code = 'EPIPE';
    fakeStream.emit('error', err);
    assert.equal(process.exitCode, 0);
    assert.equal(stderrWrites.length, 1, 'an EPIPE swallow reports the lost result on stderr exactly once');
    assert.match(stderrWrites[0], /\[test-label\] stdout broken pipe \(EPIPE\): result not delivered/);
  } finally {
    process.stderr.write = originalStderrWrite;
    process.exitCode = originalExitCode;
  }
});

test('installStdoutEpipeGuard: a non-EPIPE stdout error is still surfaced to stderr, not silently dropped', () => {
  const { installStdoutEpipeGuard } = require('./local-draft.js');
  const originalExitCode = process.exitCode;
  const stderrWrites = [];
  const originalStderrWrite = process.stderr.write;
  process.stderr.write = (chunk) => { stderrWrites.push(chunk); return true; };
  const fakeStream = new EventEmitter();
  try {
    process.exitCode = undefined;
    installStdoutEpipeGuard('test-label', fakeStream);
    const err = new Error('something else entirely');
    err.code = 'ENOSPC';
    fakeStream.emit('error', err);
    assert.equal(process.exitCode, undefined, 'a non-EPIPE error does not force a clean exit code');
    assert.equal(stderrWrites.length, 1);
    assert.match(stderrWrites[0], /\[test-label\] stdout write failed \(non-fatal\): something else entirely/);
  } finally {
    process.stderr.write = originalStderrWrite;
    process.exitCode = originalExitCode;
  }
});

// --- write-time candidate size gate (ADR-0023 S1; src/candidate-size-gate.js) --
// A directToMain source's oversized candidate write-up is bounced through the NORMAL reject-retry path: blockedStage 'review',
// reviewInconclusive NOT set (a size violation is deterministic, not a stochastic gate flake).
const sizeGateBlock = (problem) => `### AC-1 · A candidate\nStrength: Strong\nFiles: src/x.js\n\nProblem:\n${problem}\n\nSolution:\nS\n\nBenefits:\nB\n`;

async function runSizeGateDraft(sourceName, entryExtras, response, taskId) {
  let task;
  await withFixtureRepo(async (draftTask) => {
    const { registerTaskSource, updateTaskSource, getRegisteredSource } = require('./task-source-registry.js');
    const p = require('./prompts.js');
    if (!getRegisteredSource(sourceName)) {
      registerTaskSource(sourceName, { priority: 80, next: () => null, ...entryExtras });
      updateTaskSource(sourceName, { buildPlanPrompt: p.archReviewPlanPrompt, buildImplementPrompt: p.archReviewImplementPrompt });
    }
    task = {
      id: taskId, domain: 'default', source: sourceName, title: 'test',
      promptContext: { candidateId: 'AC-1', title: 'x', files: ['src/x.js'], fetchedFiles: [{ path: 'src/x.js', content: 'function f(){}\n' }], body: 'Files: src/x.js' },
    };
    let n = 0;
    const localCall = async () => {
      n += 1;
      if (n === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
      return { response, degenerate: null, attempts: 1 };
    };
    await draftTask(task, { localCall, withLockFn: async (dir, fn) => fn() });
  });
  return task;
}

test('draftTask blocks an oversized candidate from a directToMain source as a genuine review rejection (reviewInconclusive unset)', async () => {
  const { isReviewRejection } = require('./reject-retry-check.js');
  const task = await runSizeGateDraft('size_gate_oversized_source', { directToMain: true }, sizeGateBlock('x'.repeat(4300)), 'size-gate-oversized-1');
  assert.equal(task.blockedStage, 'review');
  assert.equal(task.reviewInconclusive, undefined);
  assert.match(task.blockedReason, /Oversized candidate/);
  assert.match(task.blockedReason, /"A candidate" is \d+ chars/);
  assert.deepEqual(task.priorRejectionFeedback, [task.blockedReason]);
  assert.match(task.history.find((h) => h.stage === 'blocked').detail, /Oversized candidate/);
  assert.equal(isReviewRejection(task), true);
});

test('draftTask does not block a short candidate from a directToMain source on size', async () => {
  const task = await runSizeGateDraft('size_gate_short_source', { directToMain: true }, sizeGateBlock('tiny'), 'size-gate-short-1');
  assert.doesNotMatch(String(task.blockedReason || ''), /Oversized candidate/);
});

test('draftTask does not apply the size gate to a source that is not directToMain', async () => {
  const task = await runSizeGateDraft('size_gate_not_direct_source', {}, sizeGateBlock('x'.repeat(4300)), 'size-gate-not-direct-1');
  assert.doesNotMatch(String(task.blockedReason || ''), /Oversized candidate/);
});

test('draftTask leaves an oversized draft unblocked when AGENT_MANAGER_CANDIDATE_SIZE_GATE=false', async () => {
  const prev = process.env.AGENT_MANAGER_CANDIDATE_SIZE_GATE;
  process.env.AGENT_MANAGER_CANDIDATE_SIZE_GATE = 'false';
  try {
    const task = await runSizeGateDraft('size_gate_killswitch_source', { directToMain: true }, sizeGateBlock('x'.repeat(4300)), 'size-gate-killswitch-1');
    assert.doesNotMatch(String(task.blockedReason || ''), /Oversized candidate/);
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_CANDIDATE_SIZE_GATE; else process.env.AGENT_MANAGER_CANDIDATE_SIZE_GATE = prev;
  }
});

// ---- test-framework gate (lib/test-framework.js), 2026-10-08 --------------------------------------------------------------------------------------
// A Group B draft that CREATES a test file for a framework its package cannot run is blocked before the critique call, with the fix in the feedback.
function tfScript(createdFile, content) {
  let n = 0;
  const calls = [];
  const fn = async (opts) => {
    n += 1; calls.push(n);
    if (n === 1) return { response: 'plan text', degenerate: null, attempts: 1 };
    if (n === 2) return { response: JSON.stringify([{ mode: 'create', file: createdFile, content }]), degenerate: null, attempts: 1 };
    return { response: 'NO ISSUES FOUND', degenerate: null, attempts: 1 };
  };
  fn.calls = calls;
  return fn;
}
function tfTask(id, over = {}) {
  return {
    id, domain: 'default', source: 'observability_fix', title: 'Add a test for x', localRejectCount: 0, history: [],
    promptContext: { candidateId: 'AC-3', title: 'x', files: ['src/x.js'], fetchedFiles: [{ path: 'src/x.js', content: 'function real() {\n  return 1;\n}\n' }], body: 'Files: src/x.js' }, ...over,
  };
}
function tfSeed(dir) {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'pkg', dependencies: {} }));
  fs.writeFileSync(path.join(dir, 'src', 'x.js'), 'function real() {\n  return 1;\n}\n');
  fs.writeFileSync(path.join(dir, 'src', 'sibling.test.js'), "const test = require('node:test');\ntest('s', () => {});\n");
}
const JESTY = "describe('x', () => { it('y', () => { const f = jest.fn(); expect(f).toBeDefined(); }); });\n";

test('test-framework gate: a created jest test in a node:test package blocks the draft BEFORE the critique call, naming the sibling test as the example', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    tfSeed(dir);
    const task = tfTask('tf-block-1');
    const localCall = tfScript('src/new.test.js', JESTY);
    const result = await draftTask(task, { localCall, withLockFn: async (d, fn) => fn() });
    assert.equal(task.critiqueOutcome, 'test-framework-failed');
    assert.ok(task.blockedStage);
    assert.match(task.blockedReason, /Test framework not usable/);
    assert.match(task.blockedReason, /src\/new\.test\.js.*written for jest/);
    assert.match(task.blockedReason, /sibling\.test\.js/, 'an existing test is named as the example to follow');
    assert.ok(task.priorRejectionFeedback.some((f) => /Test framework not usable/.test(f)), 'the redraft sees the feedback');
    assert.deepEqual(task.testFrameworkBlocked, ['src/new.test.js']);
    assert.ok(result && result.blocked === true);
    assert.deepEqual(localCall.calls, [1, 2], 'plan and implement only: the critique model was never called');
  });
});

test('test-framework gate: a node:test file in the same package passes through to the critique; so does a framework the same change adds', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    tfSeed(dir);
    const ok = tfTask('tf-ok-1');
    const call = tfScript('src/new.test.js', "const test = require('node:test');\ntest('n', () => {});\n");
    await draftTask(ok, { localCall: call, withLockFn: async (d, fn) => fn() });
    assert.notEqual(ok.critiqueOutcome, 'test-framework-failed');
    assert.ok(call.calls.length >= 3, 'the critique call happened');
  });
});

test('test-framework gate: the same files blocked a second time are waved through as an advisory, so a false positive cannot strand the task', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    tfSeed(dir);
    const task = tfTask('tf-repeat-1', { testFrameworkBlocked: ['src/new.test.js'] });
    const call = tfScript('src/new.test.js', JESTY);
    await draftTask(task, { localCall: call, withLockFn: async (d, fn) => fn() });
    assert.notEqual(task.critiqueOutcome, 'test-framework-failed');
    assert.equal(task.testFrameworkBlocked, undefined);
    assert.ok(task.history.some((h) => h.stage === 'advisory' && /not blocking again/.test(h.detail || '')));
    assert.ok(call.calls.length >= 3);
  });
});

test('test-framework gate: AGENT_MANAGER_TEST_FRAMEWORK_GATE=off disables it', async () => {
  const prev = process.env.AGENT_MANAGER_TEST_FRAMEWORK_GATE;
  process.env.AGENT_MANAGER_TEST_FRAMEWORK_GATE = 'off';
  try {
    await withFixtureRepo(async (draftTask, dir) => {
      tfSeed(dir);
      const task = tfTask('tf-off-1');
      await draftTask(task, { localCall: tfScript('src/new.test.js', JESTY), withLockFn: async (d, fn) => fn() });
      assert.notEqual(task.critiqueOutcome, 'test-framework-failed');
    });
  } finally { if (prev === undefined) delete process.env.AGENT_MANAGER_TEST_FRAMEWORK_GATE; else process.env.AGENT_MANAGER_TEST_FRAMEWORK_GATE = prev; }
});

test('test-framework prompt line: a task that concerns tests gets the repo\'s real conventions appended to the implement prompt; an unrelated task does not', () => {
  const { withTestConventions } = require('./lib/implement-critique.js');
  const tf = require('./lib/test-framework.js');
  tf.clearCache();
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tfp-'));
  fs.mkdirSync(path.join(d, 'src'), { recursive: true });
  fs.writeFileSync(path.join(d, 'package.json'), '{}');
  fs.writeFileSync(path.join(d, 'src', 'a.test.js'), "const test = require('node:test');\n");
  const prev = process.env.AGENT_MANAGER_REPO_ROOT;
  process.env.AGENT_MANAGER_REPO_ROOT = d;
  try {
    const testy = { title: 'Add unit tests for a', planResponse: '', promptContext: { rawText: 'Write a test.', files: ['src/a.js'] } };
    assert.match(withTestConventions(testy, 'BASE PROMPT'), /^BASE PROMPT\n\nTEST CONVENTIONS[\s\S]*tests use node:test/);
    assert.equal(withTestConventions({ title: 'Rename a helper', promptContext: { rawText: 'no relation', files: ['src/a.js'] } }, 'BASE PROMPT'), 'BASE PROMPT');
  } finally { if (prev === undefined) delete process.env.AGENT_MANAGER_REPO_ROOT; else process.env.AGENT_MANAGER_REPO_ROOT = prev; tf.clearCache(); }
});

// 2026-10-16: an adhoc task requeued as an agentic continuation (isAgenticContinuation, priorPartialDiff) already holds its plan, orient notes and
// acceptance criteria, yet the plan pass re-ran on every attempt and kept ending in 'Plan pass degenerate: truncated' (the extend-the-merged-doc
// task: six blocked attempts). A continuation whose own earlier attempt wrote a plan with a CRITERIA: block now reuses it: no orient pass, no plan call.
const CONTINUATION_PLAN = [
  'PLAN',
  '1. Read the current state of the working tree and confirm which of the edits from the earlier pass are already applied.',
  '2. Finish the remaining edits in the one file the task names, building on what is already there without redoing it.',
  '3. Run the targeted check on what changed and hand back the resulting diff for review.',
  'CRITERIA:',
  '- The remaining sections exist in the one file the task names',
  '- No other file is touched',
].join('\n');

function continuationHarness(taskOverrides) {
  const stages = [];
  let orientCalls = 0;
  const localCall = async (opts) => { stages.push(opts.stage || 'other'); return { response: PLAN_STUB, degenerate: null, attempts: 1 }; };
  const runOrientPassFn = async () => { orientCalls += 1; return { skipped: true, notes: '' }; };
  const task = {
    id: 'adhoc-continuation-test', domain: 'adhoc', source: 'manual', title: 'test', promptContext: { rawText: 'extend the doc' },
    isAgenticContinuation: true, priorPartialDiff: 'diff --git a/x b/x\n', agenticContinuationCount: 1,
    lastGoodPlan: CONTINUATION_PLAN, orientNotes: 'earlier orient report', oriented: true,
    ...taskOverrides,
  };
  const deps = {
    localCall, runOrientPassFn,
    draftAdhocViaLocalAgenticWriteFn: async (t) => { t.adhocResolution = 'no-changes-needed'; t.implementResponse = 'RESOLUTION: no-changes-needed\n\nnothing to do'; return { succeeded: true, blocked: false }; },
  };
  return { task, deps, stages, orientCount: () => orientCalls };
}

test('an agentic continuation with its own prior plan makes no orient pass and no plan call, and keeps the plan and its acceptance criteria', async () => {
  await withFixtureRepo(async (draftTask) => {
    const h = continuationHarness({});
    await draftTask(h.task, h.deps);
    assert.equal(h.stages.filter((s) => s === 'plan').length, 0, 'no plan model call');
    assert.equal(h.orientCount(), 0, 'no orient pass');
    assert.equal(h.task.planResponse, CONTINUATION_PLAN);
    assert.deepEqual(h.task.acceptanceCriteria, ['The remaining sections exist in the one file the task names', 'No other file is touched']);
    assert.equal(h.task.acceptanceCriteriaSource, 'plan-derived');
    assert.ok(h.task.history.some((e) => e.stage === 'plan-done' && /reused the prior plan for an agentic continuation/.test(e.detail)));
  });
});

test('a continuation whose prior plan is thin still runs the plan pass', async () => {
  await withFixtureRepo(async (draftTask) => {
    const h = continuationHarness({ lastGoodPlan: '1. Do it.' });
    await draftTask(h.task, h.deps);
    assert.ok(h.stages.filter((s) => s === 'plan').length >= 1, 'a thin plan is not reused');
  });
});

test('a continuation whose prior plan has no CRITERIA: block still runs the plan pass', async () => {
  await withFixtureRepo(async (draftTask) => {
    const h = continuationHarness({ lastGoodPlan: CONTINUATION_PLAN.split('CRITERIA:')[0] });
    await draftTask(h.task, h.deps);
    assert.ok(h.stages.filter((s) => s === 'plan').length >= 1, 'no acceptance criteria derivable -> plan as before');
  });
});

test('a task that is not an agentic continuation still runs the plan pass even when it has a lastGoodPlan', async () => {
  await withFixtureRepo(async (draftTask) => {
    const h = continuationHarness({ isAgenticContinuation: undefined, priorPartialDiff: undefined });
    await draftTask(h.task, h.deps);
    assert.ok(h.stages.filter((s) => s === 'plan').length >= 1);
  });
});

test('reusePriorPlanForContinuation never short-circuits the plan-critique re-plan (_planCritiqueRevised)', async () => {
  await withFixtureRepo(async () => {
    const { reusePriorPlanForContinuation } = require('./local-draft.js');
    const task = { id: 'adhoc-x', domain: 'adhoc', source: 'manual', promptContext: { rawText: 'x' }, isAgenticContinuation: true, lastGoodPlan: CONTINUATION_PLAN, _planCritiqueRevised: true };
    assert.equal(reusePriorPlanForContinuation(task, null), false);
    assert.equal(task.planResponse, undefined);
  });
});

test('bestPriorPlan: the plan the gate accepted (lastGoodPlan) wins over the roll recorded on the attempt before the gate', () => {
  const { bestPriorPlan } = require('./local-draft.js');
  const rejected = CONTINUATION_PLAN;
  const accepted = `${CONTINUATION_PLAN}\n## Principles\nP-1: the file change wakes it\n`;
  assert.equal(bestPriorPlan({ draftAttempts: [{ plan: { text: rejected } }], lastGoodPlan: accepted }), accepted);
});

test('bestPriorPlan: a plan cut at the attempt record cap is never reused, from the attempt record or from lastGoodPlan', () => {
  const { bestPriorPlan } = require('./local-draft.js');
  const { beginDraftAttempt, recordPlan, PLAN_TEXT_CAP } = require('./draft-attempt-record.js');
  const long = `${CONTINUATION_PLAN}\n${'x'.repeat(PLAN_TEXT_CAP)}`;
  const attempt = beginDraftAttempt({ id: 'adhoc-cap', history: [] });
  recordPlan(attempt, { text: long });
  assert.equal(bestPriorPlan({ draftAttempts: [attempt] }), null);
  assert.equal(bestPriorPlan({ draftAttempts: [attempt], lastGoodPlan: attempt.plan.text }), null);
  assert.equal(bestPriorPlan({ draftAttempts: [attempt], lastGoodPlan: long }), long, 'the whole copy is used');
  assert.equal(bestPriorPlan({ draftAttempts: [{ plan: { text: CONTINUATION_PLAN } }, attempt] }), CONTINUATION_PLAN, 'an older whole plan beats a newer cut one');
});

test('a continuation does not reuse, ungated, a plan the principles gate already sent back', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    const skill = path.join(dir, 'principles.md');
    fs.writeFileSync(skill, '## P-1 Triggers, not polls\nPlan question: What event wakes this?\n');
    const prev = process.env.AGENT_MANAGER_PRINCIPLES_PATH;
    process.env.AGENT_MANAGER_PRINCIPLES_PATH = skill;
    delete process.env.AGENT_MANAGER_PRINCIPLES; // the file turns the gate off; this test needs it on
    try {
      const history = [{ stage: 'plan-rejected', detail: 'missing Principles section' }];
      const h = continuationHarness({ history: [...history] });
      await draftTask(h.task, h.deps);
      assert.ok(h.stages.filter((s) => s === 'plan').length >= 1, 'the rejected plan goes through the gated plan pass');

      const ok = continuationHarness({ history: [...history], lastGoodPlan: `${CONTINUATION_PLAN}\n## Principles\nP-1: the file change wakes it\n` });
      await draftTask(ok.task, ok.deps);
      assert.equal(ok.stages.filter((s) => s === 'plan').length, 0, 'the accepted plan is reused with no model call');

      const never = continuationHarness({});
      await draftTask(never.task, never.deps);
      assert.equal(never.stages.filter((s) => s === 'plan').length, 0, 'a task the gate never sent back keeps its reuse');
    } finally {
      process.env.AGENT_MANAGER_PRINCIPLES = 'false';
      if (prev === undefined) delete process.env.AGENT_MANAGER_PRINCIPLES_PATH; else process.env.AGENT_MANAGER_PRINCIPLES_PATH = prev;
    }
  });
});

// archImportImplementPrompt now asks for the exact line "no real file to adapt" when no listed file fits. The implement pass must treat
// that as a terminal no-op (empty implementResponse, so the emptyApproval source auto-approves), not as a candidate to critique or requeue.
async function runArchImportWithImplementAnswer(implementAnswer) {
  let out;
  const prevCoreRoot = process.env.AGENT_MANAGER_CORE_REPO_ROOT;
  const prevGrep = process.env.AGENT_MANAGER_GREP_DIRS;
  try {
    await withFixtureRepo(async (draftTask, dir) => {
      process.env.AGENT_MANAGER_CORE_REPO_ROOT = dir;
      process.env.AGENT_MANAGER_GREP_DIRS = 'src';
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'realfile.js'), 'function stubProbeSymbol() {}\n');
      const calls = [];
      const localCall = async (prompt) => {
        calls.push(prompt);
        return { response: calls.length === 1 ? 'QUERY: stubProbeSymbol' : implementAnswer, degenerate: null, attempts: 1 };
      };
      const task = { id: 'arch-import-stub', domain: 'default', source: 'arch_import', title: 't', promptContext: { sourceProject: 'other-repo', rating: 'Strong', itemTitle: 'x', itemRationale: 'y' } };
      const result = await draftTask(task, { localCall, withLockFn: async (d, fn) => fn() });
      out = { task, result, calls: calls.length };
    });
  } finally {
    if (prevCoreRoot === undefined) delete process.env.AGENT_MANAGER_CORE_REPO_ROOT; else process.env.AGENT_MANAGER_CORE_REPO_ROOT = prevCoreRoot;
    if (prevGrep === undefined) delete process.env.AGENT_MANAGER_GREP_DIRS; else process.env.AGENT_MANAGER_GREP_DIRS = prevGrep;
  }
  return out;
}

test('arch_import: the "no real file to adapt" stub is a terminal no-op with an empty implementResponse', async () => {
  for (const answer of ['no real file to adapt', '  No real file to adapt.\n']) {
    const { task, result, calls } = await runArchImportWithImplementAnswer(answer);
    assert.equal(task.promptContext.harnessHits.length > 0, true, 'the fixture must give the plan real harness hits, else the zero-hit skip would fire instead');
    assert.equal(calls, 2, 'plan and implement only: no critique or revision call after the stub');
    assert.equal(result.succeeded, true);
    assert.equal(result.blocked, false);
    assert.equal(task.implementResponse, '');
    assert.ok((task.history || []).some((e) => e.stage === 'implement-done' && /no real file to adapt/.test(e.detail || e.message || JSON.stringify(e))));
  }
});

test('arch_import: a response that merely mentions the stub phrase is not treated as the stub', async () => {
  const answer = 'Candidate: reuse stubProbeSymbol in src/realfile.js. There is no real file to adapt elsewhere.';
  const { task } = await runArchImportWithImplementAnswer(answer);
  assert.notEqual(task.implementResponse, '');
});

test('a source that does not opt in via skipImplementWhenNoHarnessHits keeps a "no real file to adapt" answer untouched', async () => {
  await withFixtureRepo(async (draftTask) => {
    const { registerTaskSource, updateTaskSource } = require('./task-source-registry.js');
    const p = require('./prompts.js');
    registerTaskSource('stub_probe_no_optin', { priority: 80, next: () => null, emptyApproval: true });
    updateTaskSource('stub_probe_no_optin', { buildPlanPrompt: p.archImportPlanPrompt, buildImplementPrompt: p.archImportImplementPrompt });
    let n = 0;
    const localCall = async () => ({ response: ++n === 1 ? 'a plan' : 'no real file to adapt', degenerate: null, attempts: 1 });
    const task = { id: 'stub-no-optin', domain: 'default', source: 'stub_probe_no_optin', title: 't', promptContext: {} };
    await draftTask(task, { localCall, withLockFn: async (d, fn) => fn() }).catch(() => {});
    assert.equal(task.implementResponse, 'no real file to adapt');
  });
});

// 2026-11-03, context-provenance: stamp which grounding sources fed each drafted task.
// Pure module tests are in src/lib/context-provenance.test.js; these integration tests
// verify the stamp is actually attached by runPlanPass and survives persistence.
test('draftTask attaches task.contextProvenance with expected shape', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = { id: 'context-provenance-shape', domain: 'adhoc', source: 'manual', title: 'test', promptContext: { rawText: 'do the thing' } };

    let callCount = 0;
    const localCall = async () => {
      callCount++;
      if (callCount === 1) return { response: 'confident match: none -- no real match', degenerate: null, attempts: 1 };
      if (callCount === 2) return { response: JSON.stringify({ category: 'idea', secondBrainPath: 'x.md', tags: [], actionable: false, rationale: 'r' }), degenerate: null, attempts: 1 };
      return { response: 'NO ISSUES FOUND', degenerate: null, attempts: 1 };
    };

    await draftTask(task, { localCall, withLockFn: async (d, fn) => fn() });

    assert.ok(task.contextProvenance, 'contextProvenance must be attached');
    assert.equal(task.contextProvenance.v, 2);
    assert.equal(typeof task.contextProvenance.anchorFileCount, 'number');
    assert.ok(Array.isArray(task.contextProvenance.anchorPaths));
    assert.equal(typeof task.contextProvenance.grepQueryCount, 'number');
    assert.equal(typeof task.contextProvenance.grepHitFileCount, 'number');
    assert.ok(Array.isArray(task.contextProvenance.grepHitFiles));
    assert.equal(typeof task.contextProvenance.groundingChars, 'number');
    assert.equal(typeof task.contextProvenance.planWasGrounded, 'boolean');
    assert.equal(typeof task.contextProvenance.orientRan, 'boolean');
    assert.ok(task.contextProvenance.orientTurns === null || typeof task.contextProvenance.orientTurns === 'number');
    assert.equal(typeof task.contextProvenance.priorRejectionCount, 'number');
    assert.equal(typeof task.contextProvenance.priorVerdictCount, 'number');
  });
});

test('draftTask: a task that names a real file is stamped as grounded (the stamp reads the grounding OBJECT, not its text); one that names nothing is not', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    const fsx = require('fs');
    const pathx = require('path');
    fsx.mkdirSync(pathx.join(dir, 'src'), { recursive: true });
    fsx.writeFileSync(pathx.join(dir, 'src', 'stamp-target.js'), "'use strict';\n\nfunction stampTarget(x) {\n  return x;\n}\n\nmodule.exports = { stampTarget };\n");
    const mk = (id, rawText) => ({ id, domain: 'adhoc', source: 'manual', title: 'test', promptContext: { rawText } });
    const run = async (task) => {
      let callCount = 0;
      const localCall = async () => {
        callCount++;
        if (callCount === 1) return { response: 'confident match: none -- no real match', degenerate: null, attempts: 1 };
        if (callCount === 2) return { response: JSON.stringify({ category: 'idea', secondBrainPath: 'x.md', tags: [], actionable: false, rationale: 'r' }), degenerate: null, attempts: 1 };
        return { response: 'NO ISSUES FOUND', degenerate: null, attempts: 1 };
      };
      await draftTask(task, { localCall, withLockFn: async (d, fn) => fn() });
      return task.contextProvenance;
    };
    const grounded = await run(mk('context-provenance-grounded', 'Change stampTarget in src/stamp-target.js so that it returns its argument unchanged and add a test for it.'));
    assert.equal(grounded.planWasGrounded, true);
    assert.ok(grounded.groundingChars > 0, 'groundingChars must count the grounding text');
    assert.ok(grounded.anchorPaths.includes('src/stamp-target.js'), 'the named file must be an anchor');
    assert.ok(grounded.anchorFileCount >= 1);
    assert.equal(grounded.orientRan, true, 'the orient result of a grounded plan pass reaches the stamp (a skipped orient still counts as ran with 0 turns)');
    assert.equal(grounded.orientTurns, 0);
    const bare = await run(mk('context-provenance-bare', 'do the thing'));
    assert.equal(bare.planWasGrounded, false);
    assert.equal(bare.groundingChars, 0);
    assert.equal(bare.anchorFileCount, 0);
    assert.equal(bare.orientRan, false);
    assert.equal(bare.orientTurns, null);
  });
});

test('draftTask: contextProvenance survives persistence (write then read back)', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    const task = { id: 'context-provenance-persist', domain: 'adhoc', source: 'manual', title: 'test', promptContext: { rawText: 'do the thing' } };

    let callCount = 0;
    const localCall = async () => {
      callCount++;
      if (callCount === 1) return { response: 'confident match: none -- no real match', degenerate: null, attempts: 1 };
      if (callCount === 2) return { response: JSON.stringify({ category: 'idea', secondBrainPath: 'x.md', tags: [], actionable: false, rationale: 'r' }), degenerate: null, attempts: 1 };
      return { response: 'NO ISSUES FOUND', degenerate: null, attempts: 1 };
    };

    await draftTask(task, { localCall, withLockFn: async (d, fn) => fn() });

    // Write the task to disk (simulating persistence).
    const fs = require('fs');
    const path = require('path');
    const queueDir = path.join(dir, 'queue', 'pending');
    fs.mkdirSync(queueDir, { recursive: true });
    fs.writeFileSync(path.join(queueDir, `${task.id}.json`), JSON.stringify(task));

    // Read it back.
    const readBack = JSON.parse(fs.readFileSync(path.join(queueDir, `${task.id}.json`), 'utf8'));
    assert.ok(readBack.contextProvenance, 'contextProvenance must survive persistence');
    assert.equal(readBack.contextProvenance.v, 2);
    assert.equal(readBack.contextProvenance.planWasGrounded, task.contextProvenance.planWasGrounded);
  });
});

test('draftTask: kill switch AGENT_MANAGER_CONTEXT_PROVENANCE=false removes the stamp', async () => {
  await withFixtureRepo(async (draftTask) => {
    const prevEnv = process.env.AGENT_MANAGER_CONTEXT_PROVENANCE;
    process.env.AGENT_MANAGER_CONTEXT_PROVENANCE = 'false';
    try {
      const task = { id: 'context-provenance-kill', domain: 'adhoc', source: 'manual', title: 'test', promptContext: { rawText: 'do the thing' } };

      let callCount = 0;
      const localCall = async () => {
        callCount++;
        if (callCount === 1) return { response: 'confident match: none -- no real match', degenerate: null, attempts: 1 };
        if (callCount === 2) return { response: JSON.stringify({ category: 'idea', secondBrainPath: 'x.md', tags: [], actionable: false, rationale: 'r' }), degenerate: null, attempts: 1 };
        return { response: 'NO ISSUES FOUND', degenerate: null, attempts: 1 };
      };

      await draftTask(task, { localCall, withLockFn: async (d, fn) => fn() });

      assert.equal(task.contextProvenance, undefined, 'contextProvenance must NOT be attached when kill switch is on');
    } finally {
      if (prevEnv === undefined) delete process.env.AGENT_MANAGER_CONTEXT_PROVENANCE; else process.env.AGENT_MANAGER_CONTEXT_PROVENANCE = prevEnv;
    }
  });
});

// Pre-implement path-existence gate for pipeline_debrief (2026-12-26, Grimmethy:
// "move-the-existing-deterministic-file" -- the merge added a check that runs
// missingBacktickPaths on the planResponse BEFORE the implement stage, so a
// fabricated path never gets spent on. Three tests here kill three distinct
// mutants: (M1) invert the truthiness check on debriefMissing.length so a
// fabricated path is no longer blocked; (M2) drop the blockedStage field from
// the blocked result; (M3) remove the resolveSourceName guard so the check
// runs for every task, not just pipeline_debrief.
test('pre-implement: pipeline_debrief with a fabricated backtick path is blocked at pre-implement', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = {
      id: 'pre-implement-debrief-fabricated',
      source: 'pipeline_debrief',
      domain: 'pipeline_debrief',
      title: 'debrief test',
      promptContext: { rawText: 'run a debrief' },
    };
    // A plan that names a file that does not exist in the fixture repo.
    task.planResponse = '1. Read `src/nonexistent-fabricated-file.js`.\n2. Update it.';

    let callCount = 0;
    const localCall = async () => {
      callCount++;
      // First call: plan pass. Return the plan text so planResponse is set.
      if (callCount === 1) return { response: task.planResponse, degenerate: null, attempts: 1 };
      // Subsequent calls should not be reached because the pre-implement check blocks first.
      throw new Error('localCall should not be reached after pre-implement block');
    };

    const result = await draftTask(task, { localCall, withLockFn: async (d, fn) => fn() });

    assert.ok(result.blocked, 'the draft must be blocked');
    assert.equal(result.succeeded, true, 'succeeded must be true for a blocked result');
    assert.equal(result.blockedStage, 'pre-implement', 'blockedStage must be pre-implement (M2 kills)');
    assert.match(result.blockedReason, /Pre-implement path check/, 'reason must mention the pre-implement check');
    assert.match(result.blockedReason, /src\/nonexistent-fabricated-file\.js/, 'reason must list the fabricated path');
    assert.equal(callCount, 1, 'no implement call should run after the block');
  });
});

test('pre-implement: adhoc source is NOT blocked by the pipeline_debrief gate (M3 kills)', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = {
      id: 'pre-implement-adhoc-no-block',
      source: 'manual',
      domain: 'adhoc',
      title: 'adhoc test',
      promptContext: { rawText: 'do the thing' },
    };
    // Same fabricated path, but source is adhoc-shaped so the gate must skip it.
    task.planResponse = '1. Read `src/nonexistent-fabricated-file.js`.\n2. Update it.';

    let implementRan = false;
    const localCall = async () => {
      // First call: plan pass.
      if (callCount === 1) return { response: task.planResponse, degenerate: null, attempts: 1 };
      // Second call: implement pass must run (the gate did not block).
      implementRan = true;
      return { response: 'RESOLUTION: implemented\n\nchanged the file', degenerate: null, attempts: 1 };
    };
    let callCount = 0;
    const wrappedLocalCall = async () => {
      callCount++;
      return localCall();
    };

    const result = await draftTask(task, { localCall: wrappedLocalCall, withLockFn: async (d, fn) => fn() });

    assert.ok(!result.blocked, 'adhoc must not be blocked by the pipeline_debrief gate');
    assert.ok(implementRan, 'the implement stage must run (the gate did not block)');
  });
});

test('pre-implement: pipeline_debrief with all real paths passes the gate', async () => {
  await withFixtureRepo(async (draftTask, dir) => {
    // Create a real file in the fixture repo so the path check sees it as valid.
    const realFile = 'src/real-file-that-exists.js';
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, realFile), "'use strict';\nmodule.exports = {};\n");

    const task = {
      id: 'pre-implement-debrief-real-paths',
      source: 'pipeline_debrief',
      domain: 'pipeline_debrief',
      title: 'debrief test with real paths',
      promptContext: { rawText: 'run a debrief' },
    };
    task.planResponse = `1. Read \`${realFile}\`.\n2. Update it.`;

    let callCount = 0;
    const localCall = async () => {
      callCount++;
      if (callCount === 1) return { response: task.planResponse, degenerate: null, attempts: 1 };
      return { response: 'RESOLUTION: implemented\n\nchanged the file', degenerate: null, attempts: 1 };
    };

    const result = await draftTask(task, { localCall, withLockFn: async (d, fn) => fn() });

    assert.ok(!result.blocked, 'must not block when all paths exist');
    assert.equal(callCount, 2, 'both plan and implement must run');
  });
});

test('pre-implement: pipeline_debrief with no planResponse skips the gate', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = {
      id: 'pre-implement-debrief-no-plan',
      source: 'pipeline_debrief',
      domain: 'pipeline_debrief',
      title: 'debrief test no plan',
      promptContext: { rawText: 'run a debrief' },
      // No planResponse set.
    };

    let callCount = 0;
    const localCall = async () => {
      callCount++;
      if (callCount === 1) return { response: '1. Do the thing.\n2. Done.', degenerate: null, attempts: 1 };
      return { response: 'RESOLUTION: implemented\n\nchanged the file', degenerate: null, attempts: 1 };
    };

    const result = await draftTask(task, { localCall, withLockFn: async (d, fn) => fn() });

    assert.ok(!result.blocked, 'must not block when there is no planResponse');
    assert.equal(callCount, 2, 'both plan and implement must run');
  });
});

test('pre-implement: pipeline_debrief with empty planResponse skips the gate', async () => {
  await withFixtureRepo(async (draftTask) => {
    const task = {
      id: 'pre-implement-debrief-empty-plan',
      source: 'pipeline_debrief',
      domain: 'pipeline_debrief',
      title: 'debrief test empty plan',
      promptContext: { rawText: 'run a debrief' },
      planResponse: '',
    };

    let callCount = 0;
    const localCall = async () => {
      callCount++;
      if (callCount === 1) return { response: '1. Do the thing.\n2. Done.', degenerate: null, attempts: 1 };
      return { response: 'RESOLUTION: implemented\n\nchanged the file', degenerate: null, attempts: 1 };
    };

    const result = await draftTask(task, { localCall, withLockFn: async (d, fn) => fn() });

    assert.ok(!result.blocked, 'must not block when planResponse is empty');
    assert.equal(callCount, 2, 'both plan and implement must run');
  });
});

// The one re-ask after a coverage miss: its answer is not put through the structure check again, so a list with no usable pieces must keep the block.
const reaskCalls = (second) => {
  // Each piece names a file, so the structure gate's "no piece changes code" rule passes and the coverage re-ask is reached.
  const first = 'RESOLUTION: decompose\n```json\n' + JSON.stringify([{ title: 'a', rawText: 'Files:\n- src/a.js\ndo A', covers: [1] }, { title: 'b', rawText: 'Files:\n- src/b.js\nmore A', covers: [1] }]) + '\n```';
  let n = 0;
  return async () => { n += 1; return { response: n === 1 ? 'plan' : n === 2 ? first : second, degenerate: null, attempts: 1 }; };
};
for (const [label, second] of [['no rawText', 'RESOLUTION: decompose\n```json\n[{"title":"a","covers":[1]}]\n```'], ['no list', 'RESOLUTION: decompose\nDone.']]) {
  test(`coverage re-ask that returns ${label} stays blocked`, async () => {
    await withFixtureRepo(async (draftTask) => {
      const task = forensicsTask(`reask-${label.replace(/ /g, '-')}`, { rawText: 'Split this.\n1. want A\n2. want B' });
      await draftTask(task, { localCall: reaskCalls(second), withLockFn: async (dir, fn) => fn() });
      assert.ok(task.history.some((h) => h.stage === 'implement-retry' && /coverage miss/.test(h.detail)));
      assert.ok(task.history.some((h) => h.stage === 'blocked' && /numbered item|re-ask/.test(h.detail)));
    });
  });
}

test('coverage re-ask that covers every numbered item is not blocked', async () => {
  const second = 'RESOLUTION: decompose\n```json\n' + JSON.stringify([{ title: 'a', rawText: 'Files:\n- src/a.js\ndo A and B', covers: [1, 2] }]) + '\n```';
  await withFixtureRepo(async (draftTask, dir) => {
    // The draft is not blocked here, so the named file has to exist for the later missing-file check.
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'a.js'), '');
    const task = forensicsTask('reask-covers', { rawText: 'Split this.\n1. want A\n2. want B' });
    await draftTask(task, { localCall: reaskCalls(second), withLockFn: async (d, fn) => fn() });
    assert.ok(task.history.some((h) => h.stage === 'implement-retry' && /coverage miss/.test(h.detail)));
    assert.ok(!task.history.some((h) => h.stage === 'blocked'));
  });
});
