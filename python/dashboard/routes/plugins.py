from flask import Blueprint, abort, jsonify, request, send_file

import plugin_process_manager
import os
import urllib.error
import urllib.request
from pathlib import Path
import json
import subprocess
import sys

from git_checkout_ref import _checkout_git_ref
from plugin_turn_status import plugin_turn_status

# The app.py helpers these views call (PLUGINS_MANIFEST_PATH, _installed_plugin_version, _pipeline_running, _plugin_name_from_path, _plugins_install_dir, _read_plugin_catalog, _read_plugins_manifest, _restart_pipeline, _run_plugin_subprocess, _version_tuple, _wait_for_plugin_health, _write_plugins_manifest) are
# imported lazily inside each view: app.py imports THIS module to register the
# blueprint, so a top-level `from app import ...` is a circular import that only
# fails when app.py is the entrypoint (how the dashboard runs). By the time a view
# runs, app.py is fully initialised and the import is just a dict lookup. (Same
# pattern as routes/concepts.py, routes/second_brain.py, routes/reports.py.)

plugins_bp = Blueprint("plugins-bp", __name__)

def _redact_plugin_env(entry):
    """Returns a shallow copy of a manifest entry with process.env values removed.
    Only the sorted variable names survive, as process.envNames, so a dashboard
    response never carries a secret value. The original entry is not mutated."""
    if not isinstance(entry, dict):
        return entry
    out = dict(entry)
    proc = entry.get("process")
    if not isinstance(proc, dict):
        return out
    proc_copy = {k: v for k, v in proc.items() if k != "env"}
    env = proc.get("env")
    proc_copy["envNames"] = sorted(env.keys()) if isinstance(env, dict) else []
    out["process"] = proc_copy
    return out


@plugins_bp.route("/api/plugins")
def api_plugins():
    from app import PLUGINS_MANIFEST_PATH, _manifest_tabs_enabled, _read_plugins_manifest
    manifest = _read_plugins_manifest()
    behind_plugins = []
    pm = plugin_process_manager.PluginProcessManager()
    listening = plugin_process_manager.local_listen_ports()
    for p in manifest:
        # A processName-bearing entry (e.g. the 4 wikiforge-* tabs sharing one real
        # node server.js) needs live status just as much as a slotted one -- process_key()
        # resolves to whichever identity that shared process is actually tracked
        # under, not necessarily this entry's own name (2026-09-28).
        if p.get("slot") or p.get("processName"):
            p["running"] = plugin_process_manager.is_running(plugin_process_manager.process_key(p))
        # 2026-12-08: every entry with a process block can be restarted from the Plugins tab (the restart route stops
        # the process that really serves the port, tracked or not); an entry without one says so instead of a bare 400.
        p["restartable"] = bool(p.get("process"))
        if p["restartable"] and "running" not in p:
            p["running"] = (plugin_process_manager.is_running(plugin_process_manager.process_key(p))
                            or plugin_process_manager._port_from_url(p.get("url") or "") in listening)
        behind_info = pm.behind_checkout(p)
        p["restartNeeded"] = bool(behind_info.get("behind"))
        p["behindBy"] = int(behind_info.get("behindBy") or 0)
        if behind_info.get("behind"):
            behind_plugins.append(p.get("name") or p.get("slot") or str(p))
    return jsonify({
        "plugins": [_redact_plugin_env(p) for p in manifest],
        "manifestPath": str(PLUGINS_MANIFEST_PATH),
        "manifestTabsEnabled": _manifest_tabs_enabled(),
        "behindPlugins": behind_plugins,
    })


@plugins_bp.route("/api/plugins/toggle", methods=["POST"])
def api_plugins_toggle():
    from app import _pipeline_running, _read_plugins_manifest, _restart_pipeline, _write_plugins_manifest
    body = request.get_json(silent=True) or {}
    name = (body.get("name") or "").strip()
    enabled = bool(body.get("enabled"))
    manifest = _read_plugins_manifest()
    match = next((p for p in manifest if p.get("name") == name), None)
    if match is None:
        abort(404, description=f"no plugin named '{name}'")
    match["enabled"] = enabled
    _write_plugins_manifest(manifest)
    restarted = False
    if _pipeline_running():
        _restart_pipeline()
        restarted = True
    return jsonify({"name": name, "enabled": enabled, "restarted": restarted})


