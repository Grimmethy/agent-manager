# agent-manager: python/dashboard/static/js/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## brain

- `python/dashboard/static/js/brain-dump-and-second-brain.js` -- It defines the browser-side Brain Dump and Second Brain UI, including prioritizing entries with a confirm-and-force retry on 409 refusals, capturing notes, and editing entry cards.
- `python/dashboard/static/js/brain-dump-chips.js` -- Provides HTML chips for Brain Dump cards that flag possibly resolved or target-check-held entries, plus escaping and 409-refusal helpers, without hiding anything.

## branch

- `python/dashboard/static/js/branch-card-text.js` -- Pure text helpers for branch cards that shorten a verdict reason to its first sentence and build a commit-subject-plus-diffstat summary.
- `python/dashboard/static/js/branch-card-text.test.js` -- Unit tests for the branch card text helpers, checking that 'firstSentence' and 'buildWhatItChanges' truncate, format, and handle empty input correctly.
- `python/dashboard/static/js/branch-confirm-dialog-pure.test.js` -- Node test file checking the pure message-builder and project-prefix helpers in the branch-confirm dialog's JavaScript.
- `python/dashboard/static/js/branch-confirm-dialog.js` -- Provides an in-page confirm and notify dialog for the branches tab, replacing native window.confirm/alert, plus merge and discard confirmation message builders.
- `python/dashboard/static/js/branch-confirm-message.js` -- A pure, DOM-free JavaScript helper that builds the confirmation text for merging or discarding a branch in the dashboard, throwing on unknown actions.
- `python/dashboard/static/js/branch-confirm-message.test.js` -- Unit tests for a pure function that builds merge and discard confirmation messages for the dashboard's branch actions.
- `python/dashboard/static/js/branch-pending-list.js` -- Renders the pending-scan and error status panel for the Unmerged Branches tab as clickable HTML strings, with no DOM or timers.
- `python/dashboard/static/js/branch-projects.js` -- Helper module for the dashboard's Unmerged Branches tab that labels, colors, groups, and routes actions for branches across multiple registered projects.
- `python/dashboard/static/js/branch-projects.test.js` -- Tests for the branch-projects.js dashboard module, covering project hue assignment, colour contrast, branch grouping, and action URL construction.
- `python/dashboard/static/js/branch-verdicts.js` -- Defines the verdict rendering helpers (badges, reasons, filters, and notes) for the Unmerged Branches tab of the dashboard, with the backend in branch_verdicts.py.
- `python/dashboard/static/js/branch-verdicts.test.js` -- Unit tests for the Unmerged Branches verdict helpers in branch-verdicts.js, covering badge rendering, stale-verdict handling, filter buckets, and the Discard all action.

## branches

- `python/dashboard/static/js/branches-grid.test.js` -- Node test file that checks the inline styles in the Unmerged Branches card, detail modal, and verdict/filter helpers follow a 4px spacing grid with 12px minimum text.
- `python/dashboard/static/js/branches-joblist-hardware-tabs.js` -- This file is a JavaScript fragment that defines functions for fetching held hub branches and rendering branch cards with merge-conflict, behind, and hub status badges, and it ends with an incomplete line ("// Wir").
- `python/dashboard/static/js/branches-joblist-hardware-tabs.test.js` -- This test file statically checks that the branch merge confirmation strings use the branch's main-branch value (not a hardcoded 'master') by inspecting the source code of the dashboard's branch-confirm and joblist scripts.

## chat

- `python/dashboard/static/js/chat-bar-background.test.js` -- Tests that the chat sidebar's control bar has an opaque, theme-variable background defined in :root, keeps its flex layout and border, and that the page's panel colour is defined solid.
- `python/dashboard/static/js/chat-layout-controls.js` -- Mounts the Hide/Show chats and minis buttons, the Stop all confirmation, and their state-handling logic for the dashboard's chat sidebar.
- `python/dashboard/static/js/chat-layout-controls.test.js` -- Node test file that checks the show/hide controls for the chat sidebar, including the pure logic, the control bar with fake DOM and fetch, and the wiring in the sidebar panels script.
- `python/dashboard/static/js/chat-stop-all.test.js` -- This is a Node.js test file that checks the "Stop all" feature in the chat layout controls, using a fake DOM and fake fetch to confirm it lists running chats, asks for confirmation, and calls the per-chat stop route for each one.

## chips

- `python/dashboard/static/js/chips-grid-2.test.js` -- Node test file that checks the dashboard's chip, empty-state, and stat-row CSS and the Concepts and Queue tab markup follow the 4px spacing grid.
- `python/dashboard/static/js/chips-grid.test.js` -- Node test file that checks the Brain Dump and Filed Findings chip and entry-card styles sit on a 4px grid with 12px text.

## cloud

- `python/dashboard/static/js/cloud-dial-panel.js` -- Builds and mounts the persistent Cloud agents control panel on the Workers tab, showing the cloud-dial state, counts, rates, and API-equivalent cost estimate.
- `python/dashboard/static/js/cloud-dial-panel.test.js` -- This is a Node.js test file that checks the pure display, input, and signature helper functions for the cloud dial panel in the dashboard's 'cloud-dial-panel.js' script.
- `python/dashboard/static/js/cloud-spend-panel.js` -- Renders the Workers tab's cloud spend panel, showing the cloud lane's month-to-date and today's call and token counts and whether its gateway is reachable.
- `python/dashboard/static/js/cloud-spend-panel.test.js` -- Node test suite checking that the cloud spend panel renders only call and token counts, handles gateway-down and switched-off states, and escapes errors.

