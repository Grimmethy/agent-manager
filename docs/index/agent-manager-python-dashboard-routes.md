# agent-manager: python/dashboard/routes/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## cloud

- `python/dashboard/routes/cloud_cost.py` -- Flask endpoint that serves a display-only API-equivalent cost estimate for the cloud lanes, combining gateway meter readings, measured token rates, and owner-editable prices.
- `python/dashboard/routes/cloud_dial.py` -- Flask endpoint module for GET and POST /api/cloud-dial that reads and sets the cloud-agent dial for the Workers tab, using the node 'src/cloud-dial.js' script for state and writes.
- `python/dashboard/routes/cloud_meter.py` -- Flask route that fetches a cloud lane's /meter endpoint to build a spend payload, or an unavailable status on failure.

## deadend

- `python/dashboard/routes/deadend_owner_batch_card.py` -- The file is a Python module that reads and pages the dead-end owner batch JSON file, summarizing its causes, counts, and cases for a dashboard card.
- `python/dashboard/routes/deadend_register_card.py` -- Reads the dead-end register JSON written by the pipeline-ops writer and safely returns its card, counts, and ledger figures for the Workers dashboard panel.

## pipeline

- `python/dashboard/routes/pipeline_1_more.py` -- This Python file defines Flask blueprint routes and helper functions for pipeline management, including reading projects.json test commands, running project tests with a timeout, and recording held-merge history in a hub task file.
- `python/dashboard/routes/pipeline_ops_workers.py` -- This Python Flask module defines routes that display status cards for pipeline-ops workers (such as scout, checker, merger, and yield) on the Workers tab, reading their ledgers, on/off markers, and trigger files from a state directory.

## price

- `python/dashboard/routes/price_refresh_card.py` -- Builds the Workers tab's price-refresh card payload from a run record, summarising pages read, changes, and dead links.
- `python/dashboard/routes/price_refresh_run.py` -- A Flask POST endpoint that runs one price-refresh cycle by spawning a Node script via subprocess, returning its JSON output as the response.

## queue

- `python/dashboard/routes/queue_page_index.py` -- Provides a lightweight, directory-scan-only index of queue task IDs, states, and projects, used to resolve task dependencies without reading JSON.
- `python/dashboard/routes/queue_project_filter.py` -- The file is a Python module with project filter helpers for the GET /api/queue endpoint, defining functions that parse project parameters, collect task pieces, and resolve dependencies.

## task

- `python/dashboard/routes/task.py` -- This Python file defines Flask routes and helper functions for a task dashboard, including requeue and archive handling, registry-based project lookup, and lazy imports from app.py.
- `python/dashboard/routes/task_amend.py` -- Defines Flask routes that amend blocked or needs-clarification tasks, correct pending task criteria, and insert pieces into hubs.
- `python/dashboard/routes/task_anywhere_1_more.py` -- This Python Flask blueprint defines API routes that find a task's JSON record across project queue directories, returning it with related cost, file, work-log, and link data.
- `python/dashboard/routes/task_anywhere_other_pipelines.py` -- Flask endpoint that lists queued tasks (pending and adhoc states) from every registered pipeline except the active one, read-only.

## test

