# agent-manager: tests/dashboard/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## test

- `tests/dashboard/test_owner_holds.py` -- Unit tests for the owner-holds dashboard row builder, which aggregates pending owner-approval items from ledgers, queues, hub index, and switch files using isolated temp data.
- `tests/dashboard/test_owner_holds_announce.py` -- A Python unittest file that checks the announce-once dedupe contract for owner-hold row notifications, using a JSON announce-state file and a notify log.
- `tests/dashboard/test_owner_holds_route.py` -- Tests that verify the dashboard's GET /api/owner-holds route is registered and returns the owner-holds builder's output as JSON, using an isolated temp directory.

## other

- `tests/dashboard/__init__.py` -- an empty file
<!-- wiki-index:end -->
