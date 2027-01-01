# agent-manager: Docs/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## arch

- `Docs/ARCH_IMPORT_CANDIDATES.md` -- Architecture candidate list proposing import ideas from other projects (slug generation, provider base URL defaults, and strategy-based LLM response parsing) into the agent-manager and dashboard codebases.
- `Docs/ARCH_REVIEW_CANDIDATES.md` -- Architecture review candidates for the package's kill-switch, hardcoded grep exclusions, duplicated retry logic, and git vs. direct-write apply paths.

## other

- `Docs/CHANGE_REVIEW_CANDIDATES.md` -- A review-candidates log of suspected regressions from recent commits, each with a snippet, failure scenario, and proposed fix.
- `Docs/DEAD_CODE_CANDIDATES.md` -- Lists five dead-code removal candidates, with proposed deletions for unused functions and exports in several source files.
- `Docs/FUNCTION_LENGTH_CANDIDATES.md` -- This file lists function-length decomposition candidates, each with a strength rating, affected source files, code snippets, a problem description, a proposed solution, and expected benefits.
- `Docs/HUB0712-hit-census.md` -- This file is a census report that records uncapped 'grep' hit counts for three terms in 'src/' ('applyPartialDiff', 'covering tests', 'scratch worktree'), the combined union count, and git status checks, for HUB0712 acceptance verification.
- `Docs/OBSERVABILITY_FIX_CANDIDATES.md` -- A backlog of candidate fixes for silent error handling in observability code, mostly in budget-monitor.js, each with a problem, proposed solution, and expected benefits.
- `Docs/PARALLEL_HUB_BRANCHES.md` -- Maps how the dashboard's hub-branch logic ('hub_for_branch', 'readyToMerge', 'hubSiblingConflicts') resolves branches like 'agent/decompose-*' to their owning hubs across the Python and JS modules, with tests.
- `Docs/PERFORMANCE_FIX_CANDIDATES.md` -- Tracks candidate performance fixes for the codebase, each with its problem, proposed solution, and accepted or rejected verdict.
- `Docs/PIPELINE_FIX_CANDIDATES.md` -- Pipeline-fix candidates doc listing confirmed root-cause fixes (AC-1, AC-4, AC-6, and others) to be turned into src/ diffs for manual merge.
- `Docs/project-rotation-and-expiry-aging-findings.md` -- The file is a read-only findings report on how expired pending tasks are aged out, how idle pool projects are borrowed, and where to place an attention clock and event-driven scheduler for the expiry-sweep work.
- `Docs/systems-monitor-family.md` -- Proposes a family of separate Systems Monitor repos and UIs, reusing the hardware plugins and gpu-broker tab, to make system health and usage visible per metric.
<!-- wiki-index:end -->
