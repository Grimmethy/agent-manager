"""GET /api/work-queue and GET /api/work-queue/counts: the work queue, one page at a time (Feature Forge entry work-queue-data-and-page, FF-3).

GET /api/work-queue?page=1&pageSize=50&severity=red&filter=blocked&q=words&project=active answers {ok, rows, totalCount, page, pageSize, counts, filterCounts,
note}; every row carries id, title, status, state (its queue folder), project, rank (the order file's shared number), severity, kind, featureSlug and blocks,
plus the display fields of the work-queue module. filter is a queue filter of queue-filter.js, q a search, project 'all', 'active' or a registry label; kinds
may narrow the row kinds. /counts answers {ok, counts, filterCounts} only. A missing or corrupted order file is 500 with a message; a page out of bounds or a
bad argument is 400.

GET and POST /api/work-queue/feature-order read and save Feature Forge's own feature order (the featureforge plugin's /api/features/order, on the address the
plugin manifest names), for the page's drag: Feature Forge stays the one owner of that order. A Feature Forge that cannot be reached is 502 with a message.

filter=triage lists the open tasks grouped by age and cause, narrowed by group=; GET /api/work-queue/triage?group= answers {ok, tasks}: the whole group, for the
page to show before a bulk action. POST /api/work-queue/feature-item {slug, title, body} adds an item to a Feature Forge entry (the fold bulk action), through
Feature Forge's own add-item route, so its rules on titles and bodies are the only ones.

POST /api/work-queue/pin {id, number, note} pins a row to a number on the shared number line; a null number removes the pin. src/work-queue-pins.js owns the
pins file; a bad id or number is 400.

The join lives in src/work-queue-data.js only: the route runs it with the arguments on stdin. The one thing kept between requests is its record index file.
"""
import json
import os
import re
import subprocess
import urllib.error
import urllib.request
from pathlib import Path

from flask import Blueprint, jsonify, request

work_queue_bp = Blueprint("work-queue-bp", __name__)

DATA_JS = Path(__file__).resolve().parent.parent.parent.parent / "src" / "work-queue-data.js"
PINS_JS = DATA_JS.with_name("work-queue-pins.js")
NODE_TIMEOUT_S = 15  # as routes/feature_rank.py
FORGE_TIMEOUT_S = 30  # as the plugin proxy's default read timeout
_SLUG = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*")  # a feature folder's name, as src/work-queue-data.js reads it


def _run_node(stdin_text, script=None):
    env = os.environ.copy()
    if not env.get("AGENT_MANAGER_PROJECTS_REGISTRY_PATH"):
        import app

        env["AGENT_MANAGER_PROJECTS_REGISTRY_PATH"] = str(app.PROJECT_REGISTRY_PATH)
    return subprocess.run(["node", str(script or DATA_JS)], input=stdin_text, capture_output=True, text=True, timeout=NODE_TIMEOUT_S, env=env)


def answer(args, run=None, name="work-queue-data.js"):
    """(payload, http status) for the query arguments. Never raises; a failure is logged by the caller's status and says what happened."""
    try:
        done = (run or _run_node)(json.dumps(args))
        data = json.loads(done.stdout.strip().splitlines()[-1]) if done.returncode == 0 else None
    except Exception as exc:  # noqa: BLE001 - node missing, timed out or answered something that is not JSON
        return {"ok": False, "error": ("%s could not be run: %s" % (name, exc))[:300]}, 500
    if not isinstance(data, dict):
        return {"ok": False, "error": ((done.stderr or "").strip() or "%s answered nothing" % name)[:300]}, 500
    if data.get("ok") is True:
        return data, 200
    status = data.get("status") if data.get("status") in (400, 500) else 500
    return {"ok": False, "error": str(data.get("error") or "the work queue could not be read")[:300]}, status


_PAGE_ARGS = ("kinds", "filter", "q", "project", "group")


def _with_active_dir(args):
    """project=active means the active project's pipeline folder, which only this server knows."""
    if args.get("project") != "active":
        return args
    from app import queue_dir

    qdir = queue_dir()
    return dict(args, activeDir=str(qdir.parent)) if qdir else args


def _respond(args):
    payload, code = answer(_with_active_dir(args))
    if code >= 500:
        import logging

        logging.getLogger(__name__).error("work-queue: %s", payload.get("error"))
    return jsonify(payload), code


def _query_args(names):
    return {name: request.args[name] for name in names if name in request.args}


@work_queue_bp.route("/api/work-queue", methods=["GET"])
def api_work_queue():
    return _respond(_query_args(("page", "pageSize", "severity") + _PAGE_ARGS))


