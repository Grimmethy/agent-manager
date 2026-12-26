"""One build of a project's branch list at a time; requests that arrive meanwhile wait for it and share its result.

Found 2026-11-30. Building the list runs one git checkout per branch (the conflict check). Nothing stopped several requests from building the SAME project's list at once:
before the first list exists every request builds its own, and every verdict, merge and discard request forces its own. After a restart of the dashboard the core repo
(352 branches) had up to 679 checkouts running at once and the machine's load average passed 290; under that load the checkouts timed out, a timed-out check is not
remembered, so every build tried them all again and the load fed itself. (Until that day each build first spent 13 s scanning hub folders under the interpreter lock, which
happened to keep them apart.)

run(key, build, must_start_after_arrival) -> build()'s result.
  * One build per key runs at a time. A caller that finds one running waits for the lock.
  * A caller that waited reuses the result of a build that FINISHED while it waited, instead of building again:
      - must_start_after_arrival=False (a plain read): any build that finished after the caller arrived will do.
      - must_start_after_arrival=True (the caller just changed something and must see it: a verdict, a merge, a discard): only a build that STARTED after the caller
        arrived will do. A build already running when it arrived may have read the old state, so this caller builds once more, and every forced caller that arrived
        before THAT build started shares it.
  * A build that raises is not shared: the exception goes to its own caller and the next waiter builds.
Kill switch: AGENT_MANAGER_BRANCH_BUILD_GATE=false calls build() directly, as before.
"""
import os
import threading

_meta = threading.Lock()
_keys = {}                 # key -> {"lock": Lock, "started": int, "finished": int, "last": (start number, result) | None}
_stats = {"builds": 0, "shared": 0}


def enabled():
    return os.environ.get("AGENT_MANAGER_BRANCH_BUILD_GATE", "").strip().lower() != "false"


def reset():
    with _meta:
        _keys.clear()
        _stats.update(builds=0, shared=0)


def stats():
    with _meta:
        return dict(_stats)


def _arrivals_for_test(key):
    """How many callers have arrived at the gate for key since the last reset (tests wait on it instead of sleeping)."""
    with _meta:
        entry = _keys.get(key)
        return entry["arrived"] if entry else 0


def _state(key):
    entry = _keys.get(key)
    if entry is None:
        entry = _keys[key] = {"lock": threading.Lock(), "started": 0, "finished": 0, "last": None, "arrived": 0}
    return entry


def run(key, build, must_start_after_arrival=False):
    if not enabled():
        return build()
    with _meta:
        entry = _state(key)
        entry["arrived"] += 1
        started_at_arrival = entry["started"]
        finished_at_arrival = entry["finished"]
    with entry["lock"]:
        with _meta:
            last = entry["last"]
            finished_meanwhile = entry["finished"] > finished_at_arrival
            usable = last is not None and finished_meanwhile and (not must_start_after_arrival or last[0] > started_at_arrival)
            if usable:
                _stats["shared"] += 1
                return last[1]
            entry["started"] += 1
            number = entry["started"]
            _stats["builds"] += 1
        result = build()
        with _meta:
            entry["finished"] += 1
            entry["last"] = (number, result)
        return result
