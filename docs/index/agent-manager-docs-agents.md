# agent-manager: docs/agents/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## branch

- `docs/agents/branch-relay.md` -- Wok relays a node's lent task branch from the LAN to origin via 'relayBranch' in 'src/branch-relay.js', so downstream tools see an ordinary 'agent/' branch.
- `docs/agents/branch-verdicts.md` -- Branch verdict rules for the dashboard's Unmerged Branches tab, covering the "Needs re-verify" bucket, its reasons, settings, and the conflict-requeue behavior.

## codebase

- `docs/agents/codebase-map-shorthand.json` -- A JSON config file that maps regex patterns for source filenames to their target paths in the Python dashboard project, used as a codebase map shorthand.
- `docs/agents/codebase-map.md` -- A living index mapping where each dashboard tab, backend route, and core pipeline mechanism lives in the source tree, so developers can find code paths quickly.

## multi

- `docs/agents/multi-node-open-items.md` -- Open items from running grimm as a node: unverified sandbox read access, a stale registry checkout, trial-pool pipeline paths, uninstalled retry units, unencrypted LAN bearer tokens, undecided bundle transport, no-diff approvals, missing mutation checks, and cloud usage limits.
- `docs/agents/multi-node-runbook.md` -- This runbook gives the owner steps for running a two-machine Agent Manager (wok and grimm) unattended, covering pause rules, node setup, claim filters, and token handling.
- `docs/agents/multi-node.md` -- Lets a wok machine lend tasks to LAN nodes like grimm, which draft work and send back records that wok reviews and merges through its normal pipeline.

## node

- `docs/agents/node-cloud-worker.md` -- Starts one cloud worker by hand on a node, covering environment setup, optional systemd units, stopping, and why a worker may claim nothing.
- `docs/agents/node-send-timer.md` -- Sets up example systemd user units that run the node's package send command every two minutes, for the owner to install manually.

## pressure

- `docs/agents/pressure-test-log.md` -- An append-only log that records each run of a pressure-test scenario against a provider, with columns for the date, scenario, provider, rule, whether the rule held, and any rationalization that broke it.
- `docs/agents/pressure-test-rules.md` -- Pressure-tests the repo's AGENTS.md/CLAUDE.md rules by running tempting scenarios against each provider and logging whether each rule held.

## workflow

- `docs/agents/workflow-compute-routing.md` -- This doc records how workers route compute today: lane registry, task-class allowlists, tiers, claim ordering, and GPU allocation, read from code as design-only research with no behavior changes.
- `docs/agents/workflow-graph.md` -- Phase A adds a read-only Cards/Graph view to the Workers tab that draws worker loops, task sources, pipeline stages, services, and their derived routing from '/api/workflow-graph'.
- `docs/agents/workflow-node-provider.md` -- Design note for choosing a local or cloud model per workflow node, which compares three options and recommends keeping provider and endpoint in 'lanes.json' and changing them with a pipeline restart.

## other

