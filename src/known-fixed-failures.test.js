'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// known-fixed-failures.js entries that re-run the real, now-fixed check (one test per entry added after this file).
// Run: node --test src/known-fixed-failures.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { KNOWN_FIXED, _setEndpointProbe, entryAppliesToScope } = require('./known-fixed-failures.js');

test('stale-snippet-partial-anchor: a declared file path that escapes the repo root is never read, so the grounding check fails closed', () => {
  const e = KNOWN_FIXED.find((x) => x.id === 'stale-snippet-partial-anchor');
  assert.ok(e, 'entry registered');
  const fs = require('node:fs');
  const os = require('node:os');
  const pathMod = require('node:path');
  const cfg = require('./config.js');
  const realGet = cfg.getConfig;
  const base = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'kff-contain-'));
  const root = pathMod.join(base, 'repo');
  fs.mkdirSync(root);
  const body = 'Problem:\nThe `realTarget` function has a bug.';
  const content = 'function realTarget() {\n  return 1;\n}\n';
  fs.writeFileSync(pathMod.join(base, 'outside.js'), content);
  fs.writeFileSync(pathMod.join(root, 'inside.js'), content);
  try {
    cfg.getConfig = () => ({ repoRoot: root });
    const task = (p) => ({ blockedReason: 'could not find a reliable anchor for the declared file', promptContext: { body, fetchedFiles: [{ path: p, anchorConfidence: 'none' }] } });
    assert.equal(e.applies(task('inside.js')), true, 'control: an in-repo file with the same content re-admits');
    assert.equal(e.applies(task('../outside.js')), false, 'an escaping path is not read');
  } finally {
    cfg.getConfig = realGet;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('failureText: an entry reads the recorded failure from needsClarification.openQuestions and .reason as well as blockedReason', () => {
  const e = KNOWN_FIXED.find((x) => x.id === 'revision-commentary-replaced-draft');
  assert.ok(e, 'entry registered');
  const phrase = 'consists entirely of meta-commentary';
  assert.equal(e.applies({ blockedReason: phrase }), true, 'blockedReason');
  assert.equal(e.applies({ needsClarification: { reason: phrase } }), true, 'reason only');
  assert.equal(e.applies({ needsClarification: { openQuestions: phrase } }), true, 'openQuestions only');
  assert.equal(e.applies({ needsClarification: { reason: 'design-decision', openQuestions: 'Which DB?' } }), false, 'no source carries the phrase');
  assert.equal(e.applies({}), false);
});

const entry = KNOWN_FIXED.find((e) => e.id === 'ungrounded-field-new-env-var');
const BLOCK = (name) => `Deterministic gate: draft cites a value that appears nowhere in its real grounding source -- ungrounded-field: ${name}. This fact-check flag is high-precision`;
const DIFF = (lines) => ['Summary', '', '=== DIFF ===', 'diff --git a/src/a.js b/src/a.js', '@@ -1 +1,2 @@', ...lines].join('\n');

// --- node-draft-ungrounded-field-before-work-log (2026-12-26) -------------------------------------------------------------
test('node-draft-ungrounded-field-before-work-log: matches only a node build with only ungrounded-field lines and no stored work log', () => {
  const e = KNOWN_FIXED.find((x) => x.id === 'node-draft-ungrounded-field-before-work-log');
  assert.ok(e, 'entry registered');
  assert.equal(KNOWN_FIXED.filter((x) => x.id === 'node-draft-ungrounded-field-before-work-log').length, 1, 'exactly one entry with this id');
  assert.deepEqual(e.dirs, ['blocked', 'needs-clarification']);
  const fs = require('node:fs');
  const os = require('node:os');
  const pathMod = require('node:path');
  const cfg = require('./config.js');
  const realGet = cfg.getConfig;
  const base = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'kff-nodelog-'));
  fs.mkdirSync(pathMod.join(base, 'queue', 'worklogs'), { recursive: true });
  const nodeBuild = {
    id: 'HUB0001',
    fromNode: 'node-a',
    history: [{ stage: 'draft-done', at: '2026-12-26T10:00:00Z' }, { stage: 'node-draft-received', at: '2026-12-26T10:01:00Z', detail: 'drafted on node-a' }],
    blockedReason: BLOCK('FOO_BAR'),
  };
  try {
    cfg.getConfig = () => ({ pipelineDir: base, repoRoot: base });
    assert.equal(e.applies(nodeBuild), true, 'node build with only an ungrounded-field line and no work log');
    assert.equal(e.applies({ ...nodeBuild, blockedReason: `${BLOCK('FOO_BAR')}\n${BLOCK('BAZ_QUX')}` }), true, 'two ungrounded-field lines');
    assert.equal(e.applies({ ...nodeBuild, fromNode: undefined }), false, 'a local task with the same failure');
    assert.equal(e.applies({ ...nodeBuild, blockedReason: `${BLOCK('FOO_BAR')}\nthe block was a wrong block` }), false, 'node build with an extra failure reason');
    assert.equal(e.applies({ ...nodeBuild, blockedReason: 'something else entirely' }), false, 'node build with no ungrounded-field line');
    assert.equal(e.applies({ ...nodeBuild, history: [{ stage: 'node-draft-received', at: '2026-12-26T10:01:00Z', detail: 'drafted on node-a; work log not stored: write failed' }] }), false, 'work log attempt failed (post-fix)');
    fs.writeFileSync(pathMod.join(base, 'queue', 'worklogs', 'HUB0001.json'), '{}');
    assert.equal(e.applies(nodeBuild), false, 'a stored work log means a post-fix build');
  } finally {
    cfg.getConfig = realGet;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('ungrounded-field-new-env-var: re-admits only when every flagged name is an env read in the task own diff', () => {
  assert.ok(entry, 'entry registered');
  assert.deepEqual(entry.dirs, ['blocked', 'needs-clarification']);
  const task1890 = { blockedReason: BLOCK('AGENT_MANAGER_EDIT_FILE_TIERS'), implementResponse: DIFF(["+  const v = String(process.env.AGENT_MANAGER_EDIT_FILE_TIERS || '');"]) };
  assert.equal(entry.applies(task1890), true);
  const viaRawDiff = { blockedReason: BLOCK('AGENT_MANAGER_EDIT_FILE_TIERS'), rawDiff: "diff --git a/x b/x\n@@ -1 +1 @@\n+x = os.getenv('AGENT_MANAGER_EDIT_FILE_TIERS')" };
  assert.equal(entry.applies(viaRawDiff), true);
  const oneInvented = { blockedReason: `${BLOCK('AGENT_MANAGER_EDIT_FILE_TIERS')}\n${BLOCK('MADE_UP_FIELD')}`, implementResponse: task1890.implementResponse };
  assert.equal(entry.applies(oneInvented), false);
  assert.equal(entry.applies({ blockedReason: BLOCK('MADE_UP_FIELD'), implementResponse: DIFF(['+const x = 1;']) }), false);
  assert.equal(entry.applies({ blockedReason: 'something else entirely', implementResponse: task1890.implementResponse }), false);
  assert.equal(entry.applies({}), false);
});

test('ungrounded-field-new-env-var: also re-admits a task blocked on a name read through an injected env parameter (env.NAME)', () => {
  const e = KNOWN_FIXED.find((x) => x.id === 'ungrounded-field-new-env-var');
  const impl = ['Summary', '', '=== DIFF ===', 'diff --git a/src/lib/x.js b/src/lib/x.js', '@@ -1 +1,2 @@', "+function on(env = process.env) { return env.AGENT_MANAGER_TRANSIENT_RETRY !== 'off'; }"].join('\n');
  assert.equal(e.applies({ blockedReason: BLOCK('AGENT_MANAGER_TRANSIENT_RETRY'), implementResponse: impl }), true);
  assert.equal(e.applies({ blockedReason: BLOCK('SOME_OTHER_NAME'), implementResponse: impl }), false);
});

// --- ungrounded-field-test-fixture (2026-10-19) ---------------------------------------------------------------

test('ungrounded-field-test-fixture: re-admits only when every flagged name is only in the task own added test files', () => {
  const fx = KNOWN_FIXED.find((e) => e.id === 'ungrounded-field-test-fixture');
  assert.ok(fx, 'entry registered');
  assert.deepEqual(fx.dirs, ['blocked', 'needs-clarification']);
  const diff = (...lines) => ['Summary', '', '=== DIFF ===', 'diff --git a/src/audit.test.js b/src/audit.test.js', '@@ -1 +1,3 @@', ...lines].join('\n');
  const task1891 = { blockedReason: BLOCK('SENTINEL_THOUGHT'), implementResponse: diff("+  thinking: 'SENTINEL_THOUGHT '.repeat(500),") };
  assert.equal(fx.applies(task1891), true);
  assert.equal(fx.applies({ blockedReason: BLOCK('SENTINEL_THOUGHT'), rawDiff: task1891.implementResponse }), true);
  assert.equal(fx.applies({ blockedReason: `${BLOCK('SENTINEL_THOUGHT')}\n${BLOCK('MADE_UP_FIELD')}`, implementResponse: task1891.implementResponse }), false, 'one name that does not qualify');
  const alsoProd = `${task1891.implementResponse}\ndiff --git a/src/x.js b/src/x.js\n@@ -1 +1,2 @@\n+const t = 'SENTINEL_THOUGHT';`;
  assert.equal(fx.applies({ blockedReason: BLOCK('SENTINEL_THOUGHT'), implementResponse: alsoProd }), false, 'production code uses it too');
  assert.equal(fx.applies({ blockedReason: 'something else', implementResponse: task1891.implementResponse }), false);
  assert.equal(fx.applies({}), false);
});

// --- ungrounded-field-own-declarations-and-platform-constants (2026-11-02) --------------------------------------------------------------------
test('ungrounded-field-own-declarations-and-platform-constants: re-admits only when none of the flagged names is still flagged', () => {
  const e = KNOWN_FIXED.find((x) => x.id === 'ungrounded-field-own-declarations-and-platform-constants');
  assert.ok(e, 'entry registered');
  assert.deepEqual(e.dirs, ['blocked', 'needs-clarification']);
  const draft = DIFF(['+RULE_TABLE: dict[str, bool] = {', '+ExecStart=@BACKUP_TARGET@/run --family=AF_INET', '+DIR="$(dirname "${BASH_SOURCE[0]}")"']);
  const blocked = (...names) => ({ title: 'T', promptContext: { rawText: 'unrelated' }, implementResponse: draft, blockedReason: names.map(BLOCK).join('\n') });
  assert.equal(e.applies(blocked('RULE_TABLE', 'BACKUP_TARGET', 'AF_INET', 'BASH_SOURCE')), true);
  assert.equal(e.applies(blocked('RULE_TABLE', 'MADE_UP_KEY')), false, 'a flagged name that is not in the stored draft cannot be re-checked, so it stays parked');
  const invented = { ...blocked('RULE_TABLE', 'INVENTED_KEY'), implementResponse: `${draft}\n+if (INVENTED_KEY) {}` };
  assert.equal(e.applies(invented), false, 'one invented name keeps it parked');
  assert.equal(e.applies({ ...blocked('RULE_TABLE'), blockedReason: 'something else' }), false, 'no ungrounded-field name');
  assert.equal(e.applies({ blockedReason: BLOCK('RULE_TABLE') }), false, 'no draft');
  assert.equal(e.applies({}), false);
});

// --- agentic-empty-forced-summary-parked-as-design-question (2026-11-02) ----------------------------------------------------------------------
test('agentic-empty-forced-summary-parked-as-design-question: re-admits only a task whose sole question is the ran-out-of-turns placeholder', () => {
  const e = KNOWN_FIXED.find((x) => x.id === 'agentic-empty-forced-summary-parked-as-design-question');
  assert.ok(e, 'entry registered');
  assert.deepEqual(e.dirs, ['needs-clarification']);
  const placeholder = '(the agentic implement pass ran out of turns before reaching a conclusion; see its recorded tool activity for what it had investigated)';
  assert.equal(e.applies({ needsClarification: { reason: 'design-decision', openQuestions: placeholder } }), true);
  assert.equal(e.applies({ needsClarification: { reason: 'design-decision', openQuestions: 'Should the gate call Stripe live, or stub it?' } }), false, 'a real question stays with the human');
  assert.equal(e.applies({ needsClarification: { openQuestions: `Which DB?\n${placeholder}` } }), false, 'the placeholder must be the whole question');
  assert.equal(e.applies({}), false);
});

// --- docs-only-gate-created-document-deliverable (2026-11-02) ----------------------------------------------------------------------------
test('docs-only-gate-created-document-deliverable: re-admits a document-creating task, not one that also declares a code file', () => {
  const e = KNOWN_FIXED.find((x) => x.id === 'docs-only-gate-created-document-deliverable');
  assert.ok(e, 'entry registered');
  assert.deepEqual(e.dirs, ['blocked', 'needs-clarification']);
  const raw = 'Create docs/audit-x.md. It must contain a table with a row for src/product-spec-to-hub.js / fileHub(). Include a sentence stating the throttle in task-sources.js does not cover batch fan-out.';
  const block = 'Agentic implement pass produced a diff that is not a real implementation -- diff only touches documentation (docs/audit-x.md) -- the task asks for a code change';
  assert.equal(e.applies({ source: 'manual', promptContext: { rawText: raw }, blockedReason: block }), true);
  assert.equal(e.applies({ source: 'manual', promptContext: { rawText: `${raw}\nFiles: docs/audit-x.md, src/product-spec-to-hub.js` }, blockedReason: block }), false, 'a declared code file keeps it parked');
  assert.equal(e.applies({ promptContext: { rawText: raw }, blockedReason: 'something else' }), false);
  assert.equal(e.applies({}), false);
});

// --- lane-endpoint-outage-parked (2026-10-23) -----------------------------------------------------------------------------------------------

test('lane-endpoint-outage-parked: re-admits a task parked on an unreachable or silent lane endpoint only while that endpoint answers', () => {
  const e = KNOWN_FIXED.find((x) => x.id === 'lane-endpoint-outage-parked');
  assert.ok(e, 'entry registered');
  assert.deepEqual(e.dirs, ['blocked', 'needs-clarification'], 'the same outage also escalated tasks to needs-clarification');
  const URL = 'http://100.96.112.78:11434';
  const refused = { blockedReason: `draft call failed on an apparent infra outage that did not clear even after 3 requeue round(s) -- giving up rather than retrying forever (most recent: {"succeeded":false,"reason":"Ollama endpoint ${URL} is not reachable (ECONNREFUSED: connect ECONNREFUSED 100.96.112.78:11434)"})` };
  const silent = { blockedReason: `draft call failed 7 times in a row (most recent: {"succeeded":false,"reason":"Ollama endpoint ${URL} did not answer within 5000ms"}) -- giving up rather than retrying every tick forever and starving this lane` };
  const probed = [];
  try {
    _setEndpointProbe((u) => { probed.push(u); return true; });
    assert.equal(e.applies(refused), true, 'refused text, endpoint back');
    assert.equal(e.applies(silent), true, 'silent text, endpoint back');
    assert.deepEqual([...new Set(probed)], [URL], 'the endpoint named in the failure is the one probed');
    assert.equal(e.applies({ blockedReason: 'draft call failed 7 times in a row (most recent: {"reason":"model returned an empty response"})' }), false, 'a different failure is untouched');
    assert.equal(e.applies({}), false);
    _setEndpointProbe(() => false);
    assert.equal(e.applies(refused), false, 'the endpoint is still down: leave the task parked');
  } finally { _setEndpointProbe(null); }
});

test('lane-endpoint-outage-parked: probes each endpoint once per sweep, and the default probe answers false for a closed port', () => {
  const e = KNOWN_FIXED.find((x) => x.id === 'lane-endpoint-outage-parked');
  let calls = 0;
  try {
    _setEndpointProbe(() => { calls += 1; return true; });
    const task = { blockedReason: 'x (most recent: {"reason":"Ollama endpoint http://127.0.0.1:9 is not reachable (ECONNREFUSED)"})' };
    for (let i = 0; i < 5; i += 1) e.applies(task);
    assert.equal(calls, 1, 'cached for the sweep');
    // real default probe against a closed port (nothing listens on port 9)
    _setEndpointProbe(null);
    assert.equal(e.applies(task), false, 'closed port is not answering');
  } finally { _setEndpointProbe(null); }
});

// --- forbidden-path-exemption-and-created-targets (2026-10-26) -----------------------------------------------------------------------------
test('forbidden-path-exemption-and-created-targets: re-admits a parked task only when the current gate no longer forbids the path its block named', () => {
  const e = KNOWN_FIXED.find((x) => x.id === 'forbidden-path-exemption-and-created-targets');
  assert.ok(e, 'entry registered');
  assert.deepEqual(e.dirs, ['blocked', 'needs-clarification']);
  const block = (p) => `Agentic implement pass produced a diff that is not a real implementation -- diff touches ${p} (matches forbidden "${p}") -- the task explicitly says not to`;
  // HUB0040 2/3: the plan's "other than x" sentence named the one file that may change
  const t40 = {
    blockedReason: block('src/decompose-premise-check.js'),
    promptContext: { rawText: 'In src/decompose-premise-check.js, locate the PATH_RE capture loop. Replace the raw captured path value.' },
    planResponse: '- Does not touch any file other than `src/decompose-premise-check.js`.',
  };
  assert.equal(e.applies(t40), true);
  // HUB0125 1/2: the file the task says to create is named by its own "do not also modify" sentence
  const t125 = {
    blockedReason: block('docs/audit-batch-write-bypass-2026-10-02.md'),
    promptContext: { rawText: 'Create docs/audit-batch-write-bypass-2026-10-02.md. It must contain a markdown table.' },
    planResponse: 'The deliverable is exactly one file. Do not also modify `docs/audit-batch-write-bypass-2026-10-02.md` as a side effect.',
  };
  assert.equal(e.applies(t125), true);
  // a genuine restriction on the named file still forbids it, so the task stays parked
  const real = { blockedReason: block('src/a.js'), promptContext: { rawText: 'Edit src/b.js. Do not touch src/a.js.' }, planResponse: '' };
  assert.equal(e.applies(real), false);
  assert.equal(e.applies({ blockedReason: 'something else' }), false);
  assert.equal(e.applies({}), false);
});

test('docs-only gate entries re-admit a documentation task whose declared edit targets are all docs (taskWantsCodeChange agrees with the gate)', () => {
  const e = KNOWN_FIXED.find((x) => x.id === 'docs-only-gate-read-only-deliverable');
  const reason = 'diff only touches documentation (docs/local-delegation.md) -- the task asks for a code change';
  const task = { blockedReason: reason, promptContext: { rawText: 'Edit `docs/local-delegation.md` to add a subsection explaining `OLLAMA_KV_CACHE_TYPE`. Add a note about src/gpu-vram.js.' }, planResponse: 'Edit `docs/local-delegation.md`.' };
  assert.equal(e.applies(task), true);
  const wantsCode = { blockedReason: reason, promptContext: { rawText: 'Create docs/audit/paths.md listing the routes. Then update the timeout handling in src/local-tool-client.js.' } };
  assert.equal(e.applies(wantsCode), false);
});

// --- stacked-sibling-missing-from-tree (2026-10-26) --------------------------------------------------------------------------------------------
// Real git, nothing faked: a bare "origin" with main and a stacked branch that is ahead of main, and a clone as the repo root.
function stackedFixture({ withBranch, commits = 1 }) {
  const { execFileSync } = require('child_process');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kff-stacked-'));
  const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...a], { cwd, encoding: 'utf8' });
  git(tmp, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(tmp, 'clone', '-q', 'origin.git', 'work');
  const work = path.join(tmp, 'work');
  fs.writeFileSync(path.join(work, 'a.txt'), 'base\n');
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'base');
  git(work, 'push', '-q', 'origin', 'HEAD:main');
  if (withBranch) {
    git(work, 'checkout', '-q', '-b', 'agent/stack');
    if (commits > 0) {
      fs.writeFileSync(path.join(work, 'guard.txt'), 'sibling code\n');
      git(work, 'add', '.');
      git(work, 'commit', '-q', '-m', 'sibling 1/2');
    }
    git(work, 'push', '-q', 'origin', 'agent/stack');
  }
  git(tmp, 'clone', '-q', 'origin.git', 'root');
  return path.join(tmp, 'root');
}

