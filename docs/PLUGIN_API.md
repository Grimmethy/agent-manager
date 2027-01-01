# Plugin API surface

`AGENT_MANAGER_REGISTER_PATH` points at one or more (comma-separated) JS files that
`src/config.js`'s `ensureRegistered()` `require()`s once, for the side effect of calling
`registerTaskSource` / `updateTaskSource` on the shared registry. An out-of-tree plugin
(e.g. **agent-manager-hygiene**, which owns the `observability_*` / `performance_*` /
`function_length_*` / `arch_*` / `unused_export` / `change_review` / `change_review_fix`
sources) reaches back into `agent-manager/src/*` for the helpers below.

`agent-manager` has no `package.json` `exports` map, so a plugin *can* `require` any file.
**This document is the contract of what it may rely on.** `src/plugin-api.test.js` imports
every entry here and asserts it still exists, so removing or renaming one breaks CI in this
repo instead of silently breaking the plugin at load time.

Dependency direction is **one-way**: the plugin imports from here; core never imports the
plugin. `grep -rn "require(.*hygiene\|require.*agent-manager-hygiene" src/` must stay empty.

## The contract

| `agent-manager/src/…` | Exports a plugin may use | Notes |
|---|---|---|
| `task-source-registry.js` | `registerTaskSource`, `updateTaskSource`, `getRegisteredSource`, `getRegisteredSources`, `clearRegistry`, `variantParentOf`, `getVariantsOf` | the wiring seam. `clearRegistry` / `getRegisteredSource(s)` are for the plugin's own tests. |
| `task-source-registry.js` (`variantOf`) | registration field `variantOf: '<parent source>'` | Task-atomization hook 1 (`docs/design-notes/task-atomization-plugin.md`). Marks a source as a smaller-scoped variant of another; metadata only (shape-validated, the parent need not be registered yet). Surfaced in `--dump-topology` and, with `node src/capability-ledger.js --json --with-variants`, on scorecard rows so dashboards group a variant with its parent. `variantParentOf(name)` resolves to the root, `getVariantsOf(parent)` lists the variants. |
| **`dry-run.js`** | `dryRunDraft(task, { laneId, model, timeoutMs, resetHarness, allowWrite })`, `freshTaskForReplay` | Task-atomization hook 2. Replays one recorded task through the REAL draft entry point (`src/local-draft.js`, as `local-worker.sh` runs it) against a lane's endpoint/model/context, in a child process with a scrubbed task copy and scratch pipeline dir + model-stats db, so no ledger, pipeline-history, work-log, side-finding, queue or model_calls writes survive. The repo is read, never written; a source registered with `writesRepo: true` is refused unless `allowWrite`. Returns `{ ok, result, task, durationMs, lane }`. The watchdog's orphan sweep leaves these processes alone (`AGENT_MANAGER_DRY_RUN=1`). CLI: `node src/dry-run.js <task.json> --lane <id>`. |
| **`capability-ledger.js`**, **`lanes.js`** | `readScorecard`, `buildScorecard`, `annotateVariants`; `getLanes`, `laneById`; CLI `node src/lanes.js --json` | Task-atomization hook 3: the documented read surface for measurement. `lanes.js --json` lists every lane's `id, gpu, model, tier, numCtx, numBatch, slow, local, preempt, taskClasses, reserve, endpoint` (no launch env). The scorecard rows are `{ source, model, tier, lanes, n, ok, okRate, lower, p50WallMs, p95WallMs, tpsP50, failStreak, outcomes }`. |
| `config.js` | `getConfig`, `resolveGraphPath` | the plugin passes `getConfig` into each module's `register(deps)`. It never calls `ensureRegistered` — core does. |
| `task-sources.js` | `taskIdExistsInQueue`, `taskPriority` | `taskIdExistsInQueue` is a general queue primitive; `taskPriority` reads the priority-override map. Injected via `register(deps)`. `nextCandidateFulfillmentTask` / `windowFetchedFileContent` are still re-exported here for back-compat but the SDK path below is canonical. |
| `script-handler-registry.js` | `registerScriptHandler(sourceName, fn)`, `getScriptHandler(sourceName)` | A task source whose work is a script, not a model-drafted diff (2026-11-02, the llm-tuner tuning lane). `fn(task, ctx)` is async and returns `{outcome, summary, detail?}`. `draftTask()` runs it before any model call; the task finishes with `terminalDisposition: 'recorded'` and moves straight to `queue/done/`. A throw fails the draft through the normal failure accounting. Pair it with a `script` lane (`docs/agents/lanes.md`, "Script-handled sources"). A duplicate registration throws. |
| `lib/task-priority.js` | `taskPriority(source, default)` | The same function `task-sources.js` re-exports (a test asserts they are identical), so a plugin may import either. |
| `sdk/size-limits.js` | `findLongFiles(repoRoot, { maxLines })`, `findLongFunctions(text, relPath, { maxLines })`, `countLines(text)`, `tokenizeJs(text)`, `findJsFunctionSpans(tokens)`, `findPyFunctionSpans(lines)` | **SDK helper (size ratchet).** Pure size detection with no allowlist knowledge: `findLongFiles` and `findLongFunctions` report every file or function over the limit (defaults 500 and 100 lines, from `AGENT_MANAGER_MAX_FILE_LINES` and `AGENT_MANAGER_MAX_FUNCTION_LINES`), so a plugin can build its own size check. The core gate that uses it is `src/size-ratchet.test.js`; see `docs/agents/size-ratchet.md`. |
| **`sdk/candidate-fulfillment.js`** | `nextCandidateFulfillmentTask`, `windowFetchedFileContent`, plus all of `candidate-docs.js` re-exported | **SDK helpers (ADR-0022 Stage D).** The candidate-fulfillment lifecycle in one module: read an `### AC-NNN` doc, pick the oldest actionable Strong candidate, ground it in real windowed file content. Core ships and documents this but registers nothing with it — `backlog_fulfillment` and the plugin's `arch_review` / `*_fix` are all consumers. `windowFetchedFileContent` returns `{ text, confidence, anchorCount, usedSnippetFuzzyMatch }` (not a bare string, since 2026-09-05's context-trim fix) — `confidence` is `'strong'`/`'weak'`/`'none'` depending on how reliable the anchor was, and a `'weak'`/`'none'` result has a `[LOW-CONFIDENCE GROUNDING]` note prepended to `text` for the model. `usedSnippetFuzzyMatch` tells a caller whether the candidate's frozen `Snippet:` field still matches current file content — the staleness signal `context-trim-sweep.js` re-checks on every retry. Also lower-level grounding helpers (`findFuzzyMatch`, `windowAroundIndex`, `snippetFromSection`, `quotedSymbolsFromSection`, `MAX_FETCHED_FILE_CHARS`, `MAX_ARCH_REVIEW_TASK_CHARS`) for a plugin's own grounding tests. |
| `candidate-docs.js` | `applyArchDiscoveryCandidates`, `parseArchDiscoveryCandidates`, `nextAvailableCandidateId`, `isEffectivelyEmptyResponse` | AC-NNN candidate-doc *write* primitives, shared with core `backlog_decomposition`. `apply-group-a.js` and `sdk/candidate-fulfillment.js` both re-export them. |
| `apply-group-a.js` | `applyVerdictOnly` | shared with core `staleness_audit` — a plain prose verdict is a documented no-op at apply. |
| `prompts.js` | `groupBJsonInstructions`, `candidateSplitInstructions`, `formatFileContents`, `archReviewPlanPrompt`, `archReviewImplementPrompt`, `archDiscoveryPlanPrompt`, `archDiscoveryImplementPrompt`, `archImportPlanPrompt`, `archImportImplementPrompt`, `unusedExportPlanPrompt` | the arch/unused prompt-builder *bodies* stay here (core `backlog_fulfillment` still reuses `archReview*`); the plugin does their `updateTaskSource` wiring itself. |
| `atomic-write.js` | `writeAtomicSync`, `writeJsonAtomicSync` | dependency-free; safe. |
| `git-runner.js` | `detectDefaultBranch` | main-branch resolution (`AGENT_MANAGER_MAIN_BRANCH` → `origin/main` → `origin/master`, no network). `change_review`'s merged-commit enumeration uses it; core's own apply path and `task-disposition.js` ship-context sweep use the rest of the module. |
| `deterministic-recheck-registry.js` | `registerDeterministicRecheck`, `getDeterministicRecheck`, `getRecheckSources`, `clearDeterministicRecheckRegistry` | ADR-0022 Stage B. The plugin registers `{ perFileRules, repoWideRules }` per `originalSource`; core's `staleness-fastpath.js` looks them up with zero source-name knowledge. `clear` / `get*` are for the plugin's own tests. The deterministic scanner rule functions themselves live in the plugin (ADR-0022 Stage C) — core imports nothing from `src/maintenance/` any more; that directory is gone. |
| `model-profile-registry.js` | `clearModelProfileRegistry` | plugin tests only (fresh-registry setup). |
| `apply-adhoc-diff.js` | `queueSubTasks`, `applyAdhocDiff` | the hub kernel primitive (stays in core until S5); `agent-manager-hub-tasks`'s `applyCandidateSplitAsHub` calls `queueSubTasks` to actually file a hub's children. `applyAdhocDiff` is used only by the plugin's own tests, to assert its hub shape matches an ordinary adhoc decompose. |
| `candidate-split-hub-route.js` | `setCandidateSplitHubFiler`, `getCandidateSplitHubFiler` | S4b of the hub-tasks extraction (2026-09-25). The swap point `lib/apply-core.js`'s `writeArtifact` dispatches a hub-routed candidate split (`candidateSplitRoute:'hub'`) through -- `agent-manager-hub-tasks`'s `register.js` calls `setCandidateSplitHubFiler({ applyCandidateSplitAsHub })` at load time. No default: an unregistered filer makes `writeArtifact` throw, naming the fix. |
| `wiki-content-apply-route.js` | `setWikiContentApply`, `getWikiContentApply` | The swap point for the `wiki_content` domain (2026-09-27): `apply-task.js` intercepts `task.domain === 'wiki_content'` before the git-branch-diff flow (same non-git shape as `research`/`project_search`/`deep_dive`, since a wiki_content task's real target is a separate WikiForge content-space repo, never `repoRoot`) and calls this seam instead of writing anything itself -- the wikiforge repo's `content-pipeline/register.js` calls `setWikiContentApply(fn)` at load time. No default: an unregistered apply function makes `apply-task.js` throw, naming the fix, same discipline as the candidate-split filer above. |
| `domain-apply-route.js` | `registerDomainApply`, `getDomainApply`, `clearDomainApplyRegistry` | The generic, reusable version of the `wiki-content-apply-route.js` pattern (2026-09-29). A plugin whose tasks are NON-GIT (their output is a result file, not a branch diff) calls `registerDomainApply('my_domain', fn)` at register.js load time; `apply-task.js` then dispatches any task with that `domain` BEFORE the git-branch-diff flow, so the tracked repo is never fetched/reset/branched for it. `fn({ task })` returns `{ skipped?, reason?, file?, doneMarker? }` (`skipped` closes the task with `reason`; throwing blocks it for a human). A registry (one fn per domain), unlike the single-slot seams above; re-registering replaces. New plugin domains should use this rather than copying `wiki-content-apply-route.js`. The domain also needs a `task-domains.json` entry in the consuming project. First consumer: the CharacterForge repo's `character_interview`/`character_autofill` sources (`character_content`). |
| `decompose-pass-route.js` | `setDecomposePassRunner`, `getDecomposePassRunner` | S4b of the hub-tasks extraction, producer 1 (2026-09-25). The swap point `draft-context.js`'s preliminary check and `local-agentic-write-draft.js`'s give-up backstop / scope-complexity gate dispatch through -- `agent-manager-hub-tasks`'s `register.js` calls `setDecomposePassRunner({ runDecomposePass })` at load time. Unlike the candidate-split filer, **an unregistered runner does NOT throw** -- this hook is on the hot path for every fresh adhoc task's draft, so a plugin load hiccup degrades to "skip the decompose check", not a stalled adhoc lane. |
| `apply-branch-prep-route.js` | `setApplyBranchPrep`, `getApplyBranchPrep` | S5b of the hub-tasks extraction (2026-09-25). The swap point `apply-task.js`'s `applyTask()` dispatches its stacked-branch-vs-ordinary-branch preparation through. Not yet consumed by any plugin -- built ahead of S5e (the actual kernel move) the same way S1-S3's hooks were, with today's inline logic as the default so nothing changes until S5e's override lands. Same "default IS the real behavior" shape as `hub-apply-routing.js` (S2): there is always exactly one implementation live, never an unregistered state. |
| `split-coverage-judging-route.js` | `setSplitCoverageJudging`, `getSplitCoverageJudging` | S5c of the hub-tasks extraction (2026-09-25) -- the part S3-a's narrowed scope explicitly deferred (S3-a only extracted the decompose/split DETECTION predicate; this is the coverage-JUDGING text `review-task.js`'s `buildVerdictPrompt` injects once a proposal is detected). Same "always-installed default" shape as `apply-branch-prep-route.js`. Not yet consumed by any plugin. The module's own header notes a pre-existing behavior found (not fixed) while extracting it: the coverage override keys off `task.candidateSplitProposals` specifically, not the broader detection predicate, so a plain adhoc decompose doesn't get the split-specific guidance text. |
| `agentic-draft-common.js` | `parseSubTaskProposals` | the shared sub-task-array parser; `agent-manager-hub-tasks`'s `decompose-pass.js` uses it to parse a model's decompose JSON into the same shape `queueSubTasks` (core kernel) expects. |
| `local-client.js` | `call` | the local-model client; `agent-manager-hub-tasks`'s `decompose-pass.js` default-calls it (overridable per-invocation for tests). |
| `claude-client.js` | `call` | the Claude-CLI client; `agent-manager-hub-tasks`'s `decompose-pass.js` calls it only when `AGENT_MANAGER_CLAUDE_DECOMPOSE=true`. |
| `gpu-guard.js` | `leaseHeldFor(endpointUrl, leasePath?)`, `leaseCovers(lease, endpointUrl)`, `normalizeEndpoint(url)` | The pipeline's own readers of the GPU lease file (see **Reserving a GPU and showing the job** below), for a JS plugin that wants to check its lease exactly as the lanes will. `leasePath` defaults to the lease file resolved at load time. Writers in other languages follow the file contract instead. |

