# Architecture Import Candidates

### AC-1 · Slug Generation Pattern Not Found in Agent-Manager
Strength: Speculative
Source: hatchet-dev-Hatchet — "Pure slug generation with random suffix"
Files: (no real matches found)

Problem:
The search queries proposed to locate analogous slug-generation logic in agent-manager's own codebase returned zero results. This indicates that agent-manager does not currently implement a `generateTenantSlug`-style function, nor does it use patterns like `runId`, `randomSuffix`, or `uniqueId` for deriving slugs from user-provided names in its task pipeline.

Solution:
Since no matching code exists in agent-manager's real files, the original finding cannot be directly adapted here. If agent-manager later introduces slug generation for workflow run IDs or worker group identifiers derived from user input, the recommendation to use crypto-secure randomness instead of `Math.random()` would apply at that point.

Benefits:
No immediate benefit can be realized because there is no corresponding code in agent-manager to improve. Forcing this candidate onto unrelated files would violate the constraint against inventing matches.

### AC-2 · Provider-aware base URL defaults in model-provider routing
Strength: Strong
Source: contrix — "Base URL defaults per provider type"
Files: src/model-provider.js, src/model-provider.test.js

Problem:
`model-provider.js` currently implements a two-way backend selection (ornith vs. claude) with no concept of endpoint configuration beyond what each client module independently resolves. The routing logic (`providerFor()`) and the base URL resolution are decoupled — there is no single source of truth for which endpoint a given provider maps to, so adding support for additional backends requires patching every consumer rather than registering them alongside the routing table.

Solution:
Extend `model-provider.js` with a provider-specific base URL mapping that lives alongside the existing routing logic. Add a `getEndpoint(source)` helper (internal, not exported) that resolves endpoint configuration by looking up the selected provider in a centralized map, falling back to documented defaults for each backend. The function should accept an optional override parameter so callers can inject per-request endpoints when needed. Update `model-provider.test.js` with coverage for every branch: known providers returning their default endpoints, unknown sources returning `null`, and explicit overrides taking precedence over defaults.

Benefits:
Adding new providers becomes a matter of registering them in one lookup table plus implementing their client module, without touching routing logic or duplicating configuration patterns. Operators can override base URLs per-provider via environment variables without modifying source code — the override path flows through the same helper already tested. The model-stats labeling already distinguishes ornith vs. claude; extending this to capture endpoint metadata (region, API version) becomes natural when the provider selection layer owns that information.

NOTE: Flag 2 was not fully applied because its reasoning appeared incomplete and I cannot confirm whether `configFor` was intended as exported or internal without the full critique text -- the corrected draft uses an internal helper instead to avoid any ambiguity about public surface area.

### AC-3 · Strategy-based parsing for LLM structured responses
Strength: Worth exploring
Source: outputguard — "pluggable strategy architecture for malformed output handling"
Files: python/dashboard/grill_sessions.py

Problem:
`_parse_response` in `grill_sessions.py` is a single, monolithic 6-line function that hardcodes one parsing convention (substring check for "STATUS: COMPLETE", then `split("SUMMARY:", 1)` or `split("QUESTION:", 1)`). Its fallback behavior is silent degradation: if the expected marker is absent, it returns the *entire* raw text—including the "STATUS: COMPLETE" or "STATUS: CONTINUE" prefix—as the extracted value, which then gets stored verbatim in the session transcript and later appended to the note by `enrich_note`. There is no way to plug in an alternative parsing or repair strategy (e.g., stripping markdown fences the model may wrap around the response, normalizing case, or recovering a summary when the model emits "Summary:" with a capital S) without editing this one function. As the dashboard grows to consume structured output from additional LLM endpoints (the `ollama_client.generate` call is the only source today, but the architecture invites more), each new source with a different marker convention or failure mode would require another inline `if/else` branch in the same function.

Solution:
Adapt the OutputGuard pattern into a lightweight `ResponseParser` protocol in `grill_sessions.py` (or a small sibling module): define a `parse(text: str) -> dict` interface, then provide concrete strategies such as `StatusMarkerParser` (the current logic, but with explicit per-field extraction and a `repair` step that strips fences / normalizes case before matching), `JsonBlockParser` (for sources that return JSON), and a `RawFallback` that logs a warning instead of silently returning the full text. A `CompositeParser` tries strategies in order and returns the first successful result. `_parse_response` becomes a thin call to the configured composite, and `start_session` / `submit_answer` no longer depend on the parsing mechanics. Adding a new LLM source with a different output convention means registering a new strategy, not editing the call sites.

Benefits:
The silent-degradation path (raw text including status markers leaking into the transcript and the enriched note) becomes an explicit, logged fallback rather than an invisible data-quality bug. New LLM sources or prompt-format changes are additive—register a strategy—rather than requiring edits to the two call sites in `start_session` and `submit_answer`. The parsing logic becomes unit-testable in isolation (feed a fenced response, a case-variant, a missing-marker response) without exercising the full session lifecycle.

### AC-4 · Add provider-aware base URL defaults and internal getEndpoint() lookup to model-provider.js
Strength: Strong
Files: src/model-provider.js

Problem:
model-provider.js routes tasks between the local (ornith/Ollama) and Claude backends via providerFor(), but there is no single, documented place that resolves each backend's base URL. Base URL resolution is currently scattered or duplicated across individual client modules (local-client.js, claude-client.js), so there's no shared source of truth for defaults, and no way to override a provider's endpoint (e.g. per-environment or per-deployment) without editing those client modules directly.

