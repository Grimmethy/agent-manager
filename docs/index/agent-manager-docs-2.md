# agent-manager: docs/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## arch

- `docs/arch-discovery-pipeline.md` -- The file is a design spec for an "arch_discovery" pipeline that replaces the manual, token-costing 'arch-review-runner.ps1' with an Ornith-driven task type that runs through the existing plan, implement, critique, review, and apply lifecycle.
- `docs/arch-import-pipeline.md` -- Specifies the design and implementation reference for the 'arch_import' pipeline, which turns deep-dive Use/Adapt findings into agent-manager architecture candidates and fulfills them as git branches.

## deep

- `docs/deep-dive-pipeline.md` -- Ornith's deep-dive pipeline turns Strong-rated open-source leads into per-community action-item reviews by cloning each repo, graph-building its code, and having Ornith read the communities.
- `docs/deep-dive-server.md` -- This document is a deep-dive template for the aden-hive/hive "server" community (id 32), but it reports no member files because none were resolved.
- `docs/deep-dive-templates-clips-player.md` -- Not a real file-reading task here: the document is a deep-dive report that records a failed lookup of 'templates/clips/app/components/player' in the BuilderIO/agent-native repo, so it documents no actual player component code.

## local

- `docs/local-delegation.md` -- Documents how to delegate text-only reasoning tasks to the local Ornith model via Ollama, including invocation gotchas and pre-filter tiers.
- `docs/local-model-cpu.md` -- A doc explaining how to measure CPU use of the local llama-server (via Ollama) per call, with three unset-by-default environment switches (LOCAL_MODEL_NUM_THREAD, LOCAL_MODEL_NUM_GPU, LOCAL_MODEL_CPU_LOG), a comparison procedure, warnings about num_gpu reloading the model, and an empty results section.

## no

- `docs/no-split-after-merge.md` -- This file is a pending procedure document, not yet run, for a live check that confirms the lane skips or refuses splitting tasks containing an unquoted "Do NOT split" line.
- `docs/no-split-sweep.md` -- This document is a read-only search report of 'src/' for callers of 'redoUncoveredSplit' and other split apply points, listing their locations, dispositions, and coverage gaps in the draft pipeline.

## pipeline

- `docs/pipeline-errors.md` -- Tagged error kinds in the pipeline, each with a fixed retry decision, classify local-model failures so outages are requeued rather than counted as content rejections.
- `docs/pipeline-incident-2026-07-19.md` -- Run 'src/pipeline-doctor.ps1' first, then manually confirm Ollama health, kill orphaned 'llama-server.exe' processes, and never race the watchdog's automatic restarts.

## windows

- `docs/windows-retirement-gaps.md` -- Analysis of the seven PowerShell scripts' Windows-only or unported capabilities, showing what is lost when '.ps1' files are deleted from the HUB0365 pipeline.
- `docs/windows-retirement-verification.md` -- Retires the Windows PowerShell and batch launchers by verifying which files are unreferenced on the Linux path, gating their deletion, and listing the code and doc changes needed alongside it.

## other

- `docs/PLUGIN_API.md` -- Plugin API contract doc listing the agent-manager/src modules and exports that the out-of-tree agent-manager-hygiene plugin may rely on, enforced by tests.
- `docs/SHELL_DISCOVERY.md` -- Documents that the planned shell discovery documentation was abandoned because the shell discovery code it would describe, including the referenced shell.py, does not exist in the repository.
- `docs/apply-workdir.md` -- Setting a project's apply stage to 'dedicated' makes it run git steps in its own clone instead of the live checkout, so pipeline work never stashes or resets your edits.
- `docs/audit-batch-write-bypass-2026-10-02.md` -- This audit classifies every 'src/' write site that produces queue or task JSON by whether it bypasses the single-task generation throttle, and flags one open case: 'fileHub()' in 'product-spec-to-hub.js' fans out N child tasks unthrottled, pending a human decision.
- `docs/chat-capabilities.md` -- Documents the Chat panel's capabilities, granted tools, stated limits, and per-turn root and registry-warning behavior.
- `docs/dirty-clone-release-notes.md` -- Dirty-clone release notes documenting the verified code facts for how dirty-clone apply blocks are stamped, what fields their records carry, and when the clean-state trigger clears them.
- `docs/fact-checker-exemption-replay.md` -- A replay script that checks whether a newly added fact-checker exemption would have changed the outcome of past ungrounded-field blocks, and it found none.
- `docs/hub0949-findings.md` -- Records a investigation of whether the codebase has documented rules rejecting System32, SysWOW64, or WindowsApps paths in shell discovery, finding none beyond a historical test note.
- `docs/linux-migration-2026-08-14.md` -- This document is a Linux migration and fresh-install record for the agent-manager pipeline, combining a setup checklist with a log of the bugs found and fixed while porting the Windows PowerShell daemons to bash.
- `docs/poll-baseline.json` -- This is a baseline file that records known polling and timer-loop findings (sleep loops and setInterval calls) across the agent-manager repo, each identified by a signature, so they can be tracked or suppressed.
- `docs/project-search-pipeline.md` -- A design spec for a 'project_search' pipeline that surfaces external open-source projects and models as read-only leads logged to a central index, never as auto-generated implementation tasks.
- `docs/record-key-sites.md` -- This document is a read-only inventory of where queue items, drafts, and review votes are assigned keys and where keyed lookups and deletes occur, built from grep over several 'src' modules.
- `docs/running-the-shepherd.md` -- A script-only worker in the agent-manager-pipeline-ops repo that performs mechanical feature-manager jobs without model calls, documented for running, configuring, and toggling it from the dashboard.
- `docs/scanning-tools-sweep.md` -- This document is a dated, unfixed record that lists read-only tool paths under 'src/' which fully parse queued-task JSON files where only header fields are needed.
- `docs/tool-budget.md` -- A per-run guard that stops local-model workers from looping forever on tool calls, with per-role budgets in 'src/tool-budget-profiles.json'.
<!-- wiki-index:end -->
