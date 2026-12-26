# mem_tight_stalls still yields on io_some >= 20 (open decision for owner review)

Status: OPEN. Flagged for owner review. No threshold has been changed.

## Observed behaviour

`mem_tight_stalls` in `scripts/agent-manager-common.sh` (around line 432) decides whether a TIGHT memory marker should still make lanes yield. It yields when any of these holds:

- memory stall some >= `AGENT_MANAGER_TIGHT_YIELD_MEM_SOME` (default 5)
- io stall some >= `AGENT_MANAGER_TIGHT_YIELD_IO_SOME` (default 20, line 439)
- io stall full >= `AGENT_MANAGER_TIGHT_YIELD_IO_FULL` (default 5)
- available RAM < `AGENT_MANAGER_TIGHT_YIELD_AVAILABLE_MB` (default 2048)

A missing number in the marker counts as stall (fail closed to the old behaviour).

So a TIGHT marker with `io_some` at 20% or higher makes lanes yield by default, even though the owner's rule is that the critical level sits at io some 80%.

## Owner's rule

Critical at io some 80%. The location of the critical threshold was not verified in this pass, so check it before citing it as settled.

## Decision still open

Either keep the tight io_some default at 20, or move tight to the owner's rule. The knob is the env var `AGENT_MANAGER_TIGHT_YIELD_IO_SOME`. This note does not change the default.

## Existing coverage

- `scripts/mem-pressure-marker.test.js` around lines 150-182 exercises `io_some` for yield behaviour.
- `python/dashboard/test_memory_pressure_trail.py` line 39 uses a fixture with `io_some`.

## Source task

Brain-dump entry: "`mem_tight_stalls` still yields on `io_some >= 20` (AGENT_MANAGER_TIGHT_YIELD_IO_SOME default)." Brief: do not change it in this task, flag it for owner review.
