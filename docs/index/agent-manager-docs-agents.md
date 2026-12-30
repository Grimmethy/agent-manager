# agent-manager: docs/agents/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## branch

- `docs/agents/branch-relay.md` -- Wok relays a node's lent task branch from the LAN to origin via 'relayBranch' in 'src/branch-relay.js', so downstream tools see an ordinary 'agent/' branch.
- `docs/agents/branch-verdicts.md` -- The file documents how the branch tab labels "Ready to merge" versus "Needs re-verify" branches, covering the related code, settings, and conflict handling.

## codebase

- `docs/agents/codebase-map-shorthand.json` -- A JSON config file that maps regex patterns for source filenames to their target paths in the Python dashboard project, used as a codebase map shorthand.
- `docs/agents/codebase-map.md` -- This file is a codebase map that records where dashboard tabs, backend routes, and core pipeline code live in the source tree, with file paths, line ranges, and context links.

## multi

- `docs/agents/multi-node-open-items.md` -- This document lists nine open items from running grimm as a node on 2026-11-15/16, covering sandbox access, a stale registry checkout, trial-pool configuration, uninstalled retry units, unencrypted LAN traffic, undecided code-bundle transport, approval of no-diff drafts, missing mutation spot-checks, and cloud worker usage limits.
- `docs/agents/multi-node-runbook.md` -- This runbook gives the owner steps for running the two-machine Agent Manager (wok and grimm) unattended, covering pause rules, setting up nodes, and node claim filtering.
- `docs/agents/multi-node.md` -- This file is a guide that explains how the parts of the multi-node Agent Manager fit together, with a table of components, a default pull model for node work, and the record-as-package task flow.

## node

- `docs/agents/node-cloud-worker.md` -- Starts one cloud worker by hand on a node, covering environment setup, optional systemd units, stopping, and why a worker may claim nothing.
- `docs/agents/node-send-timer.md` -- Sets up example systemd user units that run the node's package send command every two minutes, for the owner to install manually.

## pressure

- `docs/agents/pressure-test-log.md` -- An append-only log that records each run of a pressure-test scenario against a provider, with columns for the date, scenario, provider, rule, whether the rule held, and any rationalization that broke it.
- `docs/agents/pressure-test-rules.md` -- Pressure-tests the repo's AGENTS.md/CLAUDE.md rules by running tempting scenarios against each provider and logging whether each rule held.

## task

- `docs/agents/task-record-lookup.md` -- This file explains where each project's task record JSON files are stored under a pipeline directory and how to look them up with a node script that returns exit codes 0, 1, or 2.
- `docs/agents/task-spec-checklist.md` -- Human-readable checklist for writing Agent Manager task specs, covering reading existing tests, listing record states, boundary tests, naming files and commands, mutation checks, real-data smoke runs, and marking new or runtime-only files.

## workflow

- `docs/agents/workflow-compute-routing.md` -- This doc records how workers route compute today: lane registry, task-class allowlists, tiers, claim ordering, and GPU allocation, read from code as design-only research with no behavior changes.
- `docs/agents/workflow-graph.md` -- Phase A adds a read-only Cards/Graph view to the Workers tab that draws worker loops, task sources, pipeline stages, services, and their derived routing from '/api/workflow-graph'.
- `docs/agents/workflow-node-provider.md` -- Design note for choosing a local or cloud model per workflow node, which compares three options and recommends keeping provider and endpoint in 'lanes.json' and changing them with a pipeline restart.

## other

