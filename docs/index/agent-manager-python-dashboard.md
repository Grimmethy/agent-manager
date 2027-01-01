# agent-manager: python/dashboard/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## app

- `python/dashboard/app.py` -- A Python Flask dashboard module that reads queue and instance JSON files from disk, binds to 127.0.0.1 by default, and imports many helper modules.
- `python/dashboard/app_branch_helpers.py` -- This Python module contains helper functions for unmerged-branch merge and conflict checks, worktree cleanup, and main-branch detection, and was moved out of app.py.
- `python/dashboard/app_catalog_helpers.py` -- Helper module that holds dashboard catalog utilities (task-source topology fallbacks, task-family grouping, architecture-candidate parsing, and related constants), split out of app.py and re-exported from it.
- `python/dashboard/app_proactive_sweep.py` -- Helpers that start the proactive file-decompose sweep once, using a shared flock lock so the watchdog and dashboard never run duplicate copies.
- `python/dashboard/app_settings_helpers.py` -- Shared helpers for the dashboard's settings, project history, Claude/discuss provider options, project cache paths, and chat-reservation watchdog, re-exported through app.py.
- `python/dashboard/app_source_plugin_helpers.py` -- Python helper module that handles task-source name resolution, apply-task lockfile acquisition and release, plugin validation, and related dashboard utilities, re-exported by app.py.
- `python/dashboard/app_task_helpers.py` -- Shared helpers for the dashboard's task and instance data: task summaries, heartbeat and completed-task scans, JSON parsing, archive/requeue bookkeeping, and repeated-blocker matching, moved out of app.py.

## branch