test('stacked-sibling-missing-from-tree: re-admits only a stacked piece whose failure names the unmerged sibling AND whose shared branch exists with commits', () => {
  const e = KNOWN_FIXED.find((x) => x.id === 'stacked-sibling-missing-from-tree');
  assert.ok(e, 'entry registered');
  assert.deepEqual(e.dirs, ['blocked', 'needs-clarification']);
  const prev = process.env.AGENT_MANAGER_REPO_ROOT;
  try {
    const root = stackedFixture({ withBranch: true });
    process.env.AGENT_MANAGER_REPO_ROOT = root;
    const failure = 'The 1/2 sibling (HUB0123 · 1/2 · Add the guard) has not been merged into the working tree. Test 1 cannot pass without that code path.';
    const task = { blockedReason: failure, stacked: { branch: 'agent/stack', seq: 2, total: 2 } };
    assert.equal(e.applies(task), true);
    assert.equal(e.applies({ priorRejectionFeedback: ['the guard from sibling HUB0123 · 1/2 is not yet merged'], stacked: task.stacked }), true, 'feedback text counts too');
    assert.equal(e.applies({ blockedReason: failure }), false, 'not a stacked piece');
    assert.equal(e.applies({ blockedReason: 'something else entirely', stacked: task.stacked }), false, 'a different failure');
    assert.equal(e.applies({ blockedReason: failure, stacked: { branch: 'agent/does-not-exist', seq: 2, total: 2 } }), false, 'the shared branch is missing');
    const emptyRoot = stackedFixture({ withBranch: false });
    process.env.AGENT_MANAGER_REPO_ROOT = emptyRoot;
    assert.equal(e.applies(task), false, 'no such branch in this repo');
    process.env.AGENT_MANAGER_REPO_ROOT = stackedFixture({ withBranch: true, commits: 0 });
    assert.equal(e.applies(task), false, 'the shared branch exists but carries no commits beyond main, so there is no sibling code to find');
    assert.equal(e.applies({}), false);
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_REPO_ROOT; else process.env.AGENT_MANAGER_REPO_ROOT = prev;
  }
});