- `docs/agents/account-switcher.md` -- Plan for switching the Haiku swarm between Max and Pro Claude accounts when one hits its weekly limit, with automatic switch-back after cooldown.
- `docs/agents/apply-routing.md` -- Documents how the pipeline handles approved diffs that edit plugin repos: applying from agent-manager's own queue fails, while the plugin project's own queue or a premium record works, with a 2026-12-05 status note.
- `docs/agents/business-agent-patterns.md` -- A reference doc listing business-agent design patterns borrowed from markfulton/ai-employees, and which of the user's repos owns each one.
- `docs/agents/client-agnostic.md` -- Describes the client-agnostic deny-list file format, parsing rules, whole-word matching, allow-rule semantics, and dismissal record fields for 'src/denylist.js'.
- `docs/agents/cloud-lane.md` -- This file is a guide to the cloud lane, which routes adhoc tasks through a gateway to Claude Haiku, explaining how to enable it, control it with a dial, and how its subscription billing and GPU-skipping behaviour work.
- `docs/agents/context-handling.md` -- A document explaining how the pipeline keeps model context within limits, how workers claim tasks by moving files, and how the dispatch queue and cross-machine leases work.
- `docs/agents/domain.md` -- Guides how engineering skills should read the repo's CONTEXT.md glossary and relevant ADRs before exploring the codebase.
- `docs/agents/io-churn-detector.md` -- The IO churn detector is a deterministic checker that flags code patterns causing Ollama to reload the resident model, with annotation and gate integration planned but not yet wired.
- `docs/agents/issue-tracker.md` -- Explains the repo's conventions for tracking issues and PRDs as GitHub issues, using the 'gh' CLI to create, read, list, comment on, label, and close them.
- `docs/agents/lanes.md` -- The file is a design document explaining that GPU worker lanes are defined as data in a 'lanes.json' registry, which lets a user add a GPU by adding one entry and describes the fields each entry takes.
- `docs/agents/leases.md` -- A design document describing how task leases are lent, returned, expired, and settled for nodes, including a per-node outstanding-lease cap and CLI commands.
- `docs/agents/manual-nc-resolution.md` -- Describes a process for hand-fixing needs-clarification tasks so they still pass through the pipeline's real review and apply steps, instead of being committed or PR'd directly.
- `docs/agents/mutation-check.md` -- A deterministic mutation-testing CLI that applies JSON-manifest mutations to source files, runs a test command, and reports surviving mutations while verifying byte-identical file restoration.
- `docs/agents/nodes.md` -- The file is a design doc describing a node registry for the Agent Manager, covering node registration, the heartbeat intake server and client, status computation, and stale-node alerts.
- `docs/agents/notifier.md` -- The file is a developer guide describing the Agent Manager owner notifier, its urgent and daily-summary alert levels, environment settings, and the stuck-task notifier with example systemd units.
- `docs/agents/p40-vm-memory.md` -- Its purpose is a design and operator runbook for using virtio-mem to return unused RAM from the P40 passthrough VM to the wok host.
- `docs/agents/poll-detector.md` -- The file defines the shared, deterministic detector for "polls" (code that wakes on a clock and checks whether anything changed), its annotation and command interface, baseline handling, and how to add language rules, under ADR-0024's "triggers, not polls" policy.
- `docs/agents/queue-events.md` -- The file is a design document describing a "queue-events" journal, an append-only JSONL log in a pipeline directory that emits and consumes queue state change events, along with its module, emitters, and consumers.
- `docs/agents/repo-extraction-playbook.md` -- A playbook for extracting a subsystem (such as Hub Tasks, Brain Dump, or the GPU broker) out of the agent-manager repo into its own plugin repo, with the status of each planned extraction and the step-by-step process.
- `docs/agents/research-loop.md` -- The design document proposes a "research loop" that turns brain-dump entries and saved links into short, sourced research briefs, to be run as a stage inside agent-manager core for an initial phase, with the owner deciding later whether to split it into its own repo.
- `docs/agents/review-throughput-2026-11-16.md` -- This document is a report showing that no per-review records were found in this checkout, so the review throughput for the 6-hour window on 2026-11-17 could not be measured.
- `docs/agents/searxng-setup.md` -- Sets up a local-only SearXNG metasearch service on the wok machine, with its install script, settings, systemd service management, and the agent-manager client that queries it.
- `docs/agents/site-traffic-monitor.md` -- Pauses Agent Manager workers on a machine while the Property Forager site is in use, using socket counts and load/RAM backstops, and resumes them when idle.
- `docs/agents/size-ratchet.md` -- Sets up a hard-fail test that blocks source files and functions from growing past size limits, grandfathering existing oversized code via a frozen allowlist.
- `docs/agents/tailnet-gateway.md` -- Sole owner-only gateway script that exposes the dashboard and plugin ports on the Tailscale address to the owner's devices, blocking other tailnet users.
- `docs/agents/test-tmp.md` -- Runs test commands with their temp directories redirected to RAM ('/dev/shm') via a launcher script, avoiding slow disk writes from throwaway git repos.
- `docs/agents/triage-labels.md` -- Maps the five canonical triage roles used by the skills to this repo's actual issue tracker label strings.
- `docs/agents/unmerged-branch-review.md` -- Before judging an unmerged branch, check its coordinator hub ('grep -rl' the task ID in 'queue/') and its 'localVerdict', then test paired sub-tasks together.
<!-- wiki-index:end -->
