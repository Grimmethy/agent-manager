# agent-manager: src/pipeline-ops/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## files

- `src/pipeline-ops/credentials-check.js` -- Checks for GitHub push credentials (GITHUB_PAT or GH_TOKEN) in the environment or local config files before a merge, without network access.
- `src/pipeline-ops/drain.js` -- Routes queued tasks by status in the drain loop, dispatching needs-work, ready-to-merge, and unknown-status tasks to their handlers.
- `src/pipeline-ops/merger.js` -- Merges a task's working branch into the target branch with GitHub arbitration, retrying up to twice, then emitting a notice or blocking the task.
- `src/pipeline-ops/needs-work-handler.js` -- Handles drain-loop tasks sent back for revision by applying reviewer feedback, re-verifying, and merging or retrying, capped at three attempts.
<!-- wiki-index:end -->
