# Register-by-id registry survey (HUB0970 3/3)

## Scope

This survey asks whether any registry of worker types, gates or stages in `src/` or `python/` should adopt `createIdRegistry` from `src/id-registry.js`, or a Python frozen equivalent next to `load_topology`. Three properties are recorded for each candidate:

- keyed by id: whether the definitions are looked up by a stable id.
- mutable after load: whether the definitions can change after they are loaded.
- duplicate: whether bad or duplicate ids are caught at definition time.

`src/apply-branch-prep-route.js` is excluded on purpose (see Excluded).

## Preconditions

- `src/id-registry.js` is absent from this checkout (`list_directory src` with prefix `id-registry` returned 0 entries). Subtask 0 has not landed, so no JS registry can be wired to it here. No stub was created.
- `docs/arch-imports/` did not exist before this change and was created with this file.

## Evidence

Read-only greps, run from the checkout root:

1. `load_topology` in `python/`: 13 hits. Definition at `python/dashboard/app.py:1438`. Fallback import at `python/dashboard/app.py:131` and call at `python/dashboard/app.py:1471`. Derived helpers at `python/dashboard/app.py:1478`, `:1484`, `:1488`, `:1494`, `:1498`, `:1584`, plus comments at `:1575`, `:2950`, `:2991`. Test mocks at `python/dashboard/test_job_types_scope.py:22` and `python/dashboard/test_priority_family.py:41`, `:87`.
2. `load_topology` in `src/`: 1 hit, a comment at `src/drift-scan.js:60`.
3. `register(` in `src/`: 16 hits. All are test-local or non-registry: `src/hygiene-inventory.test.js:136`, `:147`, `:172`, `:184`, `:185`, `:208`-`:211`, `:231`, `:257`, `:277` (a test-local `register(name, cfg)` helper), `src/rank-priority.test.js:14` and `:36` (a test-local `static register()`), `src/task-anchor-files.js:41` (a regex), `src/task-sources.js:2887` (a comment).
4. `register(` in `python/`: 19 hits. The production hit is `python/dashboard/forge_mode.py:109`, a Flask blueprint route registration (`def register(bp)`), called from `python/dashboard/routes/pipeline_1_more.py:18`. The others are test helpers, `deadend_register_card.py` / `pipeline_ops_workers.py` reads of a file named "register", or docs.
5. `workerType` in `src/`: 17 hits. Derivation at `src/task-sources.js:3065` (`const TIER_TO_WORKER = { low: 'ornith', high: 'reasoning' };`) and `src/task-sources.js:3077` (`workerType: TIER_TO_WORKER[reasoningTier] || 'ornith'`). The rest are test fixtures in `src/workflow-graph.test.js` and a comment at `src/config.js:408`.
6. `workerType` in `python/`: 20 hits. Read-side map at `python/dashboard/app.py:1498`. Route handling at `python/dashboard/routes/job_types.py:148`, `:369`, `:373`, `:387`. Test fixtures at `python/dashboard/test_priority_family.py:24`-`:26`. JS UI at `python/dashboard/static/js/branches-joblist-hardware-tabs.js:444`-`:821`.
7. `worker-type` in `src/`: 1 hit, a comment at `src/config.js:408`.

## Candidates

### Python topology: `load_topology()` (`python/dashboard/app.py:1438`)

- keyed by id: no. It returns a list of dicts. Lookup by name is a derived dict built per call (`topology_by_name()` at `app.py:1478`).
- mutable after load: yes. The returned list and its dicts are not frozen. The list is cached in `_topology_cache` for `_TOPOLOGY_TTL_SECONDS`, so callers share the same mutable object.
- duplicate: not caught. `topology_by_name()` is `{s["name"]: s for s in load_topology()}`, so when two sources share a name the last one silently wins. No duplicate check exists. Whether any live caller depends on that is unconfirmed.

### JS worker type: `TIER_TO_WORKER` and `workerType` (`src/task-sources.js:3065`, `:3077`)

- keyed by id: no. It is a lookup from `reasoningTier` (`low` or `high`) to a worker name. It is not a registry of definitions.
- mutable after load: yes. `TIER_TO_WORKER` is a plain object literal local to the dump function. It is not exported and not frozen, but nothing outside that function can reach it.
- duplicate: not applicable. There are no definitions to register, so no id can be duplicated.

### Other `register(` hits

The production `register(` in `python/dashboard/forge_mode.py:109` registers Flask routes, not definitions. The `register(` hits in `src/` are all test helpers or comments. None of them is a candidate.

## Excluded

- `src/apply-branch-prep-route.js` is deliberately not a registry. It is a single swap point (`setApplyBranchPrep` / `getApplyBranchPrep`) that holds one implementation at a time. It was not opened for edits and was not changed.

## Decision

Decision: not adopt. No production JS registry of worker types, gates or stages was found. The only topology registry is the Python `load_topology()`, which is read-only in practice and already cached. Adding a registry with no production caller would be built but not wired, and `src/id-registry.js` does not exist yet.

Python alternative, deferred and not part of this task: if a frozen topology is needed, wrap the `load_topology()` return value in `types.MappingProxyType` (or a frozen dataclass per source) next to `load_topology` in `python/dashboard/app.py:1438`. That is a separate change with its own callers and tests.

Revisit when a module outside tests calls `define(` or `register(` on a registry of worker types, gates or stages, or when a duplicate topology name is shown to produce a wrong result in `topology_by_name()` (`python/dashboard/app.py:1478`).