test('stacked-sibling-missing-from-tree: the failure pattern matches the wordings seen on the parked pieces and not an ordinary test failure', () => {
  const { SIBLING_NOT_IN_TREE_RE: re } = require('./known-fixed-failures.js');
  for (const t of [
    'The 1/2 sibling (HUB0123 · 1/2) has not been merged into the working tree.',
    'fails because the `decompose-loop-premise-invalid` guard from sibling HUB0123 · 1/2 is not yet merged',
    'the sibling piece is not yet present in the tree',
    'the sibling piece is not merged',
  ]) assert.equal(re.test(t), true, t);
  for (const t of ['expected 2 but got 1', 'the sibling merged cleanly and the tests pass', 'The draft claims `# pass 97` but the real output shows `# pass 96`']) assert.equal(re.test(t), false, t);
});

// --- entryAppliesToScope (2026-10-30, HUB0191 · 1/6) --------------------------------------------------------------
// Infrastructure: the appliesScope field lets a registry entry declare whether it
// drains parked tasks, done-but-not-yet-merged-branch tasks, or both. Default is
// 'parked' so existing entries keep their prior behavior.

test('entryAppliesToScope: absent appliesScope defaults to "parked"', () => {
  const noScope = { id: 'ghost-entry' };
  assert.equal(entryAppliesToScope(noScope, 'parked'), true);
  assert.equal(entryAppliesToScope(noScope, 'done-unmerged-branch'), false);
});

