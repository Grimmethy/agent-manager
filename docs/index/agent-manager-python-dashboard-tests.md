# agent-manager: python/dashboard/tests/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## test

- `python/dashboard/tests/test_branch_projects_failed_scan_keeps_list.py` -- A Python unittest file with two regression tests checking that a failed or timed-out branch scan keeps the project's previously stored branch list and remains reported via failed_project_labels().
- `python/dashboard/tests/test_branch_projects_refresh_keeps_last_good.py` -- Regression tests checking that a failed branch-list refresh keeps the previously stored good list and records the error, using stubbed modules and a scripted scan function.
- `python/dashboard/tests/test_branch_projects_scan_one_now.py` -- This Python unittest file checks that the scan_one_now function returns fresh branch rows, respects a bounded timeout, and handles late or failed scans against shared cache state.
- `python/dashboard/tests/test_branch_promptcontext.py` -- Unittest coverage for unmerged-branch listing with promptContext as string or dict, labelling fallback, and reporting of failed project refreshes.
- `python/dashboard/tests/test_branch_reverify.py` -- Unit tests verifying that the hub-reason logic in 'branch_reverify.Reasons.of' omits the "unfinished hub" reason when every hub piece is built and reports readyToMerge.
- `python/dashboard/tests/test_branch_verdict_concurrency.py` -- Tests that concurrent verdict-store writers keep each other's entries and that refused or empty changes leave the file untouched.
- `python/dashboard/tests/test_branch_verdicts.py` -- Tests that verify per-piece verdicts for hub branches, covering distinct verdicts per piece, hub card verdict listings, and single-branch behavior.
- `python/dashboard/tests/test_branch_verdicts_pending.py` -- This file is a Python unittest module that tests pending verdicts for held hub branches, covering storing, listing, removing, and applying verdicts based on SHA matches against a real git fixture.
- `python/dashboard/tests/test_branch_verdicts_pending_metadata.py` -- Unit tests check that parked branch verdict records store parkedAt and waitingFor metadata, using temporary directories.
- `python/dashboard/tests/test_branch_verdicts_route_write_errors.py` -- Tests that pending-verdict write OSErrors return 500 with the real cause, while branches absent from origin still get 404.
- `python/dashboard/tests/test_branch_verdicts_write_guard.py` -- This Python unittest file checks that record_verdict and clear_verdict raise VerdictStoreCorruptError and leave the store file unchanged when the store is unreadable or contains invalid or non-object JSON.
- `python/dashboard/tests/test_browse_toggle_state.js` -- A Node regression test confirming that the Project tab's Browse toggle starts closed on each render and that the path placeholder shows a Linux example rather than a Windows path.
- `python/dashboard/tests/test_browser_workflow_graph_helpers.js` -- Node test file checking that the dashboard's browser workflow graph helpers correctly decide which loop instances are shown and validate loop card titles.
- `python/dashboard/tests/test_claude_settings_token.py` -- Unit tests for the dashboard's POST /api/settings/claude-token endpoint, checking that malformed or empty Claude tokens are rejected and never saved or leaked in responses.
- `python/dashboard/tests/test_cloud_dependency.py` -- Python unit tests for a phone health strip's cloud-dependency line and list: route summary, unknown state, and 375px layout.
- `python/dashboard/tests/test_cloud_dependency_summary.py` -- Unittest tests for cloud_dependency_summary, covering call-site and promotion counts, missing-file handling, and the Workers route's cloud_dependency key.
- `python/dashboard/tests/test_concepts_spacing_grid.py` -- A Python unittest file with source-assertion tests that read two dashboard files and check that button padding, ghost-telemetry margin, ad hoc table inline padding, and 2px card borders follow a 4px spacing grid.
- `python/dashboard/tests/test_concerns_route.py` -- Tests for the dashboard's concerns page and its API, checking that concerns can be filed, handed off to a role, and that invalid requests are refused with a reason.
- `python/dashboard/tests/test_critical_state_route.py` -- Unittest file checking the POST /api/critical/clear route: clearing one id, clearing all items, and returning 400 for other requests.
- `python/dashboard/tests/test_critical_state_runner.py` -- A Python unittest file with two tests for the critical-state route runner, checking that the node subprocess call has no timeout and that an error shape is returned when node cannot start.
- `python/dashboard/tests/test_drain_parked_for_project.py` -- Python unittest file testing that drain_parked_for_project attaches a project's parked verdicts once and retries a failed attach on the next listing.
- `python/dashboard/tests/test_hub_pieces.py` -- Tests for the pieceBranches field on hub records, checking that branch mappings survive write/load and that old records without the field default to an empty dict.
- `python/dashboard/tests/test_internal_chat_register_repo.py` -- Tests that the dashboard's register-repo endpoint rejects pipeline directories and nested or prefix-sharing repo paths that overlap with already-registered repositories.
- `python/dashboard/tests/test_live_checkout_sync.py` -- Unit tests for '_sync_live_checkout', checking that untracked files don't block a fast-forward but tracked changes and colliding incoming adds do.
- `python/dashboard/tests/test_manifest_tabs_kill_switch.py` -- Unit tests verifying that the AGENT_MANAGER_MANIFEST_TABS environment flag properly disables the manifest tabs helper, the /api/plugins response, and the plugin UI asset route.
- `python/dashboard/tests/test_merge_outcome_display.js` -- Node.js test file checking that the branches merge handler displays the sync outcome alert before the restart branch and dispatches the dismissal event afterward.
- `python/dashboard/tests/test_merge_waits_for_apply.py` -- Tests that a merge POSTed while the apply lock is held returns 202, queues, and merges after release.
- `python/dashboard/tests/test_needs_clarification_cross_project.py` -- Tests that a Needs Clarification gatherer hides repeated questions across projects, reports failed project reads by name without leaking error text, and rejects non-list reads.
- `python/dashboard/tests/test_needs_clarification_dedup.py` -- This Python test file contains unittest cases that check a dedup function for "Needs Clarification" rows, covering same-task collapsing, normalization, missing fields, and non-mutation of inputs.
- `python/dashboard/tests/test_new_task_route.py` -- A Python unittest file that tests a Flask '/api/new-task' route, covering valid posts, 400 error cases, active-project refusal, HTML escaping of titles, and repo matching by root path or label.
- `python/dashboard/tests/test_owner_hold.py` -- A Python unittest file that checks an owner's hold on a branch verdict cannot be overwritten by a worker merge, and that the stored hold remains.
- `python/dashboard/tests/test_pipeline_start_grace.js` -- Node test verifying that the dashboard's Start Pipeline button stays disabled as "Starting..." during the pipeline-start grace period and recovers once it expires.
- `python/dashboard/tests/test_plugin_restart.py` -- Tests for the dashboard's plugin restart route and behindBy count, covering 404/400 errors, restart flow, and restartNeeded status.
- `python/dashboard/tests/test_plugin_restart_turn_guard.py` -- Unittest tests for a turn guard in api_plugin_restart, using a fake localhost plugin server with mocked stop and start.
- `python/dashboard/tests/test_plugin_turn_status.py` -- A Python unittest file that tests a plugin_turn_status function by sending requests to a local HTTP server and checking whether it returns running, idle, or unknown statuses for various responses.
- `python/dashboard/tests/test_plugins_manifest_fallback.py` -- Unit tests verifying that the dashboard's plugins.json reader falls back to the last good manifest when the file is truncated or empty, and that writes are atomic.
- `python/dashboard/tests/test_post_op_route.py` -- A Python unittest file that tests a Flask post-op blueprint's /post-op page, covering row ordering, tries and answers display, broken-line handling, the empty-state message, HTML escaping, and layout links.
- `python/dashboard/tests/test_project_tab_overflow.py` -- Unit tests that check the dashboard's CSS and Project-tab JavaScript source text so the '.path-row' layout rule lets wide children shrink and wrap, without measuring the actual layout.
- `python/dashboard/tests/test_question_archive.py` -- Unit tests for a dashboard route closing an owner-held question with a reason, rejecting scripts, missing reasons, and unknown IDs.
- `python/dashboard/tests/test_questions_page.js` -- A JavaScript test file that runs the waiting questions page script from templates/questions.html against a stand-in page and checks how failed sends, the 5-second send timeout, lane-held questions, one-tap suggested answers, and dashboard menu navigation behave.
- `python/dashboard/tests/test_questions_route.py` -- This Python unittest file tests the questions route of a Flask dashboard, covering the served page, listing, passing up, answering, closing, and owner-only access checks.
- `python/dashboard/tests/test_queue_page.py` -- Regression tests confirm that the queue-page helper '_compute_queue_page' in the dashboard's 'routes/shared_misc.py' returns correct totals and entries for blocked items, both unfiltered and filtered by source.
- `python/dashboard/tests/test_queue_project_filter_perf.py` -- This file is a performance and equivalence test suite that builds a large synthetic task queue fixture and checks that the optimized 'queue_response' in 'queue_project_filter.py' matches a frozen copy of the original logic.
- `python/dashboard/tests/test_queue_state_project_needs_clarification.py` -- Unit tests check that the project-aware needs-clarification queue endpoint still returns each row's needsClarification hold and status, and that other states don't gain that field.
- `python/dashboard/tests/test_queue_waiting_count.py` -- Unit tests for the queue project filter's waiting-count logic, covering transitive dependents, dependency cycles, and stuck-row sorting.
- `python/dashboard/tests/test_response_queue_route.py` -- A Python unittest file that tests a Flask route, /api/response-queue, by mocking subprocess calls and checking success, Node failure, timeout, non-JSON output, POST refusal, and recovery after failure.
- `python/dashboard/tests/test_role_question_answer.py` -- A Python unittest file with tests for a Flask role-answer endpoint, covering token checks, profession and holder authorization, answer recording, owner-only passes, and unchanged records on refusal.
- `python/dashboard/tests/test_route_latency.py` -- A pytest-style latency test that checks the /api/adhoc-tasks and /api/queue/pending routes each respond in under 3 seconds over a 3,000-record fixture queue.
- `python/dashboard/tests/test_row_action_project.py` -- Tests that verify the dashboard's queue-tab.js row actions send the row's project with each request, reject empty projects, and show server errors in toasts.
- `python/dashboard/tests/test_row_project.py` -- Unit tests checking that dashboard row actions in the task queue route each row's own project label to its registered repo root, and that unknown labels still fail.
- `python/dashboard/tests/test_stop_controls.js` -- Node test that verifies the Project tab's stop controls never force-stop on a single click, by extracting and checking the real 'stopControls' logic from project-tab.js.
- `python/dashboard/tests/test_summarize_hub_gate.py` -- Unit tests checking that a dashboard hub is marked merge-ready only when its integration gate is explicitly passed or skipped, or when no gate object exists.
- `python/dashboard/tests/test_task_amend.py` -- Python unittest file whose docstring says it tests routes/task_amend.py (amend and insert-piece), stubbing a requeue view and testing amend requests.
- `python/dashboard/tests/test_task_anywhere_cross_pipeline_premium.py` -- Tests that a task queued in another registered pipeline can be flagged for premium priority, and that bad requests (unknown ids, unknown fields, non-boolean values) are rejected.
- `python/dashboard/tests/test_task_anywhere_get_cross_project.py` -- This test file checks that GET /api/task-anywhere/<id> finds tasks in any registered project's queue and names that project.
- `python/dashboard/tests/test_task_hold.py` -- Unit tests for the hold and release routes of a task dashboard, covering state gating, validation, success cases, and 409/404/400 responses.
- `python/dashboard/tests/test_touchpoints_card.js` -- This Node test file checks that the touchpoints-chip and open-findings elements remain in the template, and that refreshOpenFindingsChip shows the open findings count or "open findings: not loaded" on failure.
- `python/dashboard/tests/test_touchpoints_card.py` -- Unit tests verifying the dashboard's touchpoints card is wired into the index page, exposed through the event stream providers, and watches the requeue-attribution database and its WAL file.
- `python/dashboard/tests/test_touchpoints_per_day.py` -- Unit tests for the touchpoints_per_day dashboard function, checking that it counts only operator-manual rows into zero-filled daily buckets and handles out-of-window or malformed dates and missing gaps.
- `python/dashboard/tests/test_touchpoints_route.py` -- Tests the Flask '/api/stats/touchpoints-per-day' route, which counts operator-manual requeues per day from a SQLite database, including missing-database and missing-table cases.
- `python/dashboard/tests/test_unmerged_branches_project_param.py` -- Tests for the unmerged-branches API's project=all, project=<id>, and notices parameters, using mocked app and branch_projects modules.
- `python/dashboard/tests/test_verdict_remote_share.py` -- Python unittest file testing remote sharing in resolve_scope and two merge rules for moved verdict stores, using stubs and fake remote readers.
- `python/dashboard/tests/test_verdict_store_strict.py` -- Unit tests check that a verdict store holding non-object JSON or unreadable data makes writers raise and stay untouched.
- `python/dashboard/tests/test_worker_model_select.js` -- Node test file that checks the shared worker model dropdown (HUB0325 W-B2): model-kind routing, the generated select markup against the pre-move Workers tab output, escaping, and the refactor's script layout.
- `python/dashboard/tests/test_worker_status_helpers.js` -- Node test file that checks the shared worker status helpers (fmtAge, statusBadgeClass, statusLabel) loaded from a browser script, plus related file-structure constraints.
- `python/dashboard/tests/test_worker_task_picker.js` -- Node test file that checks the shared worker task picker's HTML output (buildTaskPickerHtml) against hand-written expected strings, covering grouping, selection, title truncation, and labels.
- `python/dashboard/tests/test_workers_tab_optimistic.js` -- This Node.js test file uses a vm sandbox to run workers-tab.js and checks setWorkerTask's optimistic updates, rollback on failed or thrown fetches, and cancelled-confirm behavior.
- `python/dashboard/tests/test_workflow_drag.js` -- Node test file for the pure drag helpers (position saving, loading, clearing, and threshold/scale math) of the Workers workflow graph dashboard.
- `python/dashboard/tests/test_workflow_graph_view.js` -- Node test file that checks the dashboard's Workers Graph view builders (HUB0323 W-A4b) by loading the real browser scripts into a sandbox and asserting on the generated HTML and SVG.
- `python/dashboard/tests/test_workflow_groups.js` -- Tests for the Workers graph group helpers (collapsing, status aggregation, and collapsed state) in the dashboard's workflow-groups.js, run with Node's test runner.
- `python/dashboard/tests/test_workflow_layout.js` -- Node test suite for the dashboard's pure workflow graph layout function, checking layer placement, edge routing, cycles, and edge cases.
- `python/dashboard/tests/test_workflow_loops.js` -- Node test file that checks the pure loop helpers (splitIntoLoops and fitScale) used to split the Workers workflow graph into per-lane cards.
- `python/dashboard/tests/test_workflow_node_panel.js` -- Node test file that checks the Graph node panel controls (model select, switch button, and apply notes) for worker, cloud, script, source, stage, and service nodes in the workflow dashboard.
- `python/dashboard/tests/test_workflow_step_card.js` -- Node test file that checks the workflow step card helpers (scale, box sizing, model rows, lane dots, and escaping) for the dashboard.

## other

- `python/dashboard/tests/browser_workflow_graph.mjs` -- Browser test script that checks the Workers Graph view of the dashboard in real Chromium, against a scratch instance rather than the live one.
- `python/dashboard/tests/cloud-dependency-line.test.js` -- Node.js test file that checks a cloud-dependency-line module's line, row, escaping, and no-button/no-timer output, using fixtures and the node:test runner.
<!-- wiki-index:end -->