## concepts

- `python/dashboard/static/js/concepts-and-adhoc-tab.js` -- It provides the dashboard's Concepts and Adhoc tab in the browser: it renders adhoc task tables, builds dependency and hidden-task notices, and configures special concept panels.
- `python/dashboard/static/js/concepts-and-adhoc-tab.test.js` -- Node test file checking that the concepts-and-adhoc-tab module renders concept cards and the adhoc tasks table correctly.

## context

- `python/dashboard/static/js/context-worker-panel.js` -- Builds the Workers-tab cards for the three context workers (codebase map, memory index, context impact), showing their mode, trigger state and recent decisions.
- `python/dashboard/static/js/context-worker-panel.test.js` -- Unit tests for the context worker panel's HTML builders, which render the map and memory worker status cards on the dashboard.

## core

- `python/dashboard/static/js/core-ui.js` -- The file is a JavaScript fragment defining dashboard helpers for localStorage-backed project paths, project history loading, and a fetch layer with failure memory, in-flight dedupe, and a retry on first load.
- `python/dashboard/static/js/core-ui.test.js` -- Node test file that checks the dashboard's core-ui.js helpers, covering the safeSourceNames fallback and the refresh and stale-render guards.

## critical

- `python/dashboard/static/js/critical-control.js` -- Provides the helper functions that compute the Critical button's label, action, and status note for a task's modal, based on which task or feature currently holds the single critical slot.
- `python/dashboard/static/js/critical-control.test.js` -- This test file checks that the Critical button in the task detail modal shows the right state and label, and that the modal and its script load in the correct order.
- `python/dashboard/static/js/critical-lines.js` -- The file defines functions that turn critical items and audit claims into text lines and render them into a container.
- `python/dashboard/static/js/critical-lines.test.js` -- This file is a Node test script that checks criticalLines and renderCriticalLines output, using stubbed inputs and a stub document, and verifies the rendered lines use textContent and avoid innerHTML.

## filed

- `python/dashboard/static/js/filed-findings-paging.js` -- Provides pure, DOM-free helper functions for paging the Filed Findings tab, including footer text formatting and de-duplicated row appending by 'id'.
- `python/dashboard/static/js/filed-findings-paging.test.js` -- Node test file checking the 'footerText()' and 'appendRows()' paging helpers, including that rows shifted into view after a server-side deletion are appended only once.

## forge

- `python/dashboard/static/js/forge-navigate.js` -- Browser-side handler in the dashboard that relays a forge page's "forge-navigate" request by switching to the PromptForge tab and posting a hand-off message into its iframe.
- `python/dashboard/static/js/forge-navigate.test.js` -- Unit tests for forge-navigate.js, checking that incoming cross-origin navigation messages are validated (allowed hosts, ports, and handoff/tab shape) and that the matching PromptForge tab is opened and its frame sent the handoff.

## hub

- `python/dashboard/static/js/hub-labels.js` -- Pure JavaScript helper that resolves each Hub Tasks record's display label and parent label by record ID, with no side effects.
- `python/dashboard/static/js/hub-labels.test.js` -- Unit tests for the 'resolveHubLabels()' function in hub-labels.js, checking how it handles top-level hubs, nested hubs with non-hub parents, and orphaned parent references.
- `python/dashboard/static/js/hub-retire.js` -- Pure JavaScript helper functions for the browser's hub retire flow, validating the reason, building the request, previewing sub-tasks, and deciding dialog outcome.
- `python/dashboard/static/js/hub-retire.test.js` -- Unit tests for the hub retire flow helpers (preview, request building, and outcome handling), run with Node's built-in test runner.
- `python/dashboard/static/js/hub-rows.js` -- Renders and wires the Hub Tasks rows in the dashboard, handling search by label, record id or title and per-row hub retirement.
- `python/dashboard/static/js/hub-rows.test.js` -- Tests for the Hub Tasks tab's search and per-row Retire behavior in hub-rows.js, using stand-in document and fetch objects so nothing is sent anywhere.

## hygiene

- `python/dashboard/static/js/hygiene-spacing.test.js` -- Tests that check the Hygiene tab's stat notes use a shared 4px-grid CSS class instead of an off-grid inline 14px margin.
- `python/dashboard/static/js/hygiene-tab.js` -- Renders the read-only Hygiene tab for the active project, showing how much scanner-flagged and candidate hygiene work is queued, in flight, or awaiting merge.
- `python/dashboard/static/js/hygiene-tooltip.test.js` -- A Node test that checks the Scanner-flags header tooltip in hygiene-tab.js encodes its newlines as '&#10;' so the title attribute never contains a raw newline.

## lane

- `python/dashboard/static/js/lane-idle-panel.js` -- Builds the HTML for the FF-4 lane idle meter panel, showing busy share, idle reasons, and a 7-day strip per lane from the '/api/lanes/idle' data.
- `python/dashboard/static/js/lane-idle-panel.test.js` -- Tests that verify the lane idle panel's HTML string builders (renderLaneIdlePanel and renderLaneIdleError) render lane data, day bars, costs, and escaping correctly.