- `python/dashboard/branch_base_facts.py` -- Python module that caches ahead/behind counts for unmerged branches from one git for-each-ref call, falling back to a memo for other lookups.
- `python/dashboard/branch_build_gate.py` -- Serializes concurrent builds of a project's branch list per key, letting waiting requests share a fresh-enough result instead of each triggering its own expensive git checkouts.
- `python/dashboard/branch_conflict_carry.py` -- A Python module whose docstring says it carries merge-conflict answers forward when main moves without touching a branch's files.
- `python/dashboard/branch_discard.py` -- Shared logic for discarding unmerged branches, covering the single Discard button and the batch Discard-all, with safety gating and cleanup.
- `python/dashboard/branch_git_memo.py` -- Caches git facts for unmerged branches, keyed by commit ids, so unchanged branches skip repeated git processes.
- `python/dashboard/branch_kick.py` -- Throttles the dashboard's Unmerged Branches "kick" requests so at most one per window runs immediately, with one trailing run scheduled for the rest.
- `python/dashboard/branch_projects.py` -- Python module that lists unmerged branches of every registered project via a background thread that caches each project's list, with per-branch scan timeouts and a read-only design.
- `python/dashboard/branch_redundancy.py` -- Decides which unmerged branches are not worth merging by flagging duplicate refactor candidates already on master and superseded alternative branches.
- `python/dashboard/branch_removals.py` -- Appends a JSON line to a ledger for each agent/* branch removal from origin, recording why it was deleted, on a best-effort basis.
- `python/dashboard/branch_reverify.py` -- The file is a Python module that decides whether Unmerged Branches "merge" verdicts are still trustworthy, demoting conflicting ones to needs-work and annotating duplicates and verdict age.
- `python/dashboard/branch_scan_progress.py` -- This Python module tracks in-memory progress of branch scans per repo root, with per-thread records, snapshots, and logging, though the file text is cut off at snapshot().
- `python/dashboard/branch_staleness.py` -- Classifies stale git branches as cleanup candidates or exclusions by behind-count threshold, with no I/O, for the agent-manager dashboard.
- `python/dashboard/branch_verdict_log.py` -- Logs branch verdicts onto owning task and hub history, and stamps a redraft-guiding priorVerdict onto task promptContext.
- `python/dashboard/branch_verdicts.py` -- This Python module provides verdict recording and checking for the Unmerged Branches tab, storing merge, needs-work, hold, or discard decisions per branch and commit SHA.
- `python/dashboard/branch_verdicts_pending.py` -- Python module that stores, reads, and removes pending branch verdicts as JSON files, applying them when the branch's head SHA matches the listing.

## chat

- `python/dashboard/chat_card.py` -- Chooses which GPU card runs the next chat turn by shelling out to src/chat-card.js, falling back to the inherited environment if that fails.
- `python/dashboard/chat_command_runner.py` -- It is a restricted host-side runner that executes owner-approved Chat write commands from a central allowlist, under strict argv matching, timeouts, output caps, a kill switch, and audit logging.
- `python/dashboard/chat_preempt.py` -- Python module that preempts in-flight local-GPU worker and reviewer tasks so chat messages get the shared model, with gate-state helpers and lane allowlists.
- `python/dashboard/chat_sessions.py` -- Provides the backend session logic for the dashboard's global chat panel, which talks to Claude or a local model with file read, edit, and shell access across the agent-manager, plugin, and project repos.

## cloud

- `python/dashboard/cloud-prices.json` -- Pricing data for the Claude Haiku 5.5 model used by the dashboard, giving input, output, cache-read, and long-prompt rates.
- `python/dashboard/cloud_cost.py` -- Estimates what the cloud lanes' token usage would cost on the metered Claude API, for display only, without billing or affecting any throttling.
- `python/dashboard/cloud_dial.py` -- Python helper that builds the dashboard's cloud-agent dial view, turning lane heartbeats and switch state into per-lane states and bucket counts.
- `python/dashboard/cloud_dial_rates.py` -- Computes call and token rates for cloud lanes by reading each cloud-providers gateway's /meter endpoint, summing separate ledgers, and feeding the cloud-dial panel.

## dependency

- `python/dashboard/dependency_move.py` -- Rewrites open dependents' dependsOn lists to point at the task ids a retired or replaced task was re-filed as, so waiting work isn't released early.
- `python/dashboard/dependency_rule.py` -- A read-only Python wrapper that asks the Node rule in src/dependency-release.js whether each dependency of a project is finished, raising an error instead of guessing when the rule can't run.

## drain

- `python/dashboard/drain_process.py` -- Stores and atomically writes a worker's drain state as JSON, and safely signals a drain process only if its start time still matches.
- `python/dashboard/drain_registry.py` -- Lists plugin drain processes, read from pidfiles in the shared pids folder, that are still alive so the dashboard can report them when the pipeline stops.

## hub

- `python/dashboard/hub_card.py` -- Builds a per-piece verdict list for a hub card, one entry per piece branch, falling back to a single hub-level verdict for single-branch hubs.
- `python/dashboard/hub_index.py` -- The file is a Python module that keeps a cached index of coordinator hub records per project queue, rebuilding it only when hub files change, with an environment-variable kill switch.
- `python/dashboard/hub_piece_branches.py` -- Python module defining pure helper functions that group branch dicts by hub id, aggregate piece verdicts, and check merge readiness.
- `python/dashboard/hub_pieces.py` -- Helper functions for looking up a hub's piece by branch and checking whether every piece branch in a hub has been merged, kept free of dashboard imports to avoid import cycles.
- `python/dashboard/hub_record.py` -- Provides the schema, writer, and loader for dashboard hub records, persisting them as JSON with pieceBranches defaulting to {}.

## main

- `python/dashboard/main_push_gate.py` -- Gatekeeper module that checks every dashboard route able to write to main for a READY record, using the branch's exact head sha, before the route's own code runs.
- `python/dashboard/main_push_rules.py` -- Python gate rules that refuse writes to the main branch unless the exact commit has a READY merge verdict from a human or permitted worker source.
- `python/dashboard/main_push_safe_class.py` -- Defines safe diff classes for the main-push gate, letting a worker merge verdict pass only after re-deriving the diff class.

## memory

- `python/dashboard/memory_pressure_fold.py` -- Folds memory-pressure journal entries into episodes, top offending processes, and daily summaries for the dashboard.
- `python/dashboard/memory_pressure_trail.py` -- This Python module reads the gpu-broker's memory-pressure journal and turns it into episodes, top-process snapshots, and daily views without writing anything.
- `python/dashboard/memory_status.py` -- Reads a host-memory pressure marker written by the gpu-broker and, when memory is tight or critical, fetches pause details from the broker to feed the dashboard's memory status chip.

## merge

- `python/dashboard/merge_gate_rows.py` -- The Python module merge_gate_rows.py builds merge-gate rows for one branch and its hub siblings, falling back to the full unmerged-branch list when matching is uncertain.
- `python/dashboard/merge_queue.py` -- A Python module implementing a FIFO merge queue that runs merge jobs one at a time on a daemon worker, holding the apply-task.lock file lock and tracking job status in memory.

## plugin

- `python/dashboard/plugin_process_manager.py` -- Starts and stops a dashboard plugin's standalone HTTP server, tracking its pid and log under the shared launch.sh state directories and never raising on failure.
- `python/dashboard/plugin_turn_status.py` -- Python module with plugin_turn_status, which makes one GET request to a plugin and returns running, idle, or unknown state.

## queue

- `python/dashboard/queue_events.py` -- Python writer that appends validated queue-event lines (verdicts, merges, pushes, stalls) to a shared JSONL journal that the Node consumer reads.
- `python/dashboard/queue_events_status.py` -- Reports the queue-events journal's health for the dashboard summary by counting safety-net sweep corrections, the producers' missed announcements, and the live journal size.
- `python/dashboard/queue_overlap.py` -- Pure function that matches open hub pieces to (file, route) task pairs after path normalization, excluding done or retired pieces and deduplicating by hub_id.
- `python/dashboard/queue_projects.py` -- Lookup helper that resolves a project's queue directory without requiring a git repo, so queue-only routes like archiving can work.

## task

- `python/dashboard/task_replaced_by.py` -- Finds which queue tasks list a given task ID in their 'replaces' field, so the old task can show "Replaced by" across all state folders.
- `python/dashboard/task_source_topology_fallback.json` -- This JSON file is a truncated configuration table that maps task sources to their priorities, reasoning tiers, worker types, and prompt groups for a backlog and dashboard pipeline.

## test

- `python/dashboard/test_acceptance_form_rules.py` -- Python unittest file that checks acceptance form constants (maxLines, maxLineChars) against src/acceptance-form-rules.json and verifies import behavior and refusal messages.
- `python/dashboard/test_acceptance_override.py` -- The file is a Python unittest module containing route tests for an acceptance-criteria override on answer and blocked-requeue routes, using a temporary pipeline directory and Flask test client.
- `python/dashboard/test_active_project_resolution.py` -- Tests that verify the dashboard resolves its active project from agent-manager.env first, falling back to stale process environment variables.
- `python/dashboard/test_age_gated_lane_target.py` -- Unit tests for the '_age_gated_lane_target' lookup in chat_preempt, checking that it returns the pid, task id, and start time for the reviewer lane and never sends kill signals.
- `python/dashboard/test_agents_md_in_chat.py` -- Unit tests verify that the Chat panel's 'chat_sessions.py' reads AGENTS.md from the primary repo root and folds it into the local system prompt and first Claude turn.
- `python/dashboard/test_answer_files_line.py` -- Unit tests for the dashboard route and helper that make a 'Files:' line in a clarification answer replace the task's stale 'Files:' line.
- `python/dashboard/test_api_summary_cache.py` -- Unit tests for /api/summary caching: correct counts, mtime-keyed verdict cache, TTL cache, and stale fallback during overlapping polls.
- `python/dashboard/test_api_summary_stray_json.py` -- A Python unittest file that checks GET /api/summary still returns 200 and correct counts when non-record JSON files (lists, strings, null, numbers, broken JSON) sit in queue state directories.
- `python/dashboard/test_app.py` -- Unit tests for the dashboard app's '_find_task_record_anywhere' helper, covering hub-label resolution, the HUB label regex, and no-regression checks for exact task-id lookups.
- `python/dashboard/test_apply_task_lock_dir.py` -- This Python unittest file checks that scripts/apply-task.sh uses the AGENT_MANAGER_LOCK_DIR override for its lock and skips when that lock is held.
- `python/dashboard/test_assign_task.py` -- Tests for the Workers tab operator override that pins a chosen pending task to a worker lane, preempting and requeuing whatever the lane is currently running.
- `python/dashboard/test_assign_task_claim.py` -- A Python unittest file with three route tests for the dashboard's assign-task endpoint, using stubbed CLI calls to check that refused or successful pin attempts do not leave a stale pending task file or move or kill a running draft.
- `python/dashboard/test_assign_task_refused.py` -- Unittest that mocks a refused assign-task and checks for a 409 response, no pinnedWorker stamp, and an assign-refused history event.
- `python/dashboard/test_assignable_cache.py` -- Unit tests for the assignable-task cache, checking that per-lane scans and hub lookups are reused until the queue's signature changes.
- `python/dashboard/test_atomizer_route.py` -- Tests for the Atomizer dashboard route, checking that attempts come from the real Node fold, the stage argument is passed safely, CLI failures return 502, and the page is served.
- `python/dashboard/test_brain_dump_delete_reenable.py` -- Tests that the brain-dump JavaScript delete handler re-enables its button when a request fails, and that its delete block adds no timers, by reading the JS file as text.
- `python/dashboard/test_brain_dump_routes.py` -- Regression tests for the /api/brain-dump write routes, guarding against a missing datetime/json import that caused HTTP 500 errors when routes were split into routes/brain_dump.py.
- `python/dashboard/test_branch_background_refresh.py` -- Unit tests for a background branch-list refresh function, checking that failures are logged non-fatally, the old list is kept, and the flag is cleared.
- `python/dashboard/test_branch_base_facts.py` -- This Python unittest file tests a memoization helper, 'branch_base_facts.memo_for', using fake git and memo stubs to check call counts, cached values, and trailer and warning behaviour for branch ahead and behind counts.
- `python/dashboard/test_branch_build_gate.py` -- Unit tests for a branch build gate that coalesces concurrent builds per project so simultaneous callers share one result, with an on/off switch.
- `python/dashboard/test_branch_conflict_carry.py` -- Unit tests for branch_conflict_carry, covering when an unmerged branch's conflict answer is carried or rechecked as main moves.
- `python/dashboard/test_branch_cross_project_actions.py` -- Unittest cases exercising Merge, Discard and verdict on another registered project's card, using sandbox git repos and patched locks.
- `python/dashboard/test_branch_discard_hidden.py` -- Tests that discarding a hidden stale agent/* branch works, and that other branches (non-agent names, missing branches, or unmerged real content) are rejected or kept.
- `python/dashboard/test_branch_fetch_ttl.py` -- Unit tests for the dashboard's branch-list caching TTLs, covering the timed git fetch interval and the other-projects cache duration and their environment overrides.
- `python/dashboard/test_branch_git_memo.py` -- Unit tests for the branch git memo cache (memo.get, eviction, bypass, and stats), plus listing tests that check repeated branch listings avoid redundant git calls.
- `python/dashboard/test_branch_kick.py` -- Unit tests for the branch_kick module, checking that repeated kicks are throttled within a configurable window and that trailing honours are scheduled correctly.
- `python/dashboard/test_branch_list_cache.py` -- Unit tests for the Unmerged Branches list cache's stale-while-revalidate behavior and separate git fetch timer, with recompute and git stubbed.
- `python/dashboard/test_branch_list_etag.py` -- Unit tests verifying that the dashboard's /api/git/unmerged-branches endpoint returns strong ETags and honors If-None-Match with body-less 304 responses, so the 15-second tab poll avoids re-sending the ~140 KB list when nothing has changed.
- `python/dashboard/test_branch_list_swr.py` -- This Python unittest file checks that the branch listing endpoint serves the last cached list immediately and refreshes it on a background thread, while mutating routes still recompute synchronously.
- `python/dashboard/test_branch_projects.py` -- Unit tests for the dashboard's branch_projects module, checking how unmerged branches are combined and cached across all registered projects.
- `python/dashboard/test_branch_projects_expire.py` -- Unit tests verifying that the 'expire()' function in the branch_projects dashboard module marks only the named project's cache entry as stale.
- `python/dashboard/test_branch_projects_patch_verdict.py` -- Unit tests checking that a patch verdict cache refuses updates when the caller's pipeline directory or head SHA doesn't match the cached entry, including home-project and route cases.
- `python/dashboard/test_branch_redundancy.py` -- Tests for the branch redundancy checks, which flag duplicate function-decomposition candidates in a candidates doc and detect code rewiring, using real git fixture repos.
- `python/dashboard/test_branch_redundancy_whole_file.py` -- Unit tests verify that whole-file "Remove unused file" cleanup candidates are flagged as duplicates only when their full file path matches, not when they merely share a folder.
- `python/dashboard/test_branch_redundancy_wiring.py` -- Tests that verify the branch redundancy checker is wired into the branch verdict engine, so duplicate triage branches get flagged and manual verdicts still override them.
- `python/dashboard/test_branch_reverify.py` -- The file is a Python unittest module with test cases for branch re-verify reasons, environment-based limits, verdict age text, verdict age and duplicate annotation, and a demotion switch, including tests of a "merge" verdict demotion for newly conflicting branches.
- `python/dashboard/test_branch_row_builder.py` -- Python unittest file that checks whether a per-branch row builder, '_build_branch_row', produces the same rows as '_build_unmerged_branch_list', using a temporary git repository with the fetch stubbed out.
- `python/dashboard/test_branch_scan_progress.py` -- This Python test file contains unit tests for a branch scan progress module, checking begin, step, branch_done, end, snapshot, and logging behavior across threads with a fake clock.
- `python/dashboard/test_branch_staleness.py` -- Unit tests for the pure stale-branch classifier in branch_staleness.py, covering the threshold, exclusion rules, and refile lookups.
- `python/dashboard/test_branch_verdict_endpoint.py` -- Tests for the Flask endpoint that records branch verdicts (merge, needs-work, discard) via POST /api/git/branches/<branch>/verdict, with git lookups stubbed.
- `python/dashboard/test_branch_verdicts.py` -- This Python unittest file, which uses a real temporary git fixture with a bare origin and a clone, tests the deterministic checks in branch_verdicts.py for verdicts like discard, needs-work, and unmerged branches.
- `python/dashboard/test_branch_verdicts_batch.py` -- This Python test file checks the batch verdicts endpoint and cache-patching behavior of a Flask app, using stubbed git lookups and temporary directories.
- `python/dashboard/test_branch_verdicts_hub.py` -- Unit tests checking that a hub verdict reports "pending" until every piece branch passes, then "pass".
- `python/dashboard/test_branch_verdicts_owner.py` -- This Python unittest file tests owner-decision handling for branch verdicts, covering recording verdicts from human and agent sources and the mark_owner_hold function.
- `python/dashboard/test_build_unmerged_progress.py` -- A Python unittest file that tests the progress recording of '_build_unmerged_branch_list' by using a fake git runner, an injected clock, and tests for normal scans, scans stopped partway with an error, and progress-reporting failures leaving the branch list unchanged.
- `python/dashboard/test_capability_debrief_confirm.py` -- Tests that confirming a held debrief report stamps debriefReportConfirmedAt for capability_debrief and pipeline_debrief sources but not for other sources.
- `python/dashboard/test_capability_route.py` -- Tests the '/api/capability' Flask route in the dashboard, checking that it returns Node scorecard data, handles a missing pipeline directory, and fails soft on Node errors.
- `python/dashboard/test_ceo_rules.py` -- A Python unittest file that tests a CEO rules API route and the Learned rules section of the /concerns page, using a fake bin/ceo-rules.js script in a temporary folder.
- `python/dashboard/test_chat_card.py` -- Tests for the dashboard's chat card selection logic (choosing which GPU lane serves each message), the env overrides passed to the node child process, and the move/blocked notes, with all node and model calls mocked.
- `python/dashboard/test_chat_command_runner.py` -- Unit tests for chat_command_runner, the restricted host-side runner that executes owner-approved Chat write commands against an allowlist.
- `python/dashboard/test_chat_cursor_pagination.py` -- Tests that cursor-based pagination of the completed-tasks log always advances and returns each task exactly once, even when files share identical modification times.
- `python/dashboard/test_chat_merge_handoff_prompt.py` -- Unit tests checking that the local chat system prompt warns the model that run_bash refuses git merge and push, and directs merges to the Unmerged Branches tab rather than a queued task.
- `python/dashboard/test_chat_preempt.py` -- Unit tests for the dashboard's chat "make GPU space" preemption logic, verifying which worker and reviewer lanes get killed or spared, with the P40 lane never touched.
- `python/dashboard/test_chat_ps_aux_warning.py` -- Unit tests verifying that the local chat system prompt warns the model that 'run_bash''s 'ps aux' cannot see real host processes and directs it to instance heartbeat files for liveness.
- `python/dashboard/test_chat_sessions.py` -- Tests that a non-UTF-8 AGENTS.md file makes the chat session's '_read_agents_md' function return an empty string instead of crashing.
- `python/dashboard/test_claude_pause_removed.py` -- Tests that confirm the Claude pause dashboard control has been removed: the '/api/claude-pause' route returns 404 and '/api/worker-models' no longer includes a 'claudePaused' field.
- `python/dashboard/test_client_timeout_handling.py` -- Regression tests confirming that the Claude and local tool clients convert 'subprocess.TimeoutExpired' into their own 'ClaudeClientError'/'LocalToolClientError' instead of letting it escape as an unhandled 500.
- `python/dashboard/test_cloud_cost.py` -- Unit tests for the cloud cost estimator and its dashboard route, using fake meters, rate ring, and temporary price files to check token-cost arithmetic and error handling without contacting any gateway.
- `python/dashboard/test_cloud_dial.py` -- Unit tests for the cloud dashboard's dial module, checking per-lane states (active, idle, stale, dial-off, switched-off, held-for-RAM) and bucket counts from injected inputs.
- `python/dashboard/test_cloud_dial_rates.py` -- Unit tests for the cloud dial rate module, checking gateway meter readings, shared-ledger detection, and the 10-minute rate ring without contacting any real gateway.
- `python/dashboard/test_cloud_dial_routes.py` -- Unit tests for the cloud-dial GET and POST API routes, using injected fakes so they never start node, read the real queue, call a gateway, or change the live dial.
- `python/dashboard/test_cloud_meter.py` -- Python unittest file testing a dashboard endpoint, GET /api/cloud-meter, which builds the Cloud spend panel payload from cloud and non-cloud worker lanes, mocking the gateway HTTP call.
- `python/dashboard/test_codebase_map_digest.py` -- Tests for the codebase map digest tool, verifying its injection into the Chat panel and the Claude Code SessionStart hook.
- `python/dashboard/test_completed_tasks_log.py` -- Unit tests for the dashboard's recently-completed-tasks log, covering the mtime-ordered, paginated scan of 'queue/done/', the '/api/tasks/completed' route, and the reviewer recent-tasks fix.
- `python/dashboard/test_concepts_routes.py` -- Tests for the Flask /api/concepts routes, covering listing, creating, slug-based idempotency, and the chronological concept timeline.
- `python/dashboard/test_connection_budget.py` -- Unit test that checks the dashboard's JavaScript stays within the browser's per-host limit of persistent connections, such as EventSource, WebSocket, and chat iframe connections.
- `python/dashboard/test_context_worker.py` -- A unit test module that checks the Workers tab's payload for the three context workers, using only faked data and temp directories.
- `python/dashboard/test_critical_state_routes.py` -- Python unittest tests for the critical-state dashboard routes, covering pure functions with an injected runner and end-to-end checks against a temporary instances folder.
- `python/dashboard/test_deep_dive_manual_lead.py` -- Unit tests for the dashboard's "+ Add repo" endpoint, verifying that manually entered GitHub repos are written to INDEX.md in the same format as auto-discovered Strong leads.
- `python/dashboard/test_deep_dive_project_tie.py` -- Tests that the deep-dive projects API links each scouted repo to the project it was scouted for, showing only the active project's leads unless 'scope=all' is requested.
- `python/dashboard/test_dependency_move.py` -- Unit tests for the dashboard's dependency-move logic, checking that when a task is re-filed or replaced, its open dependents are repointed to the new task ID.
- `python/dashboard/test_describe_hub_split.py` -- Unit tests checking that a hub-routed candidate split is described as a coordinator hub needing a multi-pass decomposition, while the document-split wording stays unchanged.
- `python/dashboard/test_detect_main_branch_origin_head.py` -- Unit tests showing _detect_main_branch prefers origin/HEAD over a stray main, falls back to main, and honors an environment override.
- `python/dashboard/test_discard_batch.py` -- Unit tests for the dashboard's batch "Discard all" route for unmerged branches, checking deletion, ledger writes, and verdict refusals against real git repositories.
- `python/dashboard/test_dispatch_enqueue.py` -- Tests for the dashboard's dispatch-enqueue helper and its three route call sites, checking that enqueues fire with the right arguments and never fail a request.
- `python/dashboard/test_drafting_rglob.py` -- Tests that confirm the adhoc-tasks dashboard endpoint skips non-task JSON files, such as metadata, arrays, and malformed files, during its recursive drafting scan.
- `python/dashboard/test_drain_process.py` -- Unit tests verifying that drain-process stop logic signals only on matching start times and that drain state files validate status and round-trip correctly.
- `python/dashboard/test_drain_registry.py` -- Unit tests for the dashboard's drain registry, checking that running plugin drain pidfiles are listed by the pipeline stop and status routes.
- `python/dashboard/test_env_backfill.py` -- Tests that the dashboard's backfill_env_from_file function loads missing variables from agent-manager.env into os.environ without overriding existing ones.
- `python/dashboard/test_event_stream.py` -- This file is a unittest suite that checks the dashboard's event stream, which detects changes in pipeline queue counts, worker heartbeats, and other sources so the UI can refresh on events rather than polling.
- `python/dashboard/test_expected_instances.py` -- Unit tests checking that the dashboard's expected worker, reviewer, and watchdog instance IDs match the lane definitions in src/lanes.js.
- `python/dashboard/test_failures_routes.py` -- Python unittest tests for failures Flask routes, covering cache hits, background refresh spawns, lock handling, and HTML page rendering.
- `python/dashboard/test_feature_rank_routes.py` -- Unit and end-to-end tests for the feature-rank GET and POST API routes, which wrap the 'node src/feature-rank.js' command and run against a temporary instances folder.
- `python/dashboard/test_filed_notes_hidden.py` -- Unit tests verifying that machine findings already filed as SecondBrain notes are hidden from the Filed Findings view and badge count in the agent-manager dashboard.
- `python/dashboard/test_find_task_record.py` -- Unit tests verifying that the dashboard's task-record lookup prefers active copies over archived ones, raises conflicts on duplicate active copies, and logs archive fallbacks.
- `python/dashboard/test_forge_mode_limits.py` -- This file contains unit tests that check the value of GPU_ON_LIMIT_S (1080), that run_then_record passes it to run_script, and that the child timeout is greater than 900 seconds.
- `python/dashboard/test_forge_mode_route.py` -- Unit tests for the forge-mode API route, its resource-gate logic (memory and I/O refusal rules), and the watchdog's expire line.
- `python/dashboard/test_git_discard_branch.py` -- Tests for the dashboard's Discard action on unmerged git branches, verifying it deletes the remote branch, archives the matching task as dismissed, and handles missing task files.
- `python/dashboard/test_git_merge_closes_task_log.py` -- Tests that the dashboard's merge endpoint records a local-only "merged" event in task-logs/<id>.json without committing or pushing that update.
- `python/dashboard/test_git_merge_endpoint_gates.py` -- Python unittest tests checking 404 and 409 gate responses of a merge endpoint, plus a 100-line function length limit.
- `python/dashboard/test_grill_sessions_force_complete.py` -- The file is a Python unittest that checks a forced-complete grill session does not store a CONTINUE question in its final transcript entry, with the reply and max-exchange settings mocked.
- `python/dashboard/test_has_instance_id_column.py` -- Regression test pinning '_has_instance_id_column' to return a real True or False based on whether the model_calls table has an instance_id column.
- `python/dashboard/test_held_hub_branches.py` -- This Python unittest file checks that hub child branches stay out of the Unmerged Branches list until their hub is ready, and that the hold can be turned off by an environment variable.
- `python/dashboard/test_hold_all_hubs.py` -- It's a unit-test file checking that unfinished hubs are held from merging regardless of domain, that abandoned pieces block readiness unless waived, and that other projects' held hubs are still reported.
- `python/dashboard/test_hold_verdict.py` -- Its unit tests cover the new "hold" verdict for unmerged branches: storage, the POST endpoint, redraft handling, and discard_stats.py reporting.
- `python/dashboard/test_home_verdict_row.py` -- Unit tests checking that a branch verdict patches its cached row only when the head SHA matches.
- `python/dashboard/test_hub_add_piece_route.py` -- Tests for the Flask route that adds a follow-up piece to a coordinating hub, verifying the hub stays unready to merge until the new piece is built.
- `python/dashboard/test_hub_data_route.py` -- Unit tests for the hub-data provider swap point in the dashboard, checking that the default and overridden providers are used by the app's branch-label code.
- `python/dashboard/test_hub_for_piece_branch.py` -- Tests that a coordinating hub can be found from any of its per-sub-task piece branches, not just its own branch, and that unrelated branches return nothing.
- `python/dashboard/test_hub_index.py` -- This Python unittest file tests a hub index's lookup, state, freshness, and related behavior across JSON records in coordinating and done folders.
- `python/dashboard/test_hub_index_piece_branches.py` -- Tests that a hub with two piece branches resolves each branch back to the same hub through hub_index.lookup.
- `python/dashboard/test_hub_info.py` -- Unit tests verifying that the dashboard's '_hub_info_for_task' correctly maps a task to its parent HUB#### label, sequence position, and total, including renamed hubs (via formerIds) and unlabelled or ordinary tasks.
- `python/dashboard/test_hub_insert_piece_project.py` -- This test file checks that the dashboard's insert-piece API route adds a new piece to the correct project's queue and hub, both for the active project and for a registered non-active project.
- `python/dashboard/test_hub_piece_branches.py` -- The file contains unittest test cases for grouping piece branches by hub, aggregating hub verdicts, and checking piece merge readiness.
- `python/dashboard/test_hub_pieces.py` -- Unit tests for the hub_pieces module, checking how pieces are mapped to branches and whether all of a hub's pieces have been merged.
- `python/dashboard/test_hub_priority.py` -- Tests for the dashboard route that sets, clears, and validates a coordinating hub's 'hubPriority' field, including its history events.
- `python/dashboard/test_hub_retire.py` -- Unit tests for the '/api/hub/<id>/retire' endpoint, which all-or-nothing retires a coordinating hub and its unfinished children as abandoned.
- `python/dashboard/test_hub_sibling_conflict.py` -- Tests that verify hub-sibling conflict detection, catching merge conflicts between sibling sub-tasks of one coordinator hub that edit the same file.
- `python/dashboard/test_hub_summary.py` -- Unit tests for the dashboard's hub summary logic, checking that built-but-unmerged pieces count toward progress and that a hub reads as ready to merge once every piece is built and the integration gate is clear.
- `python/dashboard/test_hub_tasks_hierarchy.py` -- Tests that verify the Hub Tasks tab orders child hubs beneath their parents in family-tree order, with correct depth, family title, and pagination.
- `python/dashboard/test_hub_tasks_rows.py` -- Unit tests for the dashboard's Hub Tasks view, checking that per-row piece counts, progress, priority and stuck reasons appear under '?project=' and that the priority and name sorts behave as specified.
- `python/dashboard/test_hub_tasks_search.py` -- This is a unittest file for the Hub Tasks search in the dashboard app, checking that '/api/queue/coordinating' finds hubs across all projects by label, record ID, or title before paging, and reports unreadable records.
- `python/dashboard/test_hub_waive_abandoned.py` -- Adds a dashboard route that lets a hub owner waive abandoned pieces with a required reason, with tests covering the flag, summary readiness, idempotency, and error cases.
- `python/dashboard/test_hygiene_inventory_route.py` -- Unit tests for the Hygiene tab's '/api/hygiene/inventory' backend route, covering the estimate calculation, its fallback when data is thin or missing, and response caching.
- `python/dashboard/test_instances_heartbeat_guard.py` -- Unit tests verifying the /api/instances route skips non-heartbeat JSON files like lists, damaged files, and dicts lacking instanceId.
- `python/dashboard/test_instances_lane_fields.py` -- Unit tests for the lane metadata (provider, taskClasses, tierB) that the /api/instances dashboard route returns for each instance.
- `python/dashboard/test_instances_process_alive.py` -- Unit test for the /api/instances endpoint, checking that stale heartbeat entries report whether their daemon process is still running (processAlive) while fresh entries report None.
- `python/dashboard/test_internal_chat_api.py` -- Unit tests for the internal chat API routes (routes/internal_chat.py), covering token auth, roots, preempt, and reservation locking for the Chat-plugin extraction.
- `python/dashboard/test_job_types_scope.py` -- Tests that check the dashboard's Job List marks agent-manager-only ("core") job sources and describes them as such.
- `python/dashboard/test_lane_idle.py` -- This Python unittest file tests Flask routes for lane idle data and developer cases, mocking the CLI and subprocess calls to check status codes and responses.
- `python/dashboard/test_lane_restart_route.py` -- Tests that the dashboard's lane restart route sends a marker file and SIGTERM only to the matching worker process, without touching pipeline helpers.
- `python/dashboard/test_machine_pause_routes.py` -- Unit tests for the dashboard's machine pause feature, checking that the pause/resume routes write and remove the '_pause-node' and '_pause-global' marker files and that the status read agrees with the node rule.
- `python/dashboard/test_main_push_gate.py` -- Unit and edge tests for the HUB0364 main-push gate, checking that merges to main are refused unless the exact commit has a recent human or worker READY verdict.
- `python/dashboard/test_main_push_safe_class.py` -- Unit tests for the main-push gate's safe diff classes, checking that docs-only, tests-only, and new-files-only changes are classified correctly and that forbidden paths are caught.
- `python/dashboard/test_main_push_safe_class_index.py` -- A Python unittest file that checks whether file paths under docs/index/ are classified as docs-only and whether a design doc outside that folder is not.
- `python/dashboard/test_manifest_tab_fixture_e2e.py` -- An end-to-end test that registers the real manifest-tab fixture plugin and checks that core serves its exact bytes and gates the route on enabled state and the AGENT_MANAGER_MANIFEST_TABS kill switch.
- `python/dashboard/test_mark_done_clarification.py` -- Tests that verify the POST /api/task/needs-clarification/<id>/done route moves held tasks to queue/done/ with proper status, terminal disposition, and history stamps, fixing a prior bug that left dependent tasks stuck.
- `python/dashboard/test_memory_pressure_trail.py` -- Unit tests for the memory-pressure data trail, checking how the gpu-broker journal is folded into episodes, offenders, and daily summaries for the dashboard.
- `python/dashboard/test_memory_status.py` -- A unit test suite for the dashboard's host-memory status module, checking how it reads the gpu-broker's pressure marker file and reports memory state, pause details, and unload options.
- `python/dashboard/test_merge_batch.py` -- A Python unittest file that tests the POST /api/git/branches/merge-batch endpoint against temporary git repositories, mocking the lock, queue, validation, and post-merge side effects, and checking merge commit order, push counts, and cleanup.
- `python/dashboard/test_merge_conflict_preview.py` -- Regression test confirming that the dashboard's merge-conflict preview agrees with a real git merge, including cases where the candidate-doc merge driver is active or inactive.
- `python/dashboard/test_merge_early.py` -- Tests for the held hub branch early merge endpoint, covering the project-tests helpers, test execution, and merge history recording.
- `python/dashboard/test_merge_fetch_timeout.py` -- Unit tests for git fetch timeout limits, skipped repeat fetches during merges, and 503 timeout responses, with git calls patched.
- `python/dashboard/test_merge_gate_per_branch.py` -- A Python unittest file that checks the unscoped merge gate reads one branch and its hub siblings through merge_gate_rows, with test cases for refusals and one allowed merge.
- `python/dashboard/test_merge_gate_refusals.py` -- A Python unittest file that pins the refusal messages and gate behaviours of '_validate_and_authorize_merge' by loading a route module with stubbed Flask and helper modules.
- `python/dashboard/test_merge_gate_rows.py` -- This Python test file for the merge_gate_rows module sets up a temporary git repo with a bare origin, uses a fake hub provider, and checks that returned rows match the full branch list.
- `python/dashboard/test_merge_hold_gate.py` -- A unittest file that pins a merge refusal: a chat or manual hold on the current head sha blocks merging, even when forced, while a person's merge verdict proceeds.
- `python/dashboard/test_merge_network_503.py` -- Mocked-git tests checking merge responses: 503 for network errors, 500 for other runtime errors, 409 for lock conflicts.
- `python/dashboard/test_merge_post_merge_timeout.py` -- Unit tests pinning that the dashboard's post-merge steps (checkout sync, task record stamp, task log close) are individually guarded so timeouts and failures become 200-response warnings rather than 500 errors.
- `python/dashboard/test_merge_queue.py` -- Python unittest tests for a merge_queue module, covering a FIFO worker that runs merge jobs under an apply-task lock, using a temporary lock directory.
- `python/dashboard/test_merge_reload_hold.py` -- A Python unittest file that tests whether a reload requested during a merge request waits until the merge response is closed, using fake reloader and merge stubs.
- `python/dashboard/test_merge_route_409_shape.py` -- Unit tests verifying that every 409 merge-route response returns a non-empty JSON reason and the exact apply-lock wording.
- `python/dashboard/test_merge_route_timings.py` -- Tests that the merge-branch API endpoint reports per-step timings and keeps its existing response shape, using faked git, sync, and plugin dependencies.
- `python/dashboard/test_model_stats_client.py` -- Tests that verify the dashboard's model_stats_client.record_call extracts real Ollama usage counts (prompt_eval_count, eval_count, eval_duration) from call results, keeping zero values and leaving them None for Claude-backed results.
- `python/dashboard/test_models_usage_route.py` -- Tests that the /api/models/usage endpoint returns an empty list instead of a 500 error when the model-stats database is empty, corrupt, or missing the model_calls table.
- `python/dashboard/test_needs_clarification_clean_slate.py` -- Tests verifying that the /resolve and /answer routes fully clear stale blocked fields when moving a held task from needs-clarification back to adhoc for a fresh attempt.
- `python/dashboard/test_needswork_worker.py` -- Unit tests for the Workers tab's Needs-Work worker card payload, checking how decisions, daily outcome counts, backlog, and mode are derived from ledger rows, using faked inputs.
- `python/dashboard/test_new_task_replaces.py` -- Tests for the dashboard's '/api/new-task' route handling of the 'replaces' field, plus the reverse lookup behind the "Replaced by" link.
- `python/dashboard/test_no_undefined_names.py` -- A Python test file that scans non-test dashboard modules with the symtable module to find undefined global names, plus sample-based tests and a check on the pipeline_1_more.py route.
- `python/dashboard/test_nodes_routes.py` -- This Python test file checks that GET /api/nodes returns the node registry with computed statuses, token-free output, and 500 errors when the node CLI fails, times out, or returns non-JSON, plus tests for the undeliverable endpoint and a read-only route.
- `python/dashboard/test_ollama_client_pinned.py` -- Tests that the dashboard's Ollama client always sends the pipeline's pinned context size and a never-expiring keep_alive, with correct fallback and unchanged other arguments.
- `python/dashboard/test_owner_holds_overseer.py` -- Unit tests for the owner-holds route that check how parked overseer-ledger tasks appear in 'GET /api/owner-holds' across the on, off, and dry-run modes.
- `python/dashboard/test_parked_verdict_single_scan.py` -- A Python unittest file that checks a branch-list build scans git once, covering cases where a parked verdict's branch is gone or still listed.
- `python/dashboard/test_pin_task_project.py` -- Test that checks the /api/pin-task endpoint forwards an optional project argument to the pin CLI and returns a 409 with an error when the project is unregistered.
- `python/dashboard/test_pin_task_route.py` -- Integration tests for the pin/unpin task and pinned-lanes dashboard routes, running the real 'src/pinned-lane-cli.js' against a temporary fake world with a stubbed 'systemctl'.
- `python/dashboard/test_pipeline_intent.py` -- Unit tests for the pipeline-intent writer and the forge-mode hooks that record whether the pipeline is running, paused, or stopped.
- `python/dashboard/test_pipeline_live_counts.py` -- Tests that verify the dashboard's pipeline live-count and source-name helpers handle queue files containing valid non-object JSON (such as lists or strings) by bucketing them under "(unknown)" instead of crashing.
- `python/dashboard/test_pipeline_map_cache.py` -- It's a unittest suite that checks the dashboard's /api/pipeline-map endpoint caches its topology from the Node dump command and refreshes it in the background.
- `python/dashboard/test_pipeline_ops_workers.py` -- This file is a Python unittest module that tests the Workers tab's card data builder for pipeline-ops workers, using faked inputs and a temporary HOME directory.
- `python/dashboard/test_pipeline_ops_workers_atomizer.py` -- Unit tests for the Workers tab's task atomizer card, checking its worker ordering, ledger and switch paths, and enable/disable behavior against a temp HOME.
- `python/dashboard/test_pipeline_ops_workers_deadend.py` -- This is a unittest file that checks the dead-end register card on the dashboard's Workers tab, covering how its data is read, validated, and kept out of API responses.
- `python/dashboard/test_pipeline_ops_workers_hubsplit.py` -- Tests that the Workers tab's hubsplit card reports its configuration from its ledger and toggles its own off-switch marker, using a temp HOME.
- `python/dashboard/test_pipeline_ops_workers_order.py` -- A Python unittest file that checks the Workers tab card order by verifying every name in the WORKERS tuple appears in poWorkerOrder, that shepherd precedes yield, and that shepherd has a label entry.
- `python/dashboard/test_pipeline_ops_workers_overseer.py` -- Tests for the Workers tab's overseer card, checking that it counts each parked task once, only for actions really performed, and handles missing ledgers or project lists.
- `python/dashboard/test_pipeline_ops_workers_ownerbatch.py` -- A Python unittest file testing the owner batch card and pipeline ops workers routes, reading from a temp HOME.
- `python/dashboard/test_pipeline_ops_workers_yield.py` -- This is a unittest file that checks the Workers tab's yield card, which shows the first-pass pipeline report built from worker data in a temporary HOME.
- `python/dashboard/test_pipeline_running.py` -- A Python unittest file containing test cases for pipeline liveness checks in app.py, covering heartbeat freshness, process IDs, and daemon scans.
- `python/dashboard/test_plugin_behind_cwd.py` -- This test file checks that the plugin behind-checkout detection uses the plugin's own working directory from its process block, not the dashboard's directory, so unchanged plugins aren't falsely flagged as needing a restart.
- `python/dashboard/test_plugin_ensure_started_route.py` -- Tests for the dashboard's POST /api/plugins/<name>/ensure-started route, which lazily starts a plugin's backend process so the iframe it embeds isn't pointed at a dead port.
- `python/dashboard/test_plugin_process_manager.py` -- Unit tests for the plugin process manager, covering its port-guard fix that refuses to start when an untracked process already holds the plugin's port, plus env passthrough to child processes.
- `python/dashboard/test_plugin_proxy.py` -- Tests for the dashboard's generic reverse proxy that forwards '/api/plugins/<name>/proxy/...' requests to an active plugin, covering 404s, 502s, JSON/SSE passthrough, and upstream error relay.
- `python/dashboard/test_plugin_ui_asset_route.py` -- Unit tests for the core-served plugin UI route GET /api/plugins/<name>/ui/<filename> and its resolver, checking that only enabled plugins with a valid tab can serve .js/.css files from their ui/ directory, with traversal and symlink escapes refused.
- `python/dashboard/test_plugins_add_tab.py` -- Tests that the dashboard's POST /api/plugins/add endpoint accepts, validates, and stores optional tab, url, and process declarations in the plugins manifest.
- `python/dashboard/test_plugins_example_validation.py` -- Unit tests verifying that the example plugin configuration file's entries pass the dashboard's tab validation and contain no machine-specific values.
- `python/dashboard/test_plugins_install.py` -- Unit tests for the /api/plugins/install endpoint, checking free installs, paid rejections, unknown IDs, and duplicate registrations with stubbed git/npm calls.
- `python/dashboard/test_plugins_manifest.py` -- Unit tests for the Plugins tab manifest helpers in app.py, covering plugins.json seeding from env, read/write round-trips, and plugin root resolution.
- `python/dashboard/test_plugins_marketplace.py` -- Unit tests for the plugin marketplace API endpoint, covering catalog loading, validation, error handling, and installed-version status in app.py.
- `python/dashboard/test_plugins_update.py` -- Unit tests for the /api/plugins/update endpoint, using temp-directory fixtures and stubbed git/npm subprocess and pipeline calls.
- `python/dashboard/test_preflight.py` -- Pre-flight checks at pipeline start report uncommitted tracked-file changes in git repos and save them as patch snapshots without blocking the run.
- `python/dashboard/test_premium_priority.py` -- Unit tests for the dashboard's "premium priority" pin route, checking that POST /api/task-anywhere/<id>/premium-priority finds a task in any queue state, sets or clears its flag, and logs history.
- `python/dashboard/test_priority_family.py` -- Unit tests for the dashboard's Job List source-family priority grouping, checking that shifting a family's priority preserves member offsets.
- `python/dashboard/test_proactive_sweep_argv.py` -- Unit tests verifying that the proactive decompose sweep's '--force' launch uses the shared flock lock, falls back to plain node when flock is missing or on Windows, and is excluded while the lock is held.
- `python/dashboard/test_project_checkout_sync.py` -- Tests that a checkout is fast-forwarded to main after another project's merge when safe, otherwise left unchanged.
- `python/dashboard/test_queue_api.py` -- Tests for the dashboard's /api/queue endpoint, covering project filtering, cross-project dependency resolution, and paging latency.
- `python/dashboard/test_queue_events.py` -- Python test module that checks the queue-events journal writer, including its format, error handling, and cross-language compatibility with the Node reader.
- `python/dashboard/test_queue_events_emit.py` -- Tests that verify the dashboard emits queue-event journal entries for recorded verdicts and branch merges, including the failure and off-switch cases.
- `python/dashboard/test_queue_events_status.py` -- Unit tests for the dashboard's queue-events journal counter, checking that '/api/summary' reports reconcile counts and journal size correctly, including corrupt-input handling and a cross-language check against the Node writer.
- `python/dashboard/test_queue_overlap.py` -- A Python unittest file with tests for the find_overlaps function, covering normalization, status exclusion, deduplication, and ordering.
- `python/dashboard/test_queue_states.py` -- Unit tests checking that the dashboard's QUEUE_STATES includes the "adhoc" queue state and that the existing states keep their order.
- `python/dashboard/test_read_job_type_counters.py` -- Tests that the dashboard's job-type counters reader returns an empty dict when the counters file holds non-object JSON (a list or string), so the /api/job-types routes don't crash.
- `python/dashboard/test_reload_hold.py` -- The file contains unit tests for reload_hold.py, covering held reload triggers, gate installation, and app.py startup ordering.
- `python/dashboard/test_repeat_hold.py` -- Python unittest file checking a blocked task's repeat hold count and reason via two API routes, using temporary files.
- `python/dashboard/test_repeated_blocker_guard.py` -- Unit tests for the dashboard's "requeue a blocked task" guard, checking that repeated blocker reasons are detected and genuinely different ones are not.
- `python/dashboard/test_reports_routes.py` -- Unit tests for the paginated GET /api/reports endpoint, checking limit/offset paging, out-of-range offsets, invalid parameter handling, and the period filter.
- `python/dashboard/test_requeue_abandons_branch.py` -- Tests that the dashboard's requeue endpoint marks a previously applied but unmerged task as abandoned and deletes its superseded remote agent branch.
- `python/dashboard/test_requeue_adhoc.py` -- Tests the Python helper logic for resolving adhoc task requeue dependencies, mirroring the JavaScript isDependencySatisfied check, without needing Flask.
- `python/dashboard/test_requeue_apply_only.py` -- This file is a Python unittest module that tests requeueing blocked tasks at the apply stage, checking for a 200 response, the record moving to approved, and a timestamped history event.
- `python/dashboard/test_requeue_circuit_breaker.py` -- Tests that a blocked task with circuitBreaker set to True is refused with HTTP 409 and stays in queue/blocked, while non-True values don't trigger the guard.
- `python/dashboard/test_requeue_dependency_rule.py` -- Unit tests confirming the dashboard's adhoc requeue and task list apply the same dependency-release rule as the lanes.
- `python/dashboard/test_requeue_feedback.py` -- Unit tests for the requeue route's feedback key, covering history storage, prior-feedback appending, text cleaning, and HTTP 400 rejection of non-string values.
- `python/dashboard/test_requeue_keeps_shared_branch.py` -- This Python unittest file tests that a requeue keeps a git branch shared with a live sibling task, and it also covers the cases where the sibling is merged or the sibling check fails.
- `python/dashboard/test_requeue_needs_clarification.py` -- Tests that verify the dashboard lets non-adhoc needs-clarification tasks be requeued to pending while refusing adhoc-shaped ones.
- `python/dashboard/test_requeue_preserves_coordination_fields.py` -- Tests that verify the '/api/task/<state>/<id>/requeue' endpoint preserves coordination fields ('stacked', 'dependsOn', 'atomic', 'prerequisiteHubs') on blocked tasks moved back to pending.
- `python/dashboard/test_requeue_preserves_history.py` -- Tests that the dashboard's task requeue endpoint appends to a task's history rather than replacing it, preserving the original blocked reason and creation time.
- `python/dashboard/test_requeue_preserves_prior_verdict.py` -- Tests that requeuing a task from done or blocked keeps its promptContext.priorVerdict while dropping drafting artifacts like priorRejectionFeedback.
- `python/dashboard/test_required_plugins_route.py` -- Tests for the dashboard's /api/required-plugins route, checking that the required-plugins status check returns a 200 response with the right result or error for each outcome.
- `python/dashboard/test_rereview_route.py` -- Unit tests for the dashboard's re-review route, checking that a review-stage-blocked task moves back to review with its draft intact and is refused when it has no draft.
- `python/dashboard/test_response_compression.py` -- Unit tests verifying the dashboard's gzip response-compression hook, covering when compression applies and when it must be skipped (small, streamed, binary, encoded, or error responses) and how ETags and 304 revalidation behave.
- `python/dashboard/test_schedule_route.py` -- Tests that the dashboard's Schedule page, its '/api/schedule' view (with a mocked Node command), error handling, and tab wiring work correctly.
- `python/dashboard/test_single_flight_lock.py` -- Tests the single-flight lock's acquire() and release() functions, including per-model keys, timeouts, and multi-process blocking behavior.
- `python/dashboard/test_stale_branch_route.py` -- Tests that verify the /api/git/stale-branch-candidates route returns correctly shaped, read-only stale-branch classification results using stubbed branch data.
- `python/dashboard/test_stall_stages_mirror.py` -- Guards that the Python STALL_STAGES list in queue_events.py matches the JavaScript STALL_STAGES array in src/queue-events.js, in the same order.
- `python/dashboard/test_stalled_worker.py` -- Unit tests for the Workers tab's stalled-task worker panel payload (routes/stalled_worker.py), run against faked ledger, systemd, gateway, and temp-dir state.
- `python/dashboard/test_start_pipeline_apply_root.py` -- A Python unittest file that checks how '_start_pipeline' sets or clears the AGENT_MANAGER_APPLY_REPO_ROOT, AGENT_MANAGER_GREP_DIRS, and AGENT_MANAGER_APPLY_MODE environment values per project.
- `python/dashboard/test_stop_pipeline_keeps_plugins.py` -- Tests that the dashboard's pipeline stop command passes --keep-plugins and --keep-dashboard to stop.sh (graceful and force paths) so plugin servers aren't killed, after a 2026 incident.
- `python/dashboard/test_stop_task.py` -- Contains tests for the POST stop-task endpoint, which kills a worker's task via a stubbed signal and requeues it.
- `python/dashboard/test_stranded_sources_route.py` -- Unit tests for the stranded-sources Flask route, checking that it returns CLI rows, caches results, and returns 502 on CLI failure or bad JSON.
- `python/dashboard/test_summary_badge_suppressed.py` -- Unit test checking that the dashboard's /api/summary endpoint excludes suppressed entries from the brain-dump and filed navigation badge counts, fixing a live mismatch with the list view.
- `python/dashboard/test_swr_cache.py` -- Tests for the dashboard's stale-while-revalidate caching of lane data, covering refresh timing, failure handling, and background threading.
- `python/dashboard/test_sync_live_checkout.py` -- Tests that verify the dashboard's live checkout sync ('app._sync_live_checkout') handles clean fast-forwards, dirty tracked files, and untracked or ignored file collisions correctly, using temporary git repos.
- `python/dashboard/test_task_actions_project_param.py` -- Tests that verify the dashboard's task actions (requeue, archive, retire, rereview, staleness-keep, context-trim-keep) honor the optional 'project' parameter and act only on the targeted project's queue.
- `python/dashboard/test_task_amend_project.py` -- A Python unittest file that tests a project-scoped amend route, using a stubbed routes.task module and temporary directories to check that the project parameter selects the correct queue and that unregistered projects return 404.
- `python/dashboard/test_task_archive_dependents.py` -- Tests that archiving a task with dependents names them and leaves them unreleased unless the caller explicitly chooses to release them.
- `python/dashboard/test_task_archive_disposition.py` -- Unit tests confirming the dashboard's Archive button marks abandoned unfinished tasks with a disposition so their dependents are released.
- `python/dashboard/test_task_archive_manual.py` -- Unit tests verifying that manual task archiving in the dashboard stamps a valid or default reasonCode on the archived record and rejects invalid codes with a 400 error.
- `python/dashboard/test_task_archive_queue_only_project.py` -- This test file checks that the dashboard's task-archive route can archive tasks in a registered project whose repo root is a subfolder without its own '.git', while unregistered projects still return 404.
- `python/dashboard/test_task_archive_unstarted.py` -- Unit tests for the dashboard's archive route, checking that adhoc and pending tasks can be archived as abandoned while in-flight tasks are still refused.
- `python/dashboard/test_task_clarification_project.py` -- Tests that the needs-clarification answer route resolves a project by label, registered root, or symlinked/trailing-slash path, and rejects unknown projects with a 400.
- `python/dashboard/test_task_complexity_score.py` -- Smoke tests for the inert 'src/task-complexity-score.js' five-factor task complexity classifier, checking its scoring, tiers, and export shape.
- `python/dashboard/test_task_cost_summary.py` -- Tests that check the dashboard's task cost summary returns None, rather than crashing, when the model-stats SQLite database file is corrupt or missing.
- `python/dashboard/test_task_depends_on.py` -- Tests for the task-anywhere API's ability to add or remove dependsOn task IDs across queues, checking idempotency and validation.
- `python/dashboard/test_task_link.py` -- Unit tests for the dashboard's POST /api/task-anywhere/<id>/link endpoint, checking that typed, idempotent, validated links are written onto task records in any queue state, including done.
- `python/dashboard/test_task_links.py` -- Unit tests for the Python-side reverse lookup of task links (incoming and outgoing) in the task dashboard, run against a real SQLite fixture database.
- `python/dashboard/test_task_log_fallback.py` -- Tests that the dashboard finds a task's title and description from its git-tracked task-logs JSON when the queue/ record is missing.
- `python/dashboard/test_task_metadata.py` -- Unit tests for the dashboard's '_files_touched_for()' and '_task_input_summary()' helpers, covering how task metadata lists the files a task changed.
- `python/dashboard/test_task_project_routes.py` -- Tests that verify the dashboard's hub-retire and needs-clarification answer routes accept a '?project=' parameter to act on a different registered project's queue, using sandboxed temp directories.
- `python/dashboard/test_task_project_scope.py` -- Unit tests verifying that the task archive and requeue endpoints act on the project named by '?project=' (or body 'project'), returning 404 for unregistered projects and falling back to the active project only when none is given.
- `python/dashboard/test_task_requeue_premium.py` -- Tests that the dashboard's Requeue button keeps premium-priority and human-queue fields intact when moving a task from blocked, done, or archived back to pending.
- `python/dashboard/test_task_routes_project_param.py` -- Unit tests verifying that the single-task dashboard routes (detail, needs-clarification answer, and resolve) correctly use the optional 'project' parameter to target the right project's queue, using temp pipelines and a stubbed registry.
- `python/dashboard/test_task_stop_route.py` -- A Python unittest file that tests the POST /api/task/drafting/<task_id>/stop route, covering lane resolution, repeated stops, a 404 for unknown IDs, and a 409 when a record leaves its lane mid-request.
- `python/dashboard/test_token_efficiency_routes.py` -- Unit tests for the /api/token-efficiency dashboard route, using an injected fake runner so the real Node command and model-stats.db are never touched.
- `python/dashboard/test_trajectories.py` -- Unit tests for the read-only trajectory viewer routes, checking run listing, page rendering, HTML escaping, and 404 handling for bad run names.
- `python/dashboard/test_triage_branch_title.py` -- Unit tests asserting that triage branch titles count added AC candidate headings rather than the tip commit's subject.
- `python/dashboard/test_unmerged_branch_task_log.py` -- Tests for enriching Unmerged Branches modal details by linking branch commits to their originating task logs and owning coordinator hub.
- `python/dashboard/test_unmerged_squash_merged.py` -- Tests that the dashboard's Unmerged Branches list hides branches whose content was already squash-merged into main, by comparing file contents rather than commit ancestry.
- `python/dashboard/test_verifier_worker.py` -- Unit tests for the Workers tab's branch-verifier card payload, using faked data and temp directories only.
- `python/dashboard/test_wait_for_apply_lock.py` -- Python unittest tests checking that _wait_for_apply_lock blocks until another process releases the apply-task.lock file, using a temp directory and a child process holding the flock.
- `python/dashboard/test_wikilink_card.py` -- Python unittest file that tests a Flask wikilink card route and its page script, using a stand-in subprocess call and a Node.js harness to check the rows the card displays.
- `python/dashboard/test_windows_retired.py` -- Unit tests confirming the Windows support retired under HUB0365 stays removed: PowerShell scripts, launch.bat, and Windows-specific dashboard code paths.
- `python/dashboard/test_work_queue_routes.py` -- Integration tests for the dashboard's work-queue API routes, exercising the real route and node data module against temporary files.
- `python/dashboard/test_worker_project.py` -- Tests that verify the dashboard's Workers tab labels each worker's task with its project, including borrowed tasks from other projects in the idle pool.
- `python/dashboard/test_worker_switch_routes.py` -- Tests for the dashboard's Workers on/off switch routes, checking that toggling a worker only creates or removes its marker file and never restarts the pipeline.
- `python/dashboard/test_worker_trigger.py` -- Unit tests for how the Workers dashboard reads a worker's watchdog trigger state, using a temp HOME and a real file lock.
- `python/dashboard/test_workflow_graph_route.py` -- Unit tests for the '/api/workflow-graph' dashboard route, checking that 'assemble_graph' builds the graph from injected fakes and degrades gracefully when inputs fail.
- `python/dashboard/test_worktree_cleanup.py` -- Unit tests for the worktree cleanup and add-timeout helpers in app_branch_helpers.py, run against real temporary git repositories.

## other

- `python/dashboard/acceptance_override.py` -- Python module that replaces a task's promptContext.acceptanceCriteria after validating operator-supplied lines, keeping the old list in acceptanceCriteriaReplaced and logging a history entry.
- `python/dashboard/apply_lock_test_mixin.py` -- Test mixin that gives each test its own temporary apply-lock directory via an environment variable, so tests never touch the real home-directory lock.
- `python/dashboard/assignable_cache.py` -- Caches assignable-task scan and hub lookup results for the Workers-tab endpoint, invalidating them by queue file-change signature rather than a timer to cut repeated slow queue scans.
- `python/dashboard/candidate_file_key.py` -- Builds the duplicate key for whole-file "Remove unused file <path>" candidates in Docs/*_CANDIDATES.md, keyed by full path rather than an identifier.
- `python/dashboard/clarification_text.py` -- Provides utilities to fold a new human design decision block into raw text, keeping prior decisions and the original task text intact.
- `python/dashboard/claude_client.py` -- A Python wrapper that lets the dashboard's interactive sessions call Claude Code through the Node 'claude-client.js' module as a subscription-based alternative to the local Ollama client.
- `python/dashboard/codebase_map_digest.py` -- Builds a compact SessionStart digest of the repo's codebase map file, so agents check it before grepping and it gets injected into dashboard chat sessions.
- `python/dashboard/context_log_retrieval.py` -- Loads Chat context-log entries from the Second Brain vault on demand, filtering them by project and task reference into a size-capped audit-tagged block.
- `python/dashboard/discuss_sessions.py` -- Shared module for "Discuss" chats, an open-ended, user-ended conversation with the local or Claude model that adds context to a brain-dump entry or vault note before it's finalized.
- `python/dashboard/dispatch_enqueue.py` -- Python helper that asks the dashboard's dispatch-enqueue Node script to add newly claimable tasks to the dispatch queue, in the background, without blocking routes.
- `python/dashboard/event_stream.py` -- Shared watcher that pushes change events (counts, workers, branches, plugins, project, providers) to dashboard browser tabs over GET /api/stream, replacing their 5-second polling.
- `python/dashboard/forge_mode.py` -- A Flask-facing Python module that exposes GET and POST handlers for the /api/pipeline/forge-mode endpoint, which run the src/forge-mode.js script in status, on, or off modes, check memory and I/O limits before starting, and record pipeline state transitions.
- `python/dashboard/gate_test_support.py` -- Python test helpers for a main-push gate, including a Flask test client with the gate bypassed and fake git calls for merge-route tests.
- `python/dashboard/git_checkout_ref.py` -- Python helper that fetches git tags, tries each candidate ref via checkout, and falls back to the origin/HEAD default branch, raising RuntimeError on failure.
- `python/dashboard/grep_fetch_client.py` -- Python wrapper that lets Ornith Discuss sessions ground replies in project files by having the harness run a Node-based repo grep via arch-import-fetch.js.
- `python/dashboard/grill_sessions.py` -- Python module defining Socratic question-and-answer session logic, persisted to a JSON file, with a six-answer cap enforced in code.
- `python/dashboard/local_tool_client.py` -- Python wrapper that runs the Node local-tool-client's multi-turn tool-calling loop for the dashboard's Chat panel, with a subprocess timeout and env setup.
- `python/dashboard/model_stats_client.py` -- Python wrapper that sends interactive dashboard chat-session model calls and outcomes to the Node model-stats database, so they appear in the Models tab.
- `python/dashboard/needs_clarification_dedup.py` -- Python module that deduplicates Needs Clarification rows by task_id and normalized openQuestions text, and gathers them across projects while recording per-project read errors.
- `python/dashboard/ollama_client.py` -- Python client for the dashboard's Grill Me and Grill With Docs sessions, calling Ollama's /api/generate with a pinned context size and keep-alive.
- `python/dashboard/pipeline_intent.py` -- Records the dashboard's pipeline start, stop, pause, and resume state atomically to a JSON file so crash recovery can detect unexpected running pipelines.
- `python/dashboard/preflight.py` -- Before a pipeline starts, this module reports uncommitted tracked git changes and saves them as a patch snapshot, without ever blocking the start or modifying the repo.
- `python/dashboard/project_checkout_sync.py` -- Python code that fast-forwards other projects' main-branch checkouts to origin after a merge, refusing unsafe cases.
- `python/dashboard/reload_hold.py` -- Python module that gates Werkzeug reloads so they wait until all in-flight Flask requests finish, using an in-memory counter and condition variable.
- `python/dashboard/remote_identity.py` -- Python module with helpers that normalize git remote URLs to a canonical host/owner/repo form and read a repository's raw origin remote URL via git.
- `python/dashboard/repeat_hold.py` -- Python module that reads the overseer's ledger to find the newest 'repeat-block-hold' row for a blocked task, returning its count and reason or None.
- `python/dashboard/requeue_attribution_client.py` -- A Python wrapper that lets the Flask dashboard record manual requeues by shelling out to the Node requeue-attribution classifier, failing silently on any error.
- `python/dashboard/response_compression.py` -- Gzips the dashboard's text responses (HTML, JS, CSS, JSON) via an after_request hook, skipping streams, non-200 responses, already-encoded bodies, and small payloads.
- `python/dashboard/single_flight_lock.py` -- Python-side counterpart to the Node and bash single-flight lock, a real flock(2) mutex that serializes Ollama model use and gives Discuss priority.
- `python/dashboard/stale_branch_lookup.py` -- Provides a discard path for hidden stale agent/* branches in the dashboard, looking up remote refs already merged or content-identical to main and returning a row the discard route accepts.
- `python/dashboard/swr_cache.py` -- Caches an expensive computation (running 'node src/lanes.js') to serve stale values while refreshing in the background, invalidating on dependency changes rather than a timer.
- `python/dashboard/touchpoints_per_day.py` -- Counts operator-manual requeues per UTC day over a rolling window for the owner-touchpoints dashboard, and lists operator actions that cannot yet be counted.
- `python/dashboard/verdict_store.py` -- Defines the verdict store's file path, write lock, lenient and strict readers, and atomic JSON writer.
- `python/dashboard/worker_switch.py` -- Lets the dashboard read and toggle operator on/off switches for worker lanes by delegating marker-file writes to src/worker-switch.js.
<!-- wiki-index:end -->
