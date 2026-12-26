"""Held-hub action routes: retire a held piece, merge built pieces, discard a hub."""
import os
from datetime import datetime, timezone

from flask import Blueprint, current_app, jsonify, request

import branch_projects
from app_branch_helpers import hub_child_is_held
from branch_discard import discard_branch
from hub_record import load_hub_record, write_hub_record

HUB_PIECE_RETIRED = "hub_piece_retired"
HUB_MERGED_PARTIAL = "hub_merged_partial"
HUB_DISCARDED = "hub_discarded"

bp = Blueprint("held_hub_actions", __name__)


def _err(msg, code=400):
    return jsonify({"ok": False, "error": msg}), code


def _body(names):
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return None, _err("JSON object body required")
    for n in names:
        if not isinstance(data.get(n), str) or not data.get(n):
            return None, _err(f"{n} is required")
    return data, None


def _now():
    return datetime.now(timezone.utc).isoformat()


def _get_qdir(app):
    """Get the queue directory from the app config."""
    return app.config.get("QDIR")


def _load_hub(app, hub_id):
    """Load a hub record by id."""
    qdir = _get_qdir(app)
    if not qdir:
        return None
    return load_hub_record(hub_id, qdir)


def _save_hub(app, hub_id, hub):
    """Save a hub record."""
    qdir = _get_qdir(app)
    if not qdir:
        return False
    try:
        write_hub_record(hub_id, hub, qdir)
        return True
    except Exception:
        return False


def _append_history(hub, event_type, detail):
    """Append a history event to the hub record."""
    if "history" not in hub:
        hub["history"] = []
    hub["history"].append({
        "event": event_type,
        "at": _now(),
        "detail": detail,
    })


@bp.post("/api/held-hub/retire")
def retire():
    b, bad = _body(["repo", "hubId", "pieceId", "reason", "status"])
    if bad:
        return bad

    hub = _load_hub(current_app, b["hubId"])
    if hub is None:
        return _err("unknown hub", 404)

    # Server-side recompute. hub_child_is_held takes the HUB.
    if not hub_child_is_held(hub):
        return _err("hub is not held; cannot retire a piece", 409)

    piece = _find_piece(hub, b["pieceId"])
    if piece is None:
        return _err("unknown piece", 404)

    piece["retired"] = {"reason": b["reason"], "status": b["status"], "at": _now()}
    # Append before saving so the event is part of the persisted record.
    _append_history(hub, HUB_PIECE_RETIRED, {
        "repo": b["repo"],
        "hubId": b["hubId"],
        "pieceId": b["pieceId"],
        "reason": b["reason"],
    })
    _save_hub(current_app, b["hubId"], hub)

    return jsonify({"ok": True})


@bp.post("/api/held-hub/merge-built")
def merge_built():
    b, bad = _body(["repo", "hubId"])
    if bad:
        return bad

    hub = _load_hub(current_app, b["hubId"])
    if hub is None:
        return _err("unknown hub", 404)

    if not hub_child_is_held(hub):
        return _err("hub is not held; cannot merge built pieces", 409)

    # Simple partial merge: mark all built pieces as merged
    merged_count = 0
    for piece in hub.get("pieces", []):
        if piece.get("status") == "built":
            piece["status"] = "merged"
            piece["merged_at"] = _now()
            merged_count += 1

    # Append before saving so the event is part of the persisted record.
    _append_history(hub, HUB_MERGED_PARTIAL, {
        "repo": b["repo"],
        "hubId": b["hubId"],
        "mergedCount": merged_count,
    })
    _save_hub(current_app, b["hubId"], hub)

    return jsonify({"ok": True, "merged": merged_count})


def _registered_project_roots():
    """Real repo roots of the registered projects, or None when the registry cannot be read."""
    try:
        return [os.path.realpath(p["repoRoot"]) for p in branch_projects.registered_projects(None)]
    except Exception:
        return None


def _is_registered_repo(repo):
    """True only when repo resolves to exactly one registered project root (no sibling, parent or subfolder path)."""
    roots = _registered_project_roots()
    if not roots:
        return False
    return os.path.realpath(repo) in roots


@bp.post("/api/held-hub/discard")
def discard():
    b, bad = _body(["repo", "hubId", "confirm"])
    if bad:
        return bad

    if b["confirm"] != "yes":
        return _err("confirm must be 'yes'", 400)

    # The repo comes from the request body. Only a registered project root may be written to.
    if not _is_registered_repo(b["repo"]):
        return _err("repo is not a registered project root", 403)

    hub = _load_hub(current_app, b["hubId"])
    if hub is None:
        return _err("unknown hub", 404)

    if not hub_child_is_held(hub):
        return _err("hub is not held; cannot discard", 409)

    # Acquire apply lock and discard the branch
    branch = hub.get("branch")
    match = hub.get("match")
    repo_root = b["repo"]
    scope = hub.get("scope", "all")

    if not branch or not match:
        return _err("hub has no branch or match configured", 400)

    try:
        discard_branch(branch, match, repo_root, scope, reason="held-discarded")
    except Exception as e:
        return _err(f"discard failed: {str(e)}", 500)

    # Append before saving so the event is part of the persisted record.
    _append_history(hub, HUB_DISCARDED, {
        "repo": b["repo"],
        "hubId": b["hubId"],
    })
    _save_hub(current_app, b["hubId"], hub)

    return jsonify({"ok": True})


def _find_piece(hub, pieceId):
    """Find a piece by id in the hub's pieces array."""
    for piece in hub.get("pieces", []):
        if piece.get("id") == pieceId:
            return piece
    return None


def register_held_hub_actions(app):
    """Register the held-hub actions blueprint with the Flask app."""
    app.register_blueprint(bp)