## live

- `python/dashboard/static/js/live-updates-glue.test.js` -- It's a Node test file that runs the page glue code from branches-joblist-hardware-tabs.js in a VM with stubbed dependencies to verify the live-update refresh logic.
- `python/dashboard/static/js/live-updates.js` -- This file is the browser-side logic for a dashboard's live updates, mapping server-announced events (such as counts-changed, workers-changed, and branches-changed) to page refreshes and redraws, with a 5-second polling fallback.
- `python/dashboard/static/js/live-updates.test.js` -- This test file checks which dashboard tabs and panels redraw in response to each live-update server event, using a fake EventSource and harness for the live-updates.js module.

## machine

- `python/dashboard/static/js/machine-pause-bar.js` -- Adds Pause/Resume buttons and status notes for this machine and all machines to the dashboard's Workers tab, reading and posting to the /api/pause endpoints.
- `python/dashboard/static/js/machine-pause-bar.test.js` -- Its test file for the Workers tab's machine and global pause/resume bar, checking the HTML it builds and the pause/resume API calls it makes.

## merge

- `python/dashboard/static/js/merge-error-message.js` -- Client-side JavaScript helper that extracts a readable error message from a merge endpoint's JSON response body, checking the keys reason, error, description, and message.
- `python/dashboard/static/js/merge-error-message.test.js` -- Tests that verify the 'mergeErrorMessage' function picks the right error text from a 409 response body, falling back to "HTTP <status>" when no usable message exists.
- `python/dashboard/static/js/merge-notice.test.js` -- Tests that verify the dashboard's merge-result notice text, which reports when a successful merge left follow-up work undone, such as a failed live sync.
- `python/dashboard/static/js/merge-outcome.js` -- Turns a merge's live-checkout sync result into a one-line status message for the dashboard, returning empty text when the sync was skipped.

## nav

- `python/dashboard/static/js/nav-diff.js` -- Computes the ordered list of DOM update operations needed to transform one dashboard navigation state into another, for minimal re-rendering.
- `python/dashboard/static/js/nav-diff.test.js` -- Tests that verify the 'navChanges' function in 'nav-diff.js' correctly computes the minimal set of dashboard navigation update operations (badges, adds, removes, active-tab changes) between two nav states.
- `python/dashboard/static/js/nav-drag.js` -- This JavaScript file implements drag-and-drop reordering for navigation tabs and sections, with HTML5 drag on desktop and long-press dragging on phones, and saves the order by POSTing it to /api/nav/order.
- `python/dashboard/static/js/nav-expand-overlay.js` -- JavaScript module that builds an expand overlay listing navigation sections and tabs, with open, close, and toggle functions.
- `python/dashboard/static/js/nav-icons.js` -- A JavaScript file of Lucide-derived sidebar icon markup strings and helpers, with ISC and MIT license notices.
- `python/dashboard/static/js/nav-icons.test.js` -- Node test file that checks the dashboard's navigation icons: every live tab and section has a valid icon, the SVG markup is safe, and the Lucide license notice and page wiring are present.
- `python/dashboard/static/js/nav-notch.js` -- Adds an animated floating-notch ball indicator to the sidebar nav, hopping between the active tab positions with reduced-motion support.
- `python/dashboard/static/js/nav-notch.test.js` -- Unit tests for the nav-notch.js module, covering the sliding active-tab indicator's positioning, animation keyframes, and DOM update behavior.
- `python/dashboard/static/js/nav-order.test.js` -- A test file that checks navigation section and tab ordering helpers, drag-and-drop order handling, and that nav-drag.js has no setInterval, posts to /api/nav/order, and uses one setTimeout.
- `python/dashboard/static/js/nav-sections.js` -- The file is a JavaScript module that groups sidebar navigation tabs into collapsible sections and provides a pure function, pickQuickSelect, that ranks tabs by usage.
- `python/dashboard/static/js/nav-sections.test.js` -- A Node.js test file for nav-sections.js that checks the navigation section order, Work and Forges tab placement, and Quick select ranking by recent opens and visible time.
- `python/dashboard/static/js/nav-usage.js` -- The file is a browser and Node module that counts tab opens and visible time per dashboard tab and sends the batched counts to /api/nav/usage.
- `python/dashboard/static/js/nav-usage.test.js` -- This test file checks that a navigation usage counter records tab opens and visible time, sends them in batches with retry on failure, avoids timers, and that core-ui.js dispatches the tab-open event.

## nc

- `python/dashboard/static/js/nc-prior-reasons.js` -- Provides pure helper functions that extract and format the prior rejection reasons for a parked decompose plan, rendering them as an HTML ordered list in the task detail card.
- `python/dashboard/static/js/nc-reasons-block.test.js` -- Node test file checking that the dashboard's parked decompose-plan card lists rejection reasons as a wrapping, escaped list and is wired into the task detail modal.
- `python/dashboard/static/js/nc-reasons.js` -- It defines the browser copy of the needs-clarification design-decision reasons list, which other dashboard scripts alias at load time.
- `python/dashboard/static/js/nc-reasons.test.js` -- This test file checks that the dashboard's shared design-decision reasons list matches its source of truth, loads before the scripts that read it, and that all page script tags point to existing files.
- `python/dashboard/static/js/nc-row-summary.test.js` -- Node test file checking that the Queue tab's needs-clarification rows show a truncated question and option count, and that the list offers a 50-row Load more button.

