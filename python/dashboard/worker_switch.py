"""Operator on/off switch for worker lanes, as seen by the dashboard. A thin wrapper over src/worker-switch.js (the marker-file rule lives there, once:
the bash worker and this module both shell out to it). See docs/agents/lanes.md "Switching a worker off"."""
import json
import os
import re
import subprocess
from datetime import datetime, timedelta, timezone
from pathlib import Path

SWITCH_JS = Path(__file__).resolve().parent.parent.parent / "src" / "worker-switch.js"
TIMEOUT_S = 10
WORKER_ID_RE = re.compile(r"^worker-[a-z0-9]+$")
PAUSE_SCOPES = ("node", "global")        # the machine pauses of src/worker-switch.js: markers `_pause-node` and `_pause-global` in the same directory
WRITE_PAUSE_SCOPES = PAUSE_SCOPES + ("sweeps",)   # the writers also take the background sweeps' marker `_pause-sweeps` (set by the node pause and by Forge mode); the routes do not expose it


def is_switchable(instance_id) -> bool:
    """Only worker lanes (worker-<letters or digits>) have a switch; reviewers and the watchdog do not. fullmatch: the same rule as the node check (no trailing newline slips through)."""
    return isinstance(instance_id, str) and bool(WORKER_ID_RE.fullmatch(instance_id))


def switch_dir() -> str:
    """The marker directory, by the same rule as src/worker-switch.js switchDir(): AGENT_MANAGER_DISABLED_WORKERS_DIR, else $HOME/.local/state/agent-manager/disabled-workers."""
    override = str(os.environ.get("AGENT_MANAGER_DISABLED_WORKERS_DIR") or "").strip()
    if override:
        return override
    home = os.path.expanduser("~")          # $HOME first, then the password database: the same order node's env.HOME || os.homedir() uses
    return os.path.join(home, ".local", "state", "agent-manager", "disabled-workers")


def _run(*args):
    return subprocess.run(["node", str(SWITCH_JS), *args], capture_output=True, text=True, timeout=TIMEOUT_S, env=os.environ.copy())


def disabled_workers() -> set:
    """The ids currently switched off. READ-ONLY and in-process: one directory listing, no `node` start (the Workers tab asks on every redraw, and a node start took seconds when the
    shared disk was busy: /api/instances measured 9 to 15 s on 2026-11-04). The marker-file RULE still lives once, in src/worker-switch.js (it also decides is-disabled for the bash worker and
    does every WRITE); this is only its `list` command, with a parity test. Fails open (an empty set) when the directory cannot be read: a broken switch must never hide the Workers tab.
    Does not list .until files (those are temporarily enabled, not disabled)."""
    try:
        return {name for name in os.listdir(switch_dir()) if is_switchable(name) and not name.endswith(".until")}
    except OSError:
        return set()