Solution:
Add a provider-to-endpoint lookup map inside model-provider.js, colocated with the existing routing logic, keyed by the same provider identifiers providerFor() already uses ('local'/'ornith' vs 'claude' -- confirm exact keys by reading local-client.js/claude-client.js's current base-URL handling before implementing). Add an internal, non-exported function getEndpoint(source, override) that: returns override immediately if provided; otherwise checks a per-provider environment variable override (following whatever env var naming convention already exists in the client modules, discovered by reading them -- do not invent a new one if a convention already exists); otherwise falls back to the documented default URL for that provider; and returns null for an unrecognized source. Do not export getEndpoint from the module, and do not modify providerFor()'s existing routing behavior -- this addition lives alongside routing, not intertwined with it. Do not modify local-client.js, claude-client.js, or any other consumer module in this change.

Benefits:
Centralizes base URL defaults and override behavior in one auditable, testable location without disturbing existing routing logic or requiring changes to consumer modules, reducing duplication risk and making future endpoint changes a one-place edit.

### AC-5 · Add unit tests for model-provider.js's new getEndpoint() endpoint-resolution logic
Strength: Strong
Files: src/model-provider.test.js

Problem:
Once model-provider.js gains an internal getEndpoint(source, override) function for resolving each backend's base URL, that logic needs test coverage matching the file's existing node:test/assert-strict style and its withEnv()/freshModelProvider() helper conventions for stubbing environment variables and reloading the module fresh between tests.

Solution:
Add test cases to model-provider.test.js, using the file's existing freshModelProvider() and withEnv() helpers, covering: each known provider returning its correct default endpoint when no override or env var is set; an unrecognized source returning null; an explicit override argument taking precedence over both the env var and the hardcoded default; and (if implemented) a per-provider environment variable override being used when no explicit override argument is passed. Since getEndpoint is not exported, access it only through require.cache reload of the module in the same way the file's other internal-function tests (e.g. reasoningTierFor, resolveModelProfile) already do, or via whatever export pattern the implementation actually uses -- do not add a new public export solely to make it testable if the implementation keeps it module-private and internally referenced.

Benefits:
Ensures the new endpoint-resolution behavior is verified against the same precedence and edge-case rules as the rest of model-provider.js's routing logic, using established test conventions already in the file, with no risk of accidentally exporting new public API surface.

### AC-6 · Scheme guard on the shared `fetchJson` wrapper in gpu-guard.js
Strength: Worth exploring
Source: deepset-ai-haystack — "http/https-only URL scheme guard for LLM-sourced URLs"
Files: src/gpu-guard.js, src/gpu-guard.test.js

Problem:
`src/gpu-guard.js` defines a generic `fetchJson(url, options, timeoutMs)` helper (line 123) that passes its `url` argument straight into the global `fetch` (line 127). Today every call-site in the file constructs the URL from a configuration constant (`OLLAMA_URL`, `theAgentUrl`) or appends a server-returned `app.id`, so the scheme is always `http`/`https` in practice. However, `fetchJson` is a reusable utility (it is even injected as `fetchJsonFn` in tests at `src/gpu-guard.test.js:47`), meaning any future caller—especially one that forwards a task description, worker output, or tool-parameter string into the URL slot—would bypass any scheme check and hand a potentially LLM-hallucinated `file:///etc/passwd`, `gopher://…`, or bare-domain string directly to `fetch`. There is no validation layer between the `url` parameter and the network call.

Solution:
Add a three-line scheme guard at the top of `fetchJson` (and, for symmetry, at the top of `readOllamaVramMb` before it delegates to `fetchJsonFn`): parse the incoming URL with `new URL(url)` and reject any `protocol` not in the set `['http:', 'https:']`, throwing a descriptive `Error` (or returning a typed rejection) before the request is issued. This mirrors the Haystack finding's policy—hard-code the allowed scheme set to exactly `["http", "https"]`—but is implemented inside agent-manager's own `fetchJson` utility rather than imported from another package. The guard is scheme-level, not host-level, so it does not interfere with the existing `OLLAMA_URL` / `theAgentUrl` configuration flow; it simply makes the contract explicit: "this function only talks to http/https endpoints."

Benefits:
Any present or future code path that inadvertently (or adversarially) routes an LLM-generated string into `fetchJson` is stopped at a single choke point rather than requiring every caller to remember to validate. The guard is testable in isolation via the existing `fetchJsonFn` mock pattern in `src/gpu-guard.test.js`, and it converts a silent, potentially dangerous network call into a loud, logged rejection—reducing the blast radius of a hallucinated `file://` or `gopher://` URL from "attempted side-channel read" to "immediate error in the task log."

### AC-7 · Separate model-selection settings from execution context in the Claude client surface
Strength: Worth exploring
Source: microsoft-agent-framework — "Foundry Local client pattern for local-model chat"
Files: python/dashboard/claude_client.py, src/anthropic-pricing.js, src/model-provider.test.js

Problem:
`claude_client.py`'s `generate()` is a flat eleven-parameter signature that mixes three distinct concerns at the same level: model selection (`model`, `effort`), execution context (`cwd`, `allowed_tools`, `max_turns`, `resume`, `add_dirs`), and Ollama-compat sampling knobs that are explicitly "accepted but ignored" (`think`, `temperature`, `num_predict`). The docstring itself notes the ignored params exist "only so callers built against ollama_client.generate()'s interface don't need a separate call shape per provider." Meanwhile `anthropic-pricing.js` independently re-derives the same model via `defaultClaudeModel()` reading the identical `CLAUDE_MODEL` env var, and `model-provider.test.js` confirms the routing layer (`providerFor`) is a separate concern that decides which client module handles a given source. The result is that "which model do I want" is entangled with "where and how do I execute it" in one call signature, and the model-resolution logic is duplicated across the Python wrapper, the pricing estimator, and the JS client's own env fallback.

Solution:
Adapt the finding's "manager owns connection details, settings carry only model selection" split to agent-manager's existing two-language boundary. Concretely: (1) introduce a small `ClaudeModelSelection` dataclass (or TypedDict) in `claude_client.py` carrying only `model` and `effort`—the two knobs that map to `claude-client.js`'s own selection—so callers express *what* they want in one object. (2) Keep `cwd`, `allowed_tools`, `max_turns`, `resume`, `add_dirs` in a separate `ClaudeExecutionContext` (or keep them as a second positional/keyword group) so the "where/how" is visually and type-wise distinct from the "what." (3) Drop `think`/`temperature`/`num_predict` from `generate()`'s signature entirely; the dashboard callers that need a uniform interface can pass them to a thin `ollama_client.generate()` adapter instead, removing the "accepted but ignored" dead weight. (4) Have `anthropic-pricing.js`'s `defaultClaudeModel()` and `claude_client.py`'s `model or os.environ.get("CLAUDE_MODEL", "sonnet")` both delegate to a single shared resolution helper (a one-line function in `model-provider.js` that both the JS pipeline and the Python wrapper can call), eliminating the duplicated env-read-and-fallback logic.

Benefits:
Callers reading `generate()` immediately see which parameters affect model choice versus execution scope, reducing the cognitive load of the eleven-param list and making the "ignored" params disappear rather than persist as a documented trap. The single model-resolution helper removes the risk that `anthropic-pricing.js` and `claude_client.py` drift apart on the default (e.g., one adds a new env override, the other doesn't). The `ClaudeModelSelection` object is the natural unit to thread through `model-provider.js`'s routing and into `anthropic-pricing.js`'s cost estimate without re-reading env vars at each site, mirroring the finding's insight that the settings surface should be the minimal, stable "which model" contract while the manager (here, `claude-client.js` plus the subprocess plumbing) owns everything else.

### AC-8 · Adopt GUARDRAIL span vocabulary for the majority-vote review gate
Strength: Strong
Source: omnigent-ai-omnigent — "GUARDRAIL span-kind as vocabulary for review gates"
Files: scripts/review-runner.sh, docs/adr/0019-deep-dive-pipeline.md, docs/adr/0022-core-is-a-platform-plugins-define-the-work.md

Problem:
`scripts/review-runner.sh` is the concrete implementation of agent-manager's majority-vote review gate: it scans `queue/review/*.json`, invokes `review-task.js`'s Ornith gate, and produces an approve-or-block verdict per task. ADR-0019 and ADR-0022 both treat this gate as load-bearing architecture ("the majority-vote review gate, the deterministic (no-LLM)" core), and ADR-0019 explicitly notes that gate decisions carry a reason (e.g., "Ignore items are written down with a one-line reason rather than omitted"). Yet the gate's output vocabulary is ad-hoc: the shell script and the JS worker each decide their own field names for the verdict, and there is no shared span-kind or attribute set that downstream tooling (a local SQLite viewer, a Grafana dashboard, an MLflow run log) can filter on without reverse-engineering each emitter. The result is that "did the gate block this task, and why?" is answerable only by reading the specific JSON shape that `review-task.js` happens to write, not by a queryable, self-describing schema.

Solution:
Adopt the three-kind span taxonomy (AGENT / TOOL / GUARDRAIL) from the omnigent finding, scoped to the single GUARDRAIL kind that agent-manager actually needs. When `review-runner.sh` (or the `review-task.js` it invokes) emits a structured record for a gate decision, tag it with `span.kind = "GUARDRAIL"`, `policy.name = "majority-vote"`, `policy.phase = "review"`, `policy.action` set to `"allow"` or `"deny"` (mapping the existing approve/block), and `policy.reason` carrying the one-line justification the ADRs already require. This is not a new subsystem; it is a naming convention layered onto the JSON that `review-runner.sh` already writes into the queue. ADR-0022's "core-is-a-platform" framing means this vocabulary becomes the contract every future plugin's review gate must satisfy, so the cost is paid once.

Benefits:
Downstream consumers stop inventing parallel field names: a SQLite `WHERE span_kind='GUARDRAIL' AND policy_action='deny'` query works uniformly across `deep_dive`, `project_search`, `arch_discovery`, and any future source without per-domain schema knowledge. Alerting on gate denials (e.g., "more than 3 blocks in 10 minutes → something is systematically failing the gate") becomes a one-line filter rather than a grep across heterogeneous JSON shapes. Because the vocabulary is three attributes and one label, the adoption cost in `review-runner.sh` is a few lines of field naming, not a new library or middleware layer, and it keeps agent-manager's "deterministic, no-LLM" core (per ADR-0022) free of any additional runtime dependency.

### AC-9 · Emit GUARDRAIL span vocabulary in review-runner.sh verdict JSON
Strength: Strong
Split-Depth: 1
Files: scripts/review-runner.sh

Problem:
The review daemon's main polling loop serializes a per-task verdict to JSON and writes it to the queue, but the decision and reason fields use ad-hoc key names with no standardized vocabulary. AC-8 requires the emitted verdict to carry the GUARDRAIL span vocabulary so that downstream consumers (dashboard, SQLite viewer, MLflow) can uniformly identify and filter guardrail verdicts without parsing bespoke field names. The visible portion of the script (setup, heartbeat, trap, log-file wiring) ends just before the `while :` loop where the verdict is actually assembled and written; the implementing pass will see the full file and locate the `jq -n` / `echo` / `printf` block that builds the verdict JSON object.

Solution:
In the main polling loop, at the exact point where the per-task verdict JSON is assembled and written to the queue file (the `jq -n` invocation, heredoc, or `printf` that constructs the object containing the approve/block decision and the one-line reason), add five new keys to that JSON object: `"span": {"kind": "GUARDRAIL"}`, `"policy": {"name": "majority-vote", "phase": "review", "action": "allow" or "deny", "reason": "<existing reason string>"}`. Map the existing approve/block value to `policy.action` (approve → "allow", block → "deny"). Retain all pre-existing keys unchanged for backward compatibility; the new keys are additive. If the script delegates the JSON write entirely to `review-task.js` and only relays an exit code, add the five fields in the shell-side wrapper that stamps the final queue file, using `jq '. + {span:{kind:"GUARDRAIL"}, policy:{name:"majority-vote",phase:"review",action:(if .approved then "allow" else "deny" end), reason:(.reason // "")}}'` (or equivalent) on the JSON before writing.

Benefits:
Downstream consumers receive a uniform, self-describing GUARDRAIL span on every review-gate verdict; the review gate's output is now identifiable by vocabulary rather than by ad-hoc key names; the change is additive so no existing consumer breaks.

### AC-10 · Reference GUARDRAIL span vocabulary in ADR-0019 review-gate paragraph
Strength: Strong
Split-Depth: 1
Files: docs/adr/0019-deep-dive-pipeline.md

Problem:
ADR-0019's 'Context pre-fetch, output shape, and review' section states that `review-runner.ps1`'s majority-vote gate reviews the output, but does not specify the shape of the verdict record the gate produces. After the code change in `scripts/review-runner.sh` (sub-candidate 1), the gate emits GUARDRAIL span vocabulary fields. The ADR should name those fields so that anyone implementing the `deep_dive` prompt branch or debugging a blocked verdict knows the exact keys to expect in the queue file. This sub-candidate depends on sub-candidate 1 being landed first so the ADR documents reality, not aspiration.

Solution:
In the paragraph beginning 'Same ~60,000-character budget, same descending-link-degree file selection…', immediately after the sentence that ends with 'so it inherits the same gate, not a lighter one.', insert one sentence: 'The gate's verdict record carries the GUARDRAIL span vocabulary (`span.kind`, `policy.name`, `policy.phase`, `policy.action`, `policy.reason`) defined by AC-8, so a blocked `deep_dive` item is distinguishable in the queue by `policy.action: "deny"` rather than by an ad-hoc status string.'

Benefits:
The ADR stays accurate to the post-AC-8 code; implementers of the deep_dive branch and operators reading blocked items know the exact field names without opening the shell script.

### AC-11 · Record GUARDRAIL span vocabulary in ADR-0022 platform contract
Strength: Strong
Split-Depth: 1
Files: docs/adr/0022-core-is-a-platform-plugins-define-the-work.md

Problem:
ADR-0022's Decision section lists 'the majority-vote review gate' among core's platform responsibilities but treats it as an opaque black box. After AC-8, the gate's output contract includes the GUARDRAIL span vocabulary, which is part of the platform surface that plugins must interop with (a plugin's `reviewGuidance` field feeds the gate, and the gate's verdict is what the plugin's `apply` step reads). The ADR should make this output contract explicit so plugin authors know the verdict shape without reading `review-runner.sh`. This sub-candidate depends on sub-candidate 1 being landed first.

Solution:
In the Decision section, in the sentence 'Core is the platform: the queue state machine, worker/instance management, the Plan→Draft→Review→Apply loop, the majority-vote review gate, the deterministic (no-LLM) apply step…', expand 'the majority-vote review gate' to 'the majority-vote review gate (emitting verdicts in the GUARDRAIL span vocabulary: `span.kind`, `policy.name`, `policy.phase`, `policy.action`, `policy.reason`)', and add a short follow-on sentence: 'This vocabulary is part of the platform's output contract; plugins consume it in their `apply` step and must not assume ad-hoc key names.'

Benefits:
The platform contract is explicit in the ADR; plugin authors and SDK consumers know the review gate's output shape from the design doc alone; the GUARDRAIL vocabulary is anchored in the architecture narrative, not just in code.

### AC-12 · Pin the clock in staleness-sweep tests and expose a seam in the browser-side staleness label
Strength: Worth exploring
Source: omnigent-ai-omnigent — "Injectable `nowMs` parameter for deterministic testing"
Files: src/adhoc-staleness-flag.js, src/adhoc-staleness-flag.test.js, python/visualize_assets/node-detail.js

Problem:
`adhoc-staleness-flag.js` already accepts an injectable `now` parameter (line 217: `now = Date.now()`), so the seam exists in production code. However, the test file `adhoc-staleness-flag.test.js` never actually exploits it: every call to `sweep()` passes `now: Date.now()` (lines 83, 96, 99, 108, 120, 123), and the `exhaustedTask` helper computes `createdAt` relative to the real clock (`new Date(Date.now() - 2 * 86400000)`). This means any future assertion on exact age thresholds (e.g., "a task exactly at the 7-day boundary is flagged, one one millisecond under is not") would be inherently racy. Separately, `python/visualize_assets/node-detail.js` computes a "Reviewed N days ago" label via a bare `Date.now()` call inside `formatStaleness()` with no injection point, making that display logic untestable in isolation.

Solution:
In `adhoc-staleness-flag.test.js`, replace the `Date.now()` calls with a fixed epoch constant (e.g., `const FIXED_NOW = 1700000000000`) and construct `exhaustedTask`'s `createdAt` relative to that same constant, so every assertion is deterministic. For `node-detail.js`, refactor `formatStaleness(lastReviewedAt, nowMs = Date.now())` to accept an optional clock parameter, mirroring the pattern already in `sweep()`. Because this is browser-side code loaded by the Python visualizer, the parameter can default to `Date.now()` in production while a small Node-based smoke test (or a jsdom harness) can call it with a pinned value to assert the exact "N days ago" string.

Benefits:
Tests become immune to wall-clock drift, CI timezone shifts, and the rare sub-millisecond race between `createdAt` computation and the `now` argument. The `node-detail.js` helper gains a one-line testable seam without changing its runtime behaviour, and the codebase converges on a single, already-proven injection pattern (`now = Date.now()`) rather than ad-hoc `Date.now()` calls scattered across display and logic layers.

### AC-13 · Explicit per-stage gate state (BLOCKED → PENDING → DONE) for the draft/review/apply chain
Strength: Strong
Source: xiaona-ai-agent-tasks — "Dependency-gated unblocking as a pipeline-stage mechanism"
Files: src/review-runner.ps1, docs/local-delegation.md, docs/adr/0017-arch-discovery-pipeline.md, src/prompts.js

Problem:
`docs/local-delegation.md` (line 827) documents that `review-runner.ps1` currently fuses review and apply into a single `claude -p` invocation, and that switching the reviewer to Ornith "necessarily means splitting review from apply into two separate steps." ADR-0017's target architecture confirms the split: `ornith-worker.ps1` → `review-runner.ps1` → `apply-runner.ps1`, with "atomic queue-state transitions" listed as existing machinery. However, the gate between stages is implicit in sequential script execution — there is no per-stage status field in the queue record that records whether a task's review stage is `DONE` or whether its apply stage is still `BLOCKED`. `src/prompts.js` (line 608) describes the pipeline as a "drafting/review/apply queue," but the queue state that `review-runner.ps1` (line 304: "the mandatory review+apply gate for a drafted task") reads and writes does not expose a stage-level enum. The result is that the dependency ("apply may only start after review approves") is enforced by process ordering rather than by data, making it invisible to the dashboard, to crash-resume logic, and to any future consumer that needs to query "which tasks are approved-but-not-yet-applied?"

Solution:
Adapt the two-step dependency-gated unblocking pattern from xiaona-ai-agent-tasks, reduced to agent-manager's fixed three-stage chain (no general `depends_on` graph, no priority sorting, no `created_at` tie-breaking). Each task record in the `agent-pipeline` queue gains a `stages` object: `{ draft: "DONE"|"PENDING"|"BLOCKED", review: "DONE"|"PENDING"|"BLOCKED", apply: "DONE"|"PENDING"|"BLOCKED" }`. At draft time (when `ornith-worker.ps1` enqueues a task), `review` and `apply` are stamped `BLOCKED`. When `review-runner.ps1` completes its majority-vote step and approves, it performs the "sweep-on-completion" step reduced to a single-predecessor check: stamp `review: "DONE"` and flip `apply` from `BLOCKED` to `PENDING` in the same atomic write that records the review verdict. `apply-runner.ps1` then selects only tasks where `stages.apply === "PENDING"`, making the gate a data-level invariant rather than a script-ordering assumption. This is the minimal form of the xiaona pattern: the "check-at-add-time" is the initial `BLOCKED` stamp, and the "sweep-on-completion" is the single `BLOCKED→PENDING` flip after the one predecessor finishes.

Benefits:
Crash-resume becomes unambiguous: if the process dies between `review-runner.ps1` finishing and `apply-runner.ps1` starting, the queue record already shows `review: "DONE", apply: "PENDING"`, so a restart can pick up exactly where it left off without re-running review. The dashboard (`python/dashboard/app.py`, which already greps for pipeline daemons) can surface a "approved, awaiting apply" column by querying the stage enum. Future task types (ADR-0017's `arch_discovery`, any new domain) inherit the gate for free — they only need to set the same three-stage enum at enqueue time, and the unblocking logic in `review-runner.ps1` is domain-agnostic. The implicit "next script in the `.bat` file" coupling is replaced by an explicit, inspectable state transition, reducing the class of bugs where a task is applied without a recorded review approval.

### AC-14 · Provenance tag on stalenessFlag confidence
Strength: Strong
Source: omnigent-ai-omnigent — "Provenance tag on every inferred value"
Files: src/adhoc-staleness-flag.js, src/adhoc-staleness-flag.test.js

Problem:
In `src/adhoc-staleness-flag.js`, the `stalenessFlag` object stamped onto a task carries a `confidence` field whose value is either `'high'` or `'medium'`, but two entirely different code paths both produce `confidence: 'high'`: (1) `classifyStaleTask` assigns high confidence from a deterministic rule (duplicate-of with a merged sibling, already-implemented-strong, invalid-premise) with no model call, and (2) the majority-vote path at lines 277–280 promotes a medium-confidence flag to high when `vote.confident && vote.verdict === 'CONFIRM'`. The test file `src/adhoc-staleness-flag.test.js` confirms both paths: the "sweep stamps a high-confidence flag with no vote" test asserts `t.stalenessFlag.confidence === 'high'` after a pure rule match, and the "CONFIRM promotes to high" test asserts the same `confidence: 'high'` after a model vote. A downstream consumer reading the task JSON (the dashboard at `python/dashboard/app.py`, the queue-watcher at `scripts/queue-watcher.sh`, or a human inspecting `queue/blocked/<id>.json`) sees `confidence: 'high'` and cannot tell whether the codebase *proved* the task is stale or a model *guessed* it is. The `reason` field partially disambiguates the rule, but the confidence level itself—the value a consumer is most likely to act on—carries no provenance.

Solution:
Add a `confidenceSource` field to the `stalenessFlag` object as a three-value enum: `'deterministic-rule'` (set in `classifyStaleTask` when it returns `confidence: 'high'` for duplicate-of / already-implemented-strong / invalid-premise), `'model-vote'` (set in the sweep's CONFIRM-promotion branch at the `vote.confident && vote.verdict === 'CONFIRM'` site, overwriting the flag's confidence to `'high'` and stamping `confidenceSource: 'model-vote'`), and `'heuristic-default'` (set when the flag is stamped at medium confidence with no vote enabled, the current default path where `majorityVote` is never called). The field is written alongside the existing `reason`, `confidence`, and `disposition` fields in the same `Object.assign` / spread that constructs the flag, so no new file or new module is needed—only the three assignment sites in `src/adhoc-staleness-flag.js` gain one extra property. In `src/adhoc-staleness-flag.test.js`, the existing assertions gain one line each: the "sweep stamps a high-confidence flag with no vote" test adds `assert.equal(t.stalenessFlag.confidenceSource, 'deterministic-rule')`; the "vote is OFF by default" test adds `assert.equal(readTask(dir, 'blocked', 'nov-1').stalenessFlag.confidenceSource, 'heuristic-default')`; and the "CONFIRM promotes to high" test adds `assert.equal(readTask(dir2, 'blocked', 'conf-1').stalenessFlag.confidenceSource, 'model-vote')`.

Benefits:
A dashboard operator or a queue-watcher script can now branch on `confidenceSource` to apply different trust levels: a `'deterministic-rule'` high-confidence flag can auto-retire with no human confirmation, while a `'model-vote'` high-confidence flag can be surfaced for a one-click human confirm before the task is archived. This eliminates the current ambiguity where a model's self-assessment (which the codebase's own ADR-0022 notes can produce "opposite verdicts" at the same temperature) is indistinguishable in the stored artifact from a rule that checked file existence and found the target already implemented. The three-value enum also leaves room for a future `'human-override'` source without a schema migration, matching the finding's core principle that a downstream consumer must never silently conflate "authoritative" with "inferred."

### AC-15 · Add confidenceSource provenance tag at all three stamping sites in the source
Strength: Strong
Split-Depth: 1
Files: src/adhoc-staleness-flag.js

Problem:
The stalenessFlag object carries a `confidence` field ('high' or 'medium') but no provenance tag explaining WHERE that confidence came from. A human reading the flag on the dashboard cannot tell whether 'high' means a deterministic rule fired (no model involved) or a model vote promoted it, and 'medium' is always the heuristic-default (vote OFF) path. This makes the flag's epistemic status opaque.

Solution:
Three edits in one file. (1) Extend the `mk` helper inside `classifyStaleTask` to accept a fifth parameter `confidenceSource` and include it in the returned object literal: change `const mk = (reason, disposition, confidence, extra = []) => ({ reason, disposition, confidence, evidence: [...ev, ...extra] })` to `const mk = (reason, disposition, confidence, extra = [], confidenceSource = 'heuristic-default') => ({ reason, disposition, confidence, confidenceSource, evidence: [...ev, ...extra] })`. (2) At the three high-confidence call sites — `return mk('already-implemented', 'retire', 'high')`, `return mk('invalid-premise', 'retire', 'high')`, and `return mk('duplicate-of', 'retire', 'high', [...])` — pass `'deterministic-rule'` as the fifth argument. (3) In the sweep function's CONFIRM-promotion branch (the code path where `vote.confident && vote.verdict === 'CONFIRM'` causes the existing medium-confidence flag to be overwritten to `confidence: 'high'`), also set `confidenceSource: 'model-vote'` on the flag object at the same write site where `confidence` is set to `'high'`. The four medium-confidence `mk` calls (duplicate-of live, decompose-loop, fabrication-repeat, retries-exhausted) need no change because the default parameter value `'heuristic-default'` already covers them.

Benefits:
Every stalenessFlag now carries a three-value enum (`'deterministic-rule'` | `'model-vote'` | `'heuristic-default'`) that tells the dashboard and any downstream consumer exactly how the confidence was derived, without changing the existing `confidence` value, `reason`, or `disposition` fields.

### AC-16 · Assert confidenceSource in all affected test cases
Strength: Strong
Split-Depth: 1
Files: src/adhoc-staleness-flag.test.js
Depends-On: AC-15

Problem:
The test file exercises every confidence path (high deterministic, medium heuristic-default, and vote-promoted high) but never asserts the new `confidenceSource` field, so a regression that drops or mislabels the provenance tag would pass silently.

Solution:
Add one `assert.equal` line per relevant test case, each checking `confidenceSource` against the correct enum value for that path: (a) In the test named 'already-implemented-strong -> retire / high', after the existing `assert.equal(strong.confidence, 'high')` line, add `assert.equal(strong.confidenceSource, 'deterministic-rule');`. (b) In the test named 'invalid-premise -> retire / high', after `assert.equal(f.confidence, 'high')`, add `assert.equal(f.confidenceSource, 'deterministic-rule');`. (c) In the test named 'duplicate of an already-done task -> retire / high; of a live task -> medium', after `assert.equal(done.confidence, 'high')` add `assert.equal(done.confidenceSource, 'deterministic-rule');` and after `assert.equal(live.confidence, 'medium')` add `assert.equal(live.confidenceSource, 'heuristic-default');`. (d) In the test named 'decompose-loop -> re-scope / medium', after `assert.equal(f.confidence, 'medium')`, add `assert.equal(f.confidenceSource, 'heuristic-default');`. (e) In the test named 'retries-exhausted only -> capability-ceiling / medium', after `assert.equal(f.confidence, 'medium')`, add `assert.equal(f.confidenceSource, 'heuristic-default');`. (f) In the test named 'vote is OFF by default -- a medium candidate is stamped directly, no majorityVote call', after `assert.equal(readTask(dir, 'blocked', 'nov-1').stalenessFlag.confidence, 'medium')`, add `assert.equal(readTask(dir, 'blocked', 'nov-1').stalenessFlag.confidenceSource, 'heuristic-default');`. (g) In the test named 'with the vote enabled: DENY drops the flag + Keep cooldown; CONFIRM promotes to high', after `assert.equal(readTask(dir2, 'blocked', 'conf-1').stalenessFlag.confidence, 'high')`, add `assert.equal(readTask(dir2, 'blocked', 'conf-1').stalenessFlag.confidenceSource, 'model-vote');`. CRITICAL: the 'vote is OFF by default' test (f) must assert `'heuristic-default'`, NOT `'deterministic-rule'` — that path is the medium-confidence stamp with no model involvement, which is the third value of the enum.

Benefits:
All three enum values are now pinned by tests, so any future refactor that accidentally drops, renames, or misassigns the provenance tag will fail immediately in CI rather than silently corrupting the dashboard's confidence display.

### AC-17 · Latest-decisive-verdict-per-reviewer aggregation for the majority-vote review gate
Strength: Worth exploring
Source: microsoft-agent-framework — "Latest-decisive-verdict-per-reviewer aggregation for majority-vote gate"
Files: src/review-runner.ps1, src/review-task.js, src/task-sources.js, docs/adr/0022-core-is-a-platform-plugins-define-the-work.md

Problem:
ADR 0022 commits agent-manager to a "majority-vote review gate" whose verdicts are emitted in the GUARDRAIL span vocabulary (`span.kind`, `policy.name`, `policy.phase`, `policy.action`, `policy.reason`) and whose aggregation is explicitly "deterministic (no-LLM)." In practice, `review-task.js` builds a single-pass verdict prompt via `buildVerdictPrompt` (the "You are a review gate in an unattended pipeline… VERDICT ONLY" instruction at line 176), and `review-runner.ps1` consumes that verdict to gate a real state transition (`approved -> apply-runner`, line 93). `task-sources.js` (line 1318) supplies per-source review-gate guidance that `buildVerdictPrompt` reads. However, when a task is re-reviewed after a revision—producing a second or third verdict from the same reviewer—there is no documented, deterministic rule in these files for which verdicts survive into the majority tally. The current flow appears to treat each pass as an independent single-verdict event, so a stale "reject" from pass 1 can still count alongside a fresh "approve" from pass 2, muddying the majority count and making the gate's outcome depend on pass ordering rather than on the reviewer's most recent position.

Solution:
Adapt the `latestDecisiveReviews` pattern from the source finding into agent-manager's own vocabulary. Concretely, in the aggregation step that `review-runner.ps1` performs before comparing the verdict tally to the quorum threshold (the block around line 93 where the verdict gates the `approved -> apply-runner` transition), insert a deterministic pre-filter: (1) group all verdict records for the task by reviewer identity; (2) within each group, sort by the review-pass timestamp; (3) retain only the most recent verdict whose `policy.action` is in the "decisive" set—defined for agent-manager as the GUARDRAIL span actions that actually change state (`approve`, `reject`, `escalate`), excluding non-decisive actions like `acknowledge` or `info`; (4) if a reviewer's latest verdict is non-decisive, fall back to the most recent decisive one before it. The tie-breaking rule (equal approve/reject counts after filtering) should default to the conservative outcome—block the transition and emit a `policy.reason` of `"tie"` in the GUARDRAIL span—matching the "deterministic (no-LLM)" guarantee in ADR 0022. `review-task.js`'s `buildVerdictPrompt` should be extended to tag each emitted verdict with a monotonically increasing `review.pass` integer so the aggregation step has a reliable sort key, and `task-sources.js`'s per-source guidance (line 1318) should document which `policy.action` values count as decisive for that source type so the filter is not hard-coded to a single vocabulary.

Benefits:
The majority-vote gate becomes order-independent: re-reviewing a task no longer risks a stale verdict skewing the tally, and the deterministic pre-filter satisfies the "no-LLM" aggregation promise in ADR 0022 without introducing a new runtime dependency. Reviewers get a clear contract—only their latest decisive call counts—reducing confusion when a task bounces through multiple review passes. The conservative tie-break (block on tie) aligns with the unattended-pipeline safety posture already encoded in the "VERDICT ONLY" prompt in both `review-task.js` and `review-runner.ps1`, and the per-source decisive-action list in `task-sources.js` keeps the rule extensible as new GUARDRAIL span actions are introduced.

### AC-18 · Prepare-then-apply version handshake for branch preparation
Strength: Strong
Source: builderio-agent-native — "Prepare-then-apply handshake with a returned version token"
Files: src/agentic-draft-common.js, src/apply-branch-prep-route.js

Problem:
In agent-manager, `src/apply-branch-prep-route.js`'s `prepareApplyBranch()` performs git branch preparation (resetToMain, deleteBranch, createBranch, or prepareStackedBranch) but does not capture a version token of the target state before the apply step runs. Between the prepare step and when `applyPartialDiff` in `src/agentic-draft-common.js` actually writes the diff, the underlying branch or worktree could change — especially in stacked-branch scenarios where seq 2+ rides on top of seq 1's commits. The existing code already handles dirty-tree cases (quarantineDirtyTree, assertCleanTree) and checks for unmerged remote work (remoteHasUnmergedWork), but there is no explicit version handshake: the prepare step snapshots the state, returns a hash or mtime, and the apply step rejects if the target has moved on. Without this, a late local-model draft or a concurrent apply could clobber a newer accepted change.

Solution:
Adapt the prepare-then-apply pattern by having `prepareApplyBranch()` capture a version token (the HEAD SHA of the target branch) and return it alongside the branch metadata. The apply step (in `applyPartialDiff` or the caller) then verifies the token matches before applying. If the token has changed, the apply is rejected with a clear message indicating the target moved. This mirrors builderio-agent-native's pattern where `prepareRestore` flushes and returns an `updatedAt` stamp, and `applyRestore` uses that stamp as the expected version. In agent-manager, the token would be the HEAD SHA of the target branch (or main, for non-stacked applies), captured at prepare time and verified at apply time.

Benefits:
Prevents silent clobbering of newer changes by stale drafts, especially in stacked-branch workflows where seq 2+ depends on seq 1's commits. Makes the prepare-apply boundary explicit and self-healing: if the target moves, the apply fails fast with a clear reason rather than producing a corrupted or inconsistent state. Aligns with the existing quarantine and clean-tree guards by adding a version-level check.

NOTE: The CRITIQUE section concluded "NO ISSUES FOUND" — no flagged problems were present, so the draft was reproduced unchanged.

### AC-19 · Stage name allowlist predicate
Strength: Worth exploring
Source: builderio-agent-native — "Single exported allowlist predicate, tested in isolation"
Files: src/workflow-graph.js

Problem:
The `STAGE_NAMES` array in `src/workflow-graph.js` enumerates the five valid stage names (`orient`, `plan`, `implement`, `review`, `apply`) and is used internally to build a deterministic pipeline graph. However, if agent-manager ever needs to accept a stage name from an external source — a CLI argument, a config file, a workflow overlay, or LLM output — there is no exported predicate to validate that the name is known. Without such a predicate, unknown or hallucinated stage names would either crash the graph builder or be silently ignored, making failures hard to diagnose.

Solution:
Derive a `Set` from `STAGE_NAMES` and export a single `isKnownStage(name)` predicate from `src/workflow-graph.js`. Every consumer that receives a free-form stage name (from CLI args, config, workflow overlays, or LLM output) calls this predicate before using the name. Unknown values fail closed with a clear warning rather than being silently dropped or causing a runtime error. Tests would be written with `node:test` to verify the predicate in isolation.

Benefits:
One source of truth for valid stage names, consistent validation across all consumers, and clear failure modes when unknown stage names are encountered. This makes the system more robust against configuration errors, CLI typos, and LLM hallucinations.

### AC-20 · Prepare-then-apply version handshake for branch preparation
Strength: Strong
Source: builderio-agent-native — "Prepare-then-apply handshake with a returned version token"
Files: src/agentic-draft-common.js, src/apply-branch-prep-route.js

Problem:
In agent-manager, `src/apply-branch-prep-route.js`'s `prepareApplyBranch()` performs git branch preparation (resetToMain, deleteBranch, createBranch, or prepareStackedBranch) but does not capture a version token of the target state before the apply step runs. Between the prepare step and when `applyPartialDiff` in `src/agentic-draft-common.js` actually writes the diff, the underlying branch or worktree could change — especially in stacked-branch scenarios where seq 2+ rides on top of seq 1's commits. The existing code already handles dirty-tree cases (quarantineDirtyTree, assertCleanTree) and checks for unmerged remote work (remoteHasUnmergedWork), but there is no explicit version handshake: the prepare step snapshots the state, returns a hash or mtime, and the apply step rejects if the target has moved on. Without this, a late local-model draft or a concurrent apply could clobber a newer accepted change.

Solution:
Adapt the prepare-then-apply pattern by having `prepareApplyBranch()` capture a version token (the HEAD SHA of the target branch) and return it alongside the branch metadata. The apply step (in `applyPartialDiff` or the caller) then verifies the token matches before applying. If the token has changed, the apply is rejected with a clear message indicating the target moved. This mirrors builderio-agent-native's pattern where `prepareRestore` flushes and returns an `updatedAt` stamp, and `applyRestore` uses that stamp as the expected version. In agent-manager, the token would be the HEAD SHA of the target branch (or main, for non-stacked applies), captured at prepare time and verified at apply time.

Benefits:
Prevents silent clobbering of newer changes by stale drafts, especially in stacked-branch workflows where seq 2+ depends on seq 1's commits. Makes the prepare-apply boundary explicit and self-healing: if the target moves, the apply fails fast with a clear reason rather than producing a corrupted or inconsistent state. Aligns with the existing quarantine and clean-tree guards by adding a version-level check.

### AC-21 · Slice-scoped apply with harness-side splice
Strength: Strong
Source: aider-ai-aider — "Scoped editable slice with deterministic splice-back"
Files: src/apply-adhoc-diff.test.js, src/apply-retry-lock.test.js

Problem:
The agent-manager's apply surface currently treats the diff as a whole and lets the worker write into the working tree directly. Two real code paths show the risk: `apply-adhoc-diff.test.js` exercises a "real diff whose hunk header line-count is wrong" case that had to be hard-coded as a regression test for a 2026-08-18 "corrupt patch" incident, meaning the production apply path has already been burned by a malformed diff reaching `git apply`; and `apply-retry-lock.test.js` distinguishes lock failures (re-apply the approved draft, keep `rawDiff`/`implementResponse`/`planResponse`, do not burn `applyRetryCount`) from content failures like "patch does not apply: hunk #1 failed at 12" (redraft, burn `applyRetryCount`). That split is exactly the kind of boundary the aider finding protects: the harness decides what counts as a safe re-apply vs. a redraft, and the worker itself is never trusted to make that call. Today the worker is the one producing the diff the harness later judges, so a weak or adversarial model can smuggle in edits outside the intended region, and the harness only notices after damage is done.

Solution:
Adapt the aider pattern at the harness level in the apply flow that already owns `rawDiff`/`implementResponse`/`planResponse` (the same fields `apply-retry-lock.test.js` preserves across re-apply). Before handing the diff to `git apply`, the harness extracts only the relevant slice of the target file into a temp file, gives the task log plus the diff to the model as read-only inputs, and splices the edited slice back between the untouched head and tail. Concretely: (1) parse the diff to identify the editable region; (2) write the head, slice, and tail to a temp file where only the slice is exposed to the worker; (3) after the worker returns, validate the splice by re-reading the head and tail and confirming the old lines are byte-identical; (4) if validation fails or the worker exits abnormally, fail the apply step immediately rather than silently splicing back whatever the worker produced. This adapts the aider finding's key insight — limit what a weak local model can damage by giving it a small window — to agent-manager's existing approved-draft pipeline, where `rawDiff` is already the source of truth and the retry classification in `apply-retry-lock.test.js` already treats the approved draft as immutable for infra failures.

Benefits:
- Cuts the blast radius of a malformed or adversarial diff: the worker can only touch the slice, so a "corrupt patch" incident like the one already in `apply-adhoc-diff.test.js` cannot rewrite unrelated content.
- Makes the harness the authority on what counts as a safe re-apply vs. redraft, matching the classification already encoded in `apply-retry-lock.test.js` but removing the worker's ability to subvert it.
- Validates the splice before it lands, so a worker exit that the current code would silently splice back is now caught and fails the step.
- Keeps context short for the model, which reduces the chance of the kind of hunk-header/body mismatch that triggered the 2026-08-18 incident in the first place.

### AC-22 · Word-boundary truncation for brain-dump task titles
Strength: Strong
Source: builderio-agent-native — "buildPlanMetaDescription word-boundary truncation helper"
Files: python/dashboard/routes/brain_dump.py

Problem:
In `python/dashboard/routes/brain_dump.py`, the `api_brain_dump_prioritize` endpoint mints a task title with `"title": entry["rawText"][:120]` — a hard 120-character slice with no word-boundary protection, no ellipsis, and no whitespace normalization. LLM-written or copy-pasted brain-dump entries routinely contain trailing spaces, internal newlines, or mid-word breaks at the 120th character, so the resulting title lands as a garbled fragment (e.g. `"edit src/main.py and the thing abou"` or `"fix the\nbug in x"`). The same file also concatenates human-readable descriptions in abort calls like `abort(409, description="Process now was not run: " + "; ".join(reasons) + ' -- send {"force": true} to queue it anyway')` where a long `reasons` list can exceed display widths, but the title truncation is the canonical case the original finding was built to solve.

Solution:
Extract a small `truncateForLabel(text, limit, opts)` helper (modeled on `buildPlanMetaDescription` but adapted for Python): it first collapses internal whitespace (newlines, tabs, multiple spaces) into single spaces via a regex, then if the result exceeds `limit`, walks backward from `limit` to the last space and slices there, appending `…`. The 120-character constant in `brain_dump.py` becomes a named limit (e.g. `TITLE_CHAR_LIMIT = 120`) pulled from a config or env var so the dashboard display width drives it, not an SEO heuristic. Replace `entry["rawText"][:120]` with `truncateForLabel(entry["rawText"], TITLE_CHAR_LIMIT)`. The abort-description concatenation in the same file can also route through the helper with a wider limit, so multi-reason abort messages don't silently overflow the dashboard error toast.

Benefits:
Titles in the queue no longer break mid-word, so the Brain Dump tab and downstream task lists render cleanly without truncation artifacts. The whitespace collapse handles LLM-written entries that include stray newlines or indentation. The named limit makes it trivial to retune per-display without hunting for magic numbers, and the shared helper eliminates any future ad-hoc `[:N]` slices that would reintroduce the same problem in other routes.

### AC-23 · Pre-queue source eligibility gate
Strength: Strong
Source: builderio-agent-native — "Pre-process gate that fails closed before work is queued"
Files: src/lib/task-state.js, src/node-claim.js

Problem:
In `src/node-claim.js`, the `claimNext` function filters tasks by `allowedSources` (via `filterSources(env)`) only when iterating through already-queued tasks to find claimable ones. Tasks are written to `queue/pending` or `queue/adhoc` subdirectories without first validating whether their source is in the allowed list. This means ineligible tasks can be queued, consume disk space, and only get filtered out later during claiming with a `not-eligible-for-node` skip reason. The gate runs too late: after queuing, not before.

Solution:
Add a pre-queue validation step (adapted from the original finding's `beforeMailIntegrationProcess` pattern) that checks `allowedSources` before a task is written to the queue. This gate should return a handled/not-handled result with a specific reason (e.g., `source-not-allowed`) and enrich the request with the verified identity. Tasks that fail this gate are rejected immediately, before any local-model worker or queue processing is involved. The gate should be placed at the front of the queuing path, not inside `claimNext`.

Benefits:
Ineligible tasks are rejected immediately with a clear reason, saving disk I/O, queue space, and downstream filtering work. The gate also enriches the request with verified identity, making it easier to debug source-related rejections. This matches the original finding's pattern of failing closed before work proceeds.

### AC-24 · Queue-state restore with position-preserving rollback
Strength: Strong
Source: builderio-agent-native — "Optimistic remove with index-preserving rollback"
Files: src/abandoned-recheck.js, src/abandoned-recheck.test.js, src/task-sources.js

Problem:
When a task record is moved out of an open queue state (e.g., `queue/review/` to `queue/done/`) during a slow local-model call or a dashboard action, the system currently has no guarantee that a failed action can restore the task to its original position. The abandoned-recheck loop in `src/abandoned-recheck.js` handles the "branch gone, work lost" case with `restoreRecord` and `shared-branch-restore.js`, but that is a git-branch recovery path, not a queue-state rollback path. When `queue/review/` holds a task and the reviewer's apply action fails mid-flight, the task record may already be written to `queue/done/` or `queue/blocked/`, leaving the queue in an inconsistent state where the task is "lost" between states. The `taskIdExistsInQueue` primitive in `.vendor-core/agent-manager/src/task-sources.js` can detect the absence, but there is no mechanism to reinsert the task at its original index or to snapshot the pre-action state for rollback. This causes flicker in the dashboard's Job List and requires manual intervention to recover tasks that should be restored to their previous queue position.

Solution:
Adapt the optimistic-remove pattern by having the queue-move operation (e.g., `queueAdhocTask` or the dashboard's apply route) snapshot the task's current state and position before the move, then on error reinsert the task at its original index clamped to the current queue length. The snapshot should record `{queueState, index, taskId}` for each affected queue, similar to the `{queryKey, form, index}` shape from the original finding. On error, the rollback logic checks if the task is already present in the target state (a background refetch may have landed between mutate and error), and if not, reinserts it at the original index. The `restoreRecord` function in `src/abandoned-recheck.js` already handles the "restore to approved/" pattern for shared-branch cases; this can be generalized to queue-state restoration by treating the queue state as the "branch" to restore. The test in `src/abandoned-recheck.test.js` for `HUB0018-01` (restoring a stacked task to `queue/approved/`) demonstrates the rollback shape with a deferred promise; this test pattern should be extended to cover queue-state rollback with a similar assertion that the task is back in its original queue state after a failed action.

Benefits:
The queue no longer flickers during slow local-model calls or dashboard actions, and failed actions automatically restore tasks to their original position without manual intervention. This eliminates the "lost task" state where a task is neither in an open queue nor properly completed, reducing the need for operator recovery. The index-preserving rollback ensures that task ordering is maintained across failures, which is critical for priority-based scheduling in the queue. The pattern is testable with the same deferred-promise shape used in `src/abandoned-recheck.test.js`, making it easy to verify rollback behavior without spinning up a full pipeline.

### AC-25 · Distinguish failure modes in _all_lots with distinct error payloads
Strength: Strong
Source: anomalyco-opencode — "Narrow structural client interface with distinct, ID-bearing errors"
Files: Docs/OBSERVABILITY_FIX_CANDIDATES.md

Problem:
The `_all_lots` call in `purchases_overview` wraps its database fetch and date-filter in a bare `try/except Exception` that discards the exception entirely and returns an identical `{"available": false, "lots": []}` payload for every failure mode. An operator cannot distinguish a missing `ebay_lot` table (expected during a partial migration) from a `TypeError` on a malformed date field (a real data bug) or a `KeyError` on a bad lot dict. All distinct failure modes collapse into one indistinguishable signal, forcing ad-hoc instrumentation in production.

Solution:
Adapt the pattern from the original finding—where `fetchSessionExport` throws separate errors with IDs for "Session not found" and "Failed to load messages"—by returning the exception class and message alongside the degraded payload. In the `except Exception as e` branch, keep `lots, available = [], False` and also record `books_error = f"{type(e).__name__}: {e}"`; return it in the payload as `books_error` next to `books_available`, and surface it in the UI message at `ui/index.html` ("The Books data could not be read"). The graceful-degradation contract (`available=False`, empty list) is preserved so no caller changes are needed, but every distinct failure mode now produces a distinguishable response.

Benefits:
Once deployed, any failure in the lots-fetching path returns the exception class and message. An operator or the owner looking at a `{"available": false}` response can immediately see whether it was `sqlite3.OperationalError: no such table: ebay_lot` (expected during a partial migration) or `TypeError: '>=' not supported between instances of str and datetime.date` (a real data bug). Every distinct failure mode is no longer indistinguishable, eliminating the need for ad-hoc debugging sessions.

### AC-26 · Adversarial input tables for every validator
Strength: Strong
Source: builderio-agent-native — "Table of adversarial inputs run through every validator"
Files: src/lib/task-images.test.js, src/model-size.test.js, src/node-code-gate.test.js

Problem:
Each validator in agent-manager already has its own narrow bad-input test, but the tests are isolated to the function they cover. src/lib/task-images.test.js has one test that exercises malformed imagePaths; src/model-size.test.js has one test for smallestModelSize with empty/bad input; src/node-code-gate.test.js has one test for bad bundle paths, branch-like args, and short SHAs. There is no shared fixture of adversarial inputs that every validator must reject. When a new validator is added, the convention of "write a bad-input test" is easy to skip, and the original finding shows that even established codebases miss edge cases like embedded newlines, trailing whitespace, and `..` escapes until they are explicitly enumerated.

Solution:
Create a single shared file (e.g. src/lib/adversarial-inputs.test.js) that exports a table of known-bad model outputs: paths with embedded newlines, trailing whitespace, `..` escapes, null bytes, and other injection vectors. Every validator in agent-manager imports this table and runs its predicate over each entry, asserting rejection. This mirrors the original finding's approach of a table of near-miss inputs that the resolver and boolean predicate must both reject. The table is the single source of truth for what constitutes bad input across all validators.

Benefits:
New validators inherit the adversarial test table automatically, reducing the chance that a validator is added without bad-input coverage. The table surfaces edge cases that individual tests might miss (e.g. a path validator that handles `..` but not embedded newlines). Maintenance is centralized: adding a new adversarial input requires updating one file, and all validators immediately benefit.

### AC-27 · Content hash verification before adhoc diff commit
Strength: Strong
Source: builderio-agent-native — "Verify content hashes before committing"
Files: src/apply-adhoc-diff.js, src/apply-adhoc-diff.test.js

Problem:
The `applyAdhocDiff` function applies a unified diff to the repository and stages the resulting files, but there is no verification that the bytes actually written to the working tree match the bytes that were reviewed and approved during the majority-vote step. Between approval and apply time, a worker, a concurrent user, or a race condition could modify the file on disk, meaning the commit could contain content that was never voted on. The test file shows the function handles renames and content changes correctly in happy paths, but the absence of a hash check means there is no fail-closed guarantee that the applied bytes equal the approved bytes.

Solution:
After `applyAdhocDiff` computes the staged files and before the final commit, compute the sha256 of each staged file's current content and compare it against the hashes recorded at approval time. If any file's hash mismatches or is missing from the approval record, abort the commit and return an error indicating which files failed verification. This mirrors the `createCheckpoint` pattern from the source finding but adapted for the adhoc diff workflow: record hashes when the review approves, then verify at apply time. The verification should be integrated into the commit flow within `apply-adhoc-diff.js`, likely near where `git add` and `git commit` are invoked.

Benefits:
Ensures the applied bytes are exactly the bytes reviewers voted on, preventing silent content substitution between approval and commit. Provides a fail-closed safety guarantee without requiring changes to the review system or the diff application logic. Independent of other project components, so it can be added incrementally with tests in the existing test file.

### AC-28 · Assert the repeatedBlocker rejection path in requeue_blocked_task tests
Strength: Strong
Source: builderio-agent-native — "Assert the rejection path, not only the happy path"
Files: src/local-tool-client.js, src/reject-retry-check.test.js, scripts/local-worker-borrow.test.js

Problem:
The `requeue_blocked_task` function in `src/local-tool-client.js` documents a critical safety guard: when a `repeatedBlocker` match is detected (the same rejection reason recurring), the system must tell the human plainly and ask before retrying with `force:true`, never silently forcing it. However, `src/reject-retry-check.test.js` and `scripts/local-worker-borrow.test.js` only test the happy-path requeue scenario (clearing stale state, incrementing `localRejectCount`, moving from blocked/ to pending/). There is no test asserting that a repeated rejection reason triggers the `repeatedBlocker` detection and that the function refuses to silently force a retry without explicit `force:true`. This leaves a gap where a gate could silently accept a forced retry even when the blocker is recurring, contradicting the documented safety contract.

Solution:
Add a test case to `src/reject-retry-check.test.js` that simulates a task with a `repeatedBlocker` match (same `blockedReason` as a prior attempt) and asserts that `requeue_blocked_task` reports the repeated blocker and requires `force:true` to proceed. The test should verify that calling without `force:true` returns a rejection status or error indicating the repeated blocker, while calling with `force:true` after the human confirms proceeds with the retry. This mirrors the original finding's approach of asserting the rejection path with a specific asserted reason, catching a gate that silently accepts everything.

Benefits:
Validates the documented safety contract for `requeue_blocked_task`, ensuring that recurring blockers are properly detected and that silent forced retries cannot occur without explicit human confirmation. This catches a gate that silently accepts a repeated rejection, preventing tasks from being retried indefinitely against the same blocker and ensuring the human is informed of the pattern before any force action.

### AC-29 · Adversarial input handling in repo registration and command allowlist validation
Strength: Strong
Source: builderio-agent-native — "Adversarial lookalike and bypass tables for allowlist checks"
Files: python/dashboard/routes/internal_chat.py

Problem:
The repo registration route constructs `pipeline_dir = repo_root + "-pipeline"` using simple string concatenation after `os.path.normpath(os.path.abspath(raw_path))`, and the command runner delegates to `chat_command_runner.run_approved` which "re-validates the allowlist, the kill switch and the confirmation's age itself". Neither location exercises adversarial near-miss inputs: sibling-prefix paths (`/repo-evil` vs `/repo`), `..` segments that slip through normpath edge cases, symlinks that escape the repo boundary, or non-string/empty inputs that could bypass fail-closed logic. The allowlist validation in `chat_command_runner` is a critical security boundary but has no visible test coverage for lookalike command names or scheme-based bypasses.

Solution:
Write node:test tables (or Python equivalent) that exercise the allowlist and path containment with adversarial inputs: for repo registration, test `/repo-evil` vs `/repo`, absolute vs relative paths, `..` segments, symlinks pointing outside the repo, and empty/non-string `path` values. For the command allowlist, test near-miss command names (`git-evil` vs `git`), embedded credentials in URLs, `javascript:`/`file:` schemes in arguments, and non-string argv inputs. Ensure both checks fail closed on unexpected input types or edge cases from local model output.

Benefits:
Closes a security gap in the operator-facing chat plugin by ensuring adversarial inputs cannot bypass repo containment or command allowlists. The fail-closed behavior protects against malformed or malicious local model output that could otherwise exploit string concatenation or allowlist matching edge cases.

NOTE: The independent review found no issues with the original draft, so no corrections were applied.

### AC-30 · Strict review-vote extraction in task-record summary
Strength: Strong

**Strength:** Strong  
**Source:** builderio-agent-native — "Tolerant row extractor for parsing model output"  
**Files:** `python/dashboard/app_branch_helpers.py`, `python/dashboard/test_unmerged_branch_task_log.py`

**Problem:**  
`_summarize_task_record` in `app_branch_helpers.py` extracts the review-vote line by iterating history in reverse and requiring BOTH an "approved" stage AND a non-empty `detail` field. Any approved-stage entry whose `detail` is missing, or whose stage key is spelled differently (e.g. "reviewed"), is silently dropped. The Unmerged Branches modal then shows no review-vote line at all, and operators have no signal that a vote was malformed rather than absent -- the same silent-drop hazard the original finding flags for row extractors, where fallback defaults suit UI display but must not be used for decisions about applying changes.

**Solution:**  
Replace the two-condition filter with a single-stage filter that accepts any approved-stage entry, then log and surface malformed rows explicitly. Add a `_extract_review_votes(history)` helper that returns a list of `(stage, detail_or_none, malformed)` tuples, where `malformed` is `True` when `detail` is missing or the stage key is unrecognized. This preserves malformed entries as abstentions/failures rather than dropping them. `_summarize_task_record` uses the helper to:

1. Set `reviewVotes` to the first non-malformed vote's `detail`, or `None` if all votes are malformed.
2. Set `reviewVoteCount` to the total number of votes (valid + malformed).
3. Set `reviewVoteAbstentions` to the count of malformed votes (treated as abstentions/failures per the source finding).
4. Set `reviewVoteIssues` to a list of issue strings (e.g. `["approved entry at history[3] missing detail"]`) when any malformed entries exist.

The helper signature is `(stage, detail_or_none, malformed)` — the `source` parameter from the original draft was removed as unexplained and unnecessary. The `malformed` boolean is explicit in the tuple, resolving the inconsistency between the signature and the description.

**Backward compatibility:**  
- `reviewVotes` retains its `None`-for-no-vote semantics, but now `None` unambiguously means "all votes malformed or absent" rather than "no vote recorded."
- `reviewVoteCount` and `reviewVoteAbstentions` are new fields, always present (even when zero), so callers can detect malformed votes without checking `reviewVoteIssues`.
- `reviewVoteIssues` is only populated when issues exist, matching the original draft's approach.

**Test coverage in `test_unmerged_branch_task_log.py`:**  
1. **Missing detail:** Approved entry with no `detail` field → `malformed=True`, counted as abstention, `reviewVoteIssues` populated.
2. **Alternate stage spelling:** Entry with `stage="reviewed"` instead of `"approved"` → `malformed=True`, counted as abstention.
3. **Mixed valid/malformed:** One valid vote and one malformed vote → `reviewVotes` set to valid vote, `reviewVoteCount=2`, `reviewVoteAbstentions=1`, `reviewVoteIssues` populated.
4. **All malformed:** All approved entries missing `detail` → `reviewVotes=None`, `reviewVoteCount=N`, `reviewVoteAbstentions=N`, `reviewVoteIssues` populated.
5. **Multiple valid votes:** Multiple approved entries with `detail` → `reviewVotes` set to first non-malformed vote, `reviewVoteCount` reflects total, `reviewVoteAbstentions=0`.

**Benefits:**  
Operators see exactly which review votes were received, which are malformed, and how many total votes were cast — instead of a blank line that could mean either outcome. Downstream code that acts on `reviewVotes` can no longer misread "no vote recorded" for "vote recorded but malformed," closing the silent-drop path the original finding identifies. Malformed votes are explicitly counted as abstentions/failures, preventing "majorities computed over fewer votes unnoticed" as the source finding requires. The helper is pure and independently testable.

NOTE: The reviewer's final "NO ISSUES FOUND" conclusion contradicts their own detailed critique and appears to be an error; all seven flagged problems were addressed in this corrected draft.

### AC-31 · Add reversible history record to task file moves
Strength: Strong
Source: bytedance-deer-flow — "Locked validate-scan-write-audit sequence with reversible history record"
Files: scripts/apply-task.sh

Problem:
When `scripts/apply-task.sh` moves a task record between directories (queue → done, queue → blocked, queue → awaiting-confirm, queue → coordinating) via `move_task_file_locked()`, it does so without recording the previous state or the reason for the move in a way that enables reversal. The `report_id_mismatch()` function only logs a warning when the file name and task id disagree -- it doesn't create a reversible record. This means the system has no audit trail for task lifecycle transitions, making debugging failed applies or recovering from incorrect routing difficult without external logs.

Solution:
Extend `move_task_file_locked()` in `scripts/apply-task.sh` to append a history entry to the task record AFTER the move, capturing the previous directory, the new directory, timestamp, and the task's state at the time of the move. This mirrors the original finding's "validate-scan-write-audit" sequence: validate the move is legal, scan the current state, perform the write/move, then append a history record with the prev/new content -- all under the existing per-task lock. The history entry should include enough context (prev directory, new directory, reason from the calling code, task id) to enable reversal: a future `undo_task_move()` function could read the last history entry and move the file back to its previous directory. This adds reversibility without git, similar to the original finding's approach.

Benefits:
Every task lifecycle transition becomes auditable and reversible. Operators can trace why a task was moved to `BLOCKED_DIR` vs `DONE_DIR`, recover from incorrect routing by reading the history entry, and debug race conditions more easily. The per-task lock already exists, so the addition is minimal -- just appending a JSON history entry after the `mv`. This aligns with the original finding's pattern of making local-model worker outputs traceable and recoverable.

NOTE: The critique identified a real structural mismatch (history should be appended after the move, not before, to capture prev/new content) but concluded "NO ISSUES FOUND" -- I applied the fix rather than leaving the draft unchanged.

### AC-36 · Queue restart-recovery and idempotency regression tests
Strength: Strong
Source: bytedance-deer-flow — "Restart and recreation regression tests for persisted queue state"
Files: src/abandoned-recheck.js, src/abandoned-recheck.test.js, src/task-disposition.js, src/task-history.js, src/shared-branch-restore.js, src/branch-removal-ledger.js

Problem:
Agent Manager's queue is filesystem-persistent (queue/pending/, queue/done/, queue/drafting/, etc.) with state files like `abandoned-recheck-state.json` tracking abandoned IDs, last-checked timestamps, and scan watermarks. The abandoned-recheck loop in `src/abandoned-recheck.js` loads state, scans done/, and persists updates -- but there are no regression tests proving that (a) a worker restart against the same persisted queue preserves terminal dispositions (applied, rejected, evicted) and does not reprocess them, and (b) completion marks keyed on task IDs do not accidentally settle a later occurrence when local models or retries repeat IDs. The existing test suite (`src/abandoned-recheck.test.js`) covers the abandoned-recheck logic itself but does not exercise the broader queue-state survival guarantee that the bytedance-deer-flow finding targets.

Solution:
Add two regression tests to `src/abandoned-recheck.test.js` (or a new test file for queue-state integrity):

1. `test_queue_state_survives_worker_restart`: Write records to queue/pending/, move some to queue/done/ with terminal dispositions (applied, rejected, evicted), create an `abandoned-recheck-state.json` with abandoned IDs and a scan watermark, then simulate a "restart" by re-running `recheckAbandoned` against the same pipeline directory. Assert that: (a) records in queue/done/ retain their terminal dispositions unchanged, (b) abandoned IDs in the state file are not re-checked within the TTL window, (c) the scan watermark advances only for newly-touched files, and (d) no record is revived from a terminal state.

2. `test_completion_mark_idempotency_on_repeated_id`: Simulate a scenario where a task ID is reused (e.g., a local model retry generates the same ID). File two records with the same `id` but different `rawText` and timestamps, one in queue/drafting/ and one in queue/done/. Run the abandoned-recheck and any relevant completion-mark logic. Assert that the completion mark (or any deduplication key) is tied to the occurrence (e.g., `id + mtime` or `id + rawDiffHash`) rather than the bare ID, so the second record does not incorrectly settle or overwrite the first.

Both tests should use the existing `pipeline()` helper to create isolated temp directories and the `put`/`read` helpers for queue manipulation. The abandoned-recheck state file should be verified to persist correctly across the simulated restart.

Benefits:
- Prevents silent reprocessing of terminal tasks after worker crashes or restarts, which could cause duplicate work, corrupted state, or lost progress.
- Guards against ID-reuse hazards in local-model workflows where retries or parallel calls generate the same task ID, ensuring completion marks are occurrence-aware.
- Provides a regression baseline for future queue-state changes (e.g., new terminal dispositions, state file format migrations) so operators can verify survival guarantees hold.
- Aligns agent-manager's queue integrity with the bytedance-deer-flow pattern of explicit restart-recovery testing, which caught real bugs in persisted queue systems.

### AC-20 · Prepare-then-apply version handshake for branch preparation
Strength: Strong
Source: git-version-handshake-pattern — "Verify target state hasn't changed between preparation and application"
Files: src/apply-branch-prep-route.js, src/agentic-draft-common.js, src/apply-task.js

Problem:
`prepareApplyBranch()` in `src/apply-branch-prep-route.js` prepares a git branch (resetToMain, deleteBranch, createBranch, or prepareStackedBranch) and returns branch metadata, but does not capture a version token. `applyPartialDiff()` in `src/agentic-draft-common.js` applies a diff to a worktree without verifying the target branch state hasn't changed between preparation and application. This creates a race condition window where the branch could be modified (e.g., by another apply, a push, or a manual edit) between preparation and application, leading to incorrect or lost changes.

Solution:
1. Modify `prepareApplyBranch()` to capture the HEAD SHA of the prepared branch using `gitRunner.revParseHead(branchName)` and return it as a `targetVersion` field in the result object.
2. Modify `applyPartialDiff()` to accept an optional `options` parameter with `versionToken` and `branchName`. Before applying the diff, verify the current HEAD SHA of the branch matches the provided token. If mismatched, return `{ applied: false, reason: 'version mismatch: ...' }` with a clear error message.
3. Update `apply-task.js` to destructure `targetVersion` from `prepareApplyBranch()` and store it on the task object as `task.applyBranchVersion`.
4. Update the call to `applyPartialDiff()` in `runAgenticDraftInWorktree()` to pass the version token from the task.

Benefits:
- Prevents silent data loss or incorrect changes when the branch state changes between preparation and application.
- Provides clear error messages when version mismatch is detected, making debugging easier.
- Aligns with git best practices for optimistic locking and version control hygiene.
- Adds a defensive layer against race conditions in multi-apply scenarios.

### AC-39 · Acceptance-command output is cut silently, with no typed reason for a failed or missing result
Strength: Worth exploring
Source: bytedance-deer-flow — "Bounded-diff limits with typed "diff unavailable" reasons"
Files: src/acceptance-command-gate.js

Problem:
`runAcceptanceCommand` in `src/acceptance-command-gate.js` is the apply-time evidence gate for adhoc tasks. It bounds what it keeps in two ways, and neither is reported. First, it keeps only the last 1500 characters of the command's output (`slice(-1500)`) on both the pass and fail paths, so a reader cannot tell a complete log from a cut one. Second, `execFileSync` runs with `maxBuffer` set to 4 MB. If the command exceeds that, or hits the 120 s timeout, the call throws and the catch block files the result as a generic `{ name: 'acceptance', status: 'fail' }`. The detail is just whatever `e.stdout`, `e.stderr` or `e.message` holds. An output overflow, a timeout and a real assertion failure all look the same. The 1500-character tail may also hold only the tail of a flood, not the failing line, and nothing signals that. Whoever consumes the check, whether a human or a small-context local reviewer, cannot tell that the evidence is incomplete.

Solution:
Add a typed reason to each check entry, in the spirit of the deer-flow "diff unavailable" reasons, but for command output instead of diffs. Candidate values are `truncated` (output exceeded the kept tail), `output-limit` (buffer overflow), `timeout`, and `exit-nonzero` (a genuine failure). Add a boolean `truncated` plus the original byte count whenever the tail cut drops data. Detect the overflow and timeout cases from the error's `code` and `signal` instead of treating every throw alike. Keep the existing `{ ok, checks }` shape and the pass/fail semantics, so current callers are unaffected. The new fields are purely additive. Keep the tail limit and make it a named constant, so the cap is explicit and tunable. The change needs no new files.

Benefits:
A failed acceptance check says why it failed. A timeout or output flood is no longer mistaken for a code defect, and a gate or reviewer that sees `truncated: true` knows it is judging incomplete evidence and can abstain or escalate instead of trusting a cut-off tail. Small-context local models still get a bounded detail string, but with an honest marker instead of silent cutting.

### AC-40 · Deterministic artifact check before the review vote in auto-confirm-review
Strength: Worth exploring
Source: davila7-claude-code-templates — "Post-hoc deterministic verification of tool output"
Files: src/auto-confirm-review.js, src/auto-confirm-review.test.js

Problem:
`src/auto-confirm-review.js` decides whether a held forensics or debrief report is filed or archived using only a small majority vote of model CONFIRM or DENY answers. The forensics prompt asks the model whether the report's RECOMMENDED FOLLOW-UP FIX should become an AC-NNN candidate, and the model reads the report text itself. Nothing mechanical checks that the report contains the sections the downstream step needs, such as a well-formed candidate block. A model can vote CONFIRM on a report whose structure is broken, and the gate has no structured evidence to weigh against that vote. The test file `src/auto-confirm-review.test.js` covers vote counts and stamps, but it has no case for a report whose structure is wrong.

Solution:
Add a deterministic check that runs on the held artifact before any votes are requested. It re-reads the report, looks for the required sections by pattern, and returns a small structured verdict: `status` (pass or fail), a total count of problems, a per-type summary, and at most 20 locations. The gate then passes that verdict into the vote prompt as evidence. A failing structural check holds the task for a human and does not reach a CONFIRM. The check is pure code with no model call, so it is cheap and runs on every held task. The shape (deterministic check, structured verdict, capped detail) is taken from the finding. The check itself is specific to this pipeline's report formats, not copied from the original.

Benefits:
A CONFIRM can no longer come from a model vote alone when the artifact is structurally broken. Humans get a short, capped list of concrete problems instead of a vote outcome with no reason. The new tests in `src/auto-confirm-review.test.js` can pin the verdict shape for both the forensics and debrief report types.

### AC-41 · Add oriented sanity gates to the staleness CONFIRM/DENY vote
Strength: Worth exploring
Source: davila7-claude-code-templates, "Pair one choice question with oriented yes/no gate questions in a single request"
Files: src/adhoc-staleness-flag.js

Problem:
`src/adhoc-staleness-flag.js` handles medium-confidence staleness candidates with a local CONFIRM/DENY majority vote. The vote is controlled by `VOTES`, `MIN_AGREEING`, and `VOTE_ENABLED`, and it is off by default. A vote is a single bit per voter, so a shaky candidate can still reach a 2-of-3 CONFIRM. Nothing in the flag path asks a voter a second question that could expose a weak case, such as whether the cited evidence actually refers to the same task. A 2-of-3 CONFIRM on a weak candidate therefore stamps a flag with the same weight as a strong one.

Solution:
Keep the existing CONFIRM/DENY question as the one choice-style question. Add a few yes/no sanity questions in the same voter request, each phrased so that "yes" points the same way, with inverted questions flipped before averaging. Skip any question a voter does not answer instead of counting it as zero.

Use the per-candidate CONFIRM count as the confidence source. For each candidate, count the CONFIRM votes actually cast out of `VOTES`, and treat the candidate as confident only if that count meets `MIN_AGREEING`. `MIN_AGREEING` is a fixed threshold, so comparing it to a constant would not separate candidates. The per-candidate count is what varies. Confirm the exact semantics of `MIN_AGREEING` in the code before implementing.

If the candidate fails the confidence check, or if the mean of the sanity answers falls below a threshold, downgrade a CONFIRM to inconclusive and leave the medium flag for the human. Local voters do not return probabilities, so no model score is used. Treat the sanity threshold as a new tunable that must be set by measurement, since the original finding gives no evidence for its value. Gate the whole change behind an environment flag, like the existing vote switch, so the default behavior does not change.

Benefits:
Shaky medium-confidence flags are less likely to be stamped on a weak 2-of-3 vote. Each vote carries more information without adding model calls, because the sanity questions share the existing request. Skipping missing answers keeps a partly answered voter from distorting the result. The change is contained in one module and does not touch the queue state machine.

### AC-42 · Whitelist proposal-shape check with specific retry reasons in the decompose draft gate
Strength: Worth exploring
Source: davila7-claude-code-templates — "Strict whitelist validation gate returning (ok, message)"
Files: src/lib/decompose-draft-gate.js

Problem:
`validateDecomposeDraft` in src/lib/decompose-draft-gate.js answers only whether the draft contains a parseable JSON array of sub-task proposals. Once `parseSubTaskProposals` returns a non-empty array, the gate returns `{ ok: true, subTasks, reformatted }` without looking at the keys or types inside each proposal. The file's own header describes each proposal as `{title, rawText[, after]}`, but nothing in the gate enforces that. A local-model draft that invents a key, or sends `title` as a number, passes the gate and reaches the review/apply queue. The only failure reason the gate can produce is the generic `'No valid JSON array of sub-task proposals found in draft'`, which says nothing about what is wrong, so a retry prompt built from it gives the local worker nothing to correct.

Solution:
Keep the existing two-step flow, then add a third step in `validateDecomposeDraft` that runs over `subTasks` before the `ok: true` return. Use a fixed allowed-key set of `title`, `rawText` and `after`. For each proposal, reject any key outside that set and name the key and the array index in the reason, for example `"proposal 2 has unknown key 'priority'; allowed: title, rawText, after"`. Check types before values, so `title` and `rawText` must be non-empty strings and `after` may be absent or a string. Each failure returns `{ ok: false, reason }` as a single line, using the same return shape callers already receive. Leave the existing error class `DecomposeDraftSchemaError` in the same file unchanged. Its message is the place a caller would pass the new reason, but nothing in this file needs to change for it. Only the design is taken from the original finding: unknown-key rejection, type checks before value checks, and one actionable line per error. The skill-specific rules (name format, length limits, banned characters) are not used.

Benefits:
Structurally broken drafts fail deterministically before they enter the review queue, which is cheaper than spending a majority-vote review round on them. The reason string names the exact key or index to fix, so it can be sent back to the local worker as retry feedback. The gate's output contract does not change, so existing callers of `validateDecomposeDraft` are unaffected.

### AC-43 · Count and log the votes majorityVote silently drops
Strength: Worth exploring
Source: bytedance-deer-flow, "Tolerant, deduplicating reader for loosely structured entries"
Files: src/claude-client.js, src/local-client.js, src/claude-client.test.js

Problem:
In `majorityVote()` in src/claude-client.js, two paths discard a vote with no trace: a result flagged `degenerate` hits `continue`, and a response whose `classify()` returns null is never pushed into `votes`. The only accounting is the `voteErrors` array for calls that threw. A local model that emits malformed or empty verdicts therefore shrinks the effective sample, and the returned tally looks like a clean n-vote result. Nothing records that a vote was lost, so a run that reached quorum on 2 of 5 usable votes is indistinguishable from one that had 5. The same silent-drop pattern appears in the mirrored `majorityVote()` in src/local-client.js, which the harness documents as an exact twin of the Claude version.

Solution:
Make the same change in both copies so they stay identical. Keep the current behavior: malformed or degenerate votes still don't count toward the tally. Add a `dropped` array alongside `votes` and `voteErrors`, where each entry records a short reason (`'degenerate'` with the degenerate kind, or `'unclassified'`) and the vote index. Return it with the existing result object so callers can see how many votes were discarded and why. The per-call loop can't produce duplicate votes, so no dedupe step is needed.

Apply the change to `majorityVote()` in src/local-client.js in the same commit, keeping the two bodies textually identical. If src/local-client.js has its own test file, add the same test there; that file was not visible when this draft was written.

Test scope: the header of src/claude-client.test.js, as visible to me, says that `call()`'s retry-on-degenerate loop and `majorityVote()`'s tally logic are "intentionally" excluded, but the sentence is truncated in my copy. Before landing the change, read the full sentence. If it excludes tally logic outright, the test below cannot live in this file as written. In that case, either move the test to a file whose scope covers `majorityVote()`, or get the header scope amended first. The test itself stubs `classify` to return null for one vote and a degenerate response for another, then asserts that the tally excludes both and that `dropped` reports both with their reasons. It does not exercise the retry loop.

Benefits:
Callers and the dashboard can distinguish "the model agreed" from "most of the model's answers were unusable," which is the difference that matters when a local model is unreliable. The change is additive: the tally logic and early-exit are untouched, and the returned shape gains a field instead of changing one. Because both copies change together, the mirror invariant holds. The cost of keeping them in sync, and of any future port, should be stated when the change lands.

### AC-44 · Collect every substance problem in one pre-apply pass, not just the first
Strength: Worth exploring
Source: davila7-claude-code-templates — "Validate-then-apply gate with exhaustive error collection"
Files: src/adhoc-diff-sanity.js, src/adhoc-diff-sanity.test.js

Problem:
The adhoc diff gate in `src/adhoc-diff-sanity.js` reports one problem per check. `adhocDiffSubstanceProblem` and `adhocNoChangesClaimProblem` each return a single `{ code, reason, retryFeedback }` object, so a draft with several structural faults (for example a false file-creation claim, a forbidden path, and a missing citation block) surfaces only the first one. The drafting model then gets one error, retries, and may hit the next fault on the following attempt. Each of those retries costs a draft cycle, and the cost falls hardest on weaker local models, which tend to repeat the same class of error when they are told only one thing is wrong. The existing tests in `src/adhoc-diff-sanity.test.js` assert on the singular `p.code` and `p.reason`, which confirms the one-error contract.

Solution:
Keep the existing checks and their codes, but have the gate run every check and collect all failures into a list before returning. Each entry keeps its `code`, `reason`, and `retryFeedback`. The retry prompt is built from the full list, and each entry names the valid alternative where one exists, such as the paths the task is allowed to touch or the citation format that is expected. The gate still returns a single verdict: if any check failed, nothing is applied and the draft goes back for another attempt. Existing single-problem callers keep working by reading the first entry of the list, and the new tests in `src/adhoc-diff-sanity.test.js` should cover a draft that fails two checks at once. The review majority vote stays where it is, behind this pre-apply gate.

Benefits:
Drafts that are structurally wrong are rejected before any vote is spent on them. A retry receives the complete set of faults and their valid alternatives in one message, so fewer retry cycles are needed, and that matters most for weaker local models.

### AC-45 · Record a reason string beside the complexity tier
Strength: Worth exploring
Source: davila7-claude-code-templates, "Ordered first-match rule table with a reason string"
Files: src/task-complexity-score.js

Problem:
`scoreTaskComplexity` in `src/task-complexity-score.js` returns a `suggestedTier` of `'low'` or `'high'` from a single threshold (`score <= 1`), but returns no reason for it. The result carries the factor breakdown, so a reader can rebuild the score, yet the tier itself is unexplained. A later routing pass that consumes this tier would have no record of why a task was sent to the cheap or the reasoning model. The file says the score is informational only and is not yet wired into `providerFor()` or `reasoningTierFor()`. Nothing is recorded about a tier decision today, so none can be audited later. By contrast, `policyChangeCheck` in `src/review-advisory-checks.js` already stores `route` and `reason` on `task.policyChange` and writes them to history. That is the pattern the tier lacks.

Solution:
Add a `tierReason` string to the object `scoreTaskComplexity` returns, in the same first-match style as the policy decision. For example: `score 0-1: 'low: at most one complexity factor fired'`, or `score 2-5: 'high: N factors fired (list)'`. Keep the existing `suggestedTier` value unchanged so no caller changes behaviour. This is a pure, additive change inside the inert function and does not touch routing. When the wiring is approved, the routing site should copy `tierReason` onto the task record the same way `policyChangeCheck` copies its reason, so each per-task tier decision can be read from the record and the review output. The wiring itself stays a separate sign-off, as the file already states. This change does not modify `src/review-advisory-checks.js`.

Benefits:
Any future per-task tier decision will carry its own explanation from the start, which makes routing decisions auditable without a second pass over the factors. The change costs one string per call, adds no I/O, and leaves current behaviour intact. It also brings the complexity scorer in line with the reason-recording already used in the review advisory checks.

### AC-46 · Pull the requeue gate out of the sweep's git and queue I/O
Strength: Worth exploring
Source: davila7-claude-code-templates — "Separate pure decision logic from host wiring"
Files: src/branch-conflict-readmit-sweep.js

Problem:
The header of `src/branch-conflict-readmit-sweep.js` states a set of gating rules: a task must be in done/ with terminalDisposition 'pending-merge', its branch must still exist on origin and be ahead of main, the conflict must be seen on two runs at least SETTLE_MS apart for the same head sha, there is at most one redraft per task, and a second conflict is reported as `exhausted`. In the visible code, the decision to requeue is interleaved with git fetches, the queue listing, and the state file. The `getSnapshot` closure lazily builds `buildQueueSnapshot(pipelineDir)`, and `liveSiblingsOnBranch` is handed that snapshot. The decision therefore cannot be exercised without a repository, a remote, and a queue directory, and the SETTLE_MS timing rule is only testable by controlling real time.

The file also has an early exit that happens before any per-task work. With the journal enabled, a run that drained no `branch_merged` event and has no first sighting awaiting its second look returns before any queue listing, snapshot build, or per-branch git call. Any extracted gate has to reproduce that exit, or it will do git and queue work on runs that currently do none.

Solution:
Adapt the pattern the sweep already half-uses. Split the work into two pure functions, both taking plain objects with `now` and other nondeterminism passed in as parameters:

1. A run-level gate, `shouldScanThisRun(runInput)`. Its input includes the drained `branch_merged` events, the journal-enabled flag, and the pending first-sighting records. It returns `false` in the case where the current code returns early, so the host skips listing, snapshot, and git calls. Otherwise it returns `true`.

2. A per-candidate decision, `decideReadmit(candidateContext)`. Its context holds the task's disposition, the latest applied branch, whether the branch is ahead of main, whether a live sibling exists, the prior sighting (head sha and timestamp), the attempt count, and the current time. It returns one of `requeue`, `wait`, `exhausted`, or `skip`. The early-return case from step 1 is expressed as `skip` for any candidate the run-level gate has already excluded.

The host code in this file builds these inputs from the git, queue, and journal reads, calls the pure functions, and performs the side effects. The existing scope rules stay the same, and the behaviour of the AGENT_MANAGER_CONFLICT_READMIT modes is unchanged. I have only seen the header and the visible `getSnapshot` code, so the exact function boundaries and the journal-state field names still need to be confirmed against the full file before any edit.

Benefits:
The two-sightings settle rule, the one-redraft limit, the exhausted path, and the no-work early exit could each be unit-tested with node:test using fixed timestamps and hand-built context objects, with no live queue, remote, or git repository. A regression in the gate would be caught by a test rather than by a stuck or wrongly requeued branch in production. The side-effecting code would shrink to a thin wrapper around the two decisions.

### AC-47 · Before/after snapshot as an apply verification record
Strength: Worth exploring
Source: bytedance-deer-flow, "Before/after snapshot diff as an apply verification record"
Files: src/apply-adhoc-diff.js, src/apply-adhoc-diff.test.js, src/apply-task.js

Problem:
`applyAdhocDiff` in src/apply-adhoc-diff.js applies a patch to the repo and returns `{ files }`, the list of files the patch claims to touch. Nothing records what actually changed on disk. On failure, `restoreFilesAfterFailedApply` rolls files back to HEAD, but on success no independent before/after comparison is kept. The 3-way fallback path can also touch files beyond the patch's own list, and those changes are currently invisible. Reviewers therefore rely on the worker's account of the apply rather than an observed record of it.

Solution:
Snapshot the whole target tree, not just the patch's declared file list. Concretely, the snapshot covers every path from `git ls-files -z --cached --others --exclude-standard`, hashed by content (sha256). Take the snapshot immediately before the `git apply` call in `applyAdhocDiff`. Take the second snapshot after the apply and the acceptance gate succeed, in the success path of src/apply-task.js. Diff the two snapshots into a structured result:
- a summary (counts of added, modified, deleted, and untouched paths);
- per-path entries with `path`, `status` (added, modified, deleted, or untouched), and `before`/`after` content hashes.

Because the scope is the full tree, any file changed during the apply window appears in the diff, whether or not the patch listed it. This includes files touched by the 3-way fallback. Paths already dirty before the apply show up only if their content changed during the apply window, so pre-existing uncommitted work is not misreported as the patch's effect.

Return the record from `applyAdhocDiff` alongside `files`. In src/apply-task.js, attach it to the queue item before commit so majority-vote reviewers can use it as ground truth. Take only the snapshot-diff-result shape from the original finding, not any event-store plumbing. Cover the record shape, the out-of-list-change case, and the pre-dirty-file case in src/apply-adhoc-diff.test.js.

Benefits:
The apply step gets an independent record of what changed on disk, separate from the worker's claim. A mismatch between the patch's declared files and the observed changes becomes visible to reviewers. The 3-way fallback gets a checkable outcome, since any file it changes outside the patch's list appears in the record.

### AC-48 · Give the abandoned-recheck state a small load/save interface and attribute each correction to its actor
Strength: Worth exploring
Source: builderio-agent-native — "PinStatus lifecycle and PinStorage interface for queue items"
Files: src/abandoned-recheck.js, src/abandoned-recheck.test.js

Problem:
`src/abandoned-recheck.js` keeps its own state in a single JSON file under `queue/`. `loadState` and `saveState` read and write that file directly, and `scanForAbandoned` and `recheckAbandoned` reach into the result. There is no seam between the recheck logic and the storage, so the only way to test it is through real temp directories. Its transitions are also stamped less precisely than they could be. A correction is recorded with `appendHistoryEvent(record, outcome.stage, 'abandoned-recheck: ...')`, so the actor is only implied by a text prefix in `detail`. A later reader cannot tell which pass, or which worker, made the change without parsing that string.

Solution:
Put the state behind a small interface with `load`, `save`, and a status-filtered `list`, and have `recheckAbandoned` take it as an injected dependency. The file-backed version keeps today's behavior. The tests can then pass an in-memory backend, so the throttle and watermark cases run without touching disk. Give each correction an explicit actor field, for example `changedBy: 'abandoned-recheck'`, instead of relying on the detail prefix, so the history can be filtered by who made each change. This is adapted from the original finding's lifecycle stamping. The file-backed store and the existing `queue/<state>/` directory layout stay as they are. The original page-keyed and annotation-specific fields do not apply here.

Benefits:
The recheck logic becomes testable without a filesystem, and the test file no longer needs its own temp-directory setup for every case. Each automated correction in a record's history carries a machine-readable actor, so an audit can filter for it directly. The change is narrow: one module and its test file.

### AC-49 · Per-lane turn counter loses updates under concurrent workers
Strength: Worth exploring
Source: davila7-claude-code-templates, "Re-read shared state before read-modify-write"
Files: src/premium-share.js

Problem:
`takeTurn` in `src/premium-share.js` reads the whole premium-share state file, computes the next count for one lane, then writes the entire object back. The write uses `{ ...state, turns: { ...turns, [key]: result.count } }`, where `state` and `turns` were read at the start of the call. If two workers run `takeTurn` at the same moment, for the same lane or for different lanes, each write overwrites the other's counter with a stale value. The `${file}.${process.pid}.tmp` naming avoids temp-file collisions, but `renameSync` is still last-writer-wins. A lane's count can then reset or skip, so the every-Nth share cadence drifts. Because the state is advisory, the effect is unfair scheduling rather than data corruption, but it is silent.

Solution:
Serialise the read-compute-write sequence in `takeTurn` with a lock file, and make the lock safe to recover from.

1. **Acquire.** Create `${file}.lock` with `fs.openSync(lockPath, 'wx')`. Write a small JSON body into it: `{ pid, token, createdAt }`, where `token` is a random string such as `crypto.randomUUID()`. If the open succeeds, the caller owns the lock.

2. **Retry synchronously.** `takeTurn` is synchronous and is also invoked from the `--turn` CLI path, so the retry must block without becoming async. Use `Atomics.wait` on a scratch buffer, which Node permits on the main thread:
   ```js
   const sleepMs = (ms) =>
     Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
   ```
   Retry the `'wx'` open every 10 ms until a fixed deadline of about 250 ms. The deadline must stay well above the length of the critical section, which is a single small JSON read and write.

3. **Recover stale locks.** On `EEXIST`, read the lock file and treat it as stale if either:
   - the owning pid is dead, checked with `process.kill(pid, 0)` throwing `ESRCH`, or
   - `createdAt` is older than a threshold such as 5 seconds, which is far longer than any healthy critical section.

   If the lock is stale, remove it and retry the open. Before unlinking, re-read the lock and confirm it still has the same `token`. This narrows the race where two workers both judge the same lock stale. A small residual window remains, which is acceptable for advisory state. Document it in a comment.

4. **Fail safe.** If the lock cannot be acquired before the deadline, return the existing "keep turn at home" result. Do not throw. This preserves the module's never-throws contract and makes lock contention degrade to the current behaviour rather than to an error.

5. **Release.** Run the read-compute-write sequence inside `try { ... } finally { release }`. Release unlinks the lock only if the file's `token` still matches the one this process wrote, so a worker never removes another worker's lock.

Keep the existing `decide` function pure so the locking stays confined to `takeTurn`. Do not copy the original finding's re-read approach verbatim. Re-reading only narrows the window between read and write and does not close it.

Benefits:
Each lane's counter is updated from current state under mutual exclusion, so concurrent workers stop overwriting each other's counts and the every-Nth cadence stays predictable across lanes. A crashed worker cannot leave a permanent lock, so the starvation case the header describes (a lane going days without a turn) cannot be caused by this change. Contention or stale-lock failures fall back to the existing home-only behaviour instead of throwing. The change stays within `takeTurn` and its helpers and keeps the synchronous signature.

### AC-50 · Re-ask a verdict vote once on an unparseable reply, quoting the bad reply back
Strength: Worth exploring
Source: davila7-claude-code-templates, "Closed candidate list + retry-with-feedback + tolerant reader for LLM verdicts"
Files: the vote helper that `resolvedMajorityVote` calls (per the extraction map, `majorityVote` in the models plugin, src/local-client.js, step 6a). `src/review-vote-decision.js` is read-only for this item.

Problem:
The review verdict comes from a 3-vote majority over a closed set of three answers: approve, reject, and needs-changes. Votes that can't be classified are excluded from the tally and counted as vote errors. That exclusion is the intended behavior and should stay. The gap is that a vote whose reply can't be classified gets no second attempt. The model is never told what it returned or asked to answer from the closed set again. A reply that is merely malformed, such as one with a stray preamble, markdown, or a numbered list, is therefore lost as a missing vote. Repeated formatting misses can leave the review without a confident majority, even when the model's intent was clear. The current code records each failure but gives the model no feedback.

Solution:
Make two changes, both inside the vote helper and not in the review module:

1. **Tolerant reader.** Before matching, normalize each reply. Trim whitespace, strip markdown emphasis and backticks, remove leading list numbering and trailing punctuation, and match case-insensitively against the three labels: `APPROVE`, `REJECT`, `NEEDS-CHANGES`. A reply that matches none of them after normalization is unparsed.

2. **One re-ask on a failed parse.** Send the same prompt again with a short note. The note quotes the first 40 characters of the bad reply and restates the three allowed answers. A reply that still doesn't parse is excluded from the tally, as it is now, and is not defaulted to any side. The retry is limited to one attempt per vote.

The closed set, the exclusion rule, and the decision logic in `src/review-vote-decision.js` stay the same. That module still receives only the tally and the `voteErrors` it already reads.

Note: the identifiers `runVoteAndDecide`, `resolvedMajorityVote`, `classifyVote`, `realVoteCount`, and `voteErrors` come from the original draft and have not been checked against the source. Confirm them, along with the claim that the module already excludes unparsed votes and that repeated misses block the task, before accepting this item.

Benefits:
Malformed but clear replies get a normalization pass and one corrected attempt before they count as lost votes. Fewer tasks fall into the no-confident-majority block because of formatting alone. The closed set and the exclusion rule stay fixed, so a retry cannot turn an unclear reply into an approval. The quoted bad reply also makes `voteErrors` more useful for diagnosis, because each failed parse records why it failed.

### AC-51 · Pure settled-transition diff for abandoned-record scans
Strength: Worth exploring
Source: davila7-claude-code-templates, "Settled-transition diff for queue status announcements"
Files: src/abandoned-recheck.js, src/abandoned-recheck.test.js

Problem:
`scanForAbandoned` in src/abandoned-recheck.js detects terminal records by reading `queue/done/` and mutating a persisted `abandoned` id list in place. The decision of which ids newly settled is interleaved with filesystem reads, `statSync` calls, and the mtime watermark, so the logic cannot be tested without building a temp pipeline directory. The test file src/abandoned-recheck.test.js has to create real directories for every case. It also tracks only the one `abandoned` terminal state. There is no notion of "this id was active last scan and is terminal now," so an id that settles between two scans is caught only indirectly, through the watermark and the one-minute overlap.

Solution:
Extract a pure function, `diffSettled(state, candidates)`, with no I/O.

- `state` is `{ seeded: boolean, byId: { [id]: lastSeenState } }`.
- `candidates` is the list of `{id, state}` pairs the caller chooses to check.
- It returns `{ settled: string[], nextState }`.

Rules:
- **First read (`seeded: false`):** record every candidate's current state, report nothing, and set `seeded: true`. This is the only case that reports nothing, so the first read is distinguished by the flag rather than by map emptiness.
- **Later reads (`seeded: true`):** report an id when its current state is terminal and its previous state is non-terminal or absent. An id absent from `byId` counts as previously non-terminal, so an id that first appears already terminal is reported once. Every candidate's state is written to `nextState`, so it is not reported again on the next scan.

Caller scope: `scanForAbandoned` passes only candidates whose ids are currently in the persisted abandoned set, mapped from `queue/done/` records to `{id, state}`. This keeps the transition being tracked (abandoned to healed/terminal) and bounds state size to the abandoned count. Entries are dropped from `byId` once they are reported as settled, so the file does not grow with every completed task.

Migration: the state file currently stores a bare id list. On load, detect the old shape (a JSON array, or an object without a `version` field) and convert it to `{ seeded: true, byId: { [id]: "abandoned" } }`. Seeding as `true` keeps existing abandoned ids from being re-announced on the first run after the change. The new format is written on the next save. If the file is unreadable, fall back to `{ seeded: false, byId: {} }` and log that a reseed happened.

`scanForAbandoned` becomes a thin wrapper that reads `done/`, filters to the persisted abandoned ids, calls `diffSettled`, and writes `nextState`. The state-to-stage mapping stays specific to agent-manager.

Tests: add node:test cases in src/abandoned-recheck.test.js for `diffSettled` covering first read, a later terminal transition, an id first seen already terminal, no re-report on the following scan, and the migration conversion. None of these need a filesystem.

Benefits:
The settle-once logic becomes directly unit-testable with no temp directories. The first-read and new-but-already-terminal behaviors are explicit, tested rules, not side effects of the mtime watermark. The migration rule prevents both re-announcing old abandoned ids and silently dropping them. The recheck's state stays bounded to abandoned ids. The same pure function could back a future queue status announcement, but the recheck itself only uses the abandoned-scoped path. The change is confined to two files that already share a test harness. The fit is partial: the current scan only detects `abandoned`, so the state mapping needs real work before this applies to the drafting/review/apply queue.