## needswork

- `python/dashboard/static/js/needswork-worker-panel.js` -- Browser-side Workers tab card that renders the Needs-Work worker's status, trigger state, on/off switch, and question history.
- `python/dashboard/static/js/needswork-worker-panel.test.js` -- Tests for the needs-work worker panel's HTML builders, checking card layout, mode and trigger badges, switch state, and capped question-hold rendering.

## owner

- `python/dashboard/static/js/owner-holds-strip.js` -- Builds and shows a Workers-tab banner listing tasks awaiting owner action, fetched on tab load or operator action rather than by polling.
- `python/dashboard/static/js/owner-holds-strip.test.js` -- This Node.js test file verifies that the owner-holds strip module renders and caches correctly and that workers-tab.js wires it in only on non-poll refreshes.

## pipeline

- `python/dashboard/static/js/pipeline-ops-owner-batch.js` -- JavaScript code that builds HTML for an owner batch of dead-end cases grouped by cause, fetching paginated case pages from an API and escaping all displayed text.
- `python/dashboard/static/js/pipeline-ops-owner-batch.test.js` -- A Node.js test file that runs with node --test and checks the rendering of the owner batch card, paging, escaping, and cause-tap behavior in a pipeline dashboard.
- `python/dashboard/static/js/pipeline-ops-workers-deadend.test.js` -- Node test file that checks the dead-end register card rendering in the pipeline ops workers panel dashboard.
- `python/dashboard/static/js/pipeline-ops-workers-overseer.test.js` -- Tests that the pipeline-ops overseer card renders four parked-item counts without a button, and that it renders nothing when no counts are configured.
- `python/dashboard/static/js/pipeline-ops-workers-panel.js` -- The file is a JavaScript panel of pure string-builder functions that renders status cards for pipeline-ops workers on the Workers tab.
- `python/dashboard/static/js/pipeline-ops-workers-panel.test.js` -- This is a Node test file that checks the HTML builders for the pipeline-ops worker status panel in the dashboard's pipeline-ops-workers-panel.js script.
- `python/dashboard/static/js/pipeline-ops-workers-yield.test.js` -- A Node.js test file that checks how the first-pass report card (the worker "yield" section) renders in pipeline-ops-workers-panel.js.

## plan

- `python/dashboard/static/js/plan-principles.js` -- Browser-side helper module that escapes and renders a task's plan principles (id and answer pairs) as HTML for task cards and detail views, and exports them for Node tests.
- `python/dashboard/static/js/plan-principles.test.js` -- Tests for the plan-principles.js renderer, checking that principle cards and detail views render escaped, single-column HTML and that the page and tabs load it.

## plugin

- `python/dashboard/static/js/plugin-sidebar-mount.test.js` -- A Node test file that uses fake DOM, localStorage, and fetch to check plugin sidebar mounting, lazy iframe creation, toggling, and sendTextToChat behavior.
- `python/dashboard/static/js/plugin-tab-state.js` -- Decides whether a plugin tab should load its page or show a "not running" view, based on its autostart and running flags, with no DOM or network access.
- `python/dashboard/static/js/plugin-tab-state.test.js` -- Unit tests for the 'decidePluginTabState' function, checking that a plugin tab loads unless it is autostart-off and not running, in which case it shows not-running.

## plugins

- `python/dashboard/static/js/plugins-tab.js` -- Builds HTML for the dashboard's plugins tab (plugin rows, slot-source radio groups, and the add-plugin form) as plain string-returning functions in a browser global script.
- `python/dashboard/static/js/plugins-tab.test.js` -- Unit tests for the plugins-tab.js dashboard UI, checking the restart button's visibility, tooltip text, and that no polling was added.

## premium

- `python/dashboard/static/js/premium-provenance.js` -- Provides the "Set by/Cleared by" provenance text, with relative timestamps, for the Premium Priority button in the task modal.
- `python/dashboard/static/js/premium-provenance.test.js` -- Node test file that checks the "Set by …" provenance text shown under the Premium Priority button and verifies its wiring into the task detail modal and index.html.

## project

- `python/dashboard/static/js/project-options.js` -- Builds the deduplicated, selection-marked list of project dropdown options from registered projects, Second Brain extras, and the active repo root.
- `python/dashboard/static/js/project-options.test.js` -- Tests for the buildProjectOptions function, checking how project options are deduplicated by real path and how the active path selects or adds an option.
- `python/dashboard/static/js/project-switch-state.js` -- Helpers for the Project tab's selected-versus-running state, including the "Switch project" notice HTML, shared as browser globals and Node-testable exports.
- `python/dashboard/static/js/project-switch-state.test.js` -- Node test file checking that the dashboard's project-switch state and notice HTML correctly flag when the selected project differs from the one a running pipeline is using.
- `python/dashboard/static/js/project-tab-stale.test.js` -- It is a Node test file that checks the Project tab does not draw its page over a different tab the user switched to while the project status was still loading.
- `python/dashboard/static/js/project-tab-status-stale.test.js` -- A regression test suite confirming that the Project dashboard tab's pipeline-status refresh does nothing and doesn't throw if the user has navigated away from the Project tab while the status request was pending.
- `python/dashboard/static/js/project-tab.browser-check.md` -- Browser check doc for the dashboard's project tab switch, with steps for a browser-enabled session to verify the switch and 409 behavior, currently blocked because no browser tool was available.
- `python/dashboard/static/js/project-tab.js` -- JavaScript for the project tab UI that syncs the project path and pipeline toggles from the server, then renders the project controls.