- `python/dashboard/routes/test_adhoc_project_merge.py` -- Unit tests verifying the 'merge_adhoc_projects' function, which combines per-project rows into one list and filters by project name using in-memory data.
- `python/dashboard/routes/test_adhoc_route_merge.py` -- Route tests for the /api/adhoc-tasks endpoint, checking merged results across two temp projects without reading the live queue.
- `python/dashboard/routes/test_assign_task_adhoc.py` -- Unittest tests for the assign-task endpoint with an adhoc-queued task: promotion, 409 on unmerged dependency, and 404 when absent.
- `python/dashboard/routes/test_critical_position_route.py` -- A Python unittest file that checks GET /api/critical numbers items with positions 1 to N, oldest setAt first and missing setAt last, and that positions renumber from one after a clear.
- `python/dashboard/routes/test_critical_state_clear.py` -- Unit tests for the critical-state Flask routes, checking that GET /api/critical passes through items and suggestions, and that POST /api/critical/clear returns 400 without calling the CLI when the id is missing or flag-like.
- `python/dashboard/routes/test_held_hub_actions.py` -- This Python unittest file checks that held-hub retire, merge-built, and discard routes write history events to disk, using a temporary queue directory and mocked helpers.
- `python/dashboard/routes/test_instances.py` -- Unit tests for the pin-lane and unpin-lane '/api/instances' Flask routes, covering success, duplicate-pin, missing-ID, and unknown-instance cases.
- `python/dashboard/routes/test_nav_order.py` -- A Python unittest file that tests saving, validating, resetting, and reading a navigation order through routes/nav_usage.py, using a temporary state directory.
- `python/dashboard/routes/test_nav_usage.py` -- Tests for the tab usage store in routes/nav_usage.py, covering seven-day roll-off, atomic writes, corrupt-file recovery, concurrent posts, and restart persistence.
- `python/dashboard/routes/test_requeue_continuation.py` -- Unit tests for a plan_blocked_requeue function, checking how agentic continuation fields, partial diffs, operator feedback, and fresh-restart history are carried or discarded when requeuing a blocked task.
- `python/dashboard/routes/test_task.py` -- This file holds unittest cases for a needs-clarification answer endpoint, covering moving a held task to adhoc, rejecting unknown project names with 400, and returning 404 or 400 instead of answered:true.
- `python/dashboard/routes/test_task_anywhere_depends_on.py` -- This file is a Python unittest module with five tests that check a POST route for adding and removing task dependencies, using a temporary queue and the Flask test client.
- `python/dashboard/routes/test_task_anywhere_link_replaced_by.py` -- Python unittest file that tests that the POST /api/task-anywhere/<id>/link route accepts kind 'replaced-by' and records the link in a temporary queue.
- `python/dashboard/routes/test_task_requeue_redo_split.py` -- Python unittest file with fixtures testing that the dashboard requeue route redoes rejected splits with reviewer reasons, skipping other blocked records, diff drafts, leaves, and one-file records.
- `python/dashboard/routes/test_unlaunched_workers.py` -- Contains unittest tests for the GET /api/workers/unlaunched route, mocking subprocess.run for success, nonzero exit, and unparseable output cases.
- `python/dashboard/routes/test_verdict_supersede.py` -- A Python unit test file, truncated mid-test, that checks a Flask dashboard route so a merge verdict is refused with HTTP 409 when it would replace a standing needs-work or hold verdict on the same commit.
- `python/dashboard/routes/test_work_queue_timeout.py` -- Python unittest file that checks the work-queue node runner passes no subprocess timeout, the expected keyword arguments, the data script argv, stdin, the script override, and the registry path env variable, with subprocess.run mocked.

## worker

- `python/dashboard/routes/worker_models_1_more.py` -- Flask blueprint of worker-model override, Ollama model listing, and per-model implement-stage A/B stats API routes for the dashboard.
- `python/dashboard/routes/worker_trigger.py` -- This module reads a worker's watchdog trigger state files (trigger JSON, drain lock, and beat timestamp) to report on the Workers tab whether the worker is listening, draining, backlogged, idle, or never triggered, without running any subprocess.

## other

