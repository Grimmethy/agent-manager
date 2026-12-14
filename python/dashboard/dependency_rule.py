"""Ask the one "is this dependency finished" rule, src/dependency-release.js (the same answer a lane claim uses). Read-only."""
from __future__ import annotations

import json
import subprocess
from pathlib import Path

_CLI = str(Path(__file__).resolve().parents[2] / "src" / "dependency-release.js")


def released(pipeline_dir, dep_ids, repo_root=None) -> dict:
    """{dep id: True|False} for one project's pipeline dir. repo_root None = the repo projects.json registers for it.
    Raises RuntimeError when the rule cannot be run: a caller never gets a guessed answer."""
    ids = list(dict.fromkeys(str(d) for d in dep_ids or []))
    if not ids:
        return {}
    args = ["node", _CLI, str(pipeline_dir)] + (["--repo", str(repo_root)] if repo_root else []) + ids
    try:
        cp = subprocess.run(args, capture_output=True, text=True)
        if cp.returncode != 0:
            raise RuntimeError((cp.stderr or "").strip()[-400:] or f"exit {cp.returncode}")
        return json.loads(cp.stdout)
    except (OSError, ValueError) as e:
        raise RuntimeError(str(e)) from e