## queue

- `python/dashboard/static/js/queue-filter.js` -- Builds a project filter dropdown for the queue UI and produces the matching query-string for queue list requests.
- `python/dashboard/static/js/queue-filter.test.js` -- Node.js test file verifying that the queue filter helper builds the correct URL query string for task type and project selections.
- `python/dashboard/static/js/queue-slow-fetch.js` -- Provides a helper that fetches a JSON list and fires an optional callback once when the request runs slow, without aborting it.
- `python/dashboard/static/js/queue-tab-archive-dependents.test.js` -- Test file verifying that archiving a task in the queue tab shows toasts naming the dependent tasks that stay waiting or get released, and that other actions and malformed responses produce no extra toast.
- `python/dashboard/static/js/queue-tab-plan-path.test.js` -- A Node.js test file that extracts the pure function planPathResolutionLines from queue-tab.js and checks that it renders plan path resolution lines, including empty input and error entries.
- `python/dashboard/static/js/queue-tab-reject-box.test.js` -- It is a Node test file checking that the queue tab's reject action shows an optional reason box with Send and Cancel buttons instead of using confirm() or prompt().
- `python/dashboard/static/js/queue-tab.js` -- The file is browser JavaScript for a queue tab that holds task actions, hub sort and priority, source filter wiring, and a renderQueueTab function, and it is cut off partway through.
- `python/dashboard/static/js/queue-view.js` -- Client-side script for the queue page that fetches '/api/queue', filters and renders task rows with dependency chips, and summarizes needs-clarification entries.
- `python/dashboard/static/js/queue-view.test.js` -- Tests that verify the queue view's cross-project filtering, dependency handling, and deduplication logic for the dashboard's task rows.

## reports

- `python/dashboard/static/js/reports-paging.js` -- Pure browser-and-Node-compatible helper functions for paging through the Reports tab's list (computing next offsets, checking for more pages, deduplicating appended items, and building list URLs).
- `python/dashboard/static/js/reports-paging.test.js` -- Unit tests for the paging helpers in reports-paging.js (nextOffset, hasMore, appendPage, buildListUrl), runnable with Node's built-in test runner.

## required

- `python/dashboard/static/js/required-plugins-banner.js` -- Shows a red banner under the page header that tells the user when a required plugin is missing, out of range, or the check failed to run.
- `python/dashboard/static/js/required-plugins-banner.test.js` -- This Node test file checks that the required-plugins banner script builds the correct HTML, loads and hides itself based on a fetched status, and is wired into index.html.

## sidebar

- `python/dashboard/static/js/sidebar-and-claude-panels.js` -- JavaScript for a dashboard that mounts persistent-sidebar plugins, including a chat plugin iframe with show/hide controls, a Send-to-chat bridge, and related UI panels and modals.
- `python/dashboard/static/js/sidebar-and-claude-panels.test.js` -- Tests that verify the error-message text shown in the new-task dialog for 400 responses (JSON body, HTML body, empty body) by loading the real sidebar script into a sandboxed VM.
- `python/dashboard/static/js/sidebar-toggle-mobile.test.js` -- Test file that checks the phone layout of the Chat sidebar plugin, verifying the toggle pill sits above the bottom sheet and first visits start collapsed on narrow screens.

## skeleton

- `python/dashboard/static/js/skeleton.js` -- Browser-side skeleton shimmer placeholder helpers, which show a loading-state list in the dashboard's main area while a tab fetches its content.
- `python/dashboard/static/js/skeleton.test.js` -- Tests for the dashboard's skeleton loading placeholder: its HTML output, row and width rules, tab-switch wiring, and the 1.4 s sweep animation.

## stalled

- `python/dashboard/static/js/stalled-worker-panel.js` -- Browser-side string-builder module that renders the Workers tab's stalled-task worker panel (mode, watchdog trigger state, token budget, stalled tasks, decisions, and history) from the '/api/stalled-worker' payload.
- `python/dashboard/static/js/stalled-worker-panel.test.js` -- Unit tests for the stalled-worker panel's HTML builder functions, which run the plain browser script in a sandboxed VM context to check its rendered output.

## stranded

- `python/dashboard/static/js/stranded-sources-banner.js` -- Renders a top-of-Workers-tab warning banner listing queued task sources that no lane is working, fed by the stranded-sources API.
- `python/dashboard/static/js/stranded-sources-banner.test.js` -- Test file for the stranded-sources banner script, checking that the HTML builder and refresh logic show watched stalled sources, always show no-lane sources, escape names, and keep the last answer on failed fetches.