- `docs/agents/account-switcher.md` -- Plan for switching the Haiku swarm between Max and Pro Claude accounts when one hits its weekly limit, with automatic switch-back after cooldown.
- `docs/agents/apply-routing.md` -- Plugin repos can have approved diffs applied only from their own 'queue/approved/', since agent-manager's apply clone cannot find plugin files, and an error hint now points operators to the correct queue.
- `docs/agents/business-agent-patterns.md` -- A reference doc listing business-agent design patterns borrowed from markfulton/ai-employees, and which of the user's repos owns each one.
- `docs/agents/client-agnostic.md` -- Describes the client-agnostic deny-list file format, parsing rules, whole-word matching, allow-rule semantics, and dismissal record fields for 'src/denylist.js'.
- `docs/agents/cloud-lane.md` -- Adds the design, billing rules, and setup for a "cloud lane" that routes adhoc tasks to Claude Haiku through a local Ollama-compatible gateway on a Claude subscription, plus a dial to limit how many such lanes run.
- `docs/agents/domain.md` -- Guides how engineering skills should read the repo's CONTEXT.md glossary and relevant ADRs before exploring the codebase.
- `docs/agents/io-churn-detector.md` -- The IO churn detector is a deterministic checker that flags code patterns causing Ollama to reload the resident model, with annotation and gate integration planned but not yet wired.
- `docs/agents/issue-tracker.md` -- Explains the repo's conventions for tracking issues and PRDs as GitHub issues, using the 'gh' CLI to create, read, list, comment on, label, and close them.
- `docs/agents/lanes.md` -- This document explains that a lane is one worker process on one GPU endpoint, and that adding a GPU means adding one entry to the 'lanes.json' registry, which the watchdog then starts.
- `docs/agents/leases.md` -- A design document describing how task leases are lent, returned, expired, and settled for nodes, including a per-node outstanding-lease cap and CLI commands.
- `docs/agents/manual-nc-resolution.md` -- Describes a process for hand-fixing needs-clarification tasks so they still pass through the pipeline's real review and apply steps, instead of being committed or PR'd directly.
- `docs/agents/mutation-check.md` -- A deterministic mutation-testing CLI that applies JSON-manifest mutations to source files, runs a test command, and reports surviving mutations while verifying byte-identical file restoration.
- `docs/agents/nodes.md` -- Registry and heartbeat system that tracks the machines in the Agent Manager (wok, grimm, and others), flagging any that go silent and controlling their pause state.
- `docs/agents/notifier.md` -- Sends urgent and daily-summary push notifications to the owner's phone via an ntfy-compatible server, with deduplication and rate limits, plus a stuck-task watcher that alerts on blocked premium tasks.
- `docs/agents/p40-vm-memory.md` -- Its purpose is a design and operator runbook for using virtio-mem to return unused RAM from the P40 passthrough VM to the wok host.
- `docs/agents/poll-detector.md` -- The file defines the shared, deterministic detector for "polls" (code that wakes on a clock and checks whether anything changed), its annotation and command interface, baseline handling, and how to add language rules, under ADR-0024's "triggers, not polls" policy.
- `docs/agents/queue-events.md` -- The file is a technical guide to a queue-events journal in an agent pipeline, covering where it lives, which code emits events, the module API, and how to add consumers.
- `docs/agents/repo-extraction-playbook.md` -- A playbook for extracting a subsystem (such as Hub Tasks, Brain Dump, or the GPU broker) out of the agent-manager repo into its own plugin repo, with the status of each planned extraction and the step-by-step process.
- `docs/agents/research-loop.md` -- The design document proposes a "research loop" that turns brain-dump entries and saved links into short, sourced research briefs, to be run as a stage inside agent-manager core for an initial phase, with the owner deciding later whether to split it into its own repo.
- `docs/agents/review-throughput-2026-11-16.md` -- This document is a report showing that no per-review records were found in this checkout, so the review throughput for the 6-hour window on 2026-11-17 could not be measured.
- `docs/agents/searxng-setup.md` -- Sets up a local-only SearXNG metasearch service on the wok machine, with its install script, settings, systemd service management, and the agent-manager client that queries it.
- `docs/agents/site-traffic-monitor.md` -- Pauses Agent Manager workers on a machine while the Property Forager site is in use, using socket counts and load/RAM backstops, and resumes them when idle.
- `docs/agents/size-ratchet.md` -- Sets up a hard-fail test that blocks source files and functions from growing past size limits, grandfathering existing oversized code via a frozen allowlist.
- `docs/agents/tailnet-gateway.md` -- Sole owner-only gateway script that exposes the dashboard and plugin ports on the Tailscale address to the owner's devices, blocking other tailnet users.
- `docs/agents/task-spec-checklist.md` -- Human-readable checklist for writing Agent Manager task specs, covering reading existing tests, listing record states, boundary tests, naming files and commands, mutation checks, real-data smoke runs, and marking new or runtime-only files.
- `docs/agents/test-tmp.md` -- Runs test commands with their temp directories redirected to RAM ('/dev/shm') via a launcher script, avoiding slow disk writes from throwaway git repos.
- `docs/agents/triage-labels.md` -- Maps the five canonical triage roles used by the skills to this repo's actual issue tracker label strings.
- `docs/agents/unmerged-branch-review.md` -- Before judging an unmerged branch, check its coordinator hub ('grep -rl' the task ID in 'queue/') and its 'localVerdict', then test paired sub-tasks together.
<!-- wiki-index:end -->