@plugins_bp.route("/api/plugins/add", methods=["POST"])
def api_plugins_add():
    from app import _pipeline_running, _plugin_name_from_path, _read_plugins_manifest, _restart_pipeline, _validate_plugin_process, _validate_plugin_tab, _validate_plugin_url, _write_plugins_manifest
    body = request.get_json(silent=True) or {}
    register_path = (body.get("registerPath") or "").strip()
    name = (body.get("name") or "").strip() or _plugin_name_from_path(register_path)
    description = (body.get("description") or "").strip()
    tab = body.get("tab")
    url = body.get("url")
    process = body.get("process")

    if not register_path:
        abort(400, description="registerPath is required")
    p = Path(register_path)
    if not p.is_absolute():
        abort(400, description="registerPath must be an absolute path")
    if not p.is_file() or p.suffix != ".js":
        abort(400, description=f"registerPath must point at an existing .js file (got {register_path})")
    if tab is not None:
        tab_error = _validate_plugin_tab(tab)
        if tab_error:
            abort(400, description=f"tab: {tab_error}")
    if url is not None:
        url_error = _validate_plugin_url(url)
        if url_error:
            abort(400, description=f"url: {url_error}")
    if process is not None:
        process_error = _validate_plugin_process(process)
        if process_error:
            abort(400, description=f"process: {process_error}")

    manifest = _read_plugins_manifest()
    if any(pl.get("name") == name for pl in manifest):
        abort(409, description=f"a plugin named '{name}' is already registered")
    if any(pl.get("registerPath") == register_path for pl in manifest):
        abort(409, description="that registerPath is already registered")

    entry = {"name": name, "registerPath": register_path, "enabled": True, "description": description}
    if tab is not None:
        entry["tab"] = tab
    if url is not None:
        entry["url"] = url
    if process is not None:
        entry["process"] = process
    manifest.append(entry)
    _write_plugins_manifest(manifest)
    restarted = False
    if _pipeline_running():
        _restart_pipeline()
        restarted = True
    return jsonify({"plugin": _redact_plugin_env(entry), "restarted": restarted})


@plugins_bp.route("/api/plugins/install", methods=["POST"])
def api_plugins_install():
    """Installs a free plugin from the catalog: fetches the source (git clone or
    npm install) into the plugins dir, runs npm install inside the plugin dir, and
    registers the resulting register.js in the plugins manifest. Paid catalog entries
    are rejected with 402 before anything is written."""
    from app import _pipeline_running, _plugins_install_dir, _read_plugin_catalog, _read_plugins_manifest, _restart_pipeline, _write_plugins_manifest

    class _InstallError(Exception):
        def __init__(self, message, stderr=None):
            super().__init__(message)
            self.stderr = stderr

    body = request.get_json(silent=True) or {}
    plugin_id = (body.get("id") or "").strip()
    if not plugin_id:
        abort(400, description="id is required")

    doc, err = _read_plugin_catalog()
    if err is not None:
        abort(500, description=err)

    entry = next(
        (e for e in doc.get("plugins", []) if isinstance(e, dict) and e.get("id") == plugin_id),
        None,
    )
    if entry is None:
        abort(404, description=f"catalog entry '{plugin_id}' not found")

    pricing = entry.get("pricing")
    if not isinstance(pricing, dict):
        pricing = {}
    if pricing.get("model", "free") != "free":
        return jsonify({"error": "Paid plugins are not available yet."}), 402

    manifest = _read_plugins_manifest()
    if any(isinstance(p, dict) and p.get("name") == entry["id"] for p in manifest):
        abort(409, description=f"a plugin named '{entry['id']}' is already registered")

    plugin_dir = _plugins_install_dir() / entry["id"]
    plugin_dir.mkdir(parents=True, exist_ok=True)

    def _run(cmd, label, cwd=None):
        try:
            r = subprocess.run(cmd, capture_output=True, text=True, cwd=cwd, timeout=120)
        except (subprocess.TimeoutExpired, OSError) as exc:
            raise _InstallError(f"{label} failed: {exc}", None) from exc
        if r.returncode != 0:
            raise _InstallError(f"{label} failed with exit code {r.returncode}", r.stderr or "")
        return r

    source = entry.get("source")
    if not isinstance(source, dict):
        source = {}
    try:
        if source.get("type") == "git":
            cmd = ["git", "clone"]
            if source.get("ref"):
                cmd += ["--branch", source["ref"]]
            cmd += [source["url"], str(plugin_dir)]
            _run(cmd, "git clone")
        elif source.get("type") == "npm":
            pkg = source.get("url", "")
            version = source.get("ref") or "latest"
            _run(["npm", "install", f"{pkg}@{version}"], "npm install (fetch)", cwd=str(plugin_dir))
        else:
            raise _InstallError(f"unknown source type: {source.get('type')!r}")
        # Creates node_modules symlinks the plugin contract expects.
        _run(["npm", "install"], "npm install", cwd=str(plugin_dir))
    except _InstallError as exc:
        return jsonify({"error": str(exc), "stderr": exc.stderr}), 500

    register_js = plugin_dir / "register.js"
    if not register_js.is_file():
        candidate = plugin_dir / "src" / "register.js"
        if candidate.is_file():
            register_js = candidate
        else:
            return jsonify({"error": "install failed: no register.js found in the plugin directory", "stderr": ""}), 500

    manifest.append({
        "name": entry["id"],
        "registerPath": str(register_js),
        "enabled": True,
        "description": entry.get("description", ""),
        "version": entry["version"],
        "source": entry["source"],
    })
    _write_plugins_manifest(manifest)
    restarted = False
    if _pipeline_running():
        _restart_pipeline()
        restarted = True
    return jsonify({"installed": True, "name": entry["id"], "version": entry["version"], "restarted": restarted})


