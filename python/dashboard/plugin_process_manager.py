"""Start/stop control surface for a "slotted" dashboard plugin -- one running its own
standalone HTTP server (e.g. agent-manager-hardware-plugin,
agent-manager-hardware-goatmon-plugin), as opposed to the existing task-source
register.js plugins (which have no process of their own to manage) or the
PromptForge/AdForge/ScriptForge companions (started completely independently, never
by this dashboard).

Mirrors scripts/launch.sh's is_running()/start_bg() semantics exactly, using the SAME
~/.local/state/agent-manager/{pids,logs}/ directories launch.sh already writes to, so
existing `ps`/log-tailing habits work unchanged -- just prefixed "plugin-" to avoid
colliding with worker-1.pid/dashboard.pid/etc.

Every function here is fail-open (never raises) -- a plugin process failing to
start/stop must degrade to "didn't start"/"already gone", the same way a missing
nvidia-smi degrades hardware_stats.py's _gpu() to None rather than crashing whatever
called it.
"""
import logging
import os
import signal
import socket
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

log = logging.getLogger(__name__)

_STATE_DIR = Path(os.environ.get("HOME") or "~").expanduser() / ".local" / "state" / "agent-manager"
PID_DIR = _STATE_DIR / "pids"
LOG_DIR = _STATE_DIR / "logs"


def _pidfile(name: str) -> Path:
    return PID_DIR / f"plugin-{name}.pid"


def _logfile(name: str) -> Path:
    return LOG_DIR / f"plugin-{name}.log"


def _read_pid(name: str) -> int | None:
    try:
        return int(_pidfile(name).read_text().strip())
    except (OSError, ValueError):
        return None


def _is_zombie(pid: int) -> bool:
    """True when /proc/<pid>/stat says the process has exited but not been waited on (state Z) or is dead (X).
    Where /proc is unreadable (non-Linux, or the pid vanished) this is False and the caller keeps the signal-0 answer."""
    try:
        raw = Path(f"/proc/{pid}/stat").read_text()
        return raw.rsplit(")", 1)[1].split()[0] in ("Z", "X")
    except (OSError, IndexError):
        return False


def _reap(pid: int) -> None:
    """Collect an exited child of this process so it does not stay a zombie. Never raises: not our child
    (ChildProcessError) or already collected is fine."""
    try:
        os.waitpid(pid, os.WNOHANG)
    except OSError:
        pass


def is_running(name: str) -> bool:
    """Same signal-0 liveness check as launch.sh's is_running() (`kill -0`), except that a zombie counts as NOT running.
    2026-10-24: a plugin that exited was never wait()ed on by the dashboard that spawned it, so it stayed `<defunct>`;
    os.kill(pid, 0) succeeds for a zombie, so ensure-started kept answering alreadyRunning and never relaunched it.
    A zombie child of this process is reaped here."""
    pid = _read_pid(name)
    if pid is None:
        return False
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    if _is_zombie(pid):
        _reap(pid)
        return False
    return True


def _port_from_url(url: str) -> int | None:
    try:
        parsed = urlsplit(url)
        return parsed.port
    except (ValueError, AttributeError):
        return None


def _port_in_use(port: int, host: str = "127.0.0.1", timeout: float = 0.5) -> bool:
    """True if something is already accepting connections on host:port -- regardless
    of whether it's a process this module's own pidfile knows about."""
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def process_key(entry: dict) -> str:
    """The identity a plugin's pidfile/logfile is actually tracked under -- an
    entry's own `processName` when set (several real entries share one underlying
    process this way, e.g. wikiforge-secondbrain/wikiforge-agent-manager/
    wikiforge-wikiforge/wikiforge-propertyforager all declare processName:
    "wikiforge", one real node server.js on one port shared by four dashboard tabs),
    else the entry's own `name`.

    Real live incident (2026-09-28): every caller here used to key pidfile/logfile
    identity by entry["name"] directly, so a SECOND manifest entry sharing the same
    real process as an already-running first one had no way to recognize it --
    is_running() checked a pidfile that never existed for that second entry's own
    name, and start() then hit its own port-guard ("port already answering but our
    own pidfile has no live pid for it") and refused, even though the process it was
    being asked to ensure was already correctly running under a sibling entry's
    pidfile."""
    return entry.get("processName") or entry["name"]


