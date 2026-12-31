import os
import re
from pathlib import Path

from app_settings_helpers import logger


def _version_tuple(v):
    """Parses 'X.Y.Z(-tail)' into a comparable tuple; returns the (0,) sentinel for
    anything unparseable so mixed values compare safely."""
    if not isinstance(v, str):
        return (0,)
    m = re.match(r"^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.\-]+)?$", v)
    if not m:
        return (0,)
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)))


def _installed_plugin_version(manifest, plugin_id):
    """The 'version' field of the first manifest entry whose 'name' == plugin_id, else
    None. The manifest's 'name' is the plugin repo's directory slug (see
    _plugin_name_from_path) -- the same value a catalog entry carries as 'id', NOT the
    catalog's human-readable 'name'."""
    for entry in manifest:
        if isinstance(entry, dict) and entry.get("name") == plugin_id:
            return entry.get("version")
    return None


def _acquire_gpu_lease() -> None:
    """Stomp (unlink) any ComfyUI GPU lease PromptForge left behind; failures are logged
    at debug level. Called on explicit pipeline start: an explicit start is a
    "GPU work now" signal, so the local-model daemons shouldn't yield their ticks to a
    generation that isn't the priority anymore (see comfyui_lease_held in
    agent-manager-common.sh). scripts/launch.sh does the same on the Linux path; this
    also covers the Windows .ps1 path."""
    _comfy_lease = Path(
        os.environ.get("AGENT_MANAGER_COMFY_LEASE_PATH")
        or (Path(os.environ.get("HOME") or "~").expanduser()
            / ".local/state/agent-manager/comfyui-lease.json")
    )
    try:
        _comfy_lease.unlink(missing_ok=True)
    except OSError as exc:
        logger.debug("ComfyUI lease unlink failed: %s", exc, exc_info=True)


def _is_loopback_host(host: str) -> bool:
    return host in ("127.0.0.1", "localhost", "::1")