@plugins_bp.route("/api/plugins/marketplace")
def api_plugins_marketplace():
    """Marketplace listing: the validated catalog entries annotated with whether each
    plugin is installed and whether a newer version than the installed one is
    available. Always 200 -- an unreadable/invalid catalog means entries [] with
    catalogError set."""
    from app import _installed_plugin_version, _plugins_install_dir, _read_plugin_catalog, _read_plugins_manifest, _version_tuple
    doc, err = _read_plugin_catalog()
    manifest = _read_plugins_manifest()
    entries = []
    for raw in doc.get("plugins", []):
        if not isinstance(raw, dict):
            continue
        entry = dict(raw)
        # Match on the catalog entry's 'id' (the repo slug), which is what the installed-
        # plugins manifest stores as its 'name' -- NOT the catalog's human-readable 'name'.
        plugin_id = raw.get("id")
        installed = any(isinstance(p, dict) and p.get("name") == plugin_id for p in manifest)
        installed_version = _installed_plugin_version(manifest, plugin_id)
        update_available = bool(
            installed
            and installed_version
            and _version_tuple(raw.get("version")) > _version_tuple(installed_version)
        )
        entry["installed"] = installed
        entry["installedVersion"] = installed_version
        entry["updateAvailable"] = update_available
        entries.append(entry)
    return jsonify({
        "catalogError": err,
        "pluginsDir": str(_plugins_install_dir()),
        "entries": entries,
    })


@plugins_bp.route("/api/plugins/update", methods=["POST"])
def api_plugins_update():
    """Updates one installed plugin to the catalog's latest version: fetch/checkout the
    new source revision (or npm update), re-run npm install, record the new version +
    source in plugins.json, and restart the pipeline if it's running."""
    from app import _pipeline_running, _plugins_install_dir, _read_plugin_catalog, _read_plugins_manifest, _restart_pipeline, _run_plugin_subprocess, _version_tuple, _write_plugins_manifest
    body = request.get_json(silent=True) or {}
    plugin_id = (body.get("id") or "").strip()
    if not plugin_id:
        abort(400, description="id is required")

    doc, _err = _read_plugin_catalog()
    catalog_entry = next(
        (e for e in doc.get("plugins", []) if isinstance(e, dict) and e.get("id") == plugin_id),
        None,
    )
    if catalog_entry is None:
        abort(404, description=f"plugin '{plugin_id}' not in catalog")

    manifest = _read_plugins_manifest()
    entry = next(
        (p for p in manifest if isinstance(p, dict) and p.get("name") == plugin_id),
        None,
    )
    if entry is None:
        abort(404, description=f"plugin '{plugin_id}' not installed")

    installed_version = entry.get("version")
    new_version = catalog_entry.get("version")
    if not (new_version and _version_tuple(new_version) > _version_tuple(installed_version or "")):
        return jsonify({
            "id": plugin_id,
            "updated": False,
            "reason": "no update available",
            "installedVersion": installed_version,
            "latestVersion": new_version,
        })

    plugin_dir = _plugins_install_dir() / plugin_id
    if not plugin_dir.is_dir():
        return jsonify({
            "id": plugin_id,
            "updated": False,
            "error": f"plugin checkout not found at {plugin_dir}",
        }), 404

    source = catalog_entry.get("source") or {}
    if source.get("type") not in ("git", "npm"):
        return jsonify({
            "id": plugin_id,
            "updated": False,
            "error": f"unsupported source.type: {source.get('type')!r}",
        }), 400

    try:
        if source["type"] == "git":
            _checkout_git_ref(plugin_dir, [c for c in (source.get('ref'), new_version) if c])
        else:  # npm
            pkg = (source.get("url") or "").strip() or plugin_id
            _run_plugin_subprocess(["npm", "update", pkg], plugin_dir)
        _run_plugin_subprocess(["npm", "install"], plugin_dir)
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired, OSError, RuntimeError) as e:
        detail = (getattr(e, "stderr", None) or getattr(e, "stdout", None) or str(e)).strip()
        return jsonify({
            "id": plugin_id,
            "updated": False,
            "error": "plugin update failed",
            "detail": detail,
        }), 500

    entry["version"] = new_version
    entry["source"] = source
    _write_plugins_manifest(manifest)
    restarted = False
    if _pipeline_running():
        _restart_pipeline()
        restarted = True
    return jsonify({
        "id": plugin_id,
        "updated": True,
        "installedVersion": installed_version,
        "latestVersion": new_version,
        "restarted": restarted,
    })