- `python/dashboard/routes/__init__.py` -- an empty file
- `python/dashboard/routes/adhoc_project_merge.py` -- Pure helper that merges adhoc task rows across registered projects, tags each with its project and repo, deduplicates them, and applies a project filter.
- `python/dashboard/routes/benchmark.py` -- Flask blueprint of benchmark API routes for the dashboard: listing test cases with per-case best/worst model stats, listing Ollama models, and starting benchmark runs.
- `python/dashboard/routes/brain_dump.py` -- Flask blueprint of JSON API routes for the Brain Dump tab, filtering human-captured notes and machine-raised findings by status.
- `python/dashboard/routes/branch_verdicts.py` -- A Flask blueprint module that defines a POST route for recording verdicts on unmerged branches, validating the request body, checking branch listings, and storing pending verdicts when a branch exists on origin but is not yet listed.
- `python/dashboard/routes/capability.py` -- Flask routes module that serves a per-(source, model) capability scorecard and task-atomizer attempts by running Node scripts via subprocess, plus an atomizer HTML page.
- `python/dashboard/routes/ceo_rules.py` -- Flask routes that list and switch off CEO rules by running the bin/ceo-rules.js command in the agent-manager-pipeline-ops checkout, with Python storing no rule data itself.
- `python/dashboard/routes/chat.py` -- Flask blueprint of chat API routes for the dashboard: loads, starts, injects messages into, and sends turns for a human-only system-wide chat session.
- `python/dashboard/routes/claude_settings.py` -- Flask blueprint that exposes dashboard API endpoints for reading and writing Claude settings, the write-only OAuth token, and usage info.
- `python/dashboard/routes/concepts.py` -- Flask blueprint of JSON API routes for the dashboard's concept registry, including ghost-telemetry audit, create, shelve, and reopen endpoints.
- `python/dashboard/routes/concerns.py` -- This Python Flask blueprint file provides a dashboard "Concerns" tab and waiting-questions page, delegating concern and question state handling to Node CLI scripts and enforcing owner-only origin checks.
- `python/dashboard/routes/context_worker.py` -- Its Flask blueprint serves the Workers-tab payload for the three context workers (map, memory, impact), reading their ledgers and on/off markers and writing only the Turn-off switch.
- `python/dashboard/routes/critical_state.py` -- This Flask blueprint file exposes GET and POST routes at /api/critical and /api/critical/clear that manage a list of up to five critical tasks or features by running src/critical-state.js.
- `python/dashboard/routes/deep_dive.py` -- Backend Flask blueprint that serves the dashboard's deep-dive API, listing scouted project-search leads and their clone and review progress for the active project.
- `python/dashboard/routes/discovery.py` -- Serves the Discovery tab's '/api/discovery' endpoint, returning arch_discovery community coverage, queued discovery tasks, and produced AC-N candidates in one response.
- `python/dashboard/routes/embedded_tools.py` -- Proxies the TokenFold stats endpoint and supplies embed URLs for the PromptForge, AdForge, and ScriptForge dashboard tools.
- `python/dashboard/routes/event_stream.py` -- The file is the dashboard's server-sent-event route, /api/stream, which pushes change notifications to the browser through a set of sampled and file-watched sources.
- `python/dashboard/routes/failures.py` -- Flask blueprint serving a cached JSON failures list, refreshed in the background by a Node CLI.
- `python/dashboard/routes/feature_rank.py` -- Flask blueprint exposing GET and POST /api/feature-rank endpoints that read and replace the owner's Feature Forge ranking by delegating the rules to a Node script.
- `python/dashboard/routes/hardware.py` -- Flask blueprint that proxies hardware-stats and watch-config requests to whichever plugin is active in the "hardware-tab" slot of plugins.json.
- `python/dashboard/routes/held_hub_actions.py` -- Flask blueprint with routes that retire a held hub piece, mark built pieces as merged, and discard a held hub's branch, each saving history events to the hub record.
- `python/dashboard/routes/hygiene.py` -- Serves the Hygiene tab's read-only view of the active project's hygiene backlog, joining scanner findings, candidates, tasks, and a rough model-time estimate.
- `python/dashboard/routes/instances.py` -- Python Flask blueprint file defining the /api/instances route, a lane_fields_for helper that maps lane metadata to provider, taskClasses, and tierB, and builds instance status entries from heartbeat files and placeholder offline cards.
- `python/dashboard/routes/internal_chat.py` -- Loopback-only internal API routes that let the standalone Chat plugin call this dashboard for roots, preempt, reserve, and local-turn operations instead of touching the repo's filesystem directly.
- `python/dashboard/routes/job_types.py` -- It defines the Flask routes for the dashboard's job-types pages, including the Pipeline Map API that builds a live topology of task sources from 'task-sources.js'.
- `python/dashboard/routes/lane_idle.py` -- This Flask file defines two routes: '/api/lanes/idle', which runs the Node script 'scripts/lane-idle-meter.js' and returns its JSON output, and '/api/developer-cases', which runs 'src/developer-case-log.js' over registered project directories and returns its line of output.
- `python/dashboard/routes/merge_batch.py` -- A Python Flask route module that merges a list of branches into one project's main branch with a single push, refusing the whole batch with a 409 on any gate failure, moved head, or conflict.
- `python/dashboard/routes/nav_usage.py` -- The file is a Flask blueprint module that records per-tab opens and visible milliseconds in a shared nav-state.json, keeping a 7-day UTC window.
- `python/dashboard/routes/needswork_worker.py` -- Serves the Workers tab's Needs-Work worker card by reading its ledger, on/off marker, and trigger files, returning {configured: False} when none exist.
- `python/dashboard/routes/new_task.py` -- A Flask POST endpoint, /api/new-task, that validates a request naming a registered project, refuses the active project, and runs src/queue-adhoc-submit.js via subprocess to file a new task.
- `python/dashboard/routes/nodes.py` -- This Flask blueprint serves read-only '/api/nodes' and '/api/nodes/undeliverable' routes that shell out to Node.js scripts and return their JSON output.
- `python/dashboard/routes/overseer_card.py` -- The overseer card on the Workers tab counts what happened to parked tasks (archived, moved, or retried) from the overseer ledger and shows how many are waiting on the owner.
- `python/dashboard/routes/owner_holds.py` -- Builds one dashboard list of everything waiting on the owner, aggregated from workers' ledgers, awaiting-confirm tasks, hub gates, and dry-run switches.
- `python/dashboard/routes/pause.py` -- Flask blueprint of routes that read, set, and clear machine- or system-wide pause markers via the worker-switch module.
- `python/dashboard/routes/plugin_proxy.py` -- Generic Flask reverse proxy that forwards a slotted plugin's HTTP API under '/api/plugins/<name>/proxy/', streaming SSE responses and buffering ordinary JSON requests.
- `python/dashboard/routes/plugins.py` -- This Python file defines Flask blueprint routes for listing, toggling, and adding plugins, with the install route cut off at the end.
- `python/dashboard/routes/post_op.py` -- A Flask route that reads post-op records from instances/post-op.jsonl on each open, skips invalid lines, and writes nothing.
- `python/dashboard/routes/project.py` -- This Flask blueprint exposes the dashboard's project endpoints for checking status, starting graph builds, and syncing the checked-out git branch with its origin.
- `python/dashboard/routes/reports.py` -- Flask blueprint module that serves the dashboard's read-only API for listing and fetching scheduled Markdown reports stored under SECOND_BRAIN_DIR.
- `python/dashboard/routes/requeue_continuation.py` -- Python module with a helper that plans a manual requeue of a blocked task, deciding which continuation fields and history entries to keep based on whether the requeue is fresh and whether a partial diff exists.
- `python/dashboard/routes/required_plugins.py` -- Dashboard API endpoint that runs the Node required-plugins check and returns its result as JSON, degrading to an error response on failure.
- `python/dashboard/routes/schedule.py` -- Flask blueprint that serves the Schedule tab, shelling out to src/schedule-view.js to read schedule.json and its run ledger, read-only.
- `python/dashboard/routes/second_brain.py` -- Flask blueprint with API routes that look up task status for second-brain vault notes and start or check discussion sessions.
- `python/dashboard/routes/shared_misc.py` -- This Python Flask module defines a blueprint with routes for ping, alerts, and queue-cache helpers, and its text is cut off partway through the '/api/alerts' view.
- `python/dashboard/routes/stalled_worker.py` -- This Flask route serves the Workers tab's stalled-task worker panel by reading the worker's ledger, index, and gateway meter files without running the worker itself.
- `python/dashboard/routes/stranded_sources.py` -- Serves cached stranded task source rows, computed by a Node CLI, through a Flask GET endpoint with a five-minute cache.
- `python/dashboard/routes/token_efficiency.py` -- Serves a read-only Flask endpoint that runs 'src/token-efficiency.js' via Node and returns its per-lane and per-day tokens-per-merged-task report as JSON, reporting failures as '{ok: false, error}' rather than a 500.
- `python/dashboard/routes/touchpoints.py` -- Flask blueprint serving a read-only GET endpoint that counts operator-manual requeues per day over the last 14 days from a SQLite attribution database.
- `python/dashboard/routes/trajectories.py` -- Serves read-only HTML and JSON views of per-task agent-run trajectory recordings stored as gzip files, for the task detail modal and Workers card.
- `python/dashboard/routes/triggers.py` -- Read-only Flask endpoint that serves the memory-pressure journal as episodes, top processes, and a daily summary, defaulting to 14 days.
- `python/dashboard/routes/unlaunched_workers.py` -- A Flask route that runs the unlaunched-workers Node CLI with --json and returns its output, or an {"error": ...} JSON body with HTTP 200 if the CLI fails or prints no JSON.
- `python/dashboard/routes/verifier_worker.py` -- Read-only Flask payload for the Workers tab's branch-verifier panel, reporting its ledger, index, and on/off marker files without running the verifier itself.
- `python/dashboard/routes/wikilink_card.py` -- Flask routes that render a single-column wikilink card page and proxy its data and approve/change actions to the Node script src/wikilink-card.js.
- `python/dashboard/routes/work_queue.py` -- Routes for paged work queue data, counts, Feature Forge ordering, and row pins, delegating the join to a Node script.
- `python/dashboard/routes/workflow_graph.py` -- Flask endpoint that assembles the read-only workflow graph for the Workers tab by gathering lanes, instances, topology, models, and config, then passing them to a Node builder.
- `python/dashboard/routes/yield_report_card.py` -- Reads the yield worker's report and investigation files from the state directory and returns their figures, safely, for the Workers dashboard card.
<!-- wiki-index:end -->
