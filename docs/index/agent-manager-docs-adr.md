# agent-manager: docs/adr/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## files

- `docs/adr/0017-arch-discovery-pipeline.md` -- Architecture discovery becomes a decomposed task type in the existing agent-pipeline queue, reusing its review and fulfillment machinery and running only after existing candidates are consumed.
- `docs/adr/0018-project-search-task-source.md` -- Ornith-driven, harness-run 'project_search' task source (priority 85) finds external open-source leads via GitHub and Hugging Face APIs and logs them to a central index for human review, with no auto-promotion to code changes.
- `docs/adr/0019-deep-dive-pipeline.md` -- This ADR defines a design for an automatic 'deep_dive' task source that clones Strong-rated projects from the UsefulProjectIndex, groups their code into communities, and has Ornith produce Use/Adapt/Ignore action items for review.
- `docs/adr/0020-arch-import-pipeline.md` -- It's a design ADR (not yet implemented) that adds two automatic task sources, 'arch_import' and 'arch_import_review', to turn Use/Adapt-rated external ideas into real agent-manager git branches.
- `docs/adr/0021-mobile-access-architecture.md` -- Records the decision to reach the existing responsive Flask dashboard from a phone via Tailscale serve, rejecting a PWA or native app as unnecessary scope.
- `docs/adr/0022-core-is-a-platform-plugins-define-the-work.md` -- ADR-0022 sets the decision that Agent Manager should manage agents while plugins, not core, define the work, by moving task-source definitions and related logic out of core.
- `docs/adr/0023-per-candidate-disposition-for-the-triage-branch.md` -- This ADR proposes letting a human accept, reject, or defer each candidate on a shared triage branch, plus a size gate, so good candidates aren't lost with bad ones.
- `docs/adr/0024-triggers-not-polls.md` -- ADR-0024 sets the principle of replacing timer-based polling with event triggers in agent-manager, along with its staged rollout plan.
- `docs/adr/0025-kernel-and-required-plugins.md` -- Sets out the proposed end state for Agent Manager's split into a small Kernel plus seven required plugins, the HTTP-only contract for manager repos, the size ratchet, extraction order, and Windows retirement.
<!-- wiki-index:end -->