def start(entry: dict) -> bool:
    """Idempotent: already running -> log + return True, matching start_bg()'s
    "already running (pid N) -- skipping" behavior. Returns False (never raises) if
    the process fails to launch at all (bad command, missing cwd, etc.).

    2026-09-15, real incident (confirmed live, twice in one session): is_running()
    only ever checks the PID in OUR OWN pidfile. A plugin process started some other
    way (manually, or by an earlier start() call whose pidfile write raced/drifted)
    keeps serving its configured port with no pidfile entry at all -- is_running()
    then reports False, so a later stop()+start() cycle SIGTERMs nothing (the tracked
    pid is already dead or doesn't exist) and spawns a brand-new child that fails to
    bind the port (already held by the untracked orphan) -- yet
    _wait_for_plugin_health()'s plain GET /healthz still succeeds, because the OLD,
    untracked process answers it. The dashboard then reports the plugin "started" and
    "healthy" while it's silently still serving pre-restart code, with no error
    anywhere. This masked a real code fix from taking effect twice in the same
    session before a human noticed by hand (killed the orphan pid found via `ss
    -ltnp`, removed the stale pidfile, restarted). Fixed here at the one point that
    actually catches it: refuse to spawn a duplicate at all when the configured port
    is already answering and our own pidfile doesn't know why -- a clear, loud
    failure instead of a silent double-bind."""
    name = entry.get("name")
    key = process_key(entry)
    if is_running(key):
        log.info("plugin '%s' already running (shared process key '%s') -- skipping start", name, key)
        return True
    process = entry.get("process") or {}
    command, args = process.get("command"), process.get("args") or []
    cwd = process.get("cwd")
    if not command:
        log.warning("plugin '%s' has no process.command -- cannot start", name)
        return False
    port = _port_from_url(entry.get("url") or "")
    if port is not None and _port_in_use(port):
        log.warning(
            "plugin '%s': refusing to start -- port %s is already answering but our "
            "own pidfile (%s) has no live pid for it. This is an untracked process "
            "(started outside plugin_process_manager, or a prior start() that lost "
            "its pidfile) -- find and stop it by hand (e.g. `ss -ltnp | grep :%s`) "
            "before starting this plugin again, or the new child will silently fail "
            "to bind while the old one keeps answering health checks.",
            name, port, _pidfile(key), port,
        )
        return False
    try:
        PID_DIR.mkdir(parents=True, exist_ok=True)
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        # Strip Werkzeug reloader markers before they leak into the child's env.
        # This dashboard runs under Werkzeug's auto-reloader -- the actual serving
        # process (not its watcher parent) has WERKZEUG_RUN_MAIN=true and
        # WERKZEUG_SERVER_FD=<n> baked into its real environment. subprocess.Popen
        # inherits that by default, and the child plugin's own Werkzeug server then
        # tries to reuse fd <n> as an already-bound socket via socket.fromfd() --
        # meaningless in the new process (Popen's close_fds=True default has already
        # closed it), so this crashed every plugin child with "OSError: [Errno 9] Bad
        # file descriptor" before this fix. Confirmed live 2026-09-05.
        # 2026-09-28, real live bug: this only ever built the child's env from the
        # dashboard's own inherited os.environ -- an entry's own process.env block
        # (e.g. wikiforge-*'s WIKIFORGE_SECOND_BRAIN_ROOT/WIKIFORGE_AM_WIKI_ROOT/...)
        # was read into plugins.json but never actually reached the child process at
        # all. Confirmed live: starting wikiforge this way registered zero spaces
        # (GET /api/spaces came back []) despite a fully correct process.env block.
        # The entry's own vars are merged in LAST so they can override an inherited
        # value of the same name (they're the plugin's explicit config, not a
        # fallback) -- inherited env still flows through for anything the entry
        # doesn't set itself (matching AGENT_MANAGER_CORE_REPO_ROOT's own documented
        # "flows through via env passthrough" assumption for agent-manager-chat-plugin).
        child_env = {k: v for k, v in os.environ.items()
                     if not k.startswith("WERKZEUG_")}
        child_env.update({k: str(v) for k, v in (process.get("env") or {}).items()})
        with open(_logfile(key), "ab") as logfile:
            proc = subprocess.Popen(
                [command, *args],
                cwd=cwd,
                env=child_env,
                stdout=logfile,
                stderr=subprocess.STDOUT,
                start_new_session=True,  # detach, same intent as launch.sh's `nohup ... &`
            )
        _pidfile(key).write_text(str(proc.pid))
        log.info("started plugin '%s' (pid %s, shared process key '%s'), logging to %s", name, proc.pid, key, _logfile(key))
        return True
    except Exception:
        log.exception("failed to start plugin '%s'", name)
        return False


