# agent-manager: docs/design-notes/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## 2026

- `docs/design-notes/2026-09-06-sweep-liveness-incident.md` -- Sweep liveness should be judged by the freshness of 'instances/watchdog.json''s 'lastHeartbeat' and each sweep's own log or task-level evidence, not by whether a process named after it appears in 'ps aux', since sweeps only run briefly between ticks.
- `docs/design-notes/2026-09-19-gated-main-incident.md` -- A design note restating that main may only change through the merge gate, with a recorded READY evidence record for the exact head SHA, replacing the older rule that only a human merge could land code.
- `docs/design-notes/2026-11-19-drain-relaunch-gap.md` -- Investigation of the 2026-11-18/19 drain relaunch delay concluded that the triggers ran late at the end of a slow watchdog tick, and that this was fixed on master in December 2026.

## gpu

- `docs/design-notes/gpu-broker-extraction-map.md` -- Design notes recording how GPU lease and handover logic was extracted into a standalone GPU broker plugin, and what it taught.
- `docs/design-notes/gpu-broker-extraction-verification.md` -- Verifies the GPU broker extraction plan's status (G0–G8), decisions, and AGENT_MANAGER_GPU_BROKER_URL references against the 2026-10-23 map, without re-checking the broker, PromptForge, or VideoForge repos.
- `docs/design-notes/gpu-broker-verification-core.md` -- This document checks a design map's claims about the GPU broker against the core codebase, tagging each as confirmed, wrong, or unconfirmed, and answers open questions on the extraction.
- `docs/design-notes/gpu-broker-verification-promptforge.md` -- This is a read-only verification note that checks the claims in a GPU-broker extraction map against the PromptForge codebase, listing confirmed claims, corrections, and open questions for moving the GPU session logic into a shared broker.
- `docs/design-notes/gpu-broker-verification-videoforge.md` -- This document is a read-only verification of a GPU-broker extraction map for VideoForge, checking its claims against the code and correcting the ones that are wrong.

## hub

- `docs/design-notes/hub-task-independent-merge.md` -- Proposes a spec for landing hub decomposition tasks independently on 'main' (auto-merging verified moves and mechanical splits) instead of one stale stacked branch that repeatedly failed to merge.
- `docs/design-notes/hub-tasks-extraction-map.md` -- This document is a reference map of the hub-task system in agent-manager, listing its five producers, the record shapes they create, and the seams where it connects to the rest of the pipeline.
- `docs/design-notes/hub-tasks-extraction-plan.md` -- This document is a design plan for extracting the hub-task system from agent-manager into its own plugin repo, 'agent-manager-hub-tasks', and moving the code size-reduction (decompose) producers into agent-manager-hygiene.

## task

- `docs/design-notes/task-atomization-plugin.md` -- The design note proposes an 'agent-manager-atomize' plugin that splits hygiene tasks into smaller variant sources and uses a replay lab to prove they hold up on smaller models.
- `docs/design-notes/task-source-extraction-map.md` -- Maps the extraction of the 26 core task sources in the Python dashboard's task-source registry to their target plugins, with dependency counts and Stage A prerequisites.

## tuning

- `docs/design-notes/tuning-loops-catalogue.md` -- A catalogue of recurring tuning loops and their automation status, drawn from git history and a hand-run session, with notes on which data sources were unavailable.
- `docs/design-notes/tuning-loops-design.md` -- Passive tuning loops design doc defines a shared six-part loop shape, a daily health ledger, and the first three loops (starting with policy-change follow-up) for Agent Manager's routine system maintenance.

## other