@plugins_bp.route("/api/plugins/<name>/ui/<path:filename>")
def api_plugin_ui_asset(name, filename):
    """Serves a .js/.css asset out of a plugin's own ui/ directory (piece 2 of the
    manifest-driven dashboard tab; docs/design-notes/hub-tasks-extraction-plan.md section 5). This is
    how a plugin's tab content reaches the browser without an iframe: the tab-bar merge
    (a later piece) points the dashboard at this route for `tab.script`, and a plugin may
    load further same-origin assets (additional scripts, a stylesheet) from here too.
    Containment and file-type checks live in `_resolve_plugin_ui_asset`."""
    from app import _resolve_plugin_ui_asset
    path, error, status = _resolve_plugin_ui_asset(name, filename)
    if error:
        abort(status, description=error)
    mimetype = "text/css" if path.suffix == ".css" else "application/javascript"
    return send_file(path, mimetype=mimetype, max_age=0)


@plugins_bp.route("/api/plugins/<name>/ensure-started", methods=["POST"])
def api_plugin_ensure_started(name):
    """Starts a plugin's own companion process if it isn't already running -- the real
    lazy-start a script-kind dashboard tab (PromptForge/AdForge/ScriptForge) calls right
    before pointing its iframe at the plugin's url, instead of silently embedding an
    iframe pointed at a port nothing is listening on. Slotted plugins (hardware/chat) have
    their own explicit start path (api_plugins_select_slot) and don't need this route, but
    nothing stops them from using it too -- the entry just needs a `process` block.

    Reports `alreadyRunning` (computed BEFORE calling start(), since start() itself is
    silently idempotent and doesn't say which case happened) separately from `started`,
    so a caller can tell "was already up" from "we just launched it" -- and only pays the
    up-to-5s health poll in the second case."""
    from app import _read_plugins_manifest, _wait_for_plugin_health
    manifest = _read_plugins_manifest()
    entry = next((p for p in manifest if p.get("name") == name), None)
    if entry is None:
        abort(404, description=f"no plugin named '{name}'")
    if not entry.get("process"):
        abort(400, description=f"plugin '{name}' has no process block -- nothing to start")

    key = plugin_process_manager.process_key(entry)
    already_running = plugin_process_manager.is_running(key)
    started = plugin_process_manager.start(entry)
    healthy = already_running or (started and _wait_for_plugin_health(entry))
    return jsonify({
        "name": name,
        "url": entry.get("url"),
        "alreadyRunning": already_running,
        "started": started,
        "healthy": healthy,
    })


_QUIET_ASK_TIMEOUT_SECONDS = 20


def _post_plugin(entry, path, body):
    url = str(entry["url"]).rstrip("/") + path
    return urllib.request.urlopen(urllib.request.Request(url, data=json.dumps(body).encode("utf-8"), method="POST",
                                                         headers={"Content-Type": "application/json"}), timeout=_QUIET_ASK_TIMEOUT_SECONDS)


