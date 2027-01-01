"""Concerns tab (Feature Forge 'CEO Concerns'): one view per role, usable by a person.

Python never reads or writes a concern record. src/concern.js is the only owner of a concern's
state, so the CEO worker and a person at this page follow the same rules. Concerns live in
Agent Manager's own queue, whatever project is active (AGENT_MANAGER_CONCERNS_DIR overrides it).

The waiting questions page (questions that go up the chain) is served here too, on the same
blueprint and in the same queue: src/question.js is the only owner of a question's state.
Answering and passing up are the owner's actions. They are recorded as 'owner', so they are
accepted only from a page this dashboard served (the browser's Origin names this host).
"""
import datetime
import json
import os
import re
import subprocess
from pathlib import Path
from urllib.parse import urlsplit

from flask import Blueprint, abort, jsonify, render_template, request
from werkzeug.exceptions import HTTPException

concerns_bp = Blueprint("concerns-bp", __name__)

_PACKAGE_ROOT = Path(__file__).resolve().parents[3]
_CLI = _PACKAGE_ROOT / "src" / "concern.js"
_QUESTION_CLI = _PACKAGE_ROOT / "src" / "question.js"
_RESPONSE_QUEUE_CLI = _PACKAGE_ROOT / "src" / "response-queue-cli.js"
_TIMEOUT_S = 25
_OWNER = "owner"
# A question in one of these states cannot be changed now; the page shows why.
_CONFLICTS = ("question: not open to change", "question: already answered", "question: already closed", "question: held by", "question: owner-only kind")
_ROLE_SLUG = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")