## No source-name literals in core

As of ADR-0022 Stage G, no core `src/*.js` production file names a plugin-owned task source.
Every behaviour that used to switch on `task.source === 'arch_review'` (etc.) reads a field
off the source's registration — `directToMain`, `reviewGuidance` / `reviewCompletenessQuestion`,
`reportClass`, `harnessSearch` / `skipImplementWhenNoHarnessHits` — or a purpose-built registry
(`deterministic-recheck-registry.js`). `src/no-plugin-source-names.test.js` enforces this
(all of `src/**` and `scripts/`, with a real comment scanner).

Registration fields added for the last holdouts (each opts a source into one core behaviour; leaving it off = off):

| Field | Read by | Meaning |
|---|---|---|
| `hygieneFamily: { key, label, order?, idPrefixes, candidateDoc? }` | `hygiene-inventory.js` (Hygiene tab) | The dashboard family this source belongs to; `candidateDoc: true` = it owns a `Docs/*_CANDIDATES.md` to inventory. A family's flag counts come from the member with an `inventory({ taskState })` hook. |
| `preValidateCitedPaths: true` | `review-task.js` | Prose drafts that cite files/lines as evidence: block a fabricated cited path before any review call (`project_search`, `arch_import`). |
| `requireCodeShapeInCandidate: true` | `review-task.js` | A draft that is an `### AC-NNN` candidate must show a fenced code block or diff hunk; prose-only verdicts (false positive / uncertain) still pass (`function_length_review`). |
| `groundedPromptFiles: true` | `needs-clarification-triage.js` bucket L | `promptContext.files` is a verified list of real grounded paths, so a fabricated-file-path near-miss can be auto-repaired against it (`arch_discovery`). |
| `promptContext.imagePaths: [absolute png/jpg/webp paths]` (a task field, not a registration field) | `lib/draft-context.js` -> `lib/task-images.js` -> `local-client.js` | Vision tasks: up to 4 images (10 MB each) are read and sent as Ollama's `images` on every local call of the task; an unreadable image throws (blocks the draft) instead of answering from text alone. Pair with `registerModelProfile('<name>', { backend: 'local', model: '<vision tag>', think: false })` + `modelProfile: '<name>'` on the source to pick the vision model (2026-10-15). |
| `noAutoRetry: true` | `reject-retry-check.js` | Opts a source out of the blind-redraft-and-retry sweep entirely (2026-09-28) -- a blocked task from this source is left exactly as-is (never auto-requeued for a fresh draft-started cycle, never counted toward `MAX_LOCAL_REJECT_RETRIES`/`exhausted`). For a source whose redraft is a genuine multi-minute plan+implement+critique cycle run at batch scale (`wiki_transcript_extract`/`wiki_page_promote`), the operator may prefer "one attempt and done, move to the next item" over spending that time re-attempting one that already failed. |
| `genuineVerdict: { idPrefix? }` | `lib/inert-target.js` (derived-premise sweep) | This source's `done/` records (id/filename starting `idPrefix`) whose `implementResponse` carries a vetted `### AC-N` + `Strength: Strong` candidate count as a GENUINE verdict, letting the sweep RETIRE a derived finding about an unreferenced symbol instead of just holding it (the dead-code triage, `unused_export`). Core resolves a record's source through `registerSourceAlias`, so a source whose tasks stamp another `source` string just registers the alias. |