test('entryAppliesToScope: appliesScope "both" matches either scope', () => {
  const both = { id: 'dual-entry', appliesScope: 'both' };
  assert.equal(entryAppliesToScope(both, 'parked'), true);
  assert.equal(entryAppliesToScope(both, 'done-unmerged-branch'), true);
  assert.equal(entryAppliesToScope(both, 'bogus'), false);
});

test('entryAppliesToScope: appliesScope "done-unmerged-branch" matches only that scope', () => {
  const dunb = { id: 'dunb-entry', appliesScope: 'done-unmerged-branch' };
  assert.equal(entryAppliesToScope(dunb, 'parked'), false);
  assert.equal(entryAppliesToScope(dunb, 'done-unmerged-branch'), true);
});

test('entryAppliesToScope: undefined appliesScope is treated as "parked"', () => {
  const undef = { id: 'undef-entry', appliesScope: undefined };
  assert.equal(entryAppliesToScope(undef, 'parked'), true);
  assert.equal(entryAppliesToScope(undef, 'done-unmerged-branch'), false);
});

test('entryAppliesToScope: existing entries without appliesScope behave as "parked" only', () => {
  // Pick an entry known not to carry appliesScope (the first one is the canonical example).
  const existing = KNOWN_FIXED[0];
  assert.equal(entryAppliesToScope(existing, 'parked'), true);
  assert.equal(entryAppliesToScope(existing, 'done-unmerged-branch'), false);
});