## tab

- `python/dashboard/static/js/tab-stack.js` -- Pure tab-stack registry module that manages per-plugin dashboard tabs (create, rename, delete, reorder, open state, activation order) with no DOM or localStorage access, shared with Node tests.
- `python/dashboard/static/js/tab-stack.test.js` -- Unit tests for the tab-stack.js module, covering registry creation, serialization, and tab create, rename, delete, reorder, and open-limit behavior.

## task

- `python/dashboard/static/js/task-detail-deps.js` -- Enhances the task detail modal by resolving each dependency's state from the full task store and rendering a compact status summary.
- `python/dashboard/static/js/task-detail-deps.test.js` -- Tests for the task-detail-deps.js dashboard module, checking that dependency states resolve against the full task store, missing dependencies show as unknown, only the last three history entries render, and malformed dependencies are counted.
- `python/dashboard/static/js/task-detail-modal-load-note.test.js` -- Contains three Node tests checking that openTaskAnywhere shows failed loads as an inline modal note, not native alerts.
- `python/dashboard/static/js/task-detail-modal-watch.test.js` -- Node test file checking that the dashboard's task-detail modal watches a live task, re-fetching and re-rendering only when its state or history changes, and stops when closed.
- `python/dashboard/static/js/task-detail-modal.js` -- This JavaScript file defines helper functions that render task detail modal content, including a trajectory link, draft attempts, and work log.

## touchpoints

- `python/dashboard/static/js/touchpoints-card.js` -- The file is JavaScript that renders a header chip showing owner requeues per day from a touchpoints API and an open-findings count from a failures endpoint, refreshing only on page load or a touchpoints-changed event.
- `python/dashboard/static/js/touchpoints-card.test.js` -- Tests for the dashboard's touchpoints chip, checking its model output, the live-update event plan, and that applying a plan refreshes the chip only when requested.

## triggers

- `python/dashboard/static/js/triggers-tab.js` -- Renders the Triggers tab in the dashboard, turning the gpu-broker's memory-pressure journal into episode, offender, daily, and reason views for optimisation.
- `python/dashboard/static/js/triggers-tab.test.js` -- Its test file checks that the Triggers dashboard tab renders memory-pressure episodes, durations, empty states, escaping and wiring in the page.

## unlaunched

- `python/dashboard/static/js/unlaunched-workers-panel.js` -- The file is a JavaScript script that builds and repaints a "Built, not running" card for the Workers tab, fetching data from /api/workers/unlaunched.
- `python/dashboard/static/js/unlaunched-workers-panel.test.js` -- This file is a Node.js test suite that loads unlaunched-workers-panel.js in a sandboxed VM with a stubbed fetch and checks its HTML rendering, error handling, and wiring in index.html and workers-tab.js.

## verifier

- `python/dashboard/static/js/verifier-worker-panel.js` -- Browser-side string builders for the Workers tab card that shows the branch verifier's mode, watchdog trigger state, today's verdicts, and its on/off switch.
- `python/dashboard/static/js/verifier-worker-panel.test.js` -- Unit tests for the verifier worker panel's pure HTML-string builders in the dashboard's static JavaScript, run with Node's built-in test runner.

## work

- `python/dashboard/static/js/work-queue-host.js` -- The file is the dashboard's host adapter that connects the static work-queue module to Feature Forge, handling fetching, reordering, pinning, and rendering of task and feature rows.
- `python/dashboard/static/js/work-queue-host.test.js` -- Tests for the dashboard's work-queue host adapter, checking its fetch calls, row action buttons, and error handling against the real work-queue module scripts.
- `python/dashboard/static/js/work-queue-page.js` -- Browser dashboard page that lists every task in one filterable, searchable work queue, with pin and triage actions.
- `python/dashboard/static/js/work-queue-page.test.js` -- This file is a Node.js test suite that checks the Work queue page's behaviour, including list rendering, reloads, error handling, fallbacks and the Triage filter.
- `python/dashboard/static/js/work-queue-triage.js` -- Browser-side triage panel for the Work queue page that lets the user group tasks, preview which ones an action (requeue, close as superseded, or fold into a feature) would touch, and run it one task at a time after confirming.
- `python/dashboard/static/js/work-queue-triage.test.js` -- This is a Node test file for the work-queue triage dashboard script, checking how bulk actions plan, run, and fold tasks, and how the triage panel renders.

## worker

