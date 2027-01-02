'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for adhoc tier-3 (local write-agentic). The worktree + resolveAgenticDraft path
// is covered by agentic-draft-common.test.js; here we fake the whole worktree run
// (runInWorktree) and check the tier's own contract + kill switches.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

function freshModule() {
  delete require.cache[require.resolve('./local-agentic-write-draft.js')];
  delete require.cache[require.resolve('./config.js')];
  return require('./local-agentic-write-draft.js');
}

function withRepo(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'law-draft-test-'));
  fs.mkdirSync(path.join(dir, 'queue'), { recursive: true });
  const prev = { r: process.env.AGENT_MANAGER_REPO_ROOT, p: process.env.AGENT_MANAGER_PIPELINE_DIR, m: process.env.LOCAL_MODEL, k: process.env.AGENT_MANAGER_LOCAL_AGENTIC_WRITE };
  process.env.AGENT_MANAGER_REPO_ROOT = dir;
  process.env.AGENT_MANAGER_PIPELINE_DIR = dir;
  process.env.LOCAL_MODEL = 'qwen-test';
  delete process.env.AGENT_MANAGER_LOCAL_AGENTIC_WRITE;
  try { return fn(dir); } finally {
    for (const [e, v] of [['AGENT_MANAGER_REPO_ROOT', prev.r], ['AGENT_MANAGER_PIPELINE_DIR', prev.p], ['LOCAL_MODEL', prev.m], ['AGENT_MANAGER_LOCAL_AGENTIC_WRITE', prev.k]]) {
      if (v === undefined) delete process.env[e]; else process.env[e] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// runInWorktree bypasses git entirely -- it's passed a worktreeDir and returns the model
// result; resolveAgenticDraft then runs against that dir. For contract tests we hand a
// fake runInWorktree that also fakes resolveAgenticDraft's outcome by mutating task.
test('write tier: an implemented result flows through as a needs-review verdict', async () => {
  await withRepo(async () => {
    const { draftAdhocViaLocalAgenticWrite } = freshModule();
    const task = { id: 'w1', source: 'manual', promptContext: { rawText: 'do it' } };
    const res = await draftAdhocViaLocalAgenticWrite(task, {
      runInWorktree: async () => ({ response: 'RESOLUTION: implemented\n\ndid it' }),
    });
    // resolveAgenticDraft ran against a real worktree it created from origin/<main> -- but
    // there's no origin here, so prepare fails cleanly and we get a retryable infra error.
    // (The happy path is covered end-to-end in agentic-draft-common.test.js.)
    assert.equal(res.succeeded, false);
    assert.match(res.reason, /worktree|fetch|origin/i);
  });
});

test('write tier: disabled via AGENT_MANAGER_LOCAL_AGENTIC_WRITE=false -> clean block for human', async () => {
  await withRepo(async () => {
    process.env.AGENT_MANAGER_LOCAL_AGENTIC_WRITE = 'false';
    const { draftAdhocViaLocalAgenticWrite } = freshModule();
    const res = await draftAdhocViaLocalAgenticWrite({ id: 'w2', source: 'manual', promptContext: { rawText: 'x' } }, {
      runInWorktree: async () => { throw new Error('must not run when disabled'); },
    });
    assert.equal(res.succeeded, true);
    assert.equal(res.blocked, true);
    assert.match(res.blockedReason, /disabled \(AGENT_MANAGER_LOCAL_AGENTIC_WRITE=false\)/);
  });
});

test('write tier: disabled via the shared queue/.chat-write-tools-disabled kill switch -> clean block', async () => {
  await withRepo(async (dir) => {
    fs.writeFileSync(path.join(dir, 'queue', '.chat-write-tools-disabled'), '');
    const { draftAdhocViaLocalAgenticWrite } = freshModule();
    const res = await draftAdhocViaLocalAgenticWrite({ id: 'w3', source: 'manual', promptContext: { rawText: 'x' } }, {
      runInWorktree: async () => { throw new Error('must not run when kill switch set'); },
    });
    assert.equal(res.succeeded, true);
    assert.equal(res.blocked, true);
    assert.match(res.blockedReason, /chat-write-tools-disabled/);
  });
});

// Negative side of the two gates: each must NOT block when its own trigger is absent.
test('write tier: a kill-switch file at the repo root (not under queue/) does not block for that reason', async () => {
  await withRepo(async (dir) => {
    fs.writeFileSync(path.join(dir, '.chat-write-tools-disabled'), '');
    const { draftAdhocViaLocalAgenticWrite } = freshModule();
    const res = await draftAdhocViaLocalAgenticWrite({ id: 'w4', source: 'manual', promptContext: { rawText: 'x' } }, {
      runInWorktree: async () => ({ response: 'RESOLUTION: implemented' }),
    });
    assert.doesNotMatch(String(res.blockedReason || ''), /chat-write-tools-disabled/);
  });
});

test('write tier: with no kill switch and no disabled env the run is not blocked', async () => {
  await withRepo(async () => {
    const { draftAdhocViaLocalAgenticWrite } = freshModule();
    const res = await draftAdhocViaLocalAgenticWrite({ id: 'w5', source: 'manual', promptContext: { rawText: 'x' } }, {
      runInWorktree: async () => ({ response: 'RESOLUTION: implemented' }),
    });
    assert.notEqual(res.blocked, true);
  });
});

test('write tier: AGENT_MANAGER_LOCAL_AGENTIC_WRITE set to a non-false value does not disable the tier', async () => {
  await withRepo(async () => {
    process.env.AGENT_MANAGER_LOCAL_AGENTIC_WRITE = 'true';
    const { draftAdhocViaLocalAgenticWrite } = freshModule();
    const res = await draftAdhocViaLocalAgenticWrite({ id: 'w6', source: 'manual', promptContext: { rawText: 'x' } }, {
      runInWorktree: async () => ({ response: 'RESOLUTION: implemented' }),
    });
    assert.doesNotMatch(String(res.blockedReason || ''), /disabled/);
    assert.notEqual(res.blocked, true);
  });
});

// --- stale-premise re-grounding (2026-12-23) ---
function staleTask(text) {
  return { id: 'sp1', source: 'manual', promptContext: { decomposedFrom: { pieces: [] }, rawText: text } };
}
function writeLines(dir, rel, lines) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, Array.from({ length: lines }, (_, i) => `// line ${i + 1}`).join('\n'));
}

test('stale premise (a): a cited line past the end goes on; the record holds stalePremiseReport', async () => {
  await withRepo(async (dir) => {
    writeLines(dir, 'src/x.js', 10);
    const { draftAdhocViaLocalAgenticWrite } = freshModule();
    const task = staleTask('In src/x.js at line 5000, reduce the handler.');
    const res = await draftAdhocViaLocalAgenticWrite(task, { runInWorktree: async () => ({ response: 'RESOLUTION: implemented' }) });
    assert.notEqual(res.needsClarification && res.needsClarification.reason, 'stale-decompose-premise');
    assert.match(task.stalePremiseReport.text, /^src\/x\.js: line 5000 is past the end \(10 lines\); the line moved, look for the code by name$/);
    assert.ok(task.stalePremiseReport.at);
  });
});

// Branch: overshootOnly with SEVERAL findings joins one report line per finding (the .map(...).join('\n')
// in the overshoot branch). Removing that join or keeping only the first finding fails the two-line check below.
// Removing the overshootOnly branch itself sends this case to needsClarification, which stale premise (a) already kills.
test('stale premise (b2): two cited overshoots in two files both land in stalePremiseReport, one line each', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'law-draft-b2-'));
  fs.mkdirSync(path.join(dir, 'queue'), { recursive: true });
  const keys = ['AGENT_MANAGER_REPO_ROOT', 'AGENT_MANAGER_PIPELINE_DIR', 'LOCAL_MODEL', 'AGENT_MANAGER_LOCAL_AGENTIC_WRITE', 'AGENT_MANAGER_SCOPE_GATE'];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { AGENT_MANAGER_REPO_ROOT: dir, AGENT_MANAGER_PIPELINE_DIR: dir, LOCAL_MODEL: 'qwen-test', AGENT_MANAGER_SCOPE_GATE: 'false' });
  delete process.env.AGENT_MANAGER_LOCAL_AGENTIC_WRITE;
  try {
    writeLines(dir, 'src/x.js', 10);
    writeLines(dir, 'src/y.js', 4);
    const { draftAdhocViaLocalAgenticWrite } = freshModule();
    const task = staleTask('In src/x.js at line 5000, reduce the handler. Also in src/y.js at line 900, fix the loop.');
    const res = await draftAdhocViaLocalAgenticWrite(task, { runInWorktree: async () => ({ response: 'RESOLUTION: implemented' }) });
    assert.equal(res.needsClarification, undefined);
    const lines = task.stalePremiseReport.text.split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0], /^src\/x\.js: line 5000 is past the end \(10 lines\)/);
    assert.match(lines[1], /^src\/y\.js: line 900 is past the end \(4 lines\)/);
  } finally {
    for (const k of keys) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stale premise (b): a missing file still blocks and the open question holds the report', async () => {
  await withRepo(async (dir) => {
    writeLines(dir, 'src/other.js', 3);
    const { draftAdhocViaLocalAgenticWrite } = freshModule();
    const task = staleTask('In src/gone.js at line 20, fix the handler.');
    const res = await draftAdhocViaLocalAgenticWrite(task, { runInWorktree: async () => { throw new Error('must not run'); } });
    assert.equal(res.blocked, true);
    assert.equal(res.needsClarification.reason, 'stale-decompose-premise');
    assert.match(res.needsClarification.openQuestions[0], /src\/gone\.js: not found/);
    assert.equal(task.stalePremiseReport, undefined);
  });
});

test('stale premise (c): a missing file together with an overshoot still blocks', async () => {
  await withRepo(async (dir) => {
    writeLines(dir, 'src/x.js', 10);
    const { draftAdhocViaLocalAgenticWrite } = freshModule();
    const task = staleTask('In src/x.js at line 5000, reduce it. Then in src/gone.js at line 20, fix it.');
    const res = await draftAdhocViaLocalAgenticWrite(task, { runInWorktree: async () => { throw new Error('must not run'); } });
    assert.equal(res.blocked, true);
    assert.equal(res.needsClarification.reason, 'stale-decompose-premise');
  });
});