test('entryAppliesToScope: guards against null/undefined entry and non-string scope', () => {
  assert.equal(entryAppliesToScope(null, 'parked'), false);
  assert.equal(entryAppliesToScope(undefined, 'parked'), false);
  assert.equal(entryAppliesToScope({}, null), false);
  assert.equal(entryAppliesToScope({}, 42), false);
});

test('missing-principles-reused-plan: re-admits only a park whose last plan was seeded from or reused a prior plan', () => {
  const e = KNOWN_FIXED.find((x) => x.id === 'missing-principles-reused-plan');
  const task = (detail, reason = 'missing Principles section') => ({
    needsClarification: { reason }, history: [{ stage: 'plan-done', detail: '1 attempt(s), 900 chars, seeded from a prior plan' }, { stage: 'plan-done', detail }],
  });
  assert.deepEqual(e.dirs, ['needs-clarification']);
  assert.equal(e.applies(task("3 attempt(s), reused a prior attempt's plan (6030 chars) after two thin rolls")), true);
  assert.equal(e.applies(task('2 attempt(s), 3578 chars, seeded from a prior plan')), true);
  assert.equal(e.applies(task('2 attempt(s), 134 chars, re-rolled once, still thin, no prior plan to fall back on')), false, 'the last plan decides');
  assert.equal(e.applies(task('1 attempt(s), 900 chars, seeded from a prior plan', 'design-decision')), false);
  assert.equal(e.applies({ needsClarification: { reason: 'missing Principles section' } }), false);
});


