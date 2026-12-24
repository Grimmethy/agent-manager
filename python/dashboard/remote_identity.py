"""Git remote URL helpers: normalize_remote makes two spellings of one repo compare equal,
and read_origin_remote returns a repo's raw origin URL.

Standard library only. Importing this module has no side effects and runs no git.
"""
import re
import subprocess
from urllib.parse import urlsplit

# scp-style SSH: [user@]host:path (no scheme, path must not start with //)
_SCP_RE = re.compile(r"^(?:[^@/\s]+@)?([^:/\s]+):(?!//)(.+)$")


def normalize_remote(url: str) -> str:
    """Canonical 'host/owner/repo' for a git remote URL.

    Drops any scheme, user name or token, lowercases host and path, and removes a trailing
    '/' and a trailing '.git'. Empty or whitespace-only input returns ''.
    """
    if not url or not url.strip():
        return ""
    s = url.strip()
    if "://" in s:
        parts = urlsplit(s)
        host = parts.netloc.rpartition("@")[2].lower()
        path = parts.path
    else:
        m = _SCP_RE.match(s)
        if m:
            host, path = m.group(1).lower(), m.group(2)
        else:
            host, path = "", s
    path = path.strip("/").lower()
    if path.endswith(".git"):
        path = path[: -len(".git")].strip("/")
    if not path:
        return host
    return f"{host}/{path}" if host else path


def _default_reader(args, cwd):
    """Run git with the same shape as app._run_git; raise CalledProcessError on non-zero exit."""
    result = subprocess.run(
        ["git", *args], cwd=str(cwd), capture_output=True, text=True, timeout=30,
    )
    if result.returncode != 0:
        raise subprocess.CalledProcessError(
            result.returncode, ["git", *args], result.stdout, result.stderr,
        )
    return result.stdout


def read_origin_remote(repo_root: str, reader=None) -> str | None:
    """The raw origin URL of the repo at repo_root, or None when there is no origin, git fails,
    times out or is not installed. `reader(args, cwd) -> str` may be injected; it may raise on failure.
    The URL is returned unnormalized; callers normalize it.
    """
    run = reader or _default_reader
    try:
        out = run(["remote", "get-url", "origin"], str(repo_root))
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired, OSError):
        return None
    out = (out or "").strip()
    return out or None