A source that needs a mandatory, source-specific instruction in its implement prompt (e.g. `function_length_review`'s two-outcome verdict constraint) puts it in its own `buildImple

## plugins.json is host-local

`plugins.json` (repo root) is gitignored — it is **host-local configuration**, not part of the plugin contract. A rebuilt host starts with no plugins registered, no dashboard tabs, no GPU broker card page. The broker's tab entry exists on this host because it was added by hand; on a fresh host it would be silently lost.

**What ships with the plugin, what lives on the host:**

| Lives in the plugin repo | Lives in agent-manager's `plugins.json` (host-local) |
|---|---|
| `register.js` (calls `registerTaskSource`) | The `name`/`tab` entry that wires the plugin into the dashboard |
| `ui/<tab>.js` (the tab script) | The `script` path that points at it |
| `README.md` (documents the tab entry) | The `group` that places the tab in the Forges section |

**Worked example — GPU broker (the only plugin with a tab in the Forges group):**

The broker's `README.md` documents its exact entry verbatim:

```
tab: {key: 'gpu-broker', label: '🎛 GPU Cards', kind: 'script', script: 'ui/gpu-broker-tab.js', group: 'Forges'}
```

`plugins.example.json` (in this repo, also gitignored) lists this entry without machine-specific env values — it is the source of truth for "what entries should exist on a fresh host". Validate it with:

```bash
/media/model-cache/github/agent-manager/.venv/bin/python -m unittest python.dashboard.test_plugins_example_validation -v
```

The test asserts every entry passes `_validate_plugin_tab()` (the same validation the dashboard uses at `/api/plugins`) and that no entry contains machine-specific values like `/media/` paths or `127.0.0.1` URLs.

**Provisioning checklist for a new host:**

1. `git clone` agent-manager (skip the GPU broker repo until step 4)
2. `git clone` each plugin repo to a known location (e.g. `/media/model-cache/github/`)
3. Copy `plugins.example.json` to `plugins.json`: `cp plugins.example.json plugins.json`
4. For each plugin in the example, verify the entry matches the plugin's README; edit `plugins.json` if the README documents a different shape
5. For each plugin, set `AGENT_MANAGER_REGISTER_PATH` to include its `register.js` (comma-separated, see `src/config.js`'s `ensureRegistered()`)
6. Start the broker (or whichever plugin has a long-lived server): `cd /media/model-cache/github/agent-manager-gpu-broker && python server/app.py &`
7. Open the dashboard; the Forges group should list the broker tab
8. Click the tab — if it 404s, the `script` path in `plugins.json` does not match the plugin's actual `ui/` layout; fix the entry

A plugin that ships a tab **must document its exact `plugins.json` entry in its own README** — see the broker's `README.md` for the pattern. Core never invents entries; the operator copies from the example and verifies against the README.mentPrompt`; core's dispatcher no longer special-cases any source name.

Known, deliberate exceptions:

- **`src/arch-discovery-structcheck.js`** names `arch_discovery` / `arch_import` — it is
  was invoked by hardcoded path from the retired Windows worker (`src/local-worker.ps1`, deleted) and is
  arch-specific by nature. Allowlisted in the guard test. Not reached on the Linux path.
- **`python/dashboard/app.py`'s `SOURCE_DESCRIPTIONS` / `_SOURCE_TO_DOMAIN_KEY`** name every
  source, plugin ones included. This is the dashboard's server-side *display* catalog for a
  unified Job List across all loaded plugins — human-authored one-line copy plus a
  domain-key map with a documented silent-failure mode if wrong. Making it fully
  topology-derived (extending `--dump-topology` with `description`/`domain` + a frozen
  fallback) is a self-contained dashboard refactor, tracked separately.

## Required plugins

Some plugins are separate repositories that Agent Manager cannot run without. `config/required-plugins.json` is the Kernel's list of them, and a missing or out-of-range one must fail loudly (the rule `scripts/queue-watcher.sh` already applies to `agent-manager-hub-tasks`), never be skipped silently:

```json
{ "requiredPlugins": [ { "name": "agent-manager-hub-tasks", "range": "^0.1.0", "entry": "register.js" } ] }
```

- `name` is the plugin's name in `plugins.json` (resolved by `src/resolve-plugin-root.js`, enabled entries only); `range` is a semver range the `version` in the plugin's own `package.json` must satisfy (the releases are a pinned set); `entry` is a file the plugin root must contain (default `register.js`).
- Supported ranges: an exact version, `=`, `>`, `>=`, `<`, `<=`, `^`, `~`, x-ranges and `*`, joined by spaces (AND) or `||` (OR). Pre-release and build tags are ignored. Any other range is `INVALID_RANGE`, never a pass.
- `src/required-plugins.js` exports `loadRequired`, `checkRequiredPlugins`, `assertRequiredPlugins` (throws `RequiredPluginError` carrying the readable text from `failureText`) and `satisfies`. Each result has a status: `ok`, `MISSING`, `NO_VERSION`, `OUT_OF_RANGE`, `INVALID_RANGE` or `NO_ENTRY`.
- `node src/required-plugins.js [--config <file>] [--json]` is the same check as a command: it prints the status, writes the failure text to stderr and exits 3 when anything is unmet (2 when the config itself cannot be read, 0 when all are met). `scripts/launch.sh` runs it before anything else is started: when it fails, no pipeline daemon is started (the dashboard still is), the error is printed on stderr and the script exits with the check's code (3 unmet, 2 unusable config). `scripts/queue-watcher.sh` runs it on every tick and writes the failure text of each unmet plugin to its log (`[watchdog] [required-plugins] ERROR: ...`); it never aborts a tick. The dashboard status is a later piece.
- The list is data. It names only the plugins that exist as separate repositories today; each extraction task adds its plugin (adhoc, draft, review, apply, merge, models) in the same change that creates the repository.

## Backend registration

`registerBackend(name, { module, label, endpoint })` is the intended way to declare a model backend that the pipeline routes calls through. This section records the contract as currently understood.

- `name` is the backend key that a model profile refers to. Assumed; verify.
- `module` is the module that implements the backend. Assumed; verify.
- `label` is a human-readable display string. Assumed; verify.
- `endpoint` is the backend's target endpoint, where one applies. Assumed; verify.

`'claude'` and `'local'` are built-in backends. They exist without any plugin registering them. Whether a plugin may re-register or override either one is assumed, not confirmed; verify.

**Implementation status:** at the time of writing, `registerBackend` does not appear in this repository's searched source tree. Treat this section as a specification until the backend registry lands (HUB1222 piece 1/2).

**Open question for a human:** may plugins call `registerBackend` at runtime, or only at load time? This document does not decide it.

## Expiring queued work (optional)

A source whose queued tasks go stale WHILE they wait (change_review: a review of a commit that has since aged past the source's recency window)
may declare an `expiry` field on its registration. Core's `expiry-sweep.js` (run by the queue watchdog, throttled to once per 30 minutes) then
retires such tasks without core knowing anything about the source:

```js
registerTaskSource('my_source', {
  // ...
  expiry: {
    idPrefixes: ['my-source-'],                  // only task files with these filename prefixes are read
    findExpired({ tasks, now }) {                // tasks: [{ id, task }] -- only this source's own queue/pending/ tasks. Pure; batch your lookups.
      return [{ id, action: 'archive' | 'apply', reason }];
    },
    record({ results, now }) {},                 // optional; after the moves -- keep the source's own bookkeeping here
  },
});
```

- `archive` stamps `terminalDisposition: 'aged-out'` and moves the file to `queue/done/_archived_no_action/`. Reversible, and the id stays reserved
  (`taskIdExistsInQueue` checks that folder) so the generator cannot recreate it. `aged-out` is deliberately not `abandoned` (the "work lost" audit).
- `apply` sends a task that already holds an approved result to `queue/approved/` so apply closes it with no redraft.
- Only `queue/pending/` is ever scanned; a task a worker holds (`drafting/`, `review/`, `approved/`) is in flight and untouched.
- Kill switch `AGENT_MANAGER_EXPIRY_SWEEP=false`; interval `AGENT_MANAGER_EXPIRY_SWEEP_MINUTES` (default 30).

## Dashboard tab (optional)

A script-loaded plugin (`registerPath`, no server `url`) may declare its own row in the
dashboard's tab bar instead of core hardcoding one for it. This is the manifest-driven
dashboard tab (`docs/design-notes/hub-tasks-extraction-plan.md` section 5, built as six small pieces on
`feat/manifest-tab-slot-schema`) — the precondition for moving a whole UI-owning subsystem
such as Hub Tasks into its own plugin repo. A working example lives at
`test-fixtures/manifest-tab-example-plugin/` (see "End-to-end proof" below).

### Declaring a tab

Add a `tab` object to the plugin's `plugins.json` entry — by hand, or via `POST
/api/plugins/add`'s optional `tab` field:

```json
{
  "name": "my-plugin",
  "registerPath": "/path/to/my-plugin/register.js",
  "enabled": true,
  "tab": {
    "key": "my-tab",
    "label": "My Tab",
    "kind": "script",
    "script": "ui/my-tab.js",
    "description": "optional -- becomes the nav button's title tooltip",
    "group": "optional -- join or create a nav group with this name",
    "replaces": "optional -- take over an existing tab's key/slot instead of adding a new row"
  }
}
```

`app._validate_plugin_tab` (`python/dashboard/app.py`) is the schema gate: `key` and
`label` must be non-empty strings, `kind` must currently be `'script'` (the only supported
kind), and `script` must be a relative path under `ui/` ending in `.js` with no `..`
segments. A missing or invalid `tab` behaves exactly like a plugin with no tab at all --
this is purely additive, never a hard failure, and nothing else about the plugin is
affected.

### Serving the script

`script` names a file under the plugin directory's own `ui/` subfolder
(`dirname(registerPath)/ui/`). Core serves it -- and any other `.js`/`.css` file under that
same `ui/` directory (a stylesheet, or further scripts the main one loads) -- at:

    GET /api/plugins/<name>/ui/<path-under-ui>

only for a plugin that is currently enabled and has a valid `tab` declared
(`app._resolve_plugin_ui_asset`). Containment is checked with `os.path.realpath`, not
string matching, so a symlink inside `ui/` that points outside it is refused (403), same as
a `..` segment in the request (400). `AGENT_MANAGER_MANIFEST_TABS=false` is a kill switch
for the whole feature: both this route and the tab-bar merge below drop every
plugin-declared tab back to nothing, without touching `plugins.json`.

### The tab's own script

`script` is loaded as a plain same-origin classic `<script>` (not a module) the first time
its tab is visited, and is expected to call a core-provided global at its own top level:

```js
registerPluginTabRenderer('my-tab', function renderMyTab() {
  document.getElementById('main').innerHTML = '...'; // exactly like any other render*Tab
});
```

`key` must match the `tab.key` from `plugins.json`. The registered function is called every
time the tab is (re-)rendered -- including the dashboard's generic 5s poll cycle, same as
every other tab -- so it should be safe to call repeatedly (compare
`renderJobListTab`/`renderWorkers`/etc. elsewhere in `core-ui.js` for the existing
convention). A script load failure, a script that never registers, or the renderer
throwing are all caught and shown as a plain error panel inside that tab's own `#main`
content -- never thrown up into the nav or the rest of the dashboard (`renderPluginTab`,
`python/dashboard/static/js/core-ui.js`).

**Starting the plugin's server.** If the plugin's `plugins.json` entry has a `process` block, core
starts that process for you: before calling the tab's renderer, `renderPluginTab` POSTs
`/api/plugins/<name>/ensure-started` (the same idempotent route as before), shows "Starting <label>..."
while it waits, and shows an error panel with the start command and log path
(`~/.local/state/agent-manager/logs/plugin-<name>.log`) if the server does not report healthy. A cold
start can outlast the route's ~5s health wait, so a failure is retried on the next 5s render rather than
treated as final; once the server is confirmed healthy core makes no further requests for that plugin
for the life of the page. A tab script therefore no longer needs to call `ensure-started` itself, and an
existing call is harmless because the route is idempotent. Entries without a `process` block are
unaffected (no request is made).

### Lifecycle

The nav re-syncs every 5s poll cycle (`refresh()`, `core-ui.js`), not just at page load, so
a plugin toggled off or removed elsewhere (another browser tab, a pipeline restart, a
hand-edited `plugins.json`) drops its row promptly. If the tab a user is currently looking
at is the one that just disappeared, `redirectFromGoneActiveTab()` runs the dashboard's
normal tab-switch transition (`switchToTab()`) to a safe fallback (`'project'` by default)
instead of leaving them on a dead tab.

### Keeping the tab current: announce

The dashboard has no redraw timer (ADR-0024, "triggers, not polls"): a plugin tab is drawn when it is opened and again when its plugin says something changed. The party that changes
the data announces it:

```
POST /api/plugins/<plugin name>/announce        ->  {"ok": true, "plugin": "<name>", "seq": 42}
```

`<plugin name>` is the `name` of the plugin's `plugins.json` entry (the same name as `pluginName` on its tab row). Call it from the plugin's server (or its tab script) after the data
behind the tab changed, for example after a job finished or a record was written. Every open dashboard receives a `plugin-changed` event, and ONLY the open tab of that plugin calls its
renderer again; every other tab ignores it. Notes:

- An unknown plugin name answers 404 and publishes nothing; with `AGENT_MANAGER_EVENT_STREAM=off` the route answers 404 `{"enabled": false}`.
- Announce when something CHANGED, not on a timer: a loop that announces every few seconds is the poll this mechanism replaces.
- The tabs that keep their own state while open (PromptForge, AdForge and ScriptForge, in `SELF_RENDERING_TABS` of `static/js/live-updates.js`) are never redrawn by an announcement.
- A plugin that never announces keeps working: its tab shows what it drew when it was opened (reload or switch away and back to redraw).

### End-to-end proof

`test-fixtures/manifest-tab-example-plugin/` (`register.js` + `ui/example-tab.js`) is a
real, minimal, working plugin using this mechanism -- not a mock. Two tests exercise it
against the exact same on-disk bytes from both directions:
`python/dashboard/test_manifest_tab_fixture_e2e.py` registers it, fetches it back through
the real route, and checks the served body is byte-identical to the file on disk (plus the
enable/disable and kill-switch gates); `scripts/manifest-tab-fixture-e2e.test.js` takes
that same file's real content and runs it for real through core-ui.js's renderer dispatch
(`vm`, no mocked plugin script), asserting it registers and renders exactly as the fixture
promises.

### Not yet built

Only a script-loaded plugin (`registerPath`, no server) can declare a tab today -- a
server-slotted plugin (`slot`/`url`, e.g. the Hardware tab's plugins) cannot yet. Moving an
existing hardcoded tab (Hub Tasks, or the PromptForge/AdForge/ScriptForge iframe
companions) onto this mechanism is separate follow-up work, tracked in
`docs/design-notes/hub-tasks-extraction-plan.md`.

## Watchdog scripts (optional)

A plugin that needs "check something cheap every tick, act only on a change" declares it in its `plugins.json` entry instead of starting a timer of its own (ADR-0024: the watchdog is the single clock):

```json
{ "name": "uiforge", "registerPath": "/path/uiforge/register.js", "enabled": true, "watchdogScripts": ["harness/watchdog-trigger.js"] }
```

- `src/plugin-watchdog-scripts.js` lists the scripts of every ENABLED entry. Each path must be relative to the plugin root (the directory of `registerPath`), contain no `..`, and end in `.js`; anything else is skipped with a reason on stderr, never thrown. Extra manifest fields survive both the JS reader and the dashboard's plugin toggle, which rewrites whole entries.
- `scripts/run-plugin-watchdog-scripts.sh`, called from `scripts/queue-watcher.sh` once per tick, runs each script with `timeout` (`AGENT_MANAGER_PLUGIN_WATCHDOG_TIMEOUT_SECS`, default 20), sends its stderr to `<HOME_LOGS>/watchdog-plugin-<plugin>.log`, logs its FIRST stdout line as `[watchdog] <plugin>:<script>: <line>`, and logs a failure or timeout once without stopping the tick or the scripts after it. `AGENT_MANAGER_PLUGIN_WATCHDOG_SCRIPTS=off` disables it. With no plugin declaring scripts a tick pays one extra node start (about 40 ms measured).
- A script must do ONE cheap edge check (compare a stored sha or file stats) and return fast. Anything slow starts a detached, lock-protected singleton (`scripts/lib/start-singleton-bg.sh`), the way the proactive decompose sweep does.
- This is an interim hook. The event that would make a script unnecessary is the queue-events journal (ADR-0024 S1, not built yet); a script should count every change it finds without an event so that gap stays measurable.

## Reserving a GPU and showing the job (optional)

For a plugin that runs its own GPU work beside the pipeline (first one: KaggleForge's eval runner, a Python process). Both
halves are **file contracts**, not `require()`s, so a writer in any language can follow them.

### Reserve the card with the lease file

The pipeline gives a card up while a fresh **lease** covers it. The file is
`~/.local/state/agent-manager/comfyui-lease.json` (`AGENT_MANAGER_COMFY_LEASE_PATH` overrides it; the name is historical,
PromptForge's ComfyUI was the first holder):

```json
{ "holder": "kaggleforge", "family": "forge", "owner": "KAG-gemma-dev-0009", "endpoints": ["http://192.168.122.29:11434"],
  "acquiredAt": "2026-10-18T09:00:00Z", "refreshedAt": "2026-10-18T09:00:20Z" }
```

- **`endpoints`** (optional): the Ollama URLs of the cards you take. Absent or empty means the whole pipeline. Matching is
  `host:port`; `localhost`, `127.0.0.1` and `::1` are one host; a missing port means 11434. Take only the cards you use, so the
  lanes on the others keep running.
- **Freshness:** the lease counts while `refreshedAt` is at most 90 s old **and** `acquiredAt` at most 900 s old
  (`AGENT_MANAGER_COMFY_LEASE_TTL_S` / `_MAX_S`). Rewrite **both** timestamps about every 20 s for as long as you hold the card;
  stop renewing and the lease lapses on its own, so a crashed holder frees the card without help.
- **One holder.** Never overwrite a fresh lease whose `holder` is someone else; wait for it to lapse or be released. While you
  hold it, treat the file disappearing or its `holder` changing as preemption: get off the card, do not rewrite it.
- **Pipeline start wins.** An explicit pipeline start deletes the lease, scoped or not. Same rule: stop, do not rewrite.
- **Release** by deleting the file (only if `holder` is still yours).
- **While it is held** the lanes and reviewers on a covered card skip their ticks, `local-client.js` refuses to start a model call
  there (`ForgePauseError`: paused, not failed -- no retry, no failure counted), and the lane health probe leaves the card alone.
  `AGENT_MANAGER_FORGE_PAUSE=off` disables the pause (kill switch).
- JS plugins can check a lease with `gpu-guard.js` `leaseHeldFor` (contract table above). `src/plugin-api.test.js` parses the
  example above and checks it against `leaseHeldFor`, so this section and the code cannot drift apart unnoticed.

Do **not** use `scripts/gpu-arbiter-cli.js hold` to reserve a card: an arbiter place ticket only holds off callers that take
arbiter tickets, which today means drafts; reviews take none. The operator view of the same mechanism is
`docs/agents/lanes.md` ("Endpoint-scoped GPU lease").

### Show the job on the Workers tab

Write `instances/worker-<name>.json` in the pipeline dir (e.g. `worker-kaggle-p40`) on every state change and about every
20 s: `instanceId`, `pid`, `status` (`working` / `idle`), `currentTaskId`, `currentPass` (free text, e.g. `eval 4/12`), `model`,
`lastHeartbeat`, `stateSince`, and **`"assignable": false`**. Remove it, or set `idle`, when the job ends.

- **You get:** a Workers card with the task id resolved to its project/hub labels, and the run-log expander (the `worker-` prefix).
- **`assignable: false` keeps you out of** the assign dropdown and the assign-task / assignable-tasks routes (they refuse with a
  404; without the flag, assign-task would kill your process to "pick up" a pinned task), lane capacity in the generation
  throttle, and the review stagger. Only the boolean `false` opts out.
- **The watchdog** has no restart rule for an id that is not a defined lane: a stale heartbeat is flagged, never restarted or killed.

## Known warts

- **Deep imports, no `exports` map.** A plugin reaching past this contract into a private
  internal is unsupported and may break without notice. If the surface needs to grow, add
  the export here and to `plugin-api.test.js` in the same change.

## Cross-repo / cross-language artifacts

- The GPU lease file and a plugin's Workers-tab heartbeat are cross-process contracts any language can write; see
  **Reserving a GPU and showing the job** above.
- `community-coverage.json` + the graph are produced by **this repo's** `python/graph_build.py`
  (dashboard "Build Graph" button, `queue-watcher.sh --check-due`). The plugin's
  `arch_discovery` consumes them read-only via `getConfig().communityCoveragePath` /
  `.graphPath`. `graph_build.py` stays here.
- `arch-discovery-structcheck.js` stays in core: the worker invokes it as a subprocess by
  hardcoded path (`scripts/local-worker.*`), and it only depends on `candidate-docs.js`.
- `arch-import-fetch.js` stays in core: it's a repo-search harness loaded unconditionally
  by `local-draft.js` / `adhoc-harness-draft.js` and shared with non-hygiene self-audit
  sources — not a task source.

## Enforced public surface

Plugins may import from the agent-manager checkout only what this document names (plus
everything under `src/sdk/`). That is enforced, not advisory:

- `scripts/plugin-import-boundary.json` holds the data: `publicModules` (derived from the
  `src/*.js`, `src/lib/*.js` and `src/sdk/*.js` modules this document names, regenerated by
  `node scripts/check-plugin-imports.js --init`) and a frozen `allowlist` of today's
  violations, keyed `plugin:file:module`.
- `scripts/check-plugin-imports.js` scans the plugin repos listed in `plugins.json` for
  `require('agent-manager/src/<module>')` of anything that is neither public nor allowlisted.
- `src/plugin-import-boundary.test.js` runs the checker (fixture tests always; the real-repo
  test skips with a message when `plugins.json` or a sibling plugin repo is absent, because
  CI for this repo does not have them).
- **The allowlist only shrinks.** `--shrink` drops entries that no longer occur; only `--init`
  adds entries. Today it holds 16 distinct core modules for `agent-manager-hygiene` and 9 for
  `agent-manager-hub-tasks`; `agent-manager-pipeline-ops`, `agent-manager-context-ops` and
  `pf-loops` import nothing outside the public surface through this form.
- A new non-public import fails the test: promote the module into the SDK (when two or more
  plugins need it) or move the code into the plugin. Growing the surface means naming the
  module in this document and re-running `--init` in the same change.

`src/no-plugin-source-names.test.js` applies the same ratchet to `python/dashboard/**/*.py`:
the hygiene-owned task-source names may appear in no more places than its frozen
`PYTHON_FROZEN_HITS` map allows (comments and docstrings excluded).

## Brain-dump hooks (optional)

`src/lib/apply-core.js` exposes two named seams for brain-dump bookkeeping. Each has today's behaviour as its default, so nothing changes until a plugin replaces one. Replace a hook with `setHook(name, impl)` and read it with `getHook(name)`. `setHook` throws `unknown hook "<name>"` for any name other than these two. `resetHooks()` restores both defaults (tests use it in teardown).

### `storeAdapter` -- `closeEntry({ brainDumpPath, brainDumpEntryId, note })`

- **Fires:** when an adhoc or research task resolves during an apply and carries `task.promptContext.brainDumpEntryId`. `closeOriginatingBrainDumpEntry` calls `getHook('storeAdapter').closeEntry(...)`. It does not fire for other domains: the `brain_dump_disposition` branch in `src/apply-task.js` calls `closeBrainDumpEntryResolved` directly, not through this hook.
- **Default:** `closeBrainDumpEntryResolved` (`src/apply-group-a-brain-dump.js`). It reads `brain-dump.json` at `brainDumpPath`, sets the entry's `status` to `actioned`, and stamps `resolvedNote` and `resolvedAt`.
- **Replace:** `setHook('storeAdapter', { closeEntry: (args) => { ... } })`. The value is an object with a `closeEntry` method, not a bare function.
- **Failure behaviour:** `closeOriginatingBrainDumpEntry` wraps the call in a try/catch and ignores any error. A failing `closeEntry` never fails the apply, and nothing is logged, so a silently failing adapter goes unseen.

### `taskResolved` -- `({ task, brainDumpPath, note })`

- **Fires:** each time an apply resolves a task that came from a brain-dump entry. Both `src/apply-task.js` and `src/lib/apply-main-batch.js` reach it through `runTaskResolvedHook`, which is the only path they use to reach the brain-dump close.
- **Default:** `closeOriginatingBrainDumpEntry(task, brainDumpPath, note)`, which is still exported from `src/lib/apply-core.js`. It does the adhoc and research check and then calls the `storeAdapter` hook.
- **Replace:** `setHook('taskResolved', (args) => { ... })`. The argument is a plain function that receives `{ task, brainDumpPath, note }`.
- **Failure behaviour:** best-effort. `runTaskResolvedHook` catches any throw, logs `[taskResolved hook] task <id>: <message>` with `console.error`, and returns. A failing hook never fails an apply.

### Not yet on the adapter

The Python dashboard (`python/dashboard/app.py`) still reads and writes `brain-dump.json` directly. It is a follow-up, not yet routed through the `storeAdapter` hook, so a plugin that replaces `storeAdapter` does not change what the dashboard reads or writes.