test('ungrounded-cited-name-correction-attempt: re-admits a task whose recorded failure is the cited-name block, nothing else', () => {
  const e = KNOWN_FIXED.find((x) => x.id === 'ungrounded-cited-name-correction-attempt');
  assert.ok(e, 'entry registered');
  assert.deepEqual(e.dirs, ['blocked', 'needs-clarification']);
  const dotted = 'Ungrounded draft: the draft cites `mock.timers`, but neither that path nor its final segment (`timers`) appears anywhere in the real fetched content of any file in this community';
  const klass = 'Ungrounded draft: the draft cites `FooBar`, but that name does not appear anywhere in the real fetched content of any file in this community';
  assert.equal(e.applies({ source: 'deep_dive', blockedReason: dotted }), true);
  assert.equal(e.applies({ source: 'deep_dive', blockedReason: klass }), true);
  assert.equal(e.applies({ source: 'manual', blockedReason: 'x', priorRejectionFeedback: [dotted] }), true, 'the stuck openhands tasks are source manual with the block in priorRejectionFeedback');
  assert.equal(e.mislabeledAsDesign, true);
  assert.equal(e.applies({ source: 'deep_dive', blockedReason: 'Ungrounded draft: fabricated file path(s): src/nope.js' }), false);
  assert.equal(e.applies({ source: 'deep_dive', blockedReason: 'Plan pass degenerate: truncated' }), false);
  assert.equal(e.applies({ source: 'deep_dive', blockedReason: dotted.replace('Ungrounded draft: ', '') }), false, 'only the harness block message, not the same words elsewhere');
  assert.equal(e.applies({}), false);
  assert.equal(e.applies(null), false);
});