def enabled_until(instance_id: str):
    """The on-until time for a worker lane, or None. READ-ONLY and in-process: reads the <switch_dir>/<id>.until file directly (no node start).
    A missing file, unreadable file, malformed JSON, or an until value that is not a date all return None -- a broken file must never switch a lane off.
    Returns the ISO string from the file (or None)."""
    if not is_switchable(instance_id):
        return None
    try:
        marker = json.loads((Path(switch_dir()) / f"{instance_id}.until").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(marker, dict):
        return None
    until = marker.get("until")
    if until is None:
        return None
    try:
        datetime.fromisoformat(str(until).replace("Z", "+00:00"))
        return until
    except (ValueError, TypeError):
        return None


def until_passed(until_value, now=None) -> bool:
    """True when an on-until value (the string enabled_until() returns) is at or before now. None, an unparsable value, or no value is False: no limit
    is never a passed limit. A naive time (no offset) is read as local time, the same as the node rule's Date.parse. Pure: no I/O."""
    if not until_value:
        return False
    try:
        t = datetime.fromisoformat(str(until_value).replace("Z", "+00:00"))
    except (ValueError, TypeError):
        return False
    if t.tzinfo is None:
        t = t.astimezone()
    return t <= (now or datetime.now(timezone.utc))


def set_worker_enabled(instance_id: str, enabled: bool, hours=None):
    """Switch a worker on (enabled True) or off. When enabled with hours, writes the .until file (now + hours) so the lane switches itself off after that time.
    When enabled without hours, removes any existing .until file (the lane stays on until switched off). When switched off, removes the .until file.
    Returns (ok, error message or '')."""
    if not is_switchable(instance_id):
        return False, f"'{instance_id}' is not a worker lane that can be switched"
    try:
        r = _run("enable" if enabled else "disable", instance_id)
    except (OSError, subprocess.SubprocessError) as exc:
        return False, f"could not run the worker switch: {exc}"
    if r.returncode != 0:
        return False, (r.stderr or "the worker switch failed").strip()[:200]
    # Handle the .until file
    until_path = Path(switch_dir()) / f"{instance_id}.until"
    if enabled and hours is not None:
        # Write the .until file: now + hours
        until_time = datetime.now(timezone.utc).replace(microsecond=0) + timedelta(hours=hours)
        marker = {
            "until": until_time.isoformat().replace("+00:00", "Z"),
            "setAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            "source": "dashboard",
        }
        until_path.parent.mkdir(parents=True, exist_ok=True)
        until_path.write_text(json.dumps(marker), encoding="utf-8")
    else:
        # Remove the .until file (when enabled without hours, or when disabled)
        try:
            until_path.unlink()
        except FileNotFoundError:
            pass
    return True, ""


def read_pause(scope, now=None):
    """The active pause marker for a scope, or None. READ-ONLY and in-process like disabled_workers() (a node start took seconds when the shared disk was busy);
    the RULE lives once, in src/worker-switch.js readPause, and a parity test keeps this in step: no file, an unreadable or malformed file, a marker that is not
    a JSON object, an unknown scope, and an expiresAt that is unparseable or not in the future all mean not paused."""
    if scope not in PAUSE_SCOPES:
        return None
    try:
        marker = json.loads((Path(switch_dir()) / f"_pause-{scope}").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(marker, dict):
        return None
    expires_at = marker.get("expiresAt")
    if expires_at is not None:
        try:
            expires = datetime.fromisoformat(str(expires_at).replace("Z", "+00:00"))
        except ValueError:
            return None
        if expires.tzinfo is None:
            # No offset in the text: JavaScript's Date.parse reads a date-time as local time and a bare date as UTC, so do the same (the node rule is the authority).
            expires = expires.astimezone() if ("T" in str(expires_at) or " " in str(expires_at)) else expires.replace(tzinfo=timezone.utc)
        if expires <= (now or datetime.now(timezone.utc)):
            return None
    return marker


def pause_status(now=None) -> dict:
    """Both machine pauses plus the switched-off workers, the shape of `node src/worker-switch.js pause-status`."""
    return {"node": read_pause("node", now), "global": read_pause("global", now), "workers": sorted(disabled_workers())}


def set_pause(scope, reason=None, ttl_min=None, source="dashboard"):
    """Pause a scope (source `dashboard`, optional reason and expiry in minutes). Returns (ok, error message or '')."""
    if scope not in WRITE_PAUSE_SCOPES:
        return False, f"'{scope}' is not a pause scope"
    args = ["pause", scope, "--source", str(source or "dashboard")]
    if reason:
        args += ["--reason", str(reason)]
    if ttl_min is not None:
        args += ["--ttl-min", str(ttl_min)]
    return _run_write(args)


def clear_pause(scope):
    """Resume a scope. Returns (ok, error message or '')."""
    if scope not in WRITE_PAUSE_SCOPES:
        return False, f"'{scope}' is not a pause scope"
    return _run_write(["resume", scope])


def _run_write(args):
    try:
        r = _run(*args)
    except (OSError, subprocess.SubprocessError) as exc:
        return False, f"could not run the worker switch: {exc}"
    if r.returncode != 0:
        return False, (r.stderr or "the worker switch failed").strip()[:200]
    return True, ""