def stop(name: str, wait_s: float = 3.0) -> bool:
    """SIGTERM, poll for exit up to wait_s, SIGKILL if still alive. Returns True once
    the process is confirmed gone (or was never running); never raises."""
    pid = _read_pid(name)
    if pid is None:
        return True
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        pass  # already gone
    deadline = time.time() + wait_s
    while time.time() < deadline:
        if not is_running(name):
            break
        time.sleep(0.1)
    if is_running(name):
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
    try:
        _pidfile(name).unlink(missing_ok=True)
    except OSError:
        pass
    return not is_running(name)


class PluginProcessManager:
    """Manager for plugin process lifecycle operations, including behind-checkout detection."""

    def behind_checkout(self, entry: dict) -> dict:
        """Check if a plugin process is running from a stale checkout (behind HEAD).

        Returns a dict with:
            - behind (bool): True if the process started before the current HEAD commit
            - behindBy (int): Number of commits made since the process started (0 if not behind)
            - startedAt (str): ISO timestamp when the process started
            - headCommittedAt (str): ISO timestamp of the HEAD commit
            - files (list): Up to 10 changed files since the process started (empty if unavailable)

        Never raises. Falls back to safe defaults when git info or pidfile is unavailable.
        """
        key = process_key(entry)
        pid = _read_pid(key)

        if pid is None or not is_running(key):
            return {
                "behind": False,
                "behindBy": 0,
                "startedAt": None,
                "headCommittedAt": None,
                "files": [],
            }

        # Read start time from pidfile modification time
        pidfile_path = _pidfile(key)
        try:
            start_mtime = pidfile_path.stat().st_mtime
            started_at = datetime.fromtimestamp(start_mtime, tz=timezone.utc).isoformat()
        except (OSError, AttributeError):
            return {
                "behind": False,
                "behindBy": 0,
                "startedAt": None,
                "headCommittedAt": None,
                "files": [],
            }

        git_cwd = entry.get("cwd") or (entry.get("process") or {}).get("cwd") or os.getcwd()

        # Get HEAD commit time from git
        try:
            result = subprocess.run(
                ["git", "log", "-1", "--format=%ct"],
                cwd=git_cwd,
                capture_output=True,
                text=True,
                timeout=5,
            )
            if result.returncode == 0:
                head_timestamp = int(result.stdout.strip())
                head_committed_at = datetime.fromtimestamp(head_timestamp, tz=timezone.utc).isoformat()
                behind = start_mtime < head_timestamp
                behind_by = 0
                if behind:
                    try:
                        count_result = subprocess.run(
                            ["git", "rev-list", "--count", f"@{started_at}..HEAD"],
                            cwd=git_cwd,
                            capture_output=True,
                            text=True,
                            timeout=5,
                        )
                        if count_result.returncode == 0:
                            behind_by = int(count_result.stdout.strip())
                    except (subprocess.TimeoutExpired, OSError, ValueError):
                        behind_by = 0
            else:
                return {
                    "behind": False,
                    "behindBy": 0,
                    "startedAt": started_at,
                    "headCommittedAt": None,
                    "files": [],
                }
        except (subprocess.TimeoutExpired, OSError, ValueError):
            return {
                "behind": False,
                "behindBy": 0,
                "startedAt": started_at,
                "headCommittedAt": None,
                "files": [],
            }

        # Get changed files since start
        try:
            result = subprocess.run(
                ["git", "diff", "--name-only", f"@{started_at}"],
                cwd=git_cwd,
                capture_output=True,
                text=True,
                timeout=5,
            )
            if result.returncode == 0:
                files = [f for f in result.stdout.strip().split("\n") if f][:10]
            else:
                files = []
        except (subprocess.TimeoutExpired, OSError):
            files = []

        return {
            "behind": behind,
            "behindBy": behind_by,
            "startedAt": started_at,
            "headCommittedAt": head_committed_at,
            "files": files,
        }