// --- draft-infra-outage-requeue-exhausted (2026-12-24) ----------------------------------------------------------
const OUTAGE_REASON = 'draft call failed on an apparent infra outage that did not clear even after 3 attempts (1 requeue round)';
const outageEntry = KNOWN_FIXED.find((e) => e.id === 'draft-infra-outage-requeue-exhausted');

test('draft-infra-outage-requeue-exhausted: (a) applies to the outage-killed record shape only in blocked/ and needs-clarification/', () => {
  assert.ok(outageEntry, 'entry registered');
  assert.deepEqual(outageEntry.dirs, ['blocked', 'needs-clarification']);
  assert.equal(outageEntry.applies({ source: 'deep_dive', blockedReason: OUTAGE_REASON }), true);
  assert.equal(outageEntry.applies({ source: 'deep_dive', blockedReason: 'draft call failed 3 times in a row' }), false, 'a real drafting failure is not an outage');
  assert.equal(outageEntry.applies({ source: 'deep_dive', blockedReason: 'Ungrounded draft: fabricated file path(s): src/nope.js' }), false);
  assert.equal(outageEntry.applies({ source: 'deep_dive', priorRejectionFeedback: [OUTAGE_REASON] }), false, 'the blockedReason must carry it, not feedback text');
  assert.equal(outageEntry.applies({}), false);
});

