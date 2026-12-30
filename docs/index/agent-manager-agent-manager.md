# agent-manager: agent-manager/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## files

- `agent-manager/runbashtool-drafting-lock-no-timeout.md` -- A markdown note states that the runBashTool drafting path holds the machine-wide apply lock via withApplyLock, which calls flock without -n or a timeout, so a hung command could block all merges and applies indefinitely.
- `agent-manager/secret-guard-heuristic-limitation.md` -- The secret path guard is only a filename heuristic that never reads file contents, so secrets stored under non-credential-looking names pass undetected.
- `agent-manager/stale-selection-pointer-hazard.md` -- The file is a sort note recording that the agent-manager apply path re-validates its brain-dump entry at apply time, so a stale task pointer hazard was not confirmed.
<!-- wiki-index:end -->
