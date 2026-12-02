"""Resolver for assign-task: look up one adhoc task and report whether it is claimable.

The lookup reuses _find_live_task_file from app_catalog_helpers.py (the same helper the
premium-priority route uses). The dependency rule is NOT re-implemented here: unmet
dependsOn ids are computed by calling isDependencySatisfied() from src/task-sources.js
(the rule the claim ranking in src/next-claimable-task.js applies through nextAdhocTask),
so the two can never drift. This module sets no HTTP status; the route owns that.
"""

import json
import subprocess
from pathlib import Path

from app_catalog_helpers import _find_live_task_file

_REPO_ROOT = Path(__file__).resolve().parents[2]
_TASK_SOURCES = _REPO_ROOT / "src" / "task-sources.js"

# Evaluated by node: argv[1] = path to task-sources.js, argv[2] = pipeline dir, argv[3] = JSON list of dep ids.
# Prints a JSON list of the ids whose dependency is NOT satisfied.
_NODE_UNMET = (
    "const { isDependencySatisfied } = require(process.argv[1]);"
    "const pipelineDir = process.argv[2];"
    "const ids = JSON.parse(process.argv[3]);"
    "console.log(JSON.stringify(ids.filter((d) => !isDependencySatisfied(pipelineDir, d))));"
)


def _unmet_dependencies(pipeline_dir: Path, dep_ids: list) -> list:
    """Return the dependsOn ids that are not yet satisfied, per isDependencySatisfied()."""
    if not dep_ids:
        return []
    proc = subprocess.run(
        ["node", "-e", _NODE_UNMET, str(_TASK_SOURCES), str(pipeline_dir), json.dumps(dep_ids)],
        capture_output=True, text=True, timeout=20,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"dependency check failed: {proc.stderr.strip()}")
    return [str(x) for x in json.loads(proc.stdout.strip() or "[]")]


def resolve_adhoc_task(qdir, task_id) -> dict:
    """Look up task_id under queue/adhoc/ (via the shared finder) and compute its claimability.

    qdir is the queue directory (the one containing adhoc/, done/, ...).
    Returns {found, record, claimable, unmet}:
      found     -- True when the task file exists in the live queue
      record    -- the parsed task dict, or None
      claimable -- found, and no dependsOn id is unmet
      unmet     -- list of dependsOn ids not yet satisfied
    """
    qdir = Path(qdir)
    path = _find_live_task_file(qdir, str(task_id))
    if path is None:
        return {"found": False, "record": None, "claimable": False, "unmet": []}
    try:
        record = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"found": False, "record": None, "claimable": False, "unmet": []}
    if not isinstance(record, dict):
        return {"found": False, "record": None, "claimable": False, "unmet": []}
    raw_deps = record.get("dependsOn") or []
    dep_ids = [str(d).strip() for d in raw_deps if str(d).strip()] if isinstance(raw_deps, list) else []
    unmet = _unmet_dependencies(qdir.parent, dep_ids)
    return {"found": True, "record": record, "claimable": not unmet, "unmet": unmet}