test('draft-infra-outage-requeue-exhausted: (b) with every registry entry present, only the new entry matches an outage record', () => {
  const rec = { source: 'deep_dive', blockedReason: OUTAGE_REASON };
  const hits = KNOWN_FIXED.filter((e) => { try { return !!e.applies(rec); } catch { return false; } }).map((e) => e.id);
  assert.deepEqual(hits, ['draft-infra-outage-requeue-exhausted']);
});

test('draft-infra-outage-requeue-exhausted: (c) live sweep requeues the outage record once and a second sweep requeues nothing', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const pathMod = require('node:path');
  const { sweepKnownFixedFailures } = require('./fix-signature-sweep.js');
  const root = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'kff-outage-'));
  try {
    const queue = pathMod.join(root, 'queue');
    for (const d of ['blocked', 'pending', 'done']) fs.mkdirSync(pathMod.join(queue, d), { recursive: true });
    const id = 'outage-victim-1';
    const rec = { id, domain: 'pipeline', source: 'deep_dive', title: 'T', status: 'blocked', blockedReason: OUTAGE_REASON, history: [{ stage: 'blocked', at: '2020-01-01T00:00:00.000Z' }] };
    fs.writeFileSync(pathMod.join(queue, 'blocked', `${id}.json`), JSON.stringify(rec));
    const now = new Date();
    const first = await sweepKnownFixedFailures({ pipelineDir: root, entries: KNOWN_FIXED, now });
    const hits = first.requeued.filter((r) => r.id === id);
    assert.equal(hits.length, 1, 'requeued exactly once');
    assert.equal(hits[0].entry, 'draft-infra-outage-requeue-exhausted');
    assert.equal(first.requeued.length, 1, 'no other entry requeued anything');
    assert.equal(fs.existsSync(pathMod.join(queue, 'blocked', `${id}.json`)), false, 'left blocked/');
    const moved = JSON.parse(fs.readFileSync(pathMod.join(queue, 'pending', `${id}.json`), 'utf8'));
    assert.equal(moved.status, 'pending');
    assert.ok(moved.requeuedForFixes.includes('draft-infra-outage-requeue-exhausted'));
    const second = await sweepKnownFixedFailures({ pipelineDir: root, entries: KNOWN_FIXED, now });
    assert.equal(second.requeued.length, 0, 'second sweep is a no-op');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