- `docs/design-notes/adhoc-extraction-map.md` -- Plans and verifies the extraction of the adhoc task source out of the Kernel, mapping its files, reflex sources, hardcoded Kernel dependencies, and manager-facing HTTP gaps.
- `docs/design-notes/apply-extraction-map.md` -- This note is a verified, read-only map that measures the apply plugin's file set, its import coupling, and the seams to move, then orders the extraction into PR-sized pieces.
- `docs/design-notes/brain-dump-extraction-map.md` -- This document is a reference map of the Brain Dump feature in agent-manager, showing its shape, its file inventory, and the seams to extract it into a standalone, pluggable repo.
- `docs/design-notes/capability-routing-and-benchmarking.md` -- A design note describing how the system will route tasks to capability-appropriate model lanes by measuring benchmark results, including reservation, escalation, and probing.
- `docs/design-notes/chat-vs-autonomous-sweeper.md` -- Design note defining chat as a human-only interaction layer and requiring a future autonomous sweeper to run as a separate, non-premium Job List entry to avoid starving other work.
- `docs/design-notes/code-graph-tools-for-the-agent-loop.md` -- Decided against building a graph-backed 'get_code_neighbors' tool because the graph stores undirected file-level links with no function-level call edges and goes stale, while 'grep_codebase' already covers the "which files require X" need.
- `docs/design-notes/critical-state.md` -- Critical state is a one-slot claim-order rule that makes a single task or feature first in line for every lane, with the slot logged in an audit file and self-clearing when a task finishes.
- `docs/design-notes/cycle-and-god-module-map.md` -- This note maps the import cycles and god modules in the Kernel's 'src/' tree (verified against 'origin/master' on 2026-11-10) and proposes seams to break the cycles before extracting draft, review and apply into plugins.
- `docs/design-notes/dead-module-verdicts.md` -- This document records verdicts on which dead 'src' modules were deleted, which were kept and why, and how duplicate-named modules were handled, based on a verification run against 'origin/master' on 2026-11-10.
- `docs/design-notes/docs-merge-move-plan.md` -- Moves the 15 inert design docs from 'Docs/' into 'docs/design-notes/' in phases, keeping the 8 live candidate docs in place until their producers and consumers are updated.
- `docs/design-notes/draft-and-kernel-boundary-map.md` -- The file is a read-only map that sorts the JavaScript in the Kernel repository into owners and proposes how the draft plugin should be split out.
- `docs/design-notes/duplicate-instance-history.md` -- A design note recording the duplicate-instance race bug, its root cause, and the startup liveness check that now prevents it.
- `docs/design-notes/gameforge-ecosystem.md` -- A design-only note outlining the GameForge umbrella ecosystem, its child forges (WorldForge, MechanicsForge, ModelForge, GameDesignForge, StageForge), build order, and open decisions.
- `docs/design-notes/ghost-in-the-machine-telemetry.md` -- Specifies the implemented "Ghost-in-the-Machine" telemetry and debt register, adding an actor dimension to requeue attribution so manual human requeues are tracked alongside pipeline-mechanism ones.
- `docs/design-notes/idle-pool-borrowing.md` -- A design brief for letting idle GPU lanes borrow tasks from other opted-in suite projects in the Agent Manager pool, once the active project has no work.
- `docs/design-notes/initiative-record-design.md` -- This document proposes an optional "initiative" layer, a human-authored JSON grouping that links related task records without changing scheduling, claiming, or priority.
- `docs/design-notes/leaves-extraction-map.md` -- Maps the extraction of leaf modules, brain-dump code, and chat sessions out of the repo, with line counts, import edges, and public-boundary status to guide roadmap step 3.
- `docs/design-notes/magicka-style-spell-crafting.md` -- Draft design note for a Magicka-inspired spell-crafting system, combining up to five elements per spell, with open questions on dominance order, cancellation, and DnD cost mapping.
- `docs/design-notes/main-push-paths.md` -- The file is a design note that maps every code path able to write to the remote 'main' branch and specifies how each must route through the new 'assertMainPushReady' gate.
- `docs/design-notes/managers-and-harness-contract.md` -- This design note audits how forge and business apps connect to Agent Manager, mapping each touch point to guide extracting managers.
- `docs/design-notes/merge-plugin-map.md` -- Summary of a merge-plugin map: it inventories existing verify, repair, merge, and evidence code, locates READY verdicts, and plans how the Kernel's main-push check reads them.
- `docs/design-notes/models-and-config-map.md` -- This document is a verified map for step 6a of the plan to extract the models plugin and split 'config.js', listing the code involved, the environment-variable settings each part reads, and the design for per-plugin config namespaces.
- `docs/design-notes/owner-touchpoints.md` -- The file defines "owner touchpoints" (human actions the pipeline could have resolved itself) and classifies operator actions and recording gaps to measure reducing them.
- `docs/design-notes/plugin-import-resolution.md` -- This design note sets a decision table for resolving plugins' undocumented imports of core agent-manager modules: promote, keep kernel-held, or push back.
- `docs/design-notes/project-rotation-and-expiry-aging-findings.md` -- The file is a read-only findings report on how the expiry sweep ages out pending tasks and how idle pool projects borrow work, written for the project's design review.
- `docs/design-notes/review-extraction-map.md` -- This is a read-only verification map of the review-extraction candidates for roadmap step 5b, measuring file sizes and require edges to show which review modules depend on draft code and which shared helpers need promoting to the SDK.
- `docs/design-notes/scheduler-design.md` -- This document is a design proposal for a separate scheduler repo and plugin that decides which tasks are ready and what runs next, based on goals, readiness conditions, and resource constraints.
<!-- wiki-index:end -->
