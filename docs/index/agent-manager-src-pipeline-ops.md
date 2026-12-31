# agent-manager: src/pipeline-ops/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## needs

- `src/pipeline-ops/needs-work-handler.js` -- Handles needs-work tasks by applying the best review's suggested changes, re-running verification, and retrying up to three times.
- `src/pipeline-ops/needs-work-handler.test.js` -- The file is a Node.js test suite with 9 tests covering a needs-work handler's apply, verification, retry-cap, capability-gate, and highest-quality-review behaviors.

## other

- `src/pipeline-ops/credentials-check.js` -- Checks for GitHub push credentials (GITHUB_PAT or GH_TOKEN) in the environment or local config files before a merge, without network access.
- `src/pipeline-ops/drain.js` -- Routes queued tasks by status in the drain loop, dispatching needs-work, ready-to-merge, and unknown-status tasks to their handlers.
- `src/pipeline-ops/merger.js` -- Merges a task's working branch into the target branch with GitHub arbitration, retrying up to twice, then emitting a notice or blocking the task.
<!-- wiki-index:end -->