def _ask_plugin_to_wait(entry):
    """Asks the plugin to restart at a quiet moment. ("waiting", its answer); ("cannot", None) when nothing listens there or the
    plugin does not know the route; ("no-answer", None) for anything else, a slow answer included: then nothing is restarted."""
    try:
        with _post_plugin(entry, "/api/chat/restart-when-quiet", {}) as r:
            return ("waiting", json.loads(r.read().decode("utf-8"))) if r.status == 202 else ("no-answer", None)
    except urllib.error.HTTPError as exc:
        return ("cannot" if exc.code in (404, 405) else "no-answer"), None
    except urllib.error.URLError as exc:
        return ("cannot" if isinstance(exc.reason, ConnectionRefusedError) else "no-answer"), None
    except Exception:
        return "no-answer", None


def _confirm_quiet(entry, token):
    """The last look before the stop: None when the plugin says go, else the body of the refusal. No answer is a refusal."""
    try:
        with _post_plugin(entry, "/api/chat/restart-when-quiet/confirm", {"token": token}) as r:
            if r.status == 200 and json.loads(r.read().decode("utf-8")).get("go") is True:
                return None
    except urllib.error.HTTPError as exc:
        try:
            return {"busy": json.loads(exc.read().decode("utf-8")).get("busy") is True}
        except Exception:
            return {"busy": False}
    except Exception:
        pass
    return {"busy": False}


@plugins_bp.route("/api/plugins/<name>/restart", methods=["POST"])
def api_plugin_restart(name):
    """Restart a plugin's companion process: stop the process that serves it (the pid in our pidfile, and the entry's
    own process on its port when it was started outside this dashboard), start it again through the ensure-started
    path, wait for health, and report the new pid and the post-restart behind-checkout status. 404 for unknown plugin
    names, 400 when the entry has no process block (nothing this dashboard knows how to start).

    2026-12-08: this used to refuse every entry without a slot or processName (featureforge, grillbot, books and 30
    more), so a merged plugin change could only go live by someone running `kill <pid>` in a shell.

    Optional manifest key `turnStatusPath` (GET target at url + turnStatusPath): when present, the route asks the plugin
    whether a chat turn is running. A running turn returns 409 {"error": "turn-running", "turnRunning": true, "reason"}
    and an unknown status returns 409 {"error": "turn-status-unknown", "turnRunning": null, "reason"}; neither stops the
    process. Query string `?force=true` overrides both, and the success body then carries "forced": true."""
    from app import _read_plugins_manifest, _wait_for_plugin_health
    manifest = _read_plugins_manifest()
    entry = next((p for p in manifest if p.get("name") == name), None)
    if entry is None:
        abort(404, description=f"no plugin named '{name}'")
    if not entry.get("process"):
        abort(400, description=f"plugin '{name}' has no process block -- the dashboard cannot start it, so it cannot restart it")

    # Turn guard: a plugin that declares turnStatusPath may be in the middle of a chat turn; refuse the restart unless
    # the caller passes ?force=true (query string only). Plugins without turnStatusPath skip the probe entirely.
    forced = request.args.get("force") == "true"
    overridden = False
    if entry.get("turnStatusPath"):
        state, reason = plugin_turn_status(entry)
        if state == "running" and not forced:
            return jsonify({"error": "turn-running", "turnRunning": True, "reason": reason}), 409
        if state == "unknown" and not forced:
            return jsonify({"error": "turn-status-unknown", "turnRunning": None, "reason": reason}), 409
        overridden = forced and state in ("running", "unknown")

    # The chat plugin restarts at a quiet moment: it holds what would start by itself, waits for what runs, then calls this route with
    # ?quiet_token=. ?force=true is a person's restart at once; it cuts running replies.
    quiet_token = request.args.get("quiet_token")
    if entry.get("slot") == "chat-sidebar" and not forced:
        if quiet_token:
            refusal = _confirm_quiet(entry, quiet_token)
            if refusal is not None:
                return jsonify({"name": name, "restarted": False, "error": "quiet-refused", "busy": refusal["busy"]}), 409
        else:
            state, answer = _ask_plugin_to_wait(entry)
            if state == "waiting":
                return jsonify({"name": name, "restarted": False, "waiting": True, "working": answer.get("working") or []}), 202
            if state == "no-answer":
                return jsonify({"name": name, "restarted": False, "error": "not-asked", "description": (
                    "The chat plugin did not answer, so nothing was restarted. If it did get the request it restarts by itself "
                    "when quiet. Try again, or restart now, which cuts running replies.")}), 503

    stopped = plugin_process_manager.stop_entry(entry)
    if not stopped.get("stopped"):
        return jsonify({"name": name, "restarted": False, "health": False, "previousPids": stopped.get("pids") or [],
                        "error": "the old process did not exit"}), 500
    started = plugin_process_manager.start(entry)
    healthy = started and _wait_for_plugin_health(entry)
    retried = not healthy
    if retried:  # it did not come up: once more (start() does nothing while the first process still lives)
        started = plugin_process_manager.start(entry)
        healthy = started and _wait_for_plugin_health(entry)
        print(f"[plugin-restart] {name} did not come up, started once more: healthy={bool(healthy)}", file=sys.stderr, flush=True)

    pm = plugin_process_manager.PluginProcessManager()
    behind_info = pm.behind_checkout(entry)
    restart_needed = bool(behind_info.get("behind"))

    response = {
        "name": name,
        "restarted": bool(started),
        "health": healthy,
        "pid": plugin_process_manager.current_pid(entry),
        "previousPids": stopped.get("pids") or [],
        "restartNeeded": restart_needed,
    }
    if retried:
        response["startRetried"] = True
    if overridden:
        response["forced"] = True
    return jsonify(response), (200 if started else 500)


