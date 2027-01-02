from flask import Blueprint, abort, jsonify, request

import os
import re
import json
import subprocess

# The app.py helpers these views call (CLAUDE_EFFORT_CHOICES, CLAUDE_MODEL_CHOICES, ENV_FILE_PATH, PACKAGE_ROOT, _pipeline_running, _restart_pipeline, claude_defaults, is_claude_token_configured, write_dashboard_settings, write_env_value) are
# imported lazily inside each view: app.py imports THIS module to register the
# blueprint, so a top-level `from app import ...` is a circular import that only
# fails when app.py is the entrypoint (how the dashboard runs). By the time a view
# runs, app.py is fully initialised and the import is just a dict lookup. (Same
# pattern as routes/concepts.py, routes/second_brain.py, routes/reports.py.)

claude_settings_bp = Blueprint("claude-settings-bp", __name__)

def _newest_weekly_reading():
    """Newest weekly usage reading as {"takenAt": <epoch seconds>}, or None. This repo
    has no weekly usage reading source yet, so this returns None until one exists."""
    return None


def _weekly_usage_line():
    """Age of the newest weekly usage reading, computed at request time (no timer, no
    cache), or 'no current reading' when none exists."""
    import time
    reading = _newest_weekly_reading()
    if reading is None:
        return "no current reading"
    age_min = max(0, int((time.time() - reading["takenAt"]) // 60))
    return f"weekly usage reading {age_min} min old"


def _weekly_pace_state(messages=None):
    """Saved weekly pace values (read strictly; a missing file means none saved, an
    unreadable or corrupt file is reported as a message rather than a 500), per-field
    messages, and the usage line."""
    from app_settings_helpers import read_dashboard_settings_strict, WEEKLY_PACE_HOURS_KEY, WEEKLY_PACE_PERCENT_KEY
    messages = dict(messages or {})
    try:
        settings = read_dashboard_settings_strict()
    except FileNotFoundError:
        settings = {}
    except (OSError, ValueError):
        settings = {}
        messages.setdefault("file", "dashboard-settings.json could not be read; no saved values shown")
    return {
        "chatRoundsAheadHours": settings.get(WEEKLY_PACE_HOURS_KEY),
        "chatRoundsFreePercent": settings.get(WEEKLY_PACE_PERCENT_KEY),
        "weeklyPaceMessages": messages,
        "weeklyUsageLine": _weekly_usage_line(),
    }


@claude_settings_bp.route("/api/settings/claude", methods=["GET"])
def api_get_claude_settings():
    from app import CLAUDE_EFFORT_CHOICES, CLAUDE_MODEL_CHOICES, claude_defaults, is_claude_token_configured
    return jsonify({
        **claude_defaults(),
        **_weekly_pace_state(),
        "modelChoices": CLAUDE_MODEL_CHOICES,
        "effortChoices": CLAUDE_EFFORT_CHOICES,
        "tokenConfigured": is_claude_token_configured(),
    })


@claude_settings_bp.route("/api/settings/claude-token", methods=["POST"])
def api_set_claude_token():
    """Write-only, deliberately -- CLAUDE_CODE_OAUTH_TOKEN is a real, ~1-year-lived
    credential for the user's own Claude subscription (see claude-client.js's own header
    for the billing-safety reasoning it exists for). This endpoint accepts it and never
    echoes it back in any response; api_get_claude_settings above reports only whether
    one is configured, never its value. Same "loopback-only dashboard, plaintext POST is
    fine" trust boundary as every other write endpoint here (app.run(host="127.0.0.1")).

    Writes to agent-manager.env (same helper /api/pipeline/start already uses for
    AGENT_MANAGER_REPO_ROOT) so it survives every future restart, not just this one --
    then mutates os.environ so THIS dashboard process's own env reflects it immediately
    (same reasoning _start_pipeline's own os.environ mutation comment gives for
    AGENT_MANAGER_REPO_ROOT), and restarts the pipeline if one is currently configured
    so the change takes effect right away instead of silently waiting for some future
    manual restart the user has no reason to think is still needed."""
    from app import ENV_FILE_PATH, _pipeline_running, _restart_pipeline, write_env_value
    body = request.get_json(silent=True) or {}
    raw_token = body.get("token") or ""
    # Only trim leading/trailing whitespace here. Internal whitespace is REJECTED below
    # rather than silently removed: confirmed live 2026-08-16, a token pasted from a
    # terminal that had wrapped it across two lines picked up an extra space at the wrap
    # point. The value looked plausible (right length, right prefix) but failed Claude's
    # own auth check with a 401 "OAuth access token is invalid", and stripping the spaces
    # silently hid the corruption. Corrupted tokens are now rejected at paste time so the
    # user copies the token again as one line.
    token = raw_token.strip()
    if not token:
        abort(400, description="token is required")
    if re.search(r"\s", token):
        abort(400, description="token contains whitespace -- this usually means the paste wrapped across lines; copy the token again as a single line")
    if not token.startswith("sk-ant-oat"):
        abort(400, description="that doesn't look like a Claude Code OAuth token (expected it to start with \"sk-ant-oat\") -- double check what was pasted")
    write_env_value(ENV_FILE_PATH, "CLAUDE_CODE_OAUTH_TOKEN", token)
    os.environ["CLAUDE_CODE_OAUTH_TOKEN"] = token
    restarted = False
    if _pipeline_running():
        _restart_pipeline()
        restarted = True
    return jsonify({"saved": True, "restarted": restarted})


@claude_settings_bp.route("/api/settings/claude-token", methods=["DELETE"])
def api_clear_claude_token():
    """Removes the token from agent-manager.env and this process's own env -- e.g. to
    revoke a compromised token or switch to a different subscription account. Writes
    the empty value to the env file and pops the var from this process's env, then
    restarts the pipeline if one is currently configured so the next launch will see
    the token removed from its inherited environment (same reasoning as
    api_set_claude_token for restarting after an env change)."""
    from app import ENV_FILE_PATH, _pipeline_running, _restart_pipeline, write_env_value
    write_env_value(ENV_FILE_PATH, "CLAUDE_CODE_OAUTH_TOKEN", "")
    os.environ.pop("CLAUDE_CODE_OAUTH_TOKEN", None)
    restarted = False
    if _pipeline_running():
        _restart_pipeline()
        restarted = True
    return jsonify({"cleared": True})


@claude_settings_bp.route("/api/settings/claude", methods=["POST"])
def api_set_claude_settings():
    from app import CLAUDE_EFFORT_CHOICES, CLAUDE_MODEL_CHOICES, claude_defaults, write_dashboard_settings
    body = request.get_json(silent=True) or {}
    patch = {}
    model = (body.get("model") or "").strip()
    effort = (body.get("effort") or "").strip()
    if model:
        if model not in CLAUDE_MODEL_CHOICES:
            abort(400, description=f"model must be one of {CLAUDE_MODEL_CHOICES}")
        patch["claudeDefaultModel"] = model
    if effort:
        if effort not in CLAUDE_EFFORT_CHOICES:
            abort(400, description=f"effort must be one of {CLAUDE_EFFORT_CHOICES}")
        patch["claudeDefaultEffort"] = effort
    if patch:
        write_dashboard_settings(patch)
    return jsonify(claude_defaults())


@claude_settings_bp.route("/api/settings/claude-weekly-pace", methods=["POST"])
def api_set_weekly_pace():
    from app_settings_helpers import _pace_field_blank, save_weekly_pace_settings, validate_weekly_pace
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        abort(400, description="body must be a JSON object with chatRoundsAheadHours and chatRoundsFreePercent")
    hours_raw = body.get("chatRoundsAheadHours")
    percent_raw = body.get("chatRoundsFreePercent")
    messages = {}
    hours_reason = validate_weekly_pace(hours_raw, "")
    if hours_reason:
        messages["chatRoundsAheadHours"] = hours_reason
    percent_reason = validate_weekly_pace("", percent_raw)
    if percent_reason:
        messages["chatRoundsFreePercent"] = percent_reason
    if messages:
        return jsonify({"saved": False, **_weekly_pace_state(messages)}), 400
    try:
        save_weekly_pace_settings(hours_raw, percent_raw)
    except OSError as e:
        detail = f"not saved: could not write dashboard-settings.json ({e.strerror or e})"
        messages = {"chatRoundsAheadHours": detail, "chatRoundsFreePercent": detail}
        return jsonify({"saved": False, **_weekly_pace_state(messages)}), 500
    except ValueError as e:
        detail = f"not saved: dashboard-settings.json is corrupt ({e})"
        messages = {"chatRoundsAheadHours": detail, "chatRoundsFreePercent": detail}
        return jsonify({"saved": False, **_weekly_pace_state(messages)}), 500
    messages = {
        "chatRoundsAheadHours": "removed" if _pace_field_blank(hours_raw) else "saved",
        "chatRoundsFreePercent": "removed" if _pace_field_blank(percent_raw) else "saved",
    }
    return jsonify({"saved": True, **_weekly_pace_state(messages)})


@claude_settings_bp.route("/api/claude-usage", methods=["GET"])
def api_claude_usage():
    """Wraps budget-monitor.js's isBudgetHealthy() -- see that module's own header for
    exactly what signal this is (and isn't): Claude Code itself only ever tells you a
    rate limit was hit, reactively, via an error event in its local session transcripts
    -- there's no live "you've used N% of your 5-hour window" API to poll. What this
    surfaces is real: the last actual rate-limit hit and its reset time (if any), token
    and call counts since the current window's real start (`sinceLastLimit` -- anchored to
    the last reset, not a generic trailing lookback) plus a 7d rolling volume trend, and
    (Brain Dump #89, 2026-08-18) an
    `estimate` object with a used/ceiling percentage and a projected time-to-cap -- see
    budget-monitor.js's own estimateBudgetCeiling()/estimateTimeToCap() for how that's
    derived ENTIRELY from real past rate-limit hits, never an invented number; `estimate`
    is null when no real hit has been observed yet in the lookback window. None of this is
    a precise live quota gauge. Scans ~/.claude/projects, so headless calls this pipeline
    makes via claude-client.js show up in the same rolling counts as any interactive
    `claude` session on this machine, since both write to the same transcript directory."""
    from app import PACKAGE_ROOT
    script_path = PACKAGE_ROOT / "budget-monitor.js"
    try:
        result = subprocess.run(["node", str(script_path)], capture_output=True, text=True, timeout=15)
    except subprocess.TimeoutExpired:
        return jsonify({"available": False, "reason": "budget-monitor.js timed out"}), 504
    if result.returncode != 0:
        return jsonify({"available": False, "reason": (result.stderr or "budget-monitor.js exited non-zero").strip()[:500]})
    try:
        data = json.loads(result.stdout)
    except json.JSONDecodeError:
        return jsonify({"available": False, "reason": "budget-monitor.js returned non-JSON output"})
    return jsonify({"available": True, **data})