test('stale premise (d): a corrected re-run carries no STALE PREMISE paragraph and clears the old record', async () => {
  // withRepo's finally runs at the first await of its callback, so this test sets and restores the env itself (two draft calls, awaited).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'law-draft-d-'));
  fs.mkdirSync(path.join(dir, 'queue'), { recursive: true });
  const keys = ['AGENT_MANAGER_REPO_ROOT', 'AGENT_MANAGER_PIPELINE_DIR', 'LOCAL_MODEL', 'AGENT_MANAGER_LOCAL_AGENTIC_WRITE'];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { AGENT_MANAGER_REPO_ROOT: dir, AGENT_MANAGER_PIPELINE_DIR: dir, LOCAL_MODEL: 'qwen-test' });
  delete process.env.AGENT_MANAGER_LOCAL_AGENTIC_WRITE;
  try {
    writeLines(dir, 'src/x.js', 10);
    const adc = require('./agentic-draft-common.js');
    const realRun = adc.runAgenticDraftInWorktree;
    adc.runAgenticDraftInWorktree = async (_t, { runInWorktree }) => { await runInWorktree(dir, {}); return { succeeded: true, blocked: false, response: 'RESOLUTION: implemented' }; };
    try {
      const { draftAdhocViaLocalAgenticWrite } = freshModule();
      const prompts = [];
      const runPlan = async (opts) => { prompts.push(opts.prompt); return { response: 'RESOLUTION: implemented' }; };
      const stale = staleTask('In src/x.js at line 5000, reduce the handler.');
      await draftAdhocViaLocalAgenticWrite(stale, { runPlan });
      assert.match(prompts[0], /STALE PREMISE/);
      const fixed = staleTask('In src/x.js, reduce the handler.');
      fixed.stalePremiseReport = { at: 'old', text: 'old report' };
      await draftAdhocViaLocalAgenticWrite(fixed, { runPlan });
      assert.doesNotMatch(prompts[1], /STALE PREMISE/);
      assert.equal(fixed.stalePremiseReport, undefined);
    } finally { adc.runAgenticDraftInWorktree = realRun; }
  } finally {
    for (const k of keys) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- AC-13a: external-dependency feasibility gate (2026-09-06) -----------------------
// Real field names verified against this codebase's actual task shape -- NOT task.ask/
// task.plan (those fields don't exist anywhere here). See detectExternalDependency's
// own header.
test('detectExternalDependency matches each real marker category via title/rawText/planResponse', () => {
  const { detectExternalDependency } = freshModule();
  assert.equal(detectExternalDependency({ title: 'Create a new repo for this' }), 'creating a new repo');
  assert.equal(detectExternalDependency({ promptContext: { rawText: 'deploy to production' } }), 'hosting/deploying/publishing');
  assert.equal(detectExternalDependency({ promptContext: { rawText: 'run git push origin main' } }), 'a git remote operation');
  assert.equal(detectExternalDependency({ title: 'add the API key to config' }, { mode: 'block' }), 'credentials/API keys/tokens/secrets');
  assert.equal(detectExternalDependency({ promptContext: { rawText: 'call a third-party service for weather data' } }, { mode: 'block' }), 'a network/third-party service call');
});

test('detectExternalDependency returns null for an ordinary local code task', () => {
  const { detectExternalDependency } = freshModule();
  assert.equal(detectExternalDependency({ title: 'Fix the off-by-one in countPending', promptContext: { rawText: 'narrow the catch block' } }), null);
  assert.equal(detectExternalDependency({}), null);
});

// 2026-09-08, root-caused live (adhoc-brain-dump-bd-...-reviewer-3-3-real-inconclusive-
// votes-are...): a task about tightening a review-vote config threshold got wrongly
// blocked because its own PLAN said "token counts" -- this codebase's own pervasive
// LLM-metrics vocabulary, unrelated to auth. The bare "tokens?" alternative is gone;
// only a qualified compound phrase (api/auth/access/bearer/session/oauth token(s)) still
// matches, the same discipline "api[\s_-]?keys?" already used (never a bare "key").
test('detectExternalDependency does NOT false-positive on "token counts" / LLM-metrics token vocabulary', () => {
  const { detectExternalDependency } = freshModule();
  assert.equal(detectExternalDependency({ promptContext: { rawText: 'they read/report model_calls and token counts but do not make the pass/reject decision' } }), null);
  assert.equal(detectExternalDependency({ title: 'Reduce the promptTok/evalTok climb in 3-call tasks' }), null);
  assert.equal(detectExternalDependency({ promptContext: { rawText: 'tighten the tokens used per implement pass' } }), null);
});

test('detectExternalDependency still matches a real auth/API token reference', () => {
  const { detectExternalDependency } = freshModule();
  assert.equal(detectExternalDependency({ title: 'Store the API token in a secrets manager' }, { mode: 'block' }), 'credentials/API keys/tokens/secrets');
  assert.equal(detectExternalDependency({ promptContext: { rawText: 'you will need an OAuth token to call this' } }, { mode: 'block' }), 'credentials/API keys/tokens/secrets');
  assert.equal(detectExternalDependency({ promptContext: { rawText: 'generate a personal access token from GitHub settings' } }, { mode: 'block' }), 'credentials/API keys/tokens/secrets');
  assert.equal(detectExternalDependency({ title: 'Set the bearer token on every request' }, { mode: 'block' }), 'credentials/API keys/tokens/secrets');
});

// 2026-09-11, root-caused live from two real blocked hub-children: the bare "network"/
// "internet" alternative matched a task's own NEGATION of the dependency ("does not
// depend on network access") and a parenthetical listing pre-existing error categories
// ("errors (network, timeout, ...)"), neither of which describes something THIS task
// needs. Same discipline as the token fix above: require a qualifier after network/
// internet, plus a shared negation guard for every marker.
test('detectExternalDependency does NOT false-positive on a negated or merely-mentioned "network"', () => {
  const { detectExternalDependency } = freshModule();
  assert.equal(detectExternalDependency({
    promptContext: { rawText: 'The test does not depend on network access, external services, or mutable global state; it is fully deterministic.' },
  }), null);
  assert.equal(detectExternalDependency({
    promptContext: { rawText: 'The existing retry path for other errors (network, timeout, `detectDegenerate`) must remain untouched.' },
  }), null);
});

test('detectExternalDependency still matches a real network/third-party dependency', () => {
  const { detectExternalDependency } = freshModule();
  assert.equal(detectExternalDependency({ promptContext: { rawText: 'call a third-party service for weather data' } }, { mode: 'block' }), 'a network/third-party service call');
  assert.equal(detectExternalDependency({ title: 'Requires network access to fetch the remote schema' }, { mode: 'block' }), 'a network/third-party service call');
  assert.equal(detectExternalDependency({ promptContext: { rawText: 'make a network call to the upstream pricing API' } }, { mode: 'block' }), 'a network/third-party service call');
});

test('write tier: a task requiring an external resource is blocked with needsClarification BEFORE any model call', async () => {
  await withRepo(async () => {
    const { draftAdhocViaLocalAgenticWrite } = freshModule();
    const task = { id: 'w-ext', source: 'manual', title: 'Create a new repo for the plugin', promptContext: { rawText: 'we need a fresh repo' } };
    const res = await draftAdhocViaLocalAgenticWrite(task, {
      runInWorktree: async () => { throw new Error('must not spend a single turn on an externally-impossible task'); },
    });
    assert.equal(res.succeeded, true);
    assert.equal(res.blocked, true);
    assert.match(res.blockedReason, /external-state operation \(creating a new repo\)/);
    assert.equal(res.needsClarification.reason, 'external-dependency');
    assert.match(res.needsClarification.openQuestions[0], /creating a new repo/);
  });
});

test('detectExternalDependency ignores the plan echo and code spans/fences (class B false positives)', () => {
  const { detectExternalDependency, classifyExternalDependency } = freshModule();
  const block = { mode: 'block' };
  assert.equal(detectExternalDependency({ title: 'Wire notifications', promptContext: { rawText: 'add notifications' }, planResponse: 'call an external API (Twilio) to send the SMS' }, block), null);
  assert.equal(detectExternalDependency({ lastGoodPlan: 'make a network call to the pricing API' }, block), null);
  assert.equal(detectExternalDependency({ title: 'Fix ensureDriveToken', promptContext: { rawText: 'In `credential.idToken` handling, the `access_token` variable is stale.' } }, block), null);
  assert.equal(detectExternalDependency({ title: 'Fix updateItem', promptContext: { rawText: 'See:\n```js\nconst h = { Authorization: bearer_token, secret: api_key };\n```\nthe loop never exits.' } }, block), null);
  assert.equal(classifyExternalDependency({ title: 'Create a new repo' }).severity, 'hard');
  assert.equal(classifyExternalDependency({ title: 'add the API key to config' }).severity, 'soft');
});

// 2026-10-30: a task that WRITES FILES may describe what a guide should say. The exact sentence that blocked the questforge deploy kit twice.
const DEPLOY_KIT_TEXT = [
  'REPO RULES: ES modules.',
  'WHAT: create deploy/install.sh, deploy/healthcheck.sh, Docs/DEPLOY.md and test/deploy.test.js ONLY.',
  '4. env.example: the QUESTFORGE_* variables with comments and safe defaults.',
  "5. Docs/DEPLOY.md: what the service is, prerequisites, step by step: copy the app (git clone or rsync of bin/ server/ src/ is the owner's choice), dry run, apply.",
  'DO NOT: run systemctl or ssh in tests.',
].join('\n');

test('detectExternalDependency does NOT block on a git clone that only describes what a guide the task writes should say', () => {
  const { detectExternalDependency, classifyExternalDependency } = freshModule();
  const task = { title: 'Deploy kit for a private Linux host', promptContext: { rawText: DEPLOY_KIT_TEXT } };
  assert.equal(detectExternalDependency(task, { mode: 'block' }), null);
  assert.equal(detectExternalDependency(task, { mode: 'advisory' }), null);
  assert.equal(classifyExternalDependency(task), null);
});

test('detectExternalDependency still blocks a real git push in a task that also writes files', () => {
  const { detectExternalDependency } = freshModule();
  const task = { title: 'Edit the loader', promptContext: { rawText: 'Files: src/loader.js\nEdit src/loader.js, then git push origin main after the edit.' } };
  assert.equal(detectExternalDependency(task, { mode: 'advisory' }), 'a git remote operation');
});

test('detectExternalDependency still blocks creating a new repo even when the task declares files to create', () => {
  const { detectExternalDependency } = freshModule();
  const task = { title: 'Set up the plugin', promptContext: { rawText: 'WHAT: create src/a.js ONLY.\nAlso create a new repo for the plugin.' } };
  assert.equal(detectExternalDependency(task, { mode: 'advisory' }), 'creating a new repo');
});

test('detectExternalDependency behaves as before when the task declares no files to create', () => {
  const { detectExternalDependency } = freshModule();
  const task = { promptContext: { rawText: '5. Docs/DEPLOY.md: step by step: copy the app (git clone or rsync).' } };
  assert.equal(detectExternalDependency(task, { mode: 'advisory' }), 'a git remote operation');
});

test('detectExternalDependency still blocks a genuine git push that comes AFTER a guide-content mention', () => {
  const { detectExternalDependency } = freshModule();
  const rawText = 'WHAT: create Docs/DEPLOY.md ONLY.\n5. Docs/DEPLOY.md: step by step: copy the app (git clone or rsync).\nFinally git push the branch to the remote.';
  assert.equal(detectExternalDependency({ title: 'Deploy guide', promptContext: { rawText } }, { mode: 'advisory' }), 'a git remote operation');
});

test('isDocContentMention needs both a files-to-create declaration and a document-description line', () => {
  const { isDocContentMention, taskDeclaresFilesToCreate } = freshModule();
  const line = '5. Docs/DEPLOY.md: step by step: git clone it';
  assert.equal(taskDeclaresFilesToCreate('Files: a.js'), true);
  assert.equal(taskDeclaresFilesToCreate('nothing declared'), false);
  assert.equal(isDocContentMention('WHAT: create Docs/DEPLOY.md ONLY.\n' + line, ('WHAT: create Docs/DEPLOY.md ONLY.\n' + line).indexOf('git clone')), true);
  assert.equal(isDocContentMention(line, line.indexOf('git clone')), false);
  const plain = 'Files: a.js\nRun git clone now.';
  assert.equal(isDocContentMention(plain, plain.indexOf('git clone')), false);
});

// 2026-10-30 (HUB0256-01): 'git push' as the subject of a RESULT noun describes handling the command's output, not running it.
const HUB0256_SENTENCE = "In api_git_discard_branch (python/dashboard/routes/pipeline_1_more.py), map git push --delete errors containing 'Permission to', 'denied', '403', or 'Authentication failed' to a clear message.";

test('detectExternalDependency does NOT block on a git push that only names the errors a route must map (HUB0256-01)', () => {
  const { detectExternalDependency } = freshModule();
  const task = { title: 'Add permission-error handling to discard route', promptContext: { rawText: HUB0256_SENTENCE } };
  assert.equal(detectExternalDependency(task, { mode: 'block' }), null);
  assert.equal(detectExternalDependency(task, { mode: 'advisory' }), null);
});

test('detectExternalDependency exempts a git marker followed by a result noun (errors, output, failures)', () => {
  const { detectExternalDependency } = freshModule();
  for (const rawText of ['parse git clone output into a dict', 'handle git push failures gracefully', 'log the git push stderr to the audit file', 'show git push --delete errors in the card']) {
    assert.equal(detectExternalDependency({ promptContext: { rawText } }, { mode: 'block' }), null, rawText);
  }
});

test('detectExternalDependency still blocks git push and git clone used as instructions', () => {
  const { detectExternalDependency } = freshModule();
  for (const rawText of ['run git push origin main after the edit', 'git push the branch', 'then git clone the remote', 'git push --force']) {
    assert.equal(detectExternalDependency({ promptContext: { rawText } }, { mode: 'advisory' }), 'a git remote operation', rawText);
  }
});

test('detectExternalDependency still blocks a genuine git push that comes AFTER a result-handling mention', () => {
  const { detectExternalDependency } = freshModule();
  const rawText = 'map git push errors to a 403 message, and finally git push origin main to publish it';
  assert.equal(detectExternalDependency({ promptContext: { rawText } }, { mode: 'advisory' }), 'a git remote operation');
});

test('isResultHandlingMention: flags and up to three words may sit between the marker and the result noun', () => {
  const { isResultHandlingMention } = freshModule();
  const at = (text) => { const m = /\bgit\s+(?:remote|push|clone)\b/i.exec(text); return isResultHandlingMention(text, m.index, m[0].length); };
  assert.equal(at('map git push --delete errors'), true);
  assert.equal(at('map git push to remote errors'), true);
  assert.equal(at('map git push to the remote origin errors'), false);
  assert.equal(at('git push origin main'), false);
  assert.equal(at('git push'), false);
});

test('detectExternalDependency modes: hard markers block unless off; soft markers block only in block mode', () => {
  const { detectExternalDependency, externalDependencyAdvisory } = freshModule();
  const hard = { title: 'Create a new repo for the plugin' };
  const soft = { title: 'add the API key to config' };
  assert.equal(detectExternalDependency(hard, { mode: 'advisory' }), 'creating a new repo');
  assert.equal(detectExternalDependency(hard, { mode: 'block' }), 'creating a new repo');
  assert.equal(detectExternalDependency(hard, { mode: 'off' }), null);
  assert.equal(detectExternalDependency(soft, { mode: 'advisory' }), null);
  assert.equal(detectExternalDependency(soft, { mode: 'block' }), 'credentials/API keys/tokens/secrets');
  assert.equal(detectExternalDependency(soft, { mode: 'off' }), null);
  assert.equal(externalDependencyAdvisory(soft, { mode: 'advisory' }), 'credentials/API keys/tokens/secrets');
  assert.equal(externalDependencyAdvisory(soft, { mode: 'block' }), null);
  assert.equal(externalDependencyAdvisory(hard, { mode: 'advisory' }), null);
});

test('write tier: the default advisory mode does not block a soft-marker task and adds a prompt hint; block mode blocks it', async () => {
  await withRepo(async () => {
    const { draftAdhocViaLocalAgenticWrite, buildWriteAgenticPrompt } = freshModule();
    const task = { id: 'w-soft', source: 'manual', title: 'Rename the auth token variable', promptContext: { rawText: 'rename the auth token variable in getHeaders' } };
    assert.match(buildWriteAgenticPrompt(task), /mentions credentials\/API keys\/tokens\/secrets/);
    assert.ok(!buildWriteAgenticPrompt({ id: 'x', title: 'Fix countPending', promptContext: { rawText: 'narrow the catch' } }).includes('Confirm this is an ordinary code edit'));
    // Advisory mode lets the task past the gate: it reaches worktree prep (which fails cleanly
    // here -- no origin) instead of returning the blocked external-dependency shape.
    const through = await draftAdhocViaLocalAgenticWrite(task, { runInWorktree: async () => ({ response: 'x' }) });
    assert.notEqual(through.blocked, true);
    assert.equal(through.needsClarification, undefined);
    assert.equal(through.succeeded, false);
    assert.match(through.reason, /worktree|fetch|origin/i);
    process.env.AGENT_MANAGER_EXTERNAL_DEP_MODE = 'block';
    try {
      const res = await draftAdhocViaLocalAgenticWrite(task, { runInWorktree: async () => { throw new Error('must not run in block mode'); } });
      assert.equal(res.blocked, true);
      assert.equal(res.needsClarification.reason, 'external-dependency');
    } finally {
      delete process.env.AGENT_MANAGER_EXTERNAL_DEP_MODE;
    }
  });
});

test('the implement prompt offers BLOCKER-TYPE: missing-prerequisite and defines it', () => {
  const { buildWriteAgenticPrompt } = freshModule();
  const prompt = buildWriteAgenticPrompt({ id: 'x', title: 'Fix countPending', promptContext: { rawText: 'narrow the catch' } });
  assert.match(prompt, /BLOCKER-TYPE: missing-prerequisite/);
  assert.match(prompt, /missing-prerequisite: code, a file or an earlier piece this task needs is not on this branch yet/);
  assert.match(prompt, /VERY NEXT line MUST be exactly one of these four/);
  assert.match(prompt, /BLOCKER-TYPE: infra-error/);
});

test('python test command note: the built write prompt contains pythonTestCommandNote() exactly', async () => {
  await withRepo(async () => {
    const { buildWriteAgenticPrompt } = freshModule();
    const { pythonTestCommandNote } = require('./review-verify.js');
    const p = buildWriteAgenticPrompt({ title: 'T', promptContext: { rawText: 'the ask' } });
    assert.ok(p.includes(pythonTestCommandNote()));
  });
});

test('draft python: a worktree with a .venv interpreter gets .venv/bin/python, otherwise python3', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { draftPython } = require('./review-verify.js');
  const withVenv = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-py-venv-'));
  fs.mkdirSync(path.join(withVenv, '.venv', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(withVenv, '.venv', 'bin', 'python'), '');
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-py-bare-'));
  assert.equal(draftPython(withVenv), '.venv/bin/python');
  assert.equal(draftPython(bare), 'python3');
  assert.equal(draftPython(undefined), 'python3');
});

test('draft python: the test note uses the worktree interpreter only when a root is given', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { pythonTestCommandNote } = require('./review-verify.js');
  const withVenv = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-py-note-'));
  fs.mkdirSync(path.join(withVenv, '.venv', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(withVenv, '.venv', 'bin', 'python'), '');
  const withRoot = pythonTestCommandNote(withVenv).split('\n').filter((l) => l.includes(' -m unittest'));
  assert.ok(withRoot.length > 0);
  assert.ok(withRoot.every((l) => l.startsWith('.venv/bin/python ')), withRoot.join(' | '));
  const noRoot = pythonTestCommandNote().split('\n').filter((l) => l.includes(' -m unittest'));
  assert.ok(noRoot.length > 0);
  assert.ok(noRoot.every((l) => l.startsWith('python3 ')), noRoot.join(' | '));
});

test('write tier: buildWriteAgenticPrompt holds the split-copy sentence for an ordinary task', () => {
  const { buildWriteAgenticPrompt } = freshModule();
  const p = buildWriteAgenticPrompt({ id: 'x', title: 'Fix countPending', promptContext: { rawText: 'narrow the catch' } });
  assert.ok(p.includes('If you split: copy each FAILURE STATES entry and the live-check line of the task word for word into the rawText of exactly one sub-task.'));
});

test('write tier: buildWriteAgenticPrompt asks for real edits + targeted checks + the 4 RESOLUTION verbs', async () => {
  await withRepo(async () => {
    const { buildWriteAgenticPrompt } = freshModule();
    const p = buildWriteAgenticPrompt({ title: 'T', promptContext: { rawText: 'the ask' } });
    assert.match(p, /edit_file \/ write_file|edit\/write/i);
    assert.match(p, /run_bash/);
    assert.match(p, /py_compile/);
    assert.match(p, /RESOLUTION: implemented/);
    assert.match(p, /RESOLUTION: decompose/);
    assert.match(p, /RESOLUTION: needs-human-decision/);
    assert.match(p, /the ask/);
    // Fix 5: steer exploration onto the structured read-only tools, not run_bash.
    assert.match(p, /grep_codebase \/ read_file \/ list_directory/);
  });
});

test('write tier: buildWriteAgenticPrompt includes a prior needs-work verdict when promptContext.priorVerdict is set, and not otherwise', async () => {
  await withRepo(async () => {
    const { buildWriteAgenticPrompt } = freshModule();
    const base = { title: 'T', promptContext: { rawText: 'the ask' } };
    const withV = { title: 'T', promptContext: { rawText: 'the ask', priorVerdict: { verdict: 'needs-work', reasons: ['keep the return type `any`'], source: 'chat' } } };
    assert.ok(buildWriteAgenticPrompt(withV).includes('A reviewer examined your previous attempt'));
    assert.ok(buildWriteAgenticPrompt(withV).includes('keep the return type `any`'));
    assert.ok(!buildWriteAgenticPrompt(base).includes('A reviewer examined your previous attempt'));
  });
});

// 2026-09-15 (brain-dump bd-1789433484128, "pipeline hardening 1/5"): orientTurnLimit is
// now an explicit override, threaded through to BOTH sentences that cite it in the
// prompt -- the model's own instructions must always match whatever limit is actually
// enforced this pass (a cold-start default, or a retry's smaller window).
test('write tier: buildWriteAgenticPrompt reflects the default ORIENT_TURN_LIMIT when no override is passed', async () => {
  await withRepo(async () => {
    const { buildWriteAgenticPrompt } = freshModule();
    const { ORIENT_TURN_LIMIT } = require('./local-tool-client.js');
    const p = buildWriteAgenticPrompt({ title: 'T', promptContext: { rawText: 'the ask' } });
    assert.match(p, new RegExp(`~${ORIENT_TURN_LIMIT} on orientation`));
  });
});

test('write tier: buildWriteAgenticPrompt reflects a custom orientTurnLimit, everywhere it is cited', async () => {
  await withRepo(async () => {
    const { buildWriteAgenticPrompt } = freshModule();
    const p = buildWriteAgenticPrompt({ title: 'T', promptContext: { rawText: 'the ask' } }, { orientTurnLimit: 3 });
    assert.match(p, /~3 on orientation/);
    assert.match(p, /still lost about where to make the change after 3 turns/);
    assert.doesNotMatch(p, /after 10 turns/, 'the cold-start default must not leak through when an override is passed');
  });
});

test('write tier: buildWriteAgenticPrompt reflects a custom orientTurnLimit for a confirmed-atomic leaf too', async () => {
  await withRepo(async () => {
    const { buildWriteAgenticPrompt } = freshModule();
    const leafTask = { title: 'T', promptContext: { rawText: 'the ask', decomposedFrom: 'parent-1' } };
    const p = buildWriteAgenticPrompt(leafTask, { orientTurnLimit: 3 });
    assert.match(p, /still lost about where to make the change after 3 turns, answer RESOLUTION: needs-human-decision/);
  });
});

// priorAttemptAnalysisBlock (previously untested despite gating the new orientTurnLimit
// decision in draftAdhocViaLocalAgenticWrite -- see RETRY_ORIENT_TURN_LIMIT's header).
test('write tier: priorAttemptAnalysisBlock returns \'\' when there are no prior local-agentic-write attempts', async () => {
  await withRepo(async () => {
    const { priorAttemptAnalysisBlock } = freshModule();
    assert.equal(priorAttemptAnalysisBlock({ id: 't', draftAttempts: [] }), '');
    assert.equal(priorAttemptAnalysisBlock({ id: 't' }), '');
  });
});

test('write tier: priorAttemptAnalysisBlock feeds forward the most recent local-agentic-write tier\'s real response text', async () => {
  await withRepo(async () => {
    const { priorAttemptAnalysisBlock } = freshModule();
    const task = {
      id: 't',
      draftAttempts: [
        { tiers: [{ tier: 'local-agentic-write', response: 'first attempt findings' }] },
        { tiers: [{ tier: 'local-agentic-write', response: 'SECOND attempt, most recent findings' }] },
      ],
    };
    const block = priorAttemptAnalysisBlock(task);
    assert.match(block, /SECOND attempt, most recent findings/);
    assert.doesNotMatch(block, /first attempt findings/, 'only the most recent attempt is fed forward, not every prior one');
    assert.match(block, /do not re-run the whole investigation/i);
  });
});

test('write tier: priorAttemptAnalysisBlock ignores tiers other than local-agentic-write', async () => {
  await withRepo(async () => {
    const { priorAttemptAnalysisBlock } = freshModule();
    const task = { id: 't', draftAttempts: [{ tiers: [{ tier: 'local-agentic-draft', response: 'wrong tier' }] }] };
    assert.equal(priorAttemptAnalysisBlock(task), '');
  });
});

test('write tier: buildWriteAgenticPrompt lists non-empty pre-filter flags verbatim', async () => {
  await withRepo(async () => {
    const { buildWriteAgenticPrompt } = freshModule();
    const p = buildWriteAgenticPrompt({
      title: 'T', promptContext: { rawText: 'the ask' },
      preFilterFlags: [{ type: 'missing-file', detail: 'src/foo.js' }],
    });
    assert.match(p, /Here are the pre-filter flags/);
    assert.match(p, /missing-file/);
    assert.match(p, /src\/foo\.js/);
  });
});

test('write tier: buildWriteAgenticPrompt still shows the pre-filter flags header for an empty list, with the (none ...) sentinel', async () => {
  await withRepo(async () => {
    const { buildWriteAgenticPrompt } = freshModule();
    const p = buildWriteAgenticPrompt({
      title: 'T', promptContext: { rawText: 'the ask' },
      preFilterFlags: [],
    });
    assert.match(p, /Here are the pre-filter flags/);
    assert.match(p, /\(none/);
  });
});

test('write tier: blindPlanBlock softens its "could NOT read any files" language when task.planWasGrounded', async () => {
  await withRepo(async () => {
    const { buildWriteAgenticPrompt } = freshModule();
    const base = { title: 'T', promptContext: { rawText: 'the ask' }, planResponse: '1. do a thing\n2. do another' };
    assert.match(buildWriteAgenticPrompt(base), /could NOT read any files/);
    assert.match(buildWriteAgenticPrompt({ ...base, planWasGrounded: true }), /LIMITED file access/);
    assert.doesNotMatch(buildWriteAgenticPrompt({ ...base, planWasGrounded: true }), /could NOT read any files/);
  });
});

// 2026-09-09, root-caused live (see hub-status-grounding.js's own header): a stacked
// wiring child's own prompt must include a real, verified per-sibling status check --
// this is the actual pass that produced the wrong "files don't exist" conclusion.
test('write tier: buildWriteAgenticPrompt includes real hub-status grounding for a decomposed hub child', async () => {
  await withRepo(async (dir) => {
    fs.mkdirSync(path.join(dir, 'queue', 'coordinating'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'queue', 'coordinating', 'file-decompose-hub-fixture.json'), JSON.stringify({
      id: 'file-decompose-hub-fixture',
      subTasks: [
        { id: 'move-1', title: 'Decompose index.html → static/js/core-ui.js', status: 'merged' },
        { id: 'wiring-1', title: 'wire up 1 new file(s)', status: 'needs-clarification' },
      ],
    }));
    const { buildWriteAgenticPrompt } = freshModule();
    const p = buildWriteAgenticPrompt({
      id: 'wiring-1', title: 'T',
      promptContext: { rawText: 'wire it up', decomposedFrom: 'file-decompose-hub-fixture' },
    });
    assert.match(p, /HUB STATUS/);
    assert.match(p, /hub status: merged/);
    assert.match(p, /do NOT immediately trust either one/);
  });
});

test('write tier: buildWriteAgenticPrompt adds no hub-status content for an ordinary (non-decomposed) task', async () => {
  await withRepo(async () => {
    const { buildWriteAgenticPrompt } = freshModule();
    const p = buildWriteAgenticPrompt({ title: 'T', promptContext: { rawText: 'the ask' } });
    assert.doesNotMatch(p, /HUB STATUS/);
  });
});

test('write tier: a confirmed-atomic leaf (decomposedFrom) is told NOT to decompose and loses the "split into 2-6" clause', async () => {
  await withRepo(async () => {
    const { buildWriteAgenticPrompt } = freshModule();
    const leaf = buildWriteAgenticPrompt({ title: 'T', promptContext: { rawText: 'add one route', decomposedFrom: 'parent-123' } });
    assert.match(leaf, /CONFIRMED-ATOMIC LEAF/);
    assert.match(leaf, /decomposed from parent task parent-123/);
    assert.match(leaf, /do NOT answer RESOLUTION: decompose/i);
    assert.doesNotMatch(leaf, /split it into 2-6 smaller/);
    // the RESOLUTION verb list itself is still intact (the parser needs the token)
    assert.match(leaf, /RESOLUTION: decompose/);

    const normal = buildWriteAgenticPrompt({ title: 'T', promptContext: { rawText: 'do a big thing' } });
    assert.doesNotMatch(normal, /CONFIRMED-ATOMIC LEAF/);
    assert.match(normal, /split it into 2-6 smaller/);
  });
});

// 2026-09-10, brain-dump bd-1788725105579 ("route broad 'build a whole feature' asks to
// decompose on the FIRST implement pass"): resolveAgenticDraft (agentic-draft-common.js)
// stamps task.decomposeDirective=true when a re-issued task's PRIOR pass was a bare
// no-changes-needed refusal with no real "already covered" evidence -- a broad ask that
// looks done on the surface but isn't, not something to keep re-litigating with the same
// free-form prompt. This pass must be forced straight to RESOLUTION: decompose instead of
// repeating the standard leaf/non-leaf advice (which, before this fix, just produced the
// same refusal again -- the original decompose-loop incident this hub exists to close).
test('write tier: decomposeDirective forces RESOLUTION: decompose and suppresses the normal leaf/non-leaf advice', async () => {
  await withRepo(async () => {
    const { buildWriteAgenticPrompt } = freshModule();
    const directed = buildWriteAgenticPrompt({
      title: 'Build a mobile app with a radar chart and note-graph',
      promptContext: { rawText: 'build the whole feature' },
      decomposeDirective: true,
    });
    assert.match(directed, /RESOLUTION: decompose with a JSON array of 2-6 \{title, rawText\} sub-tasks/);
    assert.match(directed, /Do NOT attempt a full implementation in this pass/);
    assert.doesNotMatch(directed, /still lost about where to make the change/);
    assert.doesNotMatch(directed, /TOO LARGE to implement confidently/);

    // decomposeDirective only ever coexists with a non-leaf task (resolveAgenticDraft only
    // stamps it when NOT decomposedFrom/rescopedFromDecompose) -- but assert the directive
    // wins even if a caller somehow set both, since a stale refusal signal must never be
    // silently dropped.
    const both = buildWriteAgenticPrompt({
      title: 'T',
      promptContext: { rawText: 'add one route', decomposedFrom: 'parent-123' },
      decomposeDirective: true,
    });
    assert.match(both, /RESOLUTION: decompose with a JSON array of 2-6 \{title, rawText\} sub-tasks/);
  });
});

// 2026-09-02: a leaf is only decompose-LOCKED while it is fresh. Once it has demonstrably
// blown a whole turn budget (turnBudgetExhaustedBefore) or already been auto-split once
// (autoDecomposeCount), it may choose RESOLUTION: decompose again -- the MAX_AUTO_DECOMPOSE
// cap + review still bound it.
test('write tier: a leaf that already exhausted a budget is NOT decompose-locked', async () => {
  await withRepo(async () => {
    const { buildWriteAgenticPrompt } = freshModule();
    const base = { title: 'T', promptContext: { rawText: 'add one route', decomposedFrom: 'parent-1' } };

    const locked = buildWriteAgenticPrompt(base);
    assert.match(locked, /CONFIRMED-ATOMIC LEAF/);

    const unlocked = buildWriteAgenticPrompt({ ...base, turnBudgetExhaustedBefore: true });
    assert.doesNotMatch(unlocked, /CONFIRMED-ATOMIC LEAF/);
    assert.match(unlocked, /split it into 2-6 smaller/);

    const unlocked2 = buildWriteAgenticPrompt({ ...base, autoDecomposeCount: 1 });
    assert.doesNotMatch(unlocked2, /CONFIRMED-ATOMIC LEAF/);

    // a leaf that already tried to decompose on a prior pass is likewise no longer locked
    const unlocked3 = buildWriteAgenticPrompt({ ...base, decomposeBlockCount: 1 });
    assert.doesNotMatch(unlocked3, /CONFIRMED-ATOMIC LEAF/);
    assert.match(unlocked3, /split it into 2-6 smaller/);
  });
});

test('write tier: the too-large + decompose guidance spells out the one-file / prefer-a-new-file rule', async () => {
  await withRepo(async () => {
    const { buildWriteAgenticPrompt } = freshModule();
    const p = buildWriteAgenticPrompt({ title: 'T', promptContext: { rawText: 'do a big thing' } });
    // appears both in the "too large -> split" clause and in the RESOLUTION: decompose shape block
    const hits = p.match(/strongly prefer a NEW self-contained file\/module/g) || [];
    assert.ok(hits.length >= 2, `expected the prefer-a-new-file rule in both places, saw ${hits.length}`);
  });
});

test('write tier: rescopedFromDecompose alone also triggers leaf mode', async () => {
  await withRepo(async () => {
    const { buildWriteAgenticPrompt } = freshModule();
    const leaf = buildWriteAgenticPrompt({ title: 'T', rescopedFromDecompose: true, promptContext: { rawText: 'the sharpened scope' } });
    assert.match(leaf, /CONFIRMED-ATOMIC LEAF/);
    assert.doesNotMatch(leaf, /decomposed from parent task/); // no parent id in this case
  });
});

test('write tier: buildWriteAgenticPrompt feeds back a prior local-agentic-write attempt analysis', async () => {
  await withRepo(async () => {
    const { buildWriteAgenticPrompt } = freshModule();
    const bare = buildWriteAgenticPrompt({ title: 'T', promptContext: { rawText: 'x' } });
    assert.doesNotMatch(bare, /YOUR OWN PRIOR ATTEMPT/);

    const withPrior = buildWriteAgenticPrompt({
      title: 'T', promptContext: { rawText: 'x' },
      draftAttempts: [
        { tiers: [{ tier: 'local-agentic', response: 'read-only pass note' }] },
        { tiers: [{ tier: 'harness-search' }, { tier: 'local-agentic-write', response: '_call_chat is at app.py:3654; add the route after the message route' }] },
      ],
    });
    assert.match(withPrior, /YOUR OWN PRIOR ATTEMPT at this task ended without making an edit/);
    assert.match(withPrior, /_call_chat is at app\.py:3654/);
    // the read-only tier's response is NOT what this block surfaces
    assert.doesNotMatch(withPrior, /read-only pass note/);
  });
});

test('write tier: isLeafTask is true for decomposedFrom or rescopedFromDecompose, false otherwise', async () => {
  await withRepo(async () => {
    const { isLeafTask } = freshModule();
    assert.equal(isLeafTask({ promptContext: { decomposedFrom: 'p-1' } }), true);
    assert.equal(isLeafTask({ rescopedFromDecompose: true }), true);
    assert.equal(isLeafTask({ promptContext: { rawText: 'x' } }), false);
    assert.equal(isLeafTask({}), false);
  });
});

test('write tier: buildWriteAgenticPrompt folds in the plan (with a blind-plan disclaimer) and the prior investigation, in order', async () => {
  await withRepo(async () => {
    const { buildWriteAgenticPrompt } = freshModule();

    // no plan, no investigation -> neither block appears
    const bare = buildWriteAgenticPrompt({ title: 'T', promptContext: { rawText: 'x' } });
    assert.doesNotMatch(bare, /could NOT read any files/);
    assert.doesNotMatch(bare, /PRIOR INVESTIGATION/);

    // plan only -> disclaimer + plan text
    const withPlan = buildWriteAgenticPrompt({ title: 'T', promptContext: { rawText: 'x' }, planResponse: '1. Add the /api/chat/inject route near line 3622' });
    assert.match(withPlan, /drafted earlier by a separate pass that could NOT read any files/);
    assert.match(withPlan, /every path, line number, function name and "already exists.*is UNVERIFIED/);
    assert.match(withPlan, /1\. Add the \/api\/chat\/inject route near line 3622/);

    // investigation only
    const withInv = buildWriteAgenticPrompt({ title: 'T', promptContext: { rawText: 'x' }, _priorInvestigation: 'Files already read: python/dashboard/app.py' });
    assert.match(withInv, /PRIOR INVESTIGATION -- a read-only pass already explored this/);
    assert.match(withInv, /Files already read: python\/dashboard\/app\.py/);

    // all three present -> prior-rejection, then plan, then prior-investigation, then the static instructions
    const full = buildWriteAgenticPrompt({
      title: 'T', promptContext: { rawText: 'x' },
      priorRejectionFeedback: ['REJECTION_MARKER'],
      planResponse: 'PLAN_MARKER',
      _priorInvestigation: 'INVEST_MARKER',
    });
    const iRej = full.indexOf('REJECTION_MARKER');
    const iPlan = full.indexOf('PLAN_MARKER');
    const iInv = full.indexOf('INVEST_MARKER');
    const iStatic = full.indexOf('First, investigate whether this specific request is ALREADY satisfied');
    assert.ok(iRej > -1 && iRej < iPlan && iPlan < iInv && iInv < iStatic,
      `expected rejection < plan < investigation < static, got ${iRej}/${iPlan}/${iInv}/${iStatic}`);
  });
});

// The repeated-decompose backstop: it fires on ANY give-up verdict (blocked OR
// needsClarification), not just blocked. Confirmed live 2026-09-02: after two decompose
// blocks the model punts pass 3 to needs-human-decision, which is blocked:false, and the
// old `verdict.blocked && ...` gate skipped the deterministic split -> needs-clarification/
// with a placeholder non-question.
test('write tier: backstop runs the deterministic split when a decomposeBlockCount>=2 task punts to needsClarification', async () => {
  await withRepo(async () => {
    delete require.cache[require.resolve('./agentic-draft-common.js')];
    const adc = require('./agentic-draft-common.js');
    // runDecomposePass itself moved to the agent-manager-hub-tasks plugin (S4b of the
    // hub-tasks extraction, 2026-09-25); local-agentic-write-draft.js now calls it
    // through decompose-pass-route.js's swap point, so this test registers a local
    // fake filer there instead of monkey-patching the (now plugin-owned) module.
    const { setDecomposePassRunner } = require('./decompose-pass-route.js');
    const realRun = adc.runAgenticDraftInWorktree;
    adc.runAgenticDraftInWorktree = async () => ({ succeeded: true, blocked: false, needsClarification: true, response: 'ran out of turns' });
    setDecomposePassRunner({ runDecomposePass: async () => ({ subTasks: [{ title: 'a', rawText: 'aa' }, { title: 'b', rawText: 'bb' }] }) });
    try {
      const { draftAdhocViaLocalAgenticWrite } = freshModule();
      const task = { id: 'wbk', source: 'manual', decomposeBlockCount: 2, needsClarification: { reason: 'x' }, promptContext: { rawText: 'big multi-part thing' } };
      const res = await draftAdhocViaLocalAgenticWrite(task, { runInWorktree: async () => ({ response: 'x' }) });
      assert.equal(res.resolution, 'decompose');
      assert.equal(task.adhocResolution, 'decompose');
      assert.equal(task.subTaskProposals.length, 2);
      assert.equal(task.needsClarification, undefined, 'the needs-clarification routing is cleared');
      assert.equal(task.autoDecomposeCount, 1);
    } finally {
      adc.runAgenticDraftInWorktree = realRun;
      setDecomposePassRunner(null);
    }
  });
});

// First-miss repair (2026-10-15): the FIRST "decompose, no usable JSON" pass is split in the same draft attempt instead of being
// requeued for a whole second agentic pass. decomposeBlockCount is 1 here because resolveDecomposeZero (agentic-draft-common.js) has
// already counted the miss when the verdict reaches runGiveUpSplit.
const NO_JSON_MISS = 'Agentic implement pass said RESOLUTION: decompose but no valid JSON array of {title, rawText} sub-tasks followed it';
const NUMBERED_PLAN = 'PLAN\n1. Create the helper in src/a.js.\n2. Wire it into src/b.js.\n3. Add tests.\n\nCRITERIA:\n- done';

async function firstMissRun(taskOverrides, { runner, env } = {}) {
  return withRepo(async () => {
    delete require.cache[require.resolve('./agentic-draft-common.js')];
    const adc = require('./agentic-draft-common.js');
    const { setDecomposePassRunner } = require('./decompose-pass-route.js');
    const realRun = adc.runAgenticDraftInWorktree;
    const prevEnv = process.env.AGENT_MANAGER_DECOMPOSE_REPAIR;
    if (env === 'off') process.env.AGENT_MANAGER_DECOMPOSE_REPAIR = 'off'; else delete process.env.AGENT_MANAGER_DECOMPOSE_REPAIR;
    adc.runAgenticDraftInWorktree = async () => ({ succeeded: true, blocked: true, blockedReason: NO_JSON_MISS });
    setDecomposePassRunner(runner === undefined ? null : runner);
    try {
      const { draftAdhocViaLocalAgenticWrite } = freshModule();
      const task = { id: 'fm', source: 'manual', title: 'Parent', decomposeBlockCount: 1, promptContext: { rawText: 'big multi-part thing' }, ...taskOverrides };
      const res = await draftAdhocViaLocalAgenticWrite(task, { runInWorktree: async () => ({ response: 'x' }) });
      return { res, task };
    } finally {
      adc.runAgenticDraftInWorktree = realRun;
      setDecomposePassRunner(null);
      if (prevEnv === undefined) delete process.env.AGENT_MANAGER_DECOMPOSE_REPAIR; else process.env.AGENT_MANAGER_DECOMPOSE_REPAIR = prevEnv;
    }
  });
}

const TWO_PIECES = { runDecomposePass: async () => ({ subTasks: [{ title: 'a', rawText: 'aa' }, { title: 'b', rawText: 'bb' }] }) };

test('write tier: a FIRST no-JSON decompose miss runs the single-call split in the same attempt (no requeue)', async () => {
  const { res, task } = await firstMissRun({}, { runner: TWO_PIECES });
  assert.equal(res.resolution, 'decompose');
  assert.equal(task.adhocResolution, 'decompose');
  assert.equal(task.subTaskProposals.length, 2);
  assert.equal(task.autoDecomposeCount, 1);
  assert.equal(task.autoDecomposeSource, undefined, 'the decompose pass, not the mechanical split, produced these');
});

test('write tier: first miss where the decompose pass returns nothing falls back to the plan\'s numbered steps', async () => {
  const { res, task } = await firstMissRun({ planResponse: NUMBERED_PLAN }, { runner: { runDecomposePass: async () => null } });
  assert.equal(res.resolution, 'decompose');
  assert.equal(task.subTaskProposals.length, 3);
  assert.equal(task.subTaskProposals[1].after, 0);
  assert.equal(task.autoDecomposeSource, 'plan-steps');
  assert.match(task.implementResponse, /split mechanically from the plan's numbered steps/);
});

test('write tier: first miss with the decompose plugin absent also uses the plan steps', async () => {
  const { res, task } = await firstMissRun({ lastGoodPlan: NUMBERED_PLAN }, { runner: null });
  assert.equal(res.resolution, 'decompose');
  assert.equal(task.autoDecomposeSource, 'plan-steps');
});

test('write tier: first miss with no usable plan keeps the blocked verdict', async () => {
  const { res, task } = await firstMissRun({}, { runner: { runDecomposePass: async () => null } });
  assert.equal(res.blocked, true);
  assert.equal(res.blockedReason, NO_JSON_MISS);
  assert.equal(task.adhocResolution, undefined);
  assert.equal(task.subTaskProposals, undefined);
});

test('write tier: a first miss that was chosen as a partial-edit continuation is NOT split', async () => {
  const { res, task } = await firstMissRun({ isAgenticContinuation: true, planResponse: NUMBERED_PLAN }, { runner: TWO_PIECES });
  assert.equal(res.blocked, true);
  assert.equal(task.subTaskProposals, undefined);
});

test('write tier: AGENT_MANAGER_DECOMPOSE_REPAIR=off restores the two-miss behaviour at the first miss', async () => {
  const { res, task } = await firstMissRun({ planResponse: NUMBERED_PLAN }, { runner: TWO_PIECES, env: 'off' });
  assert.equal(res.blocked, true);
  assert.equal(task.subTaskProposals, undefined);
  assert.equal(task.autoDecomposeCount, undefined);
});

test('write tier: a different block reason at decomposeBlockCount 1 is NOT split', async () => {
  const { res } = await withRepo(async () => {
    delete require.cache[require.resolve('./agentic-draft-common.js')];
    const adc = require('./agentic-draft-common.js');
    const { setDecomposePassRunner } = require('./decompose-pass-route.js');
    const realRun = adc.runAgenticDraftInWorktree;
    adc.runAgenticDraftInWorktree = async () => ({ succeeded: true, blocked: true, blockedReason: 'Agentic pass re-scoped this to a single sharper sub-task; requeued once for a focused implement pass' });
    setDecomposePassRunner(TWO_PIECES);
    try {
      const { draftAdhocViaLocalAgenticWrite } = freshModule();
      const task = { id: 'dr', source: 'manual', decomposeBlockCount: 1, planResponse: NUMBERED_PLAN, promptContext: { rawText: 'x' } };
      return { res: await draftAdhocViaLocalAgenticWrite(task, { runInWorktree: async () => ({ response: 'x' }) }) };
    } finally { adc.runAgenticDraftInWorktree = realRun; setDecomposePassRunner(null); }
  });
  assert.equal(res.blocked, true);
});

test('write tier: turn cap default is 35, env override still wins', async () => {
  await withRepo(async () => {
    const prev = process.env.AGENT_MANAGER_LOCAL_AGENTIC_WRITE_MAX_TURNS;
    delete process.env.AGENT_MANAGER_LOCAL_AGENTIC_WRITE_MAX_TURNS;
    assert.equal(freshModule().LOCAL_AGENTIC_WRITE_MAX_TURNS, 35);
    process.env.AGENT_MANAGER_LOCAL_AGENTIC_WRITE_MAX_TURNS = '50';
    assert.equal(freshModule().LOCAL_AGENTIC_WRITE_MAX_TURNS, 50);
    if (prev === undefined) delete process.env.AGENT_MANAGER_LOCAL_AGENTIC_WRITE_MAX_TURNS;
    else process.env.AGENT_MANAGER_LOCAL_AGENTIC_WRITE_MAX_TURNS = prev;
  });
});

// --- draft python (worktree-aware python note) -----------------------------------------------------------------------------------------------
function draftPythonWorktree({ venv }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-python-wt-'));
  if (venv) {
    fs.mkdirSync(path.join(dir, '.venv', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.venv', 'bin', 'python'), '#!/bin/sh\n', { mode: 0o755 });
  }
  return dir;
}

// Drives the real doRun path with the model call injected (runPlan) and returns the prompt it was sent.
async function writePromptFor(worktree) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-python-cfg-'));
  fs.mkdirSync(path.join(dir, 'queue'), { recursive: true });
  const manifest = path.join(dir, 'plugins.json');
  fs.writeFileSync(manifest, '[]');
  const applyClone = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-python-apply-'));
  const keys = ['AGENT_MANAGER_REPO_ROOT', 'AGENT_MANAGER_PIPELINE_DIR', 'LOCAL_MODEL', 'AGENT_MANAGER_LOCAL_AGENTIC_WRITE', 'AGENT_MANAGER_PLUGINS_MANIFEST', 'AGENT_MANAGER_CORE_REPO_ROOT', 'AGENT_MANAGER_APPLY_REPO_ROOT', 'AGENT_MANAGER_PROJECTS_REGISTRY_PATH'];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { AGENT_MANAGER_PROJECTS_REGISTRY_PATH: path.join(dir, 'no-registry.json'), AGENT_MANAGER_REPO_ROOT: dir, AGENT_MANAGER_PIPELINE_DIR: dir, LOCAL_MODEL: 'qwen-test', AGENT_MANAGER_PLUGINS_MANIFEST: manifest, AGENT_MANAGER_CORE_REPO_ROOT: dir, AGENT_MANAGER_APPLY_REPO_ROOT: applyClone });
  delete process.env.AGENT_MANAGER_LOCAL_AGENTIC_WRITE;
  for (const m of ['./plugins-manifest.js', './accessible-roots.js', './agentic-draft-common.js']) delete require.cache[require.resolve(m)];
  const adc = require('./agentic-draft-common.js');
  const realRun = adc.runAgenticDraftInWorktree;
  adc.runAgenticDraftInWorktree = async (_t, { runInWorktree }) => { await runInWorktree(worktree, {}); return { succeeded: true, blocked: false, response: 'RESOLUTION: implemented' }; };
  try {
    const { draftAdhocViaLocalAgenticWrite } = freshModule();
    const calls = [];
    const task = { id: 'draft-python', source: 'manual', title: 'verify', promptContext: { rawText: 'change the helper' } };
    await draftAdhocViaLocalAgenticWrite(task, { runPlan: async (opts) => { calls.push(opts); return { response: 'RESOLUTION: implemented' }; } });
    assert.equal(calls.length, 1);
    return calls[0].prompt;
  } finally {
    adc.runAgenticDraftInWorktree = realRun;
    for (const k of keys) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
    for (const m of ['./plugins-manifest.js', './accessible-roots.js']) delete require.cache[require.resolve(m)];
    for (const d of [dir, applyClone]) fs.rmSync(d, { recursive: true, force: true });
  }
}

test('draft python: draftPython names .venv/bin/python only when the root has a .venv, python3 otherwise', () => {
  const { draftPython } = require('./review-verify.js');
  const withVenv = draftPythonWorktree({ venv: true });
  const without = draftPythonWorktree({ venv: false });
  try {
    assert.equal(draftPython(withVenv), '.venv/bin/python');
    assert.equal(draftPython(without), 'python3');
  } finally {
    fs.rmSync(withVenv, { recursive: true, force: true });
    fs.rmSync(without, { recursive: true, force: true });
  }
});

test('draft python: the write prompt sent to the model names the worktree .venv python and not python3; a worktree without one still uses python3', async () => {
  const withVenv = draftPythonWorktree({ venv: true });
  const without = draftPythonWorktree({ venv: false });
  try {
    const venvPrompt = await writePromptFor(withVenv);
    assert.match(venvPrompt, /\.venv\/bin\/python/);
    assert.match(venvPrompt, /^\.venv\/bin\/python -m unittest <folder>\.<test_file>$/m);
    assert.doesNotMatch(venvPrompt, /^python3 -m /m);
    const plainPrompt = await writePromptFor(without);
    assert.match(plainPrompt, /^python3 -m unittest <folder>\.<test_file>$/m);
  } finally {
    fs.rmSync(withVenv, { recursive: true, force: true });
    fs.rmSync(without, { recursive: true, force: true });
  }
});

test('draft python: the covering-tests python note for a root with a .venv uses the same draftPython result', () => {
  const { draftPython, pythonTestCommandNote } = require('./review-verify.js');
  const root = draftPythonWorktree({ venv: true });
  try {
    const py = draftPython(root);
    assert.equal(py, '.venv/bin/python');
    const note = pythonTestCommandNote(root);
    const cmdLines = note.split('\n').filter((l) => l.startsWith(py + ' '));
    assert.ok(cmdLines.length > 0, note);
    assert.doesNotMatch(note, /^python3 /m);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// scopeComplexityGate's own generalized-anchor contract is covered in the dedicated
// scope-complexity-gate.test.js, not duplicated here.


// --- partialDiffFallbackPrompt (2026-09-20) -----------------------------------------------------------------------------------------------
const { partialDiffFallbackPrompt } = require('./local-agentic-write-draft.js');

test('partialDiffFallbackPrompt: an applied prior diff leaves the prompt unchanged; a failed apply appends the diff as text with a correction', () => {
  const task = { priorPartialDiff: 'diff --git a/x b/x\n+edited' };
  assert.equal(partialDiffFallbackPrompt('P', task, { partialDiff: { applied: true } }), 'P');
  assert.equal(partialDiffFallbackPrompt('P', task, undefined), 'P');
  assert.equal(partialDiffFallbackPrompt('P', {}, { partialDiff: { applied: false } }), 'P', 'nothing to hand over');
  const out = partialDiffFallbackPrompt('P', task, { partialDiff: { applied: false, reason: 'does not apply' } });
  assert.match(out, /^P\n\nCORRECTION:/);
  assert.match(out, /do NOT hold for this run|does NOT hold for this run/);
  assert.match(out, /diff --git a\/x b\/x/);
});

// --- read-only sibling repos (2026-10-16) ---------------------------------------------------------------------------------------------------------
// The GPU broker verification tasks needed to read videoforge / promptforge-manual, but the pass's only tool root was its worktree.
test('write tier: the implement pass hands the registered plugin repos to the tool loop as READ-ONLY roots, never the live checkout, apply clone or worktree', async () => {
  // Own temp repo (not withRepo): withRepo removes its dir as soon as an async body first yields, and the draft resolves roots after its awaits.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'law-ro-core-'));
  fs.mkdirSync(path.join(dir, 'queue'), { recursive: true });
  const sibling = fs.mkdtempSync(path.join(os.tmpdir(), 'law-sibling-'));
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'law-worktree-'));
  const manifest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'law-manifest-')), 'plugins.json');
  fs.writeFileSync(manifest, JSON.stringify([
    { name: 'sib', registerPath: path.join(sibling, 'register.js'), enabled: true },
    { name: 'wt', registerPath: path.join(worktree, 'register.js'), enabled: true },
  ]));
  // Pin the apply clone to its own dir: a harness that points AGENT_MANAGER_APPLY_REPO_ROOT at the tmpdir (the review sandbox does) would otherwise contain the sibling, and a repo inside the apply clone is rightly excluded.
  const applyClone = fs.mkdtempSync(path.join(os.tmpdir(), 'law-apply-'));
  const keys = ['AGENT_MANAGER_REPO_ROOT', 'AGENT_MANAGER_PIPELINE_DIR', 'LOCAL_MODEL', 'AGENT_MANAGER_LOCAL_AGENTIC_WRITE', 'AGENT_MANAGER_PLUGINS_MANIFEST', 'AGENT_MANAGER_CORE_REPO_ROOT', 'AGENT_MANAGER_APPLY_REPO_ROOT', 'AGENT_MANAGER_PROJECTS_REGISTRY_PATH'];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { AGENT_MANAGER_PROJECTS_REGISTRY_PATH: path.join(dir, 'no-registry.json'), AGENT_MANAGER_REPO_ROOT: dir, AGENT_MANAGER_PIPELINE_DIR: dir, LOCAL_MODEL: 'qwen-test', AGENT_MANAGER_PLUGINS_MANIFEST: manifest, AGENT_MANAGER_CORE_REPO_ROOT: dir, AGENT_MANAGER_APPLY_REPO_ROOT: applyClone });
  delete process.env.AGENT_MANAGER_LOCAL_AGENTIC_WRITE;
  for (const m of ['./plugins-manifest.js', './accessible-roots.js', './agentic-draft-common.js']) delete require.cache[require.resolve(m)];
  const adc = require('./agentic-draft-common.js');
  const realRun = adc.runAgenticDraftInWorktree;
  adc.runAgenticDraftInWorktree = async (_t, { runInWorktree }) => { await runInWorktree(worktree, {}); return { succeeded: true, blocked: false, response: 'RESOLUTION: implemented' }; };
  try {
    const { draftAdhocViaLocalAgenticWrite } = freshModule();
    const calls = [];
    const task = { id: 'ro-sib', source: 'manual', title: 'verify', promptContext: { rawText: 'read the sibling repo and write the findings doc' } };
    await draftAdhocViaLocalAgenticWrite(task, { runPlan: async (opts) => { calls.push(opts); return { response: 'RESOLUTION: implemented' }; } });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].primaryRoot, worktree);
    assert.deepEqual(calls[0].readOnlyRoots, [fs.realpathSync(sibling)]);
    assert.ok(!calls[0].readOnlyRoots.includes(fs.realpathSync(dir)), 'the live checkout is not exposed');
    assert.ok(!calls[0].readOnlyRoots.includes(fs.realpathSync(worktree)), 'the worktree is not listed twice');
    assert.ok(!calls[0].readOnlyRoots.includes(fs.realpathSync(applyClone)), 'the apply clone is not exposed');
    assert.equal(calls[0].extraRoots, undefined, 'extraRoots keeps its Chat-only meaning');
  } finally {
    adc.runAgenticDraftInWorktree = realRun;
    for (const k of keys) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
    for (const m of ['./plugins-manifest.js', './accessible-roots.js']) delete require.cache[require.resolve(m)];
    for (const d of [dir, sibling, worktree, applyClone, path.dirname(manifest)]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('write tier: the implement prompt says other registered repos are readable read-only and not to conclude a repo is absent', () => {
  withRepo(() => {
    const { buildWriteAgenticPrompt } = freshModule();
    const prompt = buildWriteAgenticPrompt({ id: 'p', title: 't', promptContext: { rawText: 'verify against videoforge' } });
    assert.match(prompt, /Other registered repos on this machine \(plugins and projects\) are READ-ONLY/);
    assert.match(prompt, /never conclude a repo is absent from this machine without calling list_roots first/);
    assert.match(prompt, /Do not cat \.env, key, token or credential files/);
  });
});

// task-shape.js: the post-exhaustion / repeated-decompose backstop must not split a one-file-fix on a model "decompose" answer, but a REAL turn-budget exhaustion
// (evidence the shape guess was wrong) still may -- same as a confirmed-atomic leaf.
async function backstopRun(taskOverrides, { shapeEnv } = {}) {
  return withRepo(async () => {
    delete require.cache[require.resolve('./agentic-draft-common.js')];
    const adc = require('./agentic-draft-common.js');
    const { setDecomposePassRunner } = require('./decompose-pass-route.js');
    const realRun = adc.runAgenticDraftInWorktree;
    const prevEnv = process.env.AGENT_MANAGER_TASK_SHAPE;
    if (shapeEnv === undefined) delete process.env.AGENT_MANAGER_TASK_SHAPE; else process.env.AGENT_MANAGER_TASK_SHAPE = shapeEnv;
    adc.runAgenticDraftInWorktree = async () => ({ succeeded: true, blocked: false, needsClarification: true, response: 'ran out of turns' });
    let splitCalls = 0;
    setDecomposePassRunner({ runDecomposePass: async () => { splitCalls += 1; return { subTasks: [{ title: 'a', rawText: 'aa' }, { title: 'b', rawText: 'bb' }] }; } });
    try {
      const { draftAdhocViaLocalAgenticWrite } = freshModule();
      const task = { id: 'shape-bk', source: 'manual', title: 'Fix clamp', decomposeBlockCount: 2, needsClarification: { reason: 'x' }, promptContext: { rawText: 'In src/foo.js fix clamp and add a case to src/foo.test.js.' }, ...taskOverrides };
      const res = await draftAdhocViaLocalAgenticWrite(task, { runInWorktree: async () => ({ response: 'x' }) });
      return { res, task, splitCalls };
    } finally {
      adc.runAgenticDraftInWorktree = realRun;
      setDecomposePassRunner(null);
      if (prevEnv === undefined) delete process.env.AGENT_MANAGER_TASK_SHAPE; else process.env.AGENT_MANAGER_TASK_SHAPE = prevEnv;
    }
  });
}

test('task-shape backstop: a one-file-fix that keeps answering "decompose" is NOT split', async () => {
  const { res, task, splitCalls } = await backstopRun({});
  assert.equal(task.shape.class, 'one-file-fix');
  assert.equal(splitCalls, 0, 'the decompose pass is never asked');
  assert.notEqual(res.resolution, 'decompose');
  assert.equal(task.autoDecomposeCount, undefined);
});

test('task-shape backstop: a one-file-fix that really exhausted its turn budget may still be split', async () => {
  const { res, splitCalls } = await backstopRun({ turnBudgetExhausted: true });
  assert.equal(splitCalls, 1);
  assert.equal(res.resolution, 'decompose');
});

test('task-shape backstop: with AGENT_MANAGER_TASK_SHAPE=off the same task is split exactly as before', async () => {
  const { res, task, splitCalls } = await backstopRun({}, { shapeEnv: 'off' });
  assert.equal(task.shape, undefined);
  assert.equal(splitCalls, 1);
  assert.equal(res.resolution, 'decompose');
});

// --- TIME BUDGET prompt line (2026-10-19, brain-dump 1895) -------------------------------------------------
// Behind AGENT_MANAGER_PROMPT_BUDGET_BLOCK (default off): states the lane's per-call ceiling and the keep-turns-short instruction.

function withBudgetSwitch(value, fn) {
  const prev = process.env.AGENT_MANAGER_PROMPT_BUDGET_BLOCK;
  if (value === undefined) delete process.env.AGENT_MANAGER_PROMPT_BUDGET_BLOCK; else process.env.AGENT_MANAGER_PROMPT_BUDGET_BLOCK = value;
  try { return fn(); } finally { if (prev === undefined) delete process.env.AGENT_MANAGER_PROMPT_BUDGET_BLOCK; else process.env.AGENT_MANAGER_PROMPT_BUDGET_BLOCK = prev; }
}

test('TIME BUDGET line: buildTimeBudgetLine states the ceiling in seconds for 240 s, 900 s (slow endpoint) and a custom value', () => {
  const { buildTimeBudgetLine } = freshModule();
  assert.match(buildTimeBudgetLine(240000), /cut off after about 240 seconds/);
  assert.match(buildTimeBudgetLine(900000), /cut off after about 900 seconds/);
  assert.match(buildTimeBudgetLine(90000), /cut off after about 90 seconds/);
  const line = buildTimeBudgetLine(240000);
  assert.match(line, /Keep your thinking to a few sentences/);
  assert.match(line, /several small edit_file calls/);
  assert.match(line, /no time limit: it is ended only when it is stuck/);
  assert.match(line, /must show progress as it runs/);
  const prompt = freshModule().buildWriteAgenticPrompt({ title: 'T', promptContext: { rawText: 'the ask' } });
  assert.match(prompt, /processor time does not count/);
  assert.match(prompt, /do not pipe a long test run through `\| tail`/);
});

test('TIME BUDGET line: with the switch on the prompt gains exactly that line, after the TURN BUDGET line, using the lane ceiling', async () => {
  await withRepo(async () => {
    const task = { title: 'T', promptContext: { rawText: 'the ask' } };
    const { REQUEST_TIMEOUT_MS } = require('./local-tool-client.js');
    const off = withBudgetSwitch(undefined, () => freshModule().buildWriteAgenticPrompt(task));
    for (const v of ['on', '1', 'true', 'ON']) {
      const m = freshModule();
      const on = withBudgetSwitch(v, () => m.buildWriteAgenticPrompt(task));
      assert.ok(on.includes(`cut off after about ${Math.round(REQUEST_TIMEOUT_MS / 1000)} seconds`), v);
      assert.equal(on.replace(`${m.buildTimeBudgetLine()}\n`, ''), off, `${v}: the only difference is the inserted line`);
      assert.ok(on.indexOf('TURN BUDGET:') < on.indexOf('TIME BUDGET:') && on.indexOf('TIME BUDGET:') < on.indexOf('Title: T'), 'placed between the turn budget and the task');
    }
  });
});

test('TIME BUDGET line: switch off (unset, off, 0, false) leaves the prompt without it', async () => {
  await withRepo(async () => {
    const task = { title: 'T', promptContext: { rawText: 'the ask' } };
    for (const v of [undefined, 'off', '0', 'false', '']) {
      const p = withBudgetSwitch(v, () => freshModule().buildWriteAgenticPrompt(task));
      assert.ok(!p.includes('TIME BUDGET'), String(v));
      assert.match(p, /TURN BUDGET: you have about/);
    }
  });
});

// A Forge GPU pause thrown from inside the pass (local-tool-client.js refuses a turn under a fresh lease) must reach local-draft.js and local-worker.sh as a pause
// -- no failed attempt counted, the task resumes when the lease clears -- instead of being flattened into an ordinary failed draft. The seam is the call the
// final catch of draftAdhocViaLocalAgenticWrite wraps (runAgenticDraftInWorktree), stubbed to throw.
test('write tier: a Forge pause thrown from the pass is rethrown, an ordinary error still returns a failed draft', async () => {
  const { ForgePauseError, isForgePause } = require('./gpu-guard.js');
  const adc = require('./agentic-draft-common.js');
  const realRun = adc.runAgenticDraftInWorktree;
  const task = () => ({ id: 'w-pause', source: 'manual', promptContext: { rawText: 'do it' } });
  try {
    // one call per withRepo block: withRepo restores the environment as soon as its async callback first yields
    adc.runAgenticDraftInWorktree = async () => { throw new ForgePauseError(); };
    await withRepo(async () => {
      const { draftAdhocViaLocalAgenticWrite } = freshModule();
      await assert.rejects(draftAdhocViaLocalAgenticWrite(task()), (e) => isForgePause(e));
    });
    adc.runAgenticDraftInWorktree = async () => { throw new Error('boom'); };
    await withRepo(async () => {
      const { draftAdhocViaLocalAgenticWrite } = freshModule();
      const failed = await draftAdhocViaLocalAgenticWrite(task());
      assert.equal(failed.succeeded, false);
      assert.match(failed.reason, /local write-agentic draft failed: boom/);
    });
  } finally {
    adc.runAgenticDraftInWorktree = realRun;
    delete require.cache[require.resolve('./local-agentic-write-draft.js')];
  }
});

// --- Copy-failed venv note (HUB1798473603960 follow-up): the prompt names a failed .venv copy only when the repo has Python ---
async function venvPromptRun({ venv, python }) {
  delete require.cache[require.resolve('./agentic-draft-common.js')];
  const adc = require('./agentic-draft-common.js');
  const realRun = adc.runAgenticDraftInWorktree;
  adc.runAgenticDraftInWorktree = async (task, { runInWorktree }) => {
    const r = await runInWorktree('/fake/worktree', { venv });
    return { succeeded: true, blocked: false, response: r.response };
  };
  try {
    return await heldRepo(async () => {
      const repo = process.env.AGENT_MANAGER_REPO_ROOT;
      if (python) { fs.mkdirSync(path.join(repo, '.venv', 'bin'), { recursive: true }); fs.writeFileSync(path.join(repo, '.venv', 'bin', 'python'), ''); }
      const { draftAdhocViaLocalAgenticWrite } = freshModule();
      const prompts = [];
      const runPlan = async (opts) => { prompts.push(opts.prompt); return { response: 'RESOLUTION: implemented\n\nDone', turnsUsed: 1 }; };
      await draftAdhocViaLocalAgenticWrite({ id: 'venv-note', source: 'manual', promptContext: { rawText: 'do it' } }, { runPlan });
      return prompts[0];
    });
  } finally {
    adc.runAgenticDraftInWorktree = realRun;
  }
}

test('venv note: a failed copy in a repo with Python puts the reason in the prompt', async () => {
  const prompt = await venvPromptRun({ venv: { copied: false, reason: 'the .venv is 3689 MB, over the 800 MB copy cap' }, python: true });
  assert.match(prompt, /This worktree has no copy of the repo's \.venv/);
  assert.ok(prompt.includes('the .venv is 3689 MB, over the 800 MB copy cap'));
  assert.match(prompt, /Report those tests as not run/);
});

test('venv note: a successful copy adds no paragraph', async () => {
  const prompt = await venvPromptRun({ venv: { copied: true, reason: null }, python: true });
  assert.doesNotMatch(prompt, /This worktree has no copy of the repo's \.venv/);
});

test('venv note: a repo without Python adds no paragraph', async () => {
  const prompt = await venvPromptRun({ venv: { copied: false, reason: 'the .venv is 3689 MB, over the 800 MB copy cap' }, python: false });
  assert.doesNotMatch(prompt, /This worktree has no copy of the repo's \.venv/);
});

// --- In-pass resume on premature budget-exhausted (HUB1146) --------------------------------------------------------------------------
// The resume logic lives in the doRun closure inside draftAdhocViaLocalAgenticWrite. We test it
// by stubbing runPlan (the model-call boundary) and verifying the resume happens exactly once
// and only when the model tags budget-exhausted prematurely (under 80% of maxTurns).

// Holds the repo env for the WHOLE async body (withRepo restores it at the first yield, which the resume's await always is).
async function heldRepo(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub1146-resume-'));
  fs.mkdirSync(path.join(dir, 'queue'), { recursive: true });
  const applyClone = fs.mkdtempSync(path.join(os.tmpdir(), 'hub1146-apply-'));
  const keys = ['AGENT_MANAGER_REPO_ROOT', 'AGENT_MANAGER_PIPELINE_DIR', 'LOCAL_MODEL', 'AGENT_MANAGER_LOCAL_AGENTIC_WRITE', 'AGENT_MANAGER_CORE_REPO_ROOT', 'AGENT_MANAGER_APPLY_REPO_ROOT'];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { AGENT_MANAGER_REPO_ROOT: dir, AGENT_MANAGER_PIPELINE_DIR: dir, LOCAL_MODEL: 'qwen-test', AGENT_MANAGER_CORE_REPO_ROOT: dir, AGENT_MANAGER_APPLY_REPO_ROOT: applyClone });
  delete process.env.AGENT_MANAGER_LOCAL_AGENTIC_WRITE;
  try { return await fn(); } finally {
    for (const k of keys) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
    for (const d of [dir, applyClone]) fs.rmSync(d, { recursive: true, force: true });
  }
}

test('write tier: premature budget-exhausted at turn 4 triggers one resume, task completes', async () => {
  delete require.cache[require.resolve('./agentic-draft-common.js')];
  const adc = require('./agentic-draft-common.js');
  const realRun = adc.runAgenticDraftInWorktree;
  adc.runAgenticDraftInWorktree = async (task, { runInWorktree }) => {
    // Bypass git worktree setup: run the doRun closure directly with a fake worktree dir
    const r = await runInWorktree('/fake/worktree', {});
    return { succeeded: true, blocked: !/RESOLUTION: implemented/.test(r.response), blockedReason: 'turn budget exhausted: budget-exhausted', response: r.response };
  };
  try {
    await heldRepo(async () => {
      const { draftAdhocViaLocalAgenticWrite, LOCAL_AGENTIC_WRITE_MAX_TURNS } = freshModule();
      console.log('LOCAL_AGENTIC_WRITE_MAX_TURNS:', LOCAL_AGENTIC_WRITE_MAX_TURNS);
      const task = { id: 'resume-1', source: 'manual', promptContext: { rawText: 'do it' } };
      let callCount = 0;
      const runPlan = async (opts) => {
        callCount += 1;
        console.log('runPlan call', callCount, 'turnsUsed:', opts.maxTurns);
        if (callCount === 1) {
          // First call: tag budget-exhausted at turn 4 (under 80% of 35 = 28)
          return {
            response: 'BLOCKER-TYPE: budget-exhausted\n\nI ran out of turns',
            turnsUsed: 4,
          };
        } else {
          // Second call (resume): complete the task
          return {
            response: 'RESOLUTION: implemented\n\nDone',
            turnsUsed: 2,
          };
        }
      };
      const res = await draftAdhocViaLocalAgenticWrite(task, { runPlan });
      console.log('Result:', res);
      console.log('callCount:', callCount);
      assert.equal(callCount, 2, 'exactly one resume call');
      assert.equal(res.succeeded, true);
      assert.equal(res.blocked, false);
      assert.equal(task.agenticContinuationCount, undefined, 'no continuation counted for in-pass resume');
    });
  } finally {
    adc.runAgenticDraftInWorktree = realRun;
  }
});

test('write tier: budget-exhausted tagged twice ends the pass, no second resume', async () => {
  delete require.cache[require.resolve('./agentic-draft-common.js')];
  const adc = require('./agentic-draft-common.js');
  const realRun = adc.runAgenticDraftInWorktree;
  adc.runAgenticDraftInWorktree = async (task, { runInWorktree }) => {
    // Bypass git worktree setup: run the doRun closure directly with a fake worktree dir
    const r = await runInWorktree('/fake/worktree', {});
    return { succeeded: true, blocked: !/RESOLUTION: implemented/.test(r.response), blockedReason: 'turn budget exhausted: budget-exhausted', response: r.response };
  };
  try {
    await heldRepo(async () => {
      const { draftAdhocViaLocalAgenticWrite } = freshModule();
      const task = { id: 'resume-2', source: 'manual', promptContext: { rawText: 'do it' } };
      let callCount = 0;
      const runPlan = async (opts) => {
        callCount += 1;
        // Both calls tag budget-exhausted prematurely
        return {
          response: 'BLOCKER-TYPE: budget-exhausted\n\nI ran out of turns',
          turnsUsed: 4,
        };
      };
      const res = await draftAdhocViaLocalAgenticWrite(task, { runPlan });
      assert.equal(callCount, 2, 'exactly two calls: initial + one resume');
      assert.equal(res.succeeded, true);
      assert.equal(res.blocked, true);
      assert.match(res.blockedReason, /budget-exhausted|turn budget/i);
    });
  } finally {
    adc.runAgenticDraftInWorktree = realRun;
  }
});

// HUB0959-02: the gate reads what the task asks for (externalStateScope), and a git-remote hit also needs an imperative action form.
test('HUB0959-02: a git push described only in SAW prose does not block when WANTED asks for a local change', () => {
  const { detectExternalDependency, classifyExternalDependency } = freshModule();
  const rawText = 'SAW (2026-12-08): the push to origin failed after a good commit; git push origin main returned 403.\nWANTED: retry the failed step in src/apply.js and log the attempt count.\nACCEPTANCE: node --test src/apply.test.js passes.';
  const task = { title: 'Retry the push step', promptContext: { rawText } };
  assert.equal(detectExternalDependency(task, { mode: 'block' }), null);
  assert.equal(classifyExternalDependency(task), null);
});

test('HUB0959-02: a git push asked for in WANTED still blocks', () => {
  const { detectExternalDependency } = freshModule();
  const rawText = 'SAW: the branch is ready.\nWANTED: git push origin main once the edit is committed.';
  assert.equal(detectExternalDependency({ title: 'Publish the branch', promptContext: { rawText } }, { mode: 'advisory' }), 'a git remote operation');
});

test('HUB0959-02: a bare mention of a git remote (no action form) does not block', () => {
  const { detectExternalDependency } = freshModule();
  for (const rawText of ['read which URL git remote reports for origin and show it on the card', 'the git remote named origin points at the HDD mirror']) {
    assert.equal(detectExternalDependency({ promptContext: { rawText } }, { mode: 'block' }), null, rawText);
  }
});

test('HUB0959-02: the git-remote marker carries isGitRemoteAction as its confirm check; the other markers have none', () => {
  const { EXTERNAL_DEP_MARKERS } = freshModule();
  const { isGitRemoteAction } = require('./external-state-scope.js');
  const git = EXTERNAL_DEP_MARKERS.find((m) => m.label === 'a git remote operation');
  assert.equal(git.confirm, isGitRemoteAction);
  assert.deepEqual(EXTERNAL_DEP_MARKERS.filter((m) => m.confirm).map((m) => m.label), ['a git remote operation']);
});

test('HUB0959-02: the other markers also read only the scoped ask', () => {
  const { detectExternalDependency } = freshModule();
  const describedOnly = 'SAW: last week someone tried to deploy to production by hand.\nWANTED: add a unit test for parseConfig in src/config.js.';
  assert.equal(detectExternalDependency({ promptContext: { rawText: describedOnly } }, { mode: 'block' }), null);
  const asked = 'SAW: the plugin has no home.\nWANTED: create a new repo for the plugin.';
  assert.equal(detectExternalDependency({ promptContext: { rawText: asked } }, { mode: 'advisory' }), 'creating a new repo');
});

test('HUB0959-02: a structured acceptance field is part of the scope', () => {
  const { detectExternalDependency } = freshModule();
  const task = { title: 'Ship it', promptContext: { rawText: 'SAW: nothing external here.\nWANTED: tidy src/a.js.', acceptance: ['git push origin main after the tests pass'] } };
  assert.equal(detectExternalDependency(task, { mode: 'advisory' }), 'a git remote operation');
});

// Escalation carries (owner 2026-12-10: no turn limit for Sonnet and Opus carries).
test('a carry run (the lane on claude-sonnet-*/claude-opus-*) has no turn cap, the repeat stop and no nudges; every other run is unchanged', () => {
  const m = freshModule();
  assert.equal(m.isCarryRun({}, { LOCAL_MODEL: 'claude-sonnet-5-5' }), true);
  assert.equal(m.isCarryRun({}, { LOCAL_MODEL: 'claude-opus-5-5' }), true);
  assert.equal(m.isCarryRun({ carryModel: 'claude-opus-5-5' }, { LOCAL_MODEL: 'claude-haiku-5-5' }), false, 'a stale carryModel on a requeued task does not lift a Haiku lane\'s limits');
  assert.equal(m.isCarryRun({ carryModel: 'claude-sonnet-5-5' }, { LOCAL_MODEL: 'ornith:35b' }), false);
  for (const model of ['claude-haiku-5-5', 'ornith:35b', '', undefined]) assert.equal(m.isCarryRun({}, { LOCAL_MODEL: model }), false, String(model));
  assert.equal(m.isCarryRun({ carryModel: 'claude-haiku-5-5' }, {}), false);
  assert.deepEqual(m.runLimits({}, true), { maxTurns: Infinity, repeatStop: m.CARRY_REPEAT_STOP, nudgeToEditEarly: false, leafMustEdit: false });
  assert.equal(m.CARRY_REPEAT_STOP, 3);
  assert.deepEqual(m.runLimits({ promptContext: {} }, false), { maxTurns: m.LOCAL_AGENTIC_WRITE_MAX_TURNS, repeatStop: 0, nudgeToEditEarly: true, leafMustEdit: false });
  const src = fs.readFileSync(path.join(__dirname, 'local-agentic-write-draft.js'), 'utf8');
  assert.match(src, /const carry = isCarryRun\(task\);\n  if \(process\.env\.AGENT_MANAGER_SCOPE_GATE !== 'false' && !carry\)/, 'no pre-implementation scope gate for a carry');
  assert.match(src, /\.\.\.runLimits\(task, carry, uncapped\),/, 'the implement run takes its limits from runLimits');
  assert.match(src, /if \(!uncapped && !resumedThisPass && isPrematureBudgetExhausted/, 'no budget resume for an uncapped run (every carry is one)');
  assert.match(src, /const uncapped = carry \|\| isUncappedRun\(\);/);
});

test('a carry prompt says there is no turn limit and asks for the whole implementation; the normal prompt keeps the turn budget and the split advice', () => {
  const m = freshModule();
  const task = { title: 'T', promptContext: { rawText: 'do x' } };
  const carry = m.buildWriteAgenticPrompt(task, { carry: true });
  assert.match(carry, /NO TURN LIMIT/);
  assert.match(carry, /This is an escalation/);
  assert.doesNotMatch(carry, /TURN BUDGET|turn budget is limited|TOO LARGE/);
  const normal = m.buildWriteAgenticPrompt(task, {});
  assert.match(normal, /TURN BUDGET: you have about 35 turns/);
  assert.match(normal, /turn budget is limited/);
  assert.match(normal, /TOO LARGE/);
  assert.doesNotMatch(normal, /NO TURN LIMIT|This is an escalation/);
});

// Owner 2026-12-10: "Maybe we should start running haiku without a turn limit. We should absolutely track how many turns it takes though."
test('every claude-* lane (Haiku too) runs uncapped with the repeat stop and no turn nudges; local models keep the cap; only Sonnet/Opus get the escalation extras', () => {
  const m = freshModule();
  for (const model of ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5']) assert.equal(m.isUncappedRun({ LOCAL_MODEL: model }), true, model);
  for (const model of ['ornith:35b', 'ornith-p40:35b', 'qwen3-vl:8b-instruct', '', undefined]) assert.equal(m.isUncappedRun({ LOCAL_MODEL: model }), false, String(model));
  assert.equal(m.isCarryRun({}, { LOCAL_MODEL: 'claude-haiku-5-5' }), false, 'Haiku is uncapped but not an escalation');
  assert.deepEqual(m.runLimits({ promptContext: {} }, false, true), { maxTurns: Infinity, repeatStop: m.CARRY_REPEAT_STOP, nudgeToEditEarly: false, leafMustEdit: false });
  const leaf = { promptContext: { decomposedFrom: 'p' }, rescopedFromDecompose: true };
  assert.equal(m.runLimits(leaf, false, true).leafMustEdit, m.runLimits(leaf, false, false).leafMustEdit, 'a Haiku leaf keeps its leaf push');
  assert.equal(m.runLimits(leaf, true, true).leafMustEdit, false, 'a carry does not');
  const task = { title: 'T', promptContext: { rawText: 'do x' } };
  const haiku = m.buildWriteAgenticPrompt(task, { uncapped: true });
  assert.match(haiku, /NO TURN LIMIT/);
  assert.doesNotMatch(haiku, /TURN BUDGET|turn budget is limited|This is an escalation/);
  assert.match(haiku, /TOO LARGE/, 'the split advice stays for Haiku');
});

test('a rented escalation model (enabled tier file) gets the escalation limits; a local model keeps 35 turns; no tier file means small-model rules', () => {
  const fs2 = require('fs');
  const os2 = require('os');
  const path2 = require('path');
  const home = fs2.mkdtempSync(path2.join(os2.tmpdir(), 'rented-home-'));
  const noTierHome = fs2.mkdtempSync(path2.join(os2.tmpdir(), 'rented-none-'));
  try {
    fs2.mkdirSync(path2.join(home, '.config', 'agent-manager'), { recursive: true });
    fs2.writeFileSync(path2.join(home, '.config', 'agent-manager', 'rented-tier.json'), JSON.stringify({ enabled: true, model: 'rented-test-model' }));
    const m = freshModule();
    const env = { HOME: home, LOCAL_MODEL: 'rented-test-model' };
    const carry = m.isCarryRun({}, env);
    const uncapped = carry || m.isUncappedRun(env);
    assert.equal(carry, true, 'rented carry');
    assert.equal(m.isUncappedRun(env), true, 'rented uncapped');
    assert.deepEqual(m.runLimits({ promptContext: {} }, carry, uncapped), { maxTurns: Infinity, repeatStop: m.CARRY_REPEAT_STOP, nudgeToEditEarly: false, leafMustEdit: false });
    const localEnv = { HOME: home, LOCAL_MODEL: 'ornith:35b' };
    assert.equal(m.isCarryRun({}, localEnv), false, 'local carry');
    assert.equal(m.isUncappedRun(localEnv), false, 'local uncapped');
    assert.equal(m.runLimits({ promptContext: {} }, false, false).maxTurns, m.LOCAL_AGENTIC_WRITE_MAX_TURNS, 'local turn cap');
    const noTierEnv = { HOME: noTierHome, LOCAL_MODEL: 'rented-test-model' };
    assert.equal(m.isCarryRun({}, noTierEnv), false, 'no tier file carry');
    assert.equal(m.isUncappedRun(noTierEnv), false, 'no tier file uncapped');
  } finally {
    fs2.rmSync(home, { recursive: true, force: true });
    fs2.rmSync(noTierHome, { recursive: true, force: true });
  }
});

test('implementTurnsOf records turns, model, cap and what stopped the run; the implement-done line shows it', () => {
  const m = freshModule();
  assert.deepEqual(m.implementTurnsOf({ turnsUsed: 13 }, null, { LOCAL_MODEL: 'claude-haiku-5-5' }), { turnsUsed: 13, model: 'claude-haiku-5-5', cap: null, stoppedBy: null });
  assert.deepEqual(m.implementTurnsOf({ turnsUsed: 36, forcedSummary: true, forcedSummaryReason: 'turns' }, 35, { LOCAL_MODEL: 'ornith:35b' }), { turnsUsed: 36, model: 'ornith:35b', cap: 35, stoppedBy: 'turns' });
  assert.deepEqual(m.implementTurnsOf({ turnsUsed: 4, forcedSummary: true, forcedSummaryReason: 'repeat' }, null, {}), { turnsUsed: 4, model: null, cap: null, stoppedBy: 'repeat' });
  assert.equal(m.implementTurnsOf(null, null, {}).turnsUsed, null);
  const { turnsNote } = require('./lib/draft-context.js');
  assert.equal(turnsNote({ implementTurns: { turnsUsed: 13, cap: null, stoppedBy: null } }), ', 13 turn(s), no cap');
  assert.equal(turnsNote({ implementTurns: { turnsUsed: 35, cap: 35, stoppedBy: 'turns' } }), ', 35 turn(s) of 35, stopped: turns');
  assert.equal(turnsNote({ implementTurns: { turnsUsed: null } }), '');
  assert.equal(turnsNote({}), '');
  const src = fs.readFileSync(path.join(__dirname, 'local-agentic-write-draft.js'), 'utf8');
  assert.match(src, /task\.implementTurns = implementTurnsOf\(result, uncapped \? null : LOCAL_AGENTIC_WRITE_MAX_TURNS\);\n    return result;/);
  const dc = fs.readFileSync(path.join(__dirname, 'lib', 'draft-context.js'), 'utf8');
  assert.equal((dc.match(/resolution=\$\{task\.adhocResolution\}\$\{turnsNote\(task\)\}/g) || []).length, 2);
});

test('external-state gate: a phrase quoted in double quotes is a mention, not a request', () => {
  const { classifyExternalDependency } = require('./local-agentic-write-draft.js');
  const of = (rawText) => classifyExternalDependency({ title: 'add filing checks', promptContext: { rawText } });
  assert.equal(of('1 was read as "create a repo" when it meant the Create button.'), null);
  assert.equal(of('1 was read as “create a repo” when it meant the Create button.'), null);
  // a real request still blocks: unquoted, after a closed quote, or with an unpaired quote before it
  assert.equal(of('Then create a new repo for the plugin.').severity, 'hard');
  assert.equal(of('Press "Save", then create a repo, then "Done".').severity, 'hard');
  assert.equal(of('A 12" board. Then create a repo for it.').severity, 'hard');
  assert.equal(of('He said "create a repo" twice. Now create a repo for real.').severity, 'hard');
});

test('external-state gate: a button named "Create repo" and "git remote" as a noun are not requests', () => {
  const { classifyExternalDependency } = require('./local-agentic-write-draft.js');
  const of = (rawText) => classifyExternalDependency({ title: 'fix a screen', promptContext: { rawText } });
  assert.equal(of('I used Repo -> Create repo -> Create now.'), null);
  assert.equal(of('Create repo cannot make a public repo.'), null);
  assert.equal(of('When the git remote cannot be reached, run git fetch again later.'), null);
  for (const real of ['create a repo', 'Create the new repository', 'create new repo', 'git init repo then init a git repo']) assert.equal(of(real).severity, 'hard', real);
  for (const real of ['git push origin main', 'git remote add origin /tmp/x', 'git remote set-url origin /tmp/x']) assert.equal(of(real).label, 'a git remote operation', real);
});

// --- one more pass before review for a runnable could-not-check, or an edit after the last run (owner 2026-12-15, first-pass stage 1) ---------------------
const IMPLEMENTED_COULD_NOT = 'RESOLUTION: implemented\n\nDone.\n\nAcceptance:\n1. the list shows held rows -- node --test x.test.js -- could not check -- no time\n';
const IMPLEMENTED_PASS = 'RESOLUTION: implemented\n\nDone.\n\nAcceptance:\n1. the list shows held rows -- node --test x.test.js -- PASS 3 pass\n';

// Runs the drafter with scripted runPlan answers; returns { calls: [opts], res, task }.
async function followUpRun(answers, taskExtra = { acceptanceCriteria: ['the list shows held rows'] }) {
  delete require.cache[require.resolve('./agentic-draft-common.js')];
  const adc = require('./agentic-draft-common.js');
  const realRun = adc.runAgenticDraftInWorktree;
  adc.runAgenticDraftInWorktree = async (task, { runInWorktree }) => {
    const r = await runInWorktree('/fake/worktree', {});
    return { succeeded: true, blocked: false, response: r.response, turnsUsed: r.turnsUsed };
  };
  try {
    return await heldRepo(async () => {
      const { draftAdhocViaLocalAgenticWrite } = freshModule();
      if (followModel) process.env.LOCAL_MODEL = followModel;
      const task = { id: 'follow-1', source: 'manual', promptContext: { rawText: 'do it' }, ...taskExtra };
      const calls = [];
      const runPlan = async (opts) => { calls.push(opts); return answers[Math.min(calls.length, answers.length) - 1]; };
      const res = await draftAdhocViaLocalAgenticWrite(task, { runPlan });
      return { calls, res, task };
    });
  } finally { adc.runAgenticDraftInWorktree = realRun; }
}

// Like followUpRun, but the caller scripts runPlan directly (needed for a follow-up that throws).
async function followUpRunWith(runPlan, taskExtra = { acceptanceCriteria: ['the list shows held rows'] }) {
  delete require.cache[require.resolve('./agentic-draft-common.js')];
  const adc = require('./agentic-draft-common.js');
  const realRun = adc.runAgenticDraftInWorktree;
  adc.runAgenticDraftInWorktree = async (task, { runInWorktree }) => {
    const r = await runInWorktree('/fake/worktree', {});
    return { succeeded: true, blocked: false, response: r.response, turnsUsed: r.turnsUsed };
  };
  try {
    return await heldRepo(async () => {
      const { draftAdhocViaLocalAgenticWrite } = freshModule();
      if (followModel) process.env.LOCAL_MODEL = followModel;
      const task = { id: 'follow-rec', source: 'manual', promptContext: { rawText: 'do it' }, ...taskExtra };
      const res = await draftAdhocViaLocalAgenticWrite(task, { runPlan });
      return { res, task };
    });
  } finally { adc.runAgenticDraftInWorktree = realRun; }
}

test('follow-up record: a replacing follow-up keeps the first Acceptance block and the trigger lines, marked replaced', async () => {
  const calls = [];
  const answers = [
    { response: IMPLEMENTED_COULD_NOT, turnsUsed: 6, toolCallLog: [{ tool: 'edit_file' }, { tool: 'run_bash' }] },
    { response: IMPLEMENTED_PASS, turnsUsed: 3, toolCallLog: [{ tool: 'run_bash' }] },
  ];
  const { res, task } = await followUpRunWith(async (opts) => { calls.push(opts); return answers[Math.min(calls.length, answers.length) - 1]; });
  assert.equal(calls.length, 2);
  assert.equal(task.followUp.outcome, 'replaced');
  assert.match(task.followUp.firstAnswer.acceptance, /could not check/);
  assert.match(task.followUp.firstAnswer.response, /could not check/);
  assert.match(task.followUp.triggerLines, /says could not check for 1 line/);
  assert.match(String(res.response), /PASS 3 pass/);
  assert.doesNotMatch(String(res.response), /could not check/);
  assert.match(JSON.stringify(task), /follow-up pass replaced/);
});

test('follow-up record: a follow-up with no RESOLUTION line is kept-first and the first answer stays the result', async () => {
  const calls = [];
  const answers = [
    { response: IMPLEMENTED_COULD_NOT, turnsUsed: 6, toolCallLog: [{ tool: 'edit_file' }, { tool: 'run_bash' }] },
    { response: 'I looked but could not finish.', turnsUsed: 2, toolCallLog: [] },
  ];
  const { res, task } = await followUpRunWith(async (opts) => { calls.push(opts); return answers[Math.min(calls.length, answers.length) - 1]; });
  assert.equal(calls.length, 2);
  assert.equal(task.followUp.outcome, 'kept-first');
  assert.match(task.followUp.firstAnswer.response, /could not check/);
  assert.match(String(res.response), /could not check/);
  assert.match(JSON.stringify(task), /follow-up pass kept-first/);
});

test('follow-up record: a follow-up that throws is marked failed, keeps the first answer, and writes a history line', async () => {
  const calls = [];
  const first = { response: IMPLEMENTED_COULD_NOT, turnsUsed: 6, toolCallLog: [{ tool: 'edit_file' }, { tool: 'run_bash' }] };
  const { res, task } = await followUpRunWith(async (opts) => {
    calls.push(opts);
    if (calls.length === 2) throw new Error('model down');
    return first;
  });
  assert.equal(calls.length, 2);
  assert.equal(task.followUp.outcome, 'failed');
  assert.match(task.followUp.firstAnswer.acceptance, /could not check/);
  assert.match(task.followUp.triggerLines, /says could not check for 1 line/);
  assert.match(String(res.response), /could not check/);
  assert.match(JSON.stringify(task), /follow-up pass failed/);
});

test('follow-up record: a build with no follow-up gets no followUp field and no follow-up history line', async () => {
  const calls = [];
  const { task } = await followUpRunWith(async (opts) => {
    calls.push(opts);
    return { response: IMPLEMENTED_PASS, turnsUsed: 5, toolCallLog: [{ tool: 'edit_file' }, { tool: 'run_bash' }] };
  });
  assert.equal(calls.length, 1);
  assert.equal(task.followUp, undefined);
  assert.doesNotMatch(JSON.stringify(task), /follow-up pass/);
});

test('could-not-check helpers: a runnable line is found, a sandbox limit is not, and an edit after the last run is seen', () => {
  const { couldNotCheckLines, editedAfterLastRun } = freshModule();
  assert.equal(couldNotCheckLines(IMPLEMENTED_COULD_NOT).length, 1);
  assert.equal(couldNotCheckLines('Acceptance:\n1. it posts -- curl the live dashboard -- could not check -- no network here\n').length, 0);
  assert.equal(couldNotCheckLines(IMPLEMENTED_PASS).length, 0);
  assert.equal(editedAfterLastRun([{ tool: 'run_bash' }, { tool: 'edit_file' }]), true);
  assert.equal(editedAfterLastRun([{ tool: 'edit_file' }, { tool: 'run_bash' }]), false);
  assert.equal(editedAfterLastRun([{ tool: 'read_file' }]), false);
  assert.equal(editedAfterLastRun(undefined), false);
});

test('not-run widening: not run, not checked and unverified list lines are found; a sandbox-limit line is not', () => {
  const { couldNotCheckLines } = freshModule();
  assert.equal(couldNotCheckLines('Acceptance:\n1. x -- y -- not run\n2. x -- not checked yet\n3. unverified: parser\n').length, 3);
  assert.equal(couldNotCheckLines('Acceptance:\n1. not run: needs network\n').length, 0);
  assert.equal(couldNotCheckLines('Some text: not run here, no list marker\n').length, 0);
assert.equal(couldNotCheckLines('Acceptance:\n1. the server list shows held rows -- node --test x.test.js -- could not check -- no time\n').length, 1);
assert.equal(couldNotCheckLines('Acceptance:\n1. run the check -- node --test x.test.js -- could not check -- no network\n').length, 0);
assert.equal(couldNotCheckLines('Acceptance:\n1. live dashboard row shows -- not run -- no time\n2. server list -- unverified\n').length, 2);
});

test('fails-before route: the follow-up note and the implement prompt name git show HEAD and never a git write', () => {
  const { checkFollowUpNote, buildWriteAgenticPrompt } = freshModule();
  const note = checkFollowUpNote({ acceptanceCriteria: ['a'] }, { response: 'RESOLUTION: implemented\n\nAcceptance:\n1. the list -- node --test x.test.js -- not run\n', toolCallLog: [] });
  assert.match(note, /git show HEAD:/);
  assert.match(note, /new, empty temp folder/);
  assert.doesNotMatch(note, /revert|checkout|stash|\bcommit\b|branch/i);
  const text = buildWriteAgenticPrompt({ id: 't', source: 'manual', acceptanceCriteria: ['a'], promptContext: { rawText: 'x' } });
  assert.match(text, /git show HEAD:/);
  assert.match(text, /new, empty temp folder/);
});

test('review input: the verdict carries exactly the final answer, with or without the follow-up record', async () => {
  const noFollow = await followUpRunWith(async () => ({ response: IMPLEMENTED_PASS, turnsUsed: 5, toolCallLog: [{ tool: 'edit_file' }, { tool: 'run_bash' }] }));
  const answers = [
    { response: IMPLEMENTED_COULD_NOT, turnsUsed: 6, toolCallLog: [{ tool: 'edit_file' }, { tool: 'run_bash' }] },
    { response: IMPLEMENTED_PASS, turnsUsed: 3, toolCallLog: [{ tool: 'run_bash' }] },
  ];
  const calls = [];
  const withFollow = await followUpRunWith(async (opts) => { calls.push(opts); return answers[Math.min(calls.length, answers.length) - 1]; });
  assert.equal(calls.length, 2);
  assert.equal(task_followUp_outcome(withFollow.task), 'replaced');
  assert.equal(String(withFollow.res.response), IMPLEMENTED_PASS);
  assert.equal(String(withFollow.res.response), String(noFollow.res.response));
  assert.doesNotMatch(String(withFollow.res.response), /could not check/);
});

function task_followUp_outcome(task) { return task.followUp && task.followUp.outcome; }

test('checkFollowUpNote: a finished draft with a FAIL acceptance line gets a note that quotes it', () => {
  const { checkFollowUpNote } = freshModule();
  const draftText = 'Acceptance:\n1. the stub -- ran x -- FAIL as literally worded\nRESOLUTION: implemented';
  const task = { id: 'test-1', source: 'manual', acceptanceCriteria: ['a'], promptContext: { rawText: draftText } };
  const result = { turnsUsed: 5, response: draftText };
  const note = checkFollowUpNote(task, result);
  assert.ok(note.length > 0, 'expected a non-empty note');
  assert.ok(note.includes('FAIL as literally worded'), 'note should quote the FAIL line');
  assert.ok(note.includes('not met'), 'note should say "not met"');
  assert.doesNotMatch(note, /change a FAIL to a PASS/);
});

test('checkFollowUpNote: every follow-up note says the uncommitted diff is this task\'s own first-pass work', () => {
  const { checkFollowUpNote } = freshModule();
  const acc = { acceptanceCriteria: ['a'] };
  const notMet = checkFollowUpNote(acc, { response: 'RESOLUTION: implemented\n\nAcceptance:\n1. the stub -- ran x -- FAIL as literally worded\n', toolCallLog: [] });
  const couldNot = checkFollowUpNote(acc, { response: 'RESOLUTION: implemented\n\nAcceptance:\n1. the list -- node --test x.test.js -- not run\n', toolCallLog: [] });
  const stale = checkFollowUpNote(acc, { response: 'RESOLUTION: implemented\n\nAcceptance:\n1. the list -- ran x -- PASS\n', toolCallLog: [{ tool: 'run_bash' }, { tool: 'edit_file' }] });
  for (const note of [notMet, couldNot, stale]) {
    assert.ok(note.length > 0, 'expected a follow-up note');
    assert.ok(note.includes('whole `git diff HEAD` plus new files'), 'note should cover the whole diff');
    assert.ok(note.includes("this task's own work from the first pass"), 'note should say the uncommitted changes are the first pass\'s own work');
  }
});

test('checkFollowUpNote: a finished draft whose only FAIL is expected gets no note', () => {
  const { checkFollowUpNote } = freshModule();
  const draftText = 'Acceptance:\n1. the stub -- FAIL before: `# pass 0` / `# fail 5`. After ... -- PASS.\nRESOLUTION: implemented';
  const task = { id: 'test-2', source: 'manual', acceptanceCriteria: ['a'], promptContext: { rawText: draftText } };
  const result = { turnsUsed: 5, response: draftText };
  const note = checkFollowUpNote(task, result);
  assert.equal(note, '', `expected an empty note for an expected FAIL, got: ${JSON.stringify(note)}`);
});

test('checkFollowUpNote: a draft with no Acceptance header gets no note (marker skipped)', () => {
  const { checkFollowUpNote } = freshModule();
  const draftText = 'RESOLUTION: implemented';
  const task = { id: 'test-3', source: 'manual', acceptanceCriteria: ['a'], promptContext: { rawText: draftText } };
  const result = { turnsUsed: 5, response: draftText };
  const note = checkFollowUpNote(task, result);
  assert.equal(note, '', 'expected an empty note when no Acceptance header exists');
});

test('the Acceptance instruction says checks run after the last edit and could-not-check is only for sandbox limits', () => {
  const { buildWriteAgenticPrompt } = freshModule();
  const text = buildWriteAgenticPrompt({ id: 't', source: 'manual', acceptanceCriteria: ['a'], promptContext: { rawText: 'x' } });
  assert.match(text, /run AFTER your last edit/);
  assert.match(text, /ONLY for what this sandbox cannot do/);
});

test('write tier: a runnable could-not-check gets one more pass, and the corrected answer is the one used', async () => {
  const { calls, res } = await followUpRun([
    { response: IMPLEMENTED_COULD_NOT, turnsUsed: 6, toolCallLog: [{ tool: 'edit_file' }, { tool: 'run_bash' }] },
    { response: IMPLEMENTED_PASS, turnsUsed: 3, toolCallLog: [{ tool: 'run_bash' }] },
  ]);
  assert.equal(calls.length, 2);
  assert.match(calls[1].prompt, /says could not check for 1 line/);
  assert.equal(res.succeeded, true);
  assert.match(String(res.response), /PASS 3 pass/);
  assert.doesNotMatch(String(res.response), /could not check/);
  assert.ok(calls[1].maxTurns > 0);
});

test('write tier: an edit after the last run gets one more pass; a run after the last edit does not', async () => {
  const stale = await followUpRun([
    { response: IMPLEMENTED_PASS, turnsUsed: 5, toolCallLog: [{ tool: 'run_bash' }, { tool: 'edit_file' }] },
    { response: IMPLEMENTED_PASS, turnsUsed: 2, toolCallLog: [{ tool: 'run_bash' }] },
  ]);
  assert.equal(stale.calls.length, 2);
  assert.match(stale.calls[1].prompt, /last edit came after your last command/);
  const fresh = await followUpRun([{ response: IMPLEMENTED_PASS, turnsUsed: 5, toolCallLog: [{ tool: 'edit_file' }, { tool: 'run_bash' }] }]);
  assert.equal(fresh.calls.length, 1);
});

test('write tier: no more pass for a sandbox-limit could-not-check, a task without acceptance criteria, or when no turns are left', async () => {
  const limit = await followUpRun([{ response: 'RESOLUTION: implemented\n\nDone.\n\nAcceptance:\n1. it posts -- curl the live dashboard -- could not check -- no network here\n', turnsUsed: 6, toolCallLog: [] }]);
  assert.equal(limit.calls.length, 1);
  const none = await followUpRun([{ response: IMPLEMENTED_COULD_NOT, turnsUsed: 6, toolCallLog: [] }], {});
  assert.equal(none.calls.length, 1);
  const notDone = await followUpRun([{ response: 'RESOLUTION: needs-human-decision\n\nWhich file?\n\nAcceptance:\n1. x -- run it -- could not check -- no time\n', turnsUsed: 6, toolCallLog: [] }]);
  assert.equal(notDone.calls.length, 1, 'only a draft that says implemented is followed up');
  const { LOCAL_AGENTIC_WRITE_MAX_TURNS } = freshModule();
  const spent = await followUpRun([{ response: IMPLEMENTED_COULD_NOT, turnsUsed: LOCAL_AGENTIC_WRITE_MAX_TURNS, toolCallLog: [] }]);
  assert.equal(spent.calls.length, 1);
});

test('write tier: a follow-up pass that gives no RESOLUTION keeps the first result, and the follow-up runs once only', async () => {
  const { calls, res } = await followUpRun([
    { response: IMPLEMENTED_COULD_NOT, turnsUsed: 6, toolCallLog: [] },
    { response: 'I am not sure what to do.', turnsUsed: 2, toolCallLog: [] },
  ]);
  assert.equal(calls.length, 2);
  assert.match(String(res.response), /could not check/);
});

let followModel = null;
async function withLocalModel(model, fn) {
  followModel = model;
  try { return await fn(); } finally { followModel = null; }
}

test('an uncapped claude-* lane with a not-run Acceptance line gets exactly one extra pass, with no turn cap and the repeat stop', async () => {
  const { CARRY_REPEAT_STOP } = freshModule();
  const notRun = 'RESOLUTION: implemented\n\nDone.\n\nAcceptance:\n1. the list shows held rows -- node --test x.test.js -- not run\n';
  const { calls, res } = await withLocalModel('claude-haiku-5-5', () => followUpRun([
    { response: notRun, turnsUsed: 6, toolCallLog: [{ tool: 'edit_file' }] },
    { response: IMPLEMENTED_PASS, turnsUsed: 3, toolCallLog: [{ tool: 'run_bash' }] },
  ]));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].maxTurns, Infinity);
  assert.equal(calls[1].repeatStop, CARRY_REPEAT_STOP);
  assert.match(calls[1].prompt, /says could not check for 1 line/);
  assert.match(String(res.response), /PASS 3 pass/);
});

test('a line naming a real sandbox limit gets no extra pass on an uncapped lane', async () => {
  const limit = await withLocalModel('claude-haiku-5-5', () => followUpRun([{ response: 'RESOLUTION: implemented\n\nDone.\n\nAcceptance:\n1. it posts -- curl the live dashboard -- not run -- no network here\n', turnsUsed: 6, toolCallLog: [] }]));
  assert.equal(limit.calls.length, 1);
});

test('a local lane with no turns left gets no extra pass', async () => {
  const { LOCAL_AGENTIC_WRITE_MAX_TURNS } = freshModule();
  const notRun = 'RESOLUTION: implemented\n\nDone.\n\nAcceptance:\n1. the list shows held rows -- node --test x.test.js -- not run\n';
  const spent = await withLocalModel('ornith:35b', () => followUpRun([{ response: notRun, turnsUsed: LOCAL_AGENTIC_WRITE_MAX_TURNS, toolCallLog: [] }]));
  assert.equal(spent.calls.length, 1);
});

// --- ask-back (step 2 of 3): the production path with a stand-in model. runPlan is the model boundary; runAgenticDraftInWorktree is NOT stubbed. ---
const ASK_NEEDS_FILE = 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: design-question\nShould the parser go in `src/parse.js` or in `src/lib/parse.js`?\n';
const ASK_NEEDS_SECOND = 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: design-question\nWhich naming scheme should the new config keys use?\n';
const ASK_IMPLEMENTED = 'RESOLUTION: implemented\n\nDone.\n\nAcceptance:\n1. parser exists -- node --test x.test.js -- PASS 1 pass\n';
const askAns = (response) => ({ response, turnsUsed: 4, toolCallLog: [{ tool: 'edit_file' }, { tool: 'run_bash' }] });

// A real git repo with origin/main, so the production worktree path (git fetch origin main, git worktree add) can run without any stub.
async function askBackRepo(fn) {
  const { execFileSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'askback-repo-'));
  const g = (args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  g(['init', '-q', '-b', 'main']);
  g(['config', 'user.email', 'askback@example.invalid']);
  g(['config', 'user.name', 'askback']);
  fs.writeFileSync(path.join(dir, 'README.md'), 'x\n');
  g(['add', '.']);
  g(['commit', '-q', '-m', 'init']);
  g(['remote', 'add', 'origin', dir]);
  g(['fetch', '-q', 'origin', 'main']);
  fs.mkdirSync(path.join(dir, 'queue'), { recursive: true });
  const keys = ['AGENT_MANAGER_REPO_ROOT', 'AGENT_MANAGER_PIPELINE_DIR', 'AGENT_MANAGER_CORE_REPO_ROOT', 'AGENT_MANAGER_APPLY_REPO_ROOT'];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) process.env[k] = dir;
  try { return await fn(); } finally {
    for (const k of keys) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
  }
}

async function askBackRun(answers) {
  return askBackRepo(async () => {
    const { draftAdhocViaLocalAgenticWrite } = freshModule();
    const task = { id: 'askback-1', source: 'manual', acceptanceCriteria: ['parser exists'], promptContext: { rawText: 'add the parser' } };
    const calls = [];
    const runPlan = async (opts) => { calls.push(opts); return answers[Math.min(calls.length, answers.length) - 1]; };
    const res = await draftAdhocViaLocalAgenticWrite(task, { runPlan });
    return { calls, res, task };
  });
}

test('ask-back: a how-to question naming another file is asked back once, and the second answer implemented is used', async () => {
  const { calls, res } = await askBackRun([askAns(ASK_NEEDS_FILE), askAns(ASK_IMPLEMENTED)]);
  assert.equal(calls.length, 2, 'the stand-in model is called exactly twice');
  assert.match(calls[1].prompt, /Choose one option and proceed/);
  assert.ok(!JSON.stringify(res).includes('Should the parser go in'), 'the first question is not the parked outcome');
});

test('ask-back: a second needs-human-decision parks the task with the second question; the model is called exactly twice', async () => {
  const { calls, res } = await askBackRun([askAns(ASK_NEEDS_FILE), askAns(ASK_NEEDS_SECOND)]);
  assert.equal(calls.length, 2, 'the stand-in model is called exactly twice');
  assert.ok(JSON.stringify(res).includes('Which naming scheme should the new config keys use'), 'parked with the second question');
});

test('ask-back: a question about deleting data makes one model call and parks with the first question', async () => {
  const q = 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: design-question\nShould I delete the old data in `src/data.js` before the change?\n';
  const { calls, res } = await askBackRun([askAns(q), askAns(ASK_IMPLEMENTED)]);
  assert.equal(calls.length, 1, 'exactly one model call');
  assert.ok(JSON.stringify(res).includes('delete the old data'), 'parked with the first question');
});

test('ask-back: a needs-human-decision tagged missing-prerequisite makes one model call and parks with the first question', async () => {
  const mp = 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: missing-prerequisite\nNeeds `src/parse.js` from an earlier piece, which is not on this branch yet.\n';
  const { calls, res } = await askBackRun([askAns(mp), askAns(ASK_IMPLEMENTED)]);
  assert.equal(calls.length, 1, 'exactly one model call');
  assert.ok(JSON.stringify(res).includes('from an earlier piece'), 'parked with the first question');
});

// --- mutant-check gap: pin the exact return value and the edit/run classification ---
test('could-not-check: the returned line is trimmed and keeps its list marker', () => {
  const { couldNotCheckLines } = freshModule();
  const out = couldNotCheckLines('Acceptance:\n  1. the check -- node --test x.test.js -- could not check -- no time\n');
  assert.equal(out.length, 1);
  assert.equal(out[0], '1. the check -- node --test x.test.js -- could not check -- no time');
});

test('could-not-check: empty or missing text yields no lines', () => {
  const { couldNotCheckLines } = freshModule();
  assert.deepEqual(couldNotCheckLines(''), []);
  assert.deepEqual(couldNotCheckLines(undefined), []);
});

test('editedAfterLastRun: write_file counts as an edit, and a write after the last run is seen', () => {
  const { editedAfterLastRun } = freshModule();
  assert.equal(editedAfterLastRun([{ tool: 'write_file' }]), true);
  assert.equal(editedAfterLastRun([{ tool: 'run_bash' }, { tool: 'write_file' }]), true);
  assert.equal(editedAfterLastRun([{ tool: 'write_file' }, { tool: 'run_bash' }]), false);
});

test('editedAfterLastRun: a read-only tool is neither an edit nor a run', () => {
  const { editedAfterLastRun } = freshModule();
  assert.equal(editedAfterLastRun([{ tool: 'edit_file' }, { tool: 'read_file' }]), true);
  assert.equal(editedAfterLastRun([{ tool: 'edit_file' }, { tool: 'run_bash' }]), false);
  assert.equal(editedAfterLastRun([]), false);
  assert.equal(editedAfterLastRun(undefined), false);
});

test('editedAfterLastRun: null entries in the log are skipped', () => {
  const { editedAfterLastRun } = freshModule();
  assert.equal(editedAfterLastRun([null, { tool: 'edit_file' }]), true);
  assert.equal(editedAfterLastRun([{ tool: 'edit_file' }, null, { tool: 'run_bash' }]), false);
});

test('run listed tests: the write prompt orders a run of the tests an edit result lists', () => {
  const { buildWriteAgenticPrompt } = require('./local-agentic-write-draft.js');
  const prompt = buildWriteAgenticPrompt({ id: 't', title: 't', source: 'adhoc', promptContext: { rawText: 'x' } }, {});
  assert.match(prompt, /run each listed test; if one fails, fix it, or say why it already fails without your change/);
});

// --- carry-over block for the follow and resume passes: the earlier pass's edits are already on disk, so the next pass must not make them again ---
function makeCarryRepo() {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { execFileSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carry-block-'));
  const git = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-q']);
  git(['config', 'user.email', 'test@example.invalid']);
  git(['config', 'user.name', 'test']);
  fs.writeFileSync(path.join(dir, 'a.js'), 'const limit = 1;\n');
  git(['add', 'a.js']);
  git(['commit', '-q', '-m', 'base']);
  return { dir, fs, path, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('carryOverBlock: a clean worktree gets no block', () => {
  const { carryOverBlock } = freshModule();
  const repo = makeCarryRepo();
  try {
    assert.equal(carryOverBlock(repo.dir), '');
  } finally { repo.cleanup(); }
});

test('carryOverBlock: an edited tracked file gives the sentence, then the file, then the changed line', () => {
  const { carryOverBlock, CARRY_SENTENCE } = freshModule();
  const repo = makeCarryRepo();
  try {
    repo.fs.writeFileSync(repo.path.join(repo.dir, 'a.js'), 'const limit = 42;\n');
    const block = carryOverBlock(repo.dir);
    const s = block.indexOf(CARRY_SENTENCE);
    const f = block.indexOf('- a.js');
    const c = block.indexOf('+const limit = 42;');
    assert.ok(s > -1 && f > s && c > f, block);
  } finally { repo.cleanup(); }
});

test('carryOverBlock: a new untracked file is listed and its lines are in the diff', () => {
  const { carryOverBlock } = freshModule();
  const repo = makeCarryRepo();
  try {
    repo.fs.writeFileSync(repo.path.join(repo.dir, 'b.js'), 'export const made = 7;\n');
    const block = carryOverBlock(repo.dir);
    assert.match(block, /- b\.js/);
    assert.match(block, /\+export const made = 7;/);
  } finally { repo.cleanup(); }
});

test('carryOverBlock: a diff over the cap is cut and the block says it was shortened', () => {
  const { carryOverBlock, CARRY_DIFF_CAP } = freshModule();
  const repo = makeCarryRepo();
  try {
    const big = Array.from({ length: 2000 }, (_, i) => `const v${i} = ${i};`).join('\n') + '\n';
    repo.fs.writeFileSync(repo.path.join(repo.dir, 'big.js'), big);
    const block = carryOverBlock(repo.dir);
    assert.match(block, /the diff was shortened/);
    const body = block.split('```diff\n')[1].split('\n```')[0];
    assert.ok(body.length <= CARRY_DIFF_CAP, 'diff part is ' + body.length + ' characters');
  } finally { repo.cleanup(); }
});

test('carryOverBlock: a failed git read still gives the sentence and says the diff could not be read', () => {
  const { carryOverBlock, CARRY_SENTENCE } = freshModule();
  const os = require('os');
  const path = require('path');
  const block = carryOverBlock(path.join(os.tmpdir(), 'carry-block-missing-' + Date.now()));
  assert.ok(block.includes(CARRY_SENTENCE), block);
  assert.match(block, /the diff could not be read/);
});

test('resume pass: buildResumePrompt with the block carries the sentence and the changed line before the nudge', () => {
  const { buildResumePrompt, carryOverBlock, CARRY_SENTENCE } = freshModule();
  const repo = makeCarryRepo();
  try {
    repo.fs.writeFileSync(repo.path.join(repo.dir, 'a.js'), 'const limit = 42;\n');
    const p = buildResumePrompt('TASK TEXT', 4, carryOverBlock(repo.dir));
    const s = p.indexOf(CARRY_SENTENCE);
    const c = p.indexOf('+const limit = 42;');
    const n = p.indexOf('You have 4 turns left');
    assert.ok(s > -1 && c > s && n > c, p);
  } finally { repo.cleanup(); }
});

test('resume pass: with no block the prompt is the old form', () => {
  const { buildResumePrompt } = freshModule();
  assert.equal(buildResumePrompt('TASK TEXT', 4), 'TASK TEXT\n\nYou have 4 turns left; continue with your next steps and finish the task');
});

// Runs the drafter on a REAL temp worktree (the stub passes its path to runInWorktree), with a scripted runPlan.
async function followWithRealWorktree(repo, runPlanFake) {
  delete require.cache[require.resolve('./agentic-draft-common.js')];
  const adc = require('./agentic-draft-common.js');
  const realRun = adc.runAgenticDraftInWorktree;
  adc.runAgenticDraftInWorktree = async (task, { runInWorktree }) => {
    const r = await runInWorktree(repo.dir, {});
    return { succeeded: true, blocked: false, response: r.response, turnsUsed: r.turnsUsed };
  };
  try {
    return await heldRepo(async () => {
      const { draftAdhocViaLocalAgenticWrite } = freshModule();
      if (followModel) process.env.LOCAL_MODEL = followModel;
      const task = { id: 'follow-carry', source: 'manual', promptContext: { rawText: 'do it' }, acceptanceCriteria: ['the list shows held rows'] };
      return draftAdhocViaLocalAgenticWrite(task, { runPlan: runPlanFake });
    });
  } finally { adc.runAgenticDraftInWorktree = realRun; }
}

test('follow pass: the second prompt says the earlier edits are on disk, then the changed line, then the follow note', async () => {
  const { CARRY_SENTENCE } = freshModule();
  const repo = makeCarryRepo();
  const prompts = [];
  let n = 0;
  try {
    await followWithRealWorktree(repo, async (opts) => {
      prompts.push(opts.prompt);
      n += 1;
      if (n === 1) {
        repo.fs.writeFileSync(repo.path.join(repo.dir, 'a.js'), 'const limit = 42;\n');
        return { response: IMPLEMENTED_COULD_NOT, turnsUsed: 6, toolCallLog: [{ tool: 'edit_file' }, { tool: 'run_bash' }] };
      }
      return { response: IMPLEMENTED_PASS, turnsUsed: 3, toolCallLog: [{ tool: 'run_bash' }] };
    });
  } finally { repo.cleanup(); }
  assert.equal(prompts.length, 2);
  const second = prompts[1];
  const s = second.indexOf(CARRY_SENTENCE);
  const c = second.indexOf('+const limit = 42;');
  const f = second.indexOf('says could not check for 1 line');
  assert.ok(s > -1 && c > s && f > c, second);
});

test('follow pass: a first pass that changed nothing gets no carry-over block', async () => {
  const { CARRY_SENTENCE } = freshModule();
  const repo = makeCarryRepo();
  const prompts = [];
  let n = 0;
  try {
    await followWithRealWorktree(repo, async (opts) => {
      prompts.push(opts.prompt);
      n += 1;
      if (n === 1) return { response: IMPLEMENTED_COULD_NOT, turnsUsed: 6, toolCallLog: [{ tool: 'run_bash' }] };
      return { response: IMPLEMENTED_PASS, turnsUsed: 3, toolCallLog: [{ tool: 'run_bash' }] };
    });
  } finally { repo.cleanup(); }
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].includes(CARRY_SENTENCE), false);
});

// --- kill-switch + ordering coverage (step 1 of 2) ---
// Own awaited helper: withRepo's finally runs before an async body's awaits finish, so these tests restore env and remove the temp repo only after they complete.
async function withKillSwitchRepo(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'law-ks-test-'));
  fs.mkdirSync(path.join(dir, 'queue'), { recursive: true });
  const keys = ['AGENT_MANAGER_REPO_ROOT', 'AGENT_MANAGER_PIPELINE_DIR', 'LOCAL_MODEL', 'AGENT_MANAGER_LOCAL_AGENTIC_WRITE'];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { AGENT_MANAGER_REPO_ROOT: dir, AGENT_MANAGER_PIPELINE_DIR: dir, LOCAL_MODEL: 'qwen-test' });
  delete process.env.AGENT_MANAGER_LOCAL_AGENTIC_WRITE;
  try { return await fn(dir); } finally {
    for (const k of keys) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Worktree dirs are created under os.tmpdir() as `${label}-adhoc-worktree-${taskId}`, so look for that name there and under the temp repo.
function worktreeEntriesFor(repoDir, taskId) {
  const inRepo = fs.readdirSync(repoDir).filter((n) => n.includes('worktree'));
  const inTmp = fs.readdirSync(os.tmpdir()).filter((n) => n.includes(`adhoc-worktree-${taskId}`));
  return [...inRepo, ...inTmp];
}

test('kill switch (env): AGENT_MANAGER_LOCAL_AGENTIC_WRITE=false blocks before any model call or worktree', async () => {
  await withKillSwitchRepo(async (dir) => {
    process.env.AGENT_MANAGER_LOCAL_AGENTIC_WRITE = 'false';
    const { draftAdhocViaLocalAgenticWrite } = freshModule();
    const id = `ks-env-${process.pid}`;
    let calls = 0;
    const res = await draftAdhocViaLocalAgenticWrite({ id, source: 'manual', promptContext: { rawText: 'x' } }, {
      runInWorktree: async () => { calls += 1; return { response: 'RESOLUTION: implemented' }; },
    });
    assert.equal(res.succeeded, true);
    assert.equal(res.blocked, true);
    assert.match(res.blockedReason, /disabled \(AGENT_MANAGER_LOCAL_AGENTIC_WRITE=false\)/);
    assert.equal(calls, 0, 'runInWorktree must not be called');
    assert.deepEqual(worktreeEntriesFor(dir, id), []);
  });
});

test('kill switch (file): queue/.chat-write-tools-disabled blocks before any model call and reports tools disabled', async () => {
  await withKillSwitchRepo(async (dir) => {
    fs.writeFileSync(path.join(dir, 'queue', '.chat-write-tools-disabled'), '');
    const { draftAdhocViaLocalAgenticWrite } = freshModule();
    const id = `ks-file-${process.pid}`;
    let calls = 0;
    const res = await draftAdhocViaLocalAgenticWrite({ id, source: 'manual', promptContext: { rawText: 'x' } }, {
      runInWorktree: async () => { calls += 1; return { response: 'RESOLUTION: implemented' }; },
    });
    assert.equal(res.succeeded, true);
    assert.equal(res.blocked, true);
    assert.match(res.blockedReason, /queue\/\.chat-write-tools-disabled kill switch/);
    assert.equal(res.toolSessionTelemetry.toolsEnabled, false);
    assert.equal(calls, 0, 'runInWorktree must not be called');
    assert.deepEqual(worktreeEntriesFor(dir, id), []);
  });
});

test('kill-switch ordering: the file switch wins over an enabled env and blocks before the worktree is created', async () => {
  await withKillSwitchRepo(async (dir) => {
    process.env.AGENT_MANAGER_LOCAL_AGENTIC_WRITE = 'true';
    fs.writeFileSync(path.join(dir, 'queue', '.chat-write-tools-disabled'), '');
    const { draftAdhocViaLocalAgenticWrite } = freshModule();
    const id = `ks-order-${process.pid}`;
    let calls = 0;
    const res = await draftAdhocViaLocalAgenticWrite({ id, source: 'manual', promptContext: { rawText: 'do the change in src/x.js' } }, {
      runInWorktree: async () => { calls += 1; return { response: 'RESOLUTION: implemented' }; },
    });
    assert.equal(res.blocked, true);
    assert.match(res.blockedReason, /chat-write-tools-disabled/);
    assert.equal(calls, 0, 'runInWorktree must not be called after a blocked run');
    assert.deepEqual(worktreeEntriesFor(dir, id), [], 'no worktree directory may exist after a blocked run');
  });
});