_PLUGIN_PROBE_TIMEOUT_SECONDS = 1.0


def _probe_plugin_once(entry):
    """One health request to the plugin's url + healthPath (top level or process.healthPath, default /healthz). True only
    for a 2xx response, False on any exception. Single shot: no loop, no sleep."""
    try:
        # The manifest keeps healthPath inside the process block (app_source_plugin_helpers validates it there);
        # reading only a top-level key made every plugin whose health route is not /healthz report "not running".
        health_path = entry.get("healthPath") or (entry.get("process") or {}).get("healthPath") or "/healthz"
        url = str(entry["url"]).rstrip("/") + health_path
        with urllib.request.urlopen(url, timeout=_PLUGIN_PROBE_TIMEOUT_SECONDS) as r:
            return 200 <= r.status < 300
    except Exception:
        return False


@plugins_bp.route("/api/plugins/<name>/status", methods=["GET"])
def api_plugin_status(name):
    """Read-only status for a plugin tab: is it answering, its url, and whether tabs
    should autostart it (AGENT_MANAGER_PLUGIN_TAB_AUTOSTART, default true). Never starts
    anything."""
    from app import ENV_FILE_PATH, _read_plugins_manifest, read_env_file
    manifest = _read_plugins_manifest()
    entry = next((p for p in manifest if p.get("name") == name), None)
    if entry is None:
        abort(404, description=f"no plugin named '{name}'")
    env = {**os.environ, **read_env_file(ENV_FILE_PATH)}
    raw = (env.get("AGENT_MANAGER_PLUGIN_TAB_AUTOSTART") or "").strip().lower()
    autostart = raw not in ("0", "false", "no", "off")
    return jsonify({
        "running": _probe_plugin_once(entry),
        "url": entry.get("url"),
        "autostart": autostart,
    })


@plugins_bp.route("/api/plugins/select-slot", methods=["POST"])
def api_plugins_select_slot():
    from app import _read_plugins_manifest, _wait_for_plugin_health, _write_plugins_manifest
    # One-click switch for a slotted plugin (e.g. "hardware-tab"): stops whichever
    # same-slot entry is currently active (if different), starts the newly selected
    # one, and persists exactly one active:true per slot -- name omitted/None is the
    # explicit "None (stop monitoring)" state, leaving the slot with nothing active.
    body = request.get_json(silent=True) or {}
    slot = (body.get("slot") or "").strip()
    name = body.get("name") or None
    manifest = _read_plugins_manifest()
    for p in manifest:
        if p.get("slot") == slot and p.get("active") and p.get("name") != name:
            plugin_process_manager.stop(plugin_process_manager.process_key(p))
            p["active"] = False
    started = healthy = False
    if name:
        target = next((p for p in manifest if p.get("name") == name and p.get("slot") == slot), None)
        if target is None:
            abort(404, description=f"no plugin named '{name}' in slot '{slot}'")
        started = plugin_process_manager.start(target)
        target["active"] = started
        if started:
            healthy = _wait_for_plugin_health(target)
    _write_plugins_manifest(manifest)
    return jsonify({"slot": slot, "name": name, "started": started, "healthy": healthy})