- `python/dashboard/static/js/worker-assignable-loader.js` -- Browser-side helper script that lazily fetches each Workers-tab lane's assignable-task list only when its type picker is opened, caching results and deduplicating in-flight requests.
- `python/dashboard/static/js/worker-assignable-loader.test.js` -- Tests that a worker task picker's assignable-task list is fetched once per open, cached per lane, retried after failure, and that the workers tab no longer fetches it itself.
- `python/dashboard/static/js/worker-machine-badge.js` -- Builds the "machine" badge shown on each Workers-tab card, labeling a lane with its node id or the dashboard's known host so identical instance ids on different machines stay distinguishable.
- `python/dashboard/static/js/worker-machine-badge.test.js` -- Unit tests for a JavaScript helper that builds worker machine badge labels and HTML, checking host-specific output, HTML escaping, and that the builder uses no timers.
- `python/dashboard/static/js/worker-model-select.js` -- Shared front-end helper that decides which model control (Ollama select, read-only cloud label, script-lane note, or nothing for the watchdog) each worker instance gets and renders its markup.
- `python/dashboard/static/js/worker-pin-state.js` -- Pure helper functions that map pinned-task server responses to Workers-tab pin card states and refusal messages, with no network or DOM access.
- `python/dashboard/static/js/worker-pin-state.test.js` -- This file is a Node test suite that checks the pin card state logic and refusal message text for the Workers tab pin control in the dashboard.
- `python/dashboard/static/js/worker-stale-badge.js` -- Decides the badge shown on a stale worker card: "idle, waiting" if its daemon is alive, "dead" if gone, otherwise the standard stale label.
- `python/dashboard/static/js/worker-stale-badge.test.js` -- Tests for the dashboard's stale worker badge, checking that a stale worker shows "idle, waiting," "dead," or "STALE" based on process liveness and GPU-session status, with plain-text labels.
- `python/dashboard/static/js/worker-status-helpers.js` -- Shared global helper script that holds worker status functions (age formatting, badge classes, status labels, stale and stranded-claim labels, site-pause info) so the Workers Graph and worker cards use identical rules.
- `python/dashboard/static/js/worker-status-helpers.test.js` -- Tests for the Workers card status labels, checking stale-worker, stranded-claim, and existing status text helpers in worker-status-helpers.js.
- `python/dashboard/static/js/worker-switch-host.test.js` -- Tests that the worker-switch UI shows the host name in switch tooltips and the Workers header, and falls back to "this machine" when no host is given.
- `python/dashboard/static/js/worker-switch-ui.js` -- Defines the Workers tab on/off switch for each worker card, its status notes, and the POST request that flips it.
- `python/dashboard/static/js/worker-switch-ui.test.js` -- Tests for the Workers tab Turn on/Turn off button helpers, covering switch state, generated HTML, and 'setWorkerEnabled' requests.
- `python/dashboard/static/js/worker-task-picker.js` -- Shared browser script that builds the HTML for a worker's task picker (type and task dropdowns), used by the Workers tab and Graph node panel.
- `python/dashboard/static/js/worker-task-picker.test.js` -- Unit tests for the worker task picker's HTML builder, checking that a failed task fetch shows an error marker while a successful empty fetch shows the normal empty prompt.

## workers

- `python/dashboard/static/js/workers-grid.test.js` -- Node test file that checks the Workers dashboard UI's styling follows a 4px grid, with 12px minimum font sizes, after a restyle pass.
- `python/dashboard/static/js/workers-offline-cloud.js` -- Shows the first offline cloud worker or reviewer row on the Workers tab, hiding the rest, via a pure helper function that also handles the browser script's module export.
- `python/dashboard/static/js/workers-offline-cloud.test.js` -- Tests that a helper function keeps one offline cloud worker row visible and hides the rest, while leaving other rows unchanged.
- `python/dashboard/static/js/workers-render-signature.js` -- Defines a browser script that skips redrawing the Workers tab when the displayed data is unchanged, ignoring age-only fields.
- `python/dashboard/static/js/workers-render-signature.test.js` -- Test file for the Workers tab render-signature logic, checking that poll or event redraws are skipped only when the displayed page is unchanged (ADR-0024).
- `python/dashboard/static/js/workers-tab-assignable.test.js` -- Tests that the Workers-tab assign-task UI is hidden for worker cards with assignable:false while still shown for other workers and hidden for non-workers, via the canAssignTask function in workers-tab.js.
- `python/dashboard/static/js/workers-tab-critical.test.js` -- A JavaScript test file that uses Node's built-in test runner to check the FF-28 critical-lines rendering in renderWorkers, covering a success case, an unreachable route fallback, and a missing renderer fallback.
- `python/dashboard/static/js/workers-tab-site-pause.test.js` -- Tests for the dashboard's site-pause lane card, checking that the paused status shows the last-visit time, the resume-at time, and no resume button.
- `python/dashboard/static/js/workers-tab.js` -- This file is JavaScript containing browser helper functions for a workers tab, covering worker model and task assignment, expand/collapse toggling, and rendering of recent-task and run-log lists.

## workflow

- `python/dashboard/static/js/workflow-card-fit.js` -- Fits each workflow loop card's canvas to its body and sizes card widths for wide screens, with phones showing one card at a time.
- `python/dashboard/static/js/workflow-drag.js` -- Pure helper functions for dragging nodes in the Workers workflow graph, storing their saved positions in localStorage, and computing edge lines between them.
- `python/dashboard/static/js/workflow-graph-view.js` -- The file is the Graph view for the Workers tab, a read-only node-and-edge picture of the workflow API with a Cards/Graph toggle and pure string builders for testing.
- `python/dashboard/static/js/workflow-groups.js` -- Pure helper functions for collapsing, aggregating, and boxing groups in the Workers workflow graph dashboard.
- `python/dashboard/static/js/workflow-layout.js` -- The file is a pure, dependency-free JavaScript module that computes left-to-right or top-to-bottom layered positions, edge routes, and node sizes for the Workers workflow graph dashboard.
- `python/dashboard/static/js/workflow-loops.js` -- Pure helper functions that group the Workers workflow graph into one card per loop for the dashboard, with no DOM access, so they can also be loaded by 'node --test'.
- `python/dashboard/static/js/workflow-node-panel.js` -- Builds the on/off switch, model selector, apply note, and task-pick controls for a selected Workflow graph loop node in the dashboard.
- `python/dashboard/static/js/workflow-step-card.js` -- Shared helper functions for drawing workflow step cards in the dashboard, sizing each card by its smallest model and listing per-model rows with provider badges, size chips and lane status dots.

