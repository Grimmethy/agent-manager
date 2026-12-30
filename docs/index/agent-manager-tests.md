# agent-manager: tests/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## test

- `tests/test_branch_projects_scan_timeout.py` -- This test file checks that branch_projects.py times out stuck scans, force-scans single projects, and orders combined branches.
- `tests/test_chat_roots_refresh.py` -- Unit tests for chat roots refresh, registry validation warnings, and the register-repo route, using temporary registry files instead of the real projects.json.
- `tests/test_hub_record_piece_branches.py` -- Unit tests verifying that the hub record's pieceBranches field is correctly written, defaulted, loaded, round-tripped, and included in the schema.
- `tests/test_remote_identity.py` -- A Python unittest file that tests a remote-URL normalizer (normalize_remote) and a git origin reader (read_origin_remote) for equivalent spellings, token stripping, empty input, and failing git calls.
- `tests/test_task_archive_coordinating.py` -- Unit tests for the dashboard's task-archive endpoint, checking that coordinating and ad-hoc pieces archive correctly, active claims block archiving, and unknown IDs or projects return proper errors.
- `tests/test_verdict_merge.py` -- Python unittest file testing a 'merge_verdict_records' function, covering precedence of person over automatic verdicts, later verifiedAt wins, conflict counting, input immutability, and malformed-record errors.

## other

- `tests/apply-task-blocked-reason.test.sh` -- Tests that apply-task.sh captures stderr into blockedReason for non-transient errors, keeps generic text for git timeouts and SIGKILL cases, and leaves the success path unchanged.
- `tests/branch-projects-pending.test.js` -- Tests that the branch pending-list HTML renderer shows stuck-project errors, elapsed scan times, scan buttons, and an empty result when there is nothing to display.
- `tests/candidate-path-grounding.test.js` -- Deterministic test suite verifying that checkCitedPaths rejects fabricated file paths and passes real ones before candidates reach needs-clarification.
- `tests/failure-render.test.js` -- Test file for the failure-rendering module, checking that failing tests show their testId and assertion text, that an empty list yields empty output, and that ResourceWarning lines are pulled from stderr.
- `tests/file-path-grounding.test.js` -- This file is a Node.js test suite with 25 tests for file-path grounding, checking that draft-cited file paths match paths found by search.
- `tests/grounding-scope.test.js` -- This test file sets up a temporary fixture of three files and checks that 'listRepoFiles' returns them sorted, with a matching count, empty filters, and a non-negative elapsed time.
- `tests/infra-fault-detector.test.js` -- A Node.js test file containing assertions for a session classifier and a tool-loop tagging function, covering worker-infra-fault, normal, and tools-disabled cases plus TypeError checks.
- `tests/install-searxng.test.js` -- Tests that verify the SearXNG installer script's dry-run output, settings and systemd service file, and pinned commit reference, without network access.
- `tests/node-generated-lease.test.js` -- Tests that verify when a task is leased to a node, based on the node ID environment variable and whether the task's source has core scope.
- `tests/path-grounding-test.js` -- Deterministic test verifying that validatePathsBeforeFiling archives candidates with fabricated Files: paths and passes those with real paths.
<!-- wiki-index:end -->