def _run(*args, cli=None, what="concern", pipeline_dir=None):
    env = dict(os.environ)
    env["AGENT_MANAGER_PIPELINE_DIR"] = str(pipeline_dir or os.environ.get("AGENT_MANAGER_CONCERNS_DIR") or _PACKAGE_ROOT)
    try:
        done = subprocess.run(
            ["node", str(cli or _CLI), *args], capture_output=True, text=True,
            timeout=_TIMEOUT_S, cwd=str(_PACKAGE_ROOT), env=env, shell=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        abort(500, description=f"the {what} command did not finish")
    if done.returncode != 0:
        lines = (done.stderr or "").strip().splitlines()
        message = lines[-1] if lines else f"the {what} command failed"
        if message.startswith(_CONFLICTS):
            abort(409, description=message)
        abort(400 if message.startswith(f"{what}:") else 500, description=message)
    return json.loads(done.stdout)


def _body():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        abort(400, description="expected a JSON object")
    return data


@concerns_bp.errorhandler(400)
@concerns_bp.errorhandler(403)
@concerns_bp.errorhandler(409)
@concerns_bp.errorhandler(502)
@concerns_bp.errorhandler(500)
def _json_error(error):
    return jsonify({"error": error.description}), error.code


@concerns_bp.route("/concerns")
def concerns_page():
    return render_template("concerns.html")


def today_iso():
    return datetime.date.today().isoformat()


def checkin_line(daily, last_checkin, filed_at, today):
    """The line under a card's title. None when the daily switch is off; otherwise one of three states."""
    if not daily:
        return None
    if last_checkin == today:
        return "checked daily"
    if last_checkin:
        return f"last check-in {last_checkin}"
    return f"no check-in since {str(filed_at or '')[:10]}"


def _last_checkin(log):
    """The day of the newest 'on' daily entry in the concern's log, or None. Read from the record; no new store."""
    for entry in reversed(log or []):
        if entry.get("action") == "daily" and entry.get("on") is True:
            return str(entry.get("at") or "")[:10] or None
    return None


def _checkin_fields(concern, today, refusal=None):
    daily = concern.get("checkDaily") is True
    last = _last_checkin(concern.get("log"))
    return {"daily": daily, "last_checkin": last, "refusal": refusal, "checkin_line": checkin_line(daily, last, concern.get("filedAt"), today)}


def _words(description):
    text = str(description or "")
    return text[len("concern: "):] if text.startswith("concern: ") else text


def _daily(concern_id, decision):
    """The daily switch. A refusal (a bad 'on', or a held or closed concern) comes back as the card with the reason in words; nothing is written."""
    refusal = None
    try:
        _run("act", json.dumps({"id": concern_id, "decision": decision, "by": "person"}))
    except HTTPException as error:
        if error.code not in (400, 409):
            raise
        refusal = _words(error.description)
    found = next((c for c in _run("list") if c.get("id") == concern_id), None)
    if found is None:
        abort(404, description="concern not found")
    return jsonify({"id": found["id"], "state": found["state"], "role": found["role"], **_checkin_fields(found, today_iso(), refusal)})


@concerns_bp.route("/api/concerns", methods=["GET"])
def concerns_list():
    today = today_iso()
    concerns = _run("list")
    for c in concerns:
        c.update(_checkin_fields(c, today))
    return jsonify({"roles": _run("roles"), "concerns": concerns})


@concerns_bp.route("/api/concerns", methods=["POST"])
def concerns_file():
    data = _body()
    record = _run("file", json.dumps({
        "title": data.get("title"),
        "body": data.get("body"),
        "premium": data.get("premium") is True,
        "by": "concerns-page",
    }))
    return jsonify({"id": record["id"]}), 201


@concerns_bp.route("/api/concerns/<concern_id>/act", methods=["POST"])
def concerns_act(concern_id):
    data = _body()
    if data.get("action") == "daily":
        return _daily(concern_id, data)
    record = _run("act", json.dumps({"id": concern_id, "decision": data, "by": "person"}))
    return jsonify({"id": record["id"], "state": record["concern"]["state"], "role": record["concern"]["role"]})


def _question(*args, pipeline_dir=None):
    return _run(*args, cli=_QUESTION_CLI, what="question", pipeline_dir=pipeline_dir)


def _require_dashboard_page():
    """A browser names the page's host in Origin on every POST. A script or a lane sends none."""
    if urlsplit(request.headers.get("Origin", "")).netloc != request.host:
        abort(403, description="only the dashboard page may act as the owner")


@concerns_bp.route("/api/questions/page")
def questions_page():
    return render_template("questions.html")


@concerns_bp.route("/api/questions", methods=["GET"])
def questions_list():
    return jsonify({"questions": _question("list"), "cases": _question("cases")})


def _response_queue():
    """The waiting questions in handling order, from src/response-queue-cli.js. Any failure is a 502 with the reason."""
    try:
        return _run(cli=_RESPONSE_QUEUE_CLI, what="response queue")
    except HTTPException as error:
        abort(502, description=error.description)
    except ValueError:
        abort(502, description="response queue output was not JSON")


@concerns_bp.route("/api/response-queue", methods=["GET"])
def response_queue_list():
    return jsonify({"queue": _response_queue()})


@concerns_bp.route("/api/questions", methods=["POST"])
def questions_file():
    data = _body()
    record = _question("file", json.dumps({
        "fromRole": data.get("fromRole"),
        "chatId": data.get("chatId"),
        "title": data.get("title"),
        "body": data.get("body"),
    }))
    return jsonify({"id": record["id"], "holder": record["question"]["holder"]}), 201


def _change(command, question_id, fields, pipeline_dir=None):
    """One owner action. 'by' is set here and never read from the request."""
    record = _question(command, json.dumps({**fields, "id": question_id, "by": _OWNER}), pipeline_dir=pipeline_dir)
    return jsonify({"id": record["id"], "state": record["question"]["state"], "holder": record["question"]["holder"]})


@concerns_bp.route("/api/questions/<question_id>/answer", methods=["POST"])
def questions_answer(question_id):
    _require_dashboard_page()
    return _change("answer", question_id, {"answer": _body().get("answer")})


@concerns_bp.route("/api/questions/<question_id>/up", methods=["POST"])
def questions_up(question_id):
    _require_dashboard_page()
    data = _body()
    return _change("up", question_id, {"reason": data.get("reason"), "recommendation": data.get("recommendation")})


def role_holder_from_body(profession, item_slug):
    """The holder a chat's Developer answers as: (holder, None), or (None, (status, message)) when the body is refused.
    Only profession 'developer' passes; an empty itemSlug is the general developer, a slug is developer:<slug>."""
    if profession != "developer":
        return None, (403, "only a developer may answer or pass up here")
    if item_slug is None or item_slug == "":
        return "developer", None
    if not isinstance(item_slug, str) or not _ROLE_SLUG.match(item_slug):
        return None, (400, "itemSlug is not a valid slug")
    return f"developer:{item_slug}", None


def _role_request(command, question_id, fields_from):
    """A chat's Developer acts on a question it holds. Token first, then the body; 'by', 'role' and 'holder' from the body are never read."""
    from routes.internal_chat import _require_internal_token
    _require_internal_token()
    data = _body()
    holder, refusal = role_holder_from_body(data.get("profession"), data.get("itemSlug"))
    if refusal:
        abort(refusal[0], description=refusal[1])
    chat_id = data.get("chatId")
    if not isinstance(chat_id, str) or not chat_id.strip():
        abort(400, description="chatId is required")
    record = _question(command, json.dumps({**fields_from(data), "id": question_id, "holder": holder, "chatId": chat_id}))
    return jsonify({"id": record["id"], "state": record["question"]["state"], "holder": record["question"]["holder"]})


@concerns_bp.route("/api/questions/<question_id>/role-answer", methods=["POST"])
def role_answer(question_id):
    return _role_request("answer", question_id, lambda data: {"text": data.get("text")})


@concerns_bp.route("/api/questions/<question_id>/role-pass-up", methods=["POST"])
def role_pass_up(question_id):
    return _role_request("up", question_id, lambda data: {})


@concerns_bp.route("/api/questions/<question_id>/close", methods=["POST"])
def questions_close(question_id):
    _require_dashboard_page()
    return _change("close", question_id, {"reason": _body().get("reason")})


def close_held_question(question_id, reason, pipeline_dir):
    """The task archive route on a question in queue/questions/: the same close as the button, with the same page check."""
    try:
        _require_dashboard_page()
        return _change("close", question_id, {"reason": reason}, pipeline_dir)
    except HTTPException as error:
        return _json_error(error)
