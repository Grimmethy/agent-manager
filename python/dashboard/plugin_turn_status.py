"""Turn-status helper for plugins.

plugin_turn_status(entry, timeout=1.0) asks a plugin whether it is in the
middle of a chat turn. It makes one GET request, with no retry and no timer,
and returns a (state, reason) pair:

- ("running", text)  JSON with running == true and a non-empty text reason
- ("idle", None)    JSON with running == false
- ("unknown", reason) anything else, including every failure. The reason is
  never empty. The caller decides what unknown means.

Standard library only.
"""

import http.client
import json
import urllib.error
import urllib.request


def _unknown(reason):
    return ("unknown", reason or "no reason given")


def plugin_turn_status(entry, timeout=1.0):
    path = entry.get("turnStatusPath") if isinstance(entry, dict) else None
    if not isinstance(path, str) or not path.strip():
        return _unknown("no turnStatusPath")

    base = entry.get("url") if isinstance(entry, dict) else None
    if not isinstance(base, str) or not base.strip():
        return _unknown("no url")

    address = base + path
    try:
        req = urllib.request.Request(address, method="GET")
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = resp.status
            if status != 200:
                return _unknown("status %s" % status)
            raw = resp.read()
    except urllib.error.HTTPError as exc:
        return _unknown("status %s" % exc.code)
    except (urllib.error.URLError, OSError, http.client.HTTPException,
            ValueError) as exc:
        return _unknown(str(exc) or type(exc).__name__)

    try:
        body = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return _unknown("not JSON")

    if not isinstance(body, dict):
        return _unknown("JSON is not an object")

    running = body.get("running")
    if type(running) is not bool:
        return _unknown("running is missing or not a boolean")

    if running is False:
        return ("idle", None)

    text = body.get("text")
    if not isinstance(text, str) or not text.strip():
        return _unknown("running without reason")
    return ("running", text.strip())
