# Critical state: design notes

## Why one slot

Critical state fills the gap premium tasks filled, with one difference: only one task or one feature can be critical at a time. If several things could be critical, critical would turn into another premium lane. One slot keeps it a single, deliberate choice.

## Why a refused second claim, not a queue

Setting a second critical item while the slot is taken is refused, and the refusal names the current holder. There is no waiting list. An operator clears the slot first, then sets the next item. This keeps the order of critical work explicit and visible in the audit log.

## Why self-clear on finish, not a timer

A critical task clears itself when its record reaches `queue/done`. The claim tick that reads the slot checks for this. A timer would free the slot while work was still running, or hold it after the work was finished. Tying the clear to the task's own completion avoids both. A critical feature has no finish point of its own that the slot can watch, so it is cleared by hand, or by Feature Forge when the feature is Done.

## What it does not do

Critical state is a claim-order rule only. It is offered first by every lane, before premium and before feature rank. It does not switch a lane on, change a model, or override a lane switch, a lane's allowlist, the cloud pass cap, review, apply, or the merge checks. A critical task that a lane cannot run is not forced through those checks.

## Where the slot lives

If `AGENT_MANAGER_CRITICAL_STATE_DIR` is set (in `agent-manager.env`), there is one slot for the whole machine. If it is unset, each project keeps its own slot under its shared instances dir. The machine-wide setting exists so that switching the active project does not silently move the lanes to an empty slot file.

## Audit

Each claim of critical work is logged in `instances/critical-claim-audit.log`. A repeat of the same task and lane as the last line is not written again.

See also: `CONTEXT.md` ("critical state"), `AGENTS.md` ("Critical state: one task or one feature at a time"), and `src/critical-state.js`.
