"""GET /api/work-queue and GET /api/work-queue/counts: the work queue, one page at a time (Feature Forge entry work-queue-data-and-page, FF-3).

GET /api/work-queue?page=1&pageSize=50&kinds=feature,fix&severity=red answers {ok, rows, totalCount, page, pageSize, counts, note}; every row carries id, title,
status, rank (the order file's shared number), severity, kind, featureSlug and blocks, plus the display fields of the work-queue module. /counts answers
{ok, counts} only, for the filter buttons. A missing or corrupted order file is 500 with a message; a page out of bounds or a bad argument is 400.

The join lives in src/work-queue-data.js only: the route runs it with the arguments on stdin. Nothing is written and nothing is kept between requests.
"""
import json
import os
import subprocess
from pathlib import Path

from flask import Blueprint, jsonify, request

work_queue_bp = Blueprint("work-queue-bp", __name__)

DATA_JS = Path(__file__).resolve().parent.parent.parent.parent / "src" / "work-queue-data.js"
NODE_TIMEOUT_S = 15  # as routes/feature_rank.py


def _run_node(stdin_text):
    env = os.environ.copy()
    if not env.get("AGENT_MANAGER_PROJECTS_REGISTRY_PATH"):
        import app

        env["AGENT_MANAGER_PROJECTS_REGISTRY_PATH"] = str(app.PROJECT_REGISTRY_PATH)
    return subprocess.run(["node", str(DATA_JS)], input=stdin_text, capture_output=True, text=True, timeout=NODE_TIMEOUT_S, env=env)


def answer(args, run=None):
    """(payload, http status) for the query arguments. Never raises; a failure is logged by the caller's status and says what happened."""
    try:
        done = (run or _run_node)(json.dumps(args))
        data = json.loads(done.stdout.strip().splitlines()[-1]) if done.returncode == 0 else None
    except Exception as exc:  # noqa: BLE001 - node missing, timed out or answered something that is not JSON
        return {"ok": False, "error": ("work-queue-data.js could not be run: %s" % exc)[:300]}, 500
    if not isinstance(data, dict):
        return {"ok": False, "error": ((done.stderr or "").strip() or "work-queue-data.js answered nothing")[:300]}, 500
    if data.get("ok") is True:
        return data, 200
    status = data.get("status") if data.get("status") in (400, 500) else 500
    return {"ok": False, "error": str(data.get("error") or "the work queue could not be read")[:300]}, status


def _respond(args):
    payload, code = answer(args)
    if code >= 500:
        import logging

        logging.getLogger(__name__).error("work-queue: %s", payload.get("error"))
    return jsonify(payload), code


def _query_args(names):
    return {name: request.args[name] for name in names if name in request.args}


@work_queue_bp.route("/api/work-queue", methods=["GET"])
def api_work_queue():
    return _respond(_query_args(("page", "pageSize", "kinds", "severity")))


@work_queue_bp.route("/api/work-queue/counts", methods=["GET"])
def api_work_queue_counts():
    return _respond(dict(_query_args(("kinds",)), countsOnly=True))