## other

- `python/dashboard/static/js/active-tab-persistence.test.js` -- Tests that the dashboard's active tab is saved to sessionStorage and correctly restored on reload, using the real core-ui.js loaded in a sandboxed VM.
- `python/dashboard/static/js/analytics-and-discovery.js` -- Frontend JavaScript for the dashboard's analytics and discovery tab, including Markdown rendering for reports and the Reports tab view.
- `python/dashboard/static/js/browser-plugins-grid.test.js` -- This Node test file checks that the dashboard's CSS and inline styles use the intended font sizes, padding, and gap values across the Brain Dump, Plugins, Adhoc, and Queue tabs.
- `python/dashboard/static/js/control-spacing.test.js` -- A Node.js test file that checks the Project, Plugins and task-detail UI styles for 4px-grid spacing, 12px minimum text size, and removal of em-based font sizes.
- `python/dashboard/static/js/fetch-timeout.test.js` -- Unit tests verifying that fetchJsonUncached retries once after a timeout and reports a "timed out after" error when both attempts fail.
- `python/dashboard/static/js/form-controls.test.js` -- A Node test file that checks the dashboard's CSS base style for form controls (inputs, selects, textareas) in the dark theme in index.html.
- `python/dashboard/static/js/held-hubs-toggle.test.js` -- Node tests for the dashboard's "Hubs" toggle, which reveals branches of unfinished hubs hidden from the Unmerged Branches tab.
- `python/dashboard/static/js/index-script-order.test.js` -- This Node test file checks that every plain-script JS file in the dashboard's static/js folder is loaded by index.html, that load-time functions are defined before the inline script runs, and that lane-idle-panel.js is loaded first.
- `python/dashboard/static/js/joblist-spacing.test.js` -- This is a Node.js test file that checks the Job List's paragraph spacing in the dashboard by verifying CSS and inline styles in the HTML template and JavaScript source.
- `python/dashboard/static/js/label-grid.test.js` -- A Node.js test file that checks CSS and JavaScript values in the dashboard's HTML and JS files, such as the '.field-label' font size, margins, and padding.
- `python/dashboard/static/js/layout-overflow.test.js` -- Tests that check the dashboard's index.html stylesheet so the nav, main, and chat sidebar fit the window without horizontal overflow.
- `python/dashboard/static/js/memory-chip.test.js` -- Tests for the dashboard's header memory chip, its pause-length formatter, tooltip and unload-button logic, the branch-list refreshing note, and the wiring between the HTML template and JS files.
- `python/dashboard/static/js/models-tab.js` -- The file is a plain global browser script that renders the Models tab, combining a model and stage configuration view with a benchmark runner, results tables, and an estimated Anthropic API cost panel.
- `python/dashboard/static/js/no-timer-redraws.test.js` -- It guards the dashboard against ADR-0024 violations by checking that every setInterval and setTimeout in the page code appears on an allow list with a stated reason.
- `python/dashboard/static/js/profession-panel.js` -- JavaScript that renders profession rows with switch and count buttons, re-rendering on user actions or fs.watch events without timers.
- `python/dashboard/static/js/rank-badge.js` -- Builds a display badge for a feature's rank, showing the rank number, "unranked" with a reason tooltip, or "rank not synced" as a fallback.
- `python/dashboard/static/js/scrollbar-style.test.js` -- Node test file that checks the dashboard's index.html styles so the slim, rounded blue scrollbars stay in place and remain visible against the theme colours.
- `python/dashboard/static/js/shared-grid.test.js` -- Automated tests that check the dashboard's shared stylesheet rules and the Unmerged Branches project banner stay on a 4px spacing grid and use the Agent Manager's 12px and 14px type sizes.
- `python/dashboard/static/js/switch-confirm.test.js` -- Test file for the project-switch confirmation dialog in the dashboard's brain-dump script, checking the confirm, cancel, and no-native-confirm behavior.
- `python/dashboard/static/js/table-scroll.test.js` -- This is a Node test file that checks the dashboard's CSS and layout markup, ensuring the wide Job List and Scouted Repos tables scroll inside their own bordered wrapper and that spacing values match the design.
- `python/dashboard/static/js/trajectory-link.test.js` -- This test checks that the 'trajectoryLinkHtml' helper in task-detail-modal.js URL-encodes task IDs into the trajectory page link with target="_blank", and that both the task detail modal and Workers card call it.
- `python/dashboard/static/js/wikilink-card-tab.js` -- Renders the Wiki links tab as a self-loading iframe pointing at /wikilink-card, skipping re-render if the frame already exists so half-typed notes survive refreshes.
<!-- wiki-index:end -->
