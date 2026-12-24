# agent-manager: tests/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## test

- `tests/test_branch_projects_scan_timeout.py` -- Tests for the branch_projects module's scan timeout handling, scan-one-now behavior, and branch ordering across projects.
- `tests/test_chat_roots_refresh.py` -- Unit tests for chat roots refresh, registry validation warnings, and the register-repo route, using temporary registry files instead of the real projects.json.
- `tests/test_hub_record_piece_branches.py` -- Unit tests verifying that the hub record's pieceBranches field is correctly written, defaulted, loaded, round-tripped, and included in the schema.
- `tests/test_task_archive_coordinating.py` -- Unit tests for the dashboard's task-archive endpoint, checking that coordinating and ad-hoc pieces archive correctly, active claims block archiving, and unknown IDs or projects return proper errors.

## other

- `tests/apply-task-blocked-reason.test.sh` -- Tests that apply-task.sh captures stderr into blockedReason for non-transient errors, keeps generic text for git timeouts and SIGKILL cases, and leaves the success path unchanged.
- `tests/branch-projects-pending.test.js` -- Tests that the branch pending-list HTML renderer shows stuck-project errors, elapsed scan times, scan buttons, and an empty result when there is nothing to display.
- `tests/candidate-path-grounding.test.js` -- Deterministic test suite verifying that checkCitedPaths rejects fabricated file paths and passes real ones before candidates reach needs-clarification.
- `tests/failure-render.test.js` -- Test file for the failure-rendering module, checking that failing tests show their testId and assertion text, that an empty list yields empty output, and that ResourceWarning lines are pulled from stderr.
- `tests/file-path-grounding.test.js` -- Tests that check whether file paths cited in a draft actually exist in search results, and flag fabricated paths as blocked tasks.
- `tests/install-searxng.test.js` -- Tests that verify the SearXNG installer script's dry-run output, settings and systemd service file, and pinned commit reference, without network access.
- `tests/node-generated-lease.test.js` -- Tests that verify when a task is leased to a node, based on the node ID environment variable and whether the task's source has core scope.
- `tests/path-grounding-test.js` -- Deterministic test verifying that validatePathsBeforeFiling archives candidates with fabricated Files: paths and passes those with real paths.
<!-- wiki-index:end -->