@work_queue_bp.route("/api/work-queue/counts", methods=["GET"])
def api_work_queue_counts():
    return _respond(dict(_query_args(_PAGE_ARGS), countsOnly=True))


def _forge_url(path="order"):
    from app import _read_plugins_manifest

    entry = next((p for p in _read_plugins_manifest() if isinstance(p, dict) and p.get("name") == "featureforge" and p.get("url")), None)
    return entry["url"].rstrip("/") + "/api/features/" + path if entry else None


def _forge_call(url, sent=None, opener=None):
    """(Feature Forge's answer, http status): a GET, or a POST of `sent`. Never raises."""
    body = None if sent is None else json.dumps(sent).encode("utf-8")
    req = urllib.request.Request(url, data=body, method="GET" if body is None else "POST", headers={"Content-Type": "application/json"})
    try:
        with (opener or urllib.request.urlopen)(req, timeout=FORGE_TIMEOUT_S) as res:
            data = json.loads(res.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        try:
            said = json.loads(exc.read().decode("utf-8"))
            reason = said.get("error") or said.get("message") or str(exc)
        except (ValueError, AttributeError):
            reason = str(exc)
        return {"ok": False, "error": ("Feature Forge refused it: %s" % reason)[:300]}, exc.code
    except (urllib.error.URLError, OSError, ValueError) as exc:
        return {"ok": False, "error": ("Feature Forge cannot be reached (it starts when its tab is opened): %s" % exc)[:300]}, 502
    return data, 200


def feature_order(order=None, url=None, opener=None):
    """(payload, http status): Feature Forge's order, read, or replaced by `order` when given. Never raises."""
    url = url or _forge_url()
    if not url:
        return {"ok": False, "error": "Feature Forge is not in the plugin list, so its order cannot be read or saved"}, 502
    data, code = _forge_call(url, None if order is None else {"order": order}, opener)
    if code != 200:
        return data, code
    if not isinstance(data, dict) or not isinstance(data.get("order"), list):
        return {"ok": False, "error": "Feature Forge answered without an order"}, 502
    return {"ok": True, "order": data["order"]}, 200


@work_queue_bp.route("/api/work-queue/feature-order", methods=["GET"])
def api_work_queue_feature_order():
    payload, code = feature_order()
    return jsonify(payload), code


@work_queue_bp.route("/api/work-queue/feature-order", methods=["POST"])
def api_work_queue_save_feature_order():
    order = (request.get_json(silent=True) or {}).get("order")
    if not isinstance(order, list) or not all(isinstance(s, str) and s for s in order):
        return jsonify({"ok": False, "error": "order must be a list of feature slugs"}), 400
    payload, code = feature_order(order)
    return jsonify(payload), code


@work_queue_bp.route("/api/work-queue/pin", methods=["POST"])
def api_work_queue_pin():
    body = request.get_json(silent=True)
    if not isinstance(body, dict) or "number" not in body:
        return jsonify({"ok": False, "error": "the body must have an id and a number (null removes the pin)"}), 400
    args = {"action": "remove" if body["number"] is None else "set", "id": body.get("id"), "number": body["number"], "note": body.get("note")}
    payload, code = answer(args, run=lambda text: _run_node(text, PINS_JS), name=PINS_JS.name)
    return jsonify(payload), code


@work_queue_bp.route("/api/work-queue/triage", methods=["GET"])
def api_work_queue_triage():
    return _respond(dict(_query_args(("project", "group")), triageTasks=True))


def feature_item(slug, title, body, url=None, opener=None):
    """(payload, http status): one item added to a Feature Forge entry, {ok, id}. Never raises."""
    if not (isinstance(slug, str) and _SLUG.fullmatch(slug)) or not isinstance(title, str) or not title.strip() or not isinstance(body, str):
        return {"ok": False, "error": "slug, title and body are needed"}, 400
    url = url or _forge_url(slug + "/checklist/items")
    if not url:
        return {"ok": False, "error": "Feature Forge is not in the plugin list, so no item can be added"}, 502
    data, code = _forge_call(url, {"title": title, "body": body}, opener)
    if code != 200:
        return data, code
    if not isinstance(data, dict) or not data.get("id"):
        return {"ok": False, "error": "Feature Forge answered without an item id"}, 502
    return {"ok": True, "id": data["id"]}, 200


@work_queue_bp.route("/api/work-queue/feature-item", methods=["POST"])
def api_work_queue_feature_item():
    sent = request.get_json(silent=True) or {}
    payload, code = feature_item(sent.get("slug"), sent.get("title"), sent.get("body"))
    return jsonify(payload), code
