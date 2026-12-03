"""Command-line interface for agent-manager dashboard queries.

Why this exists (2026-12-03, HUB1171): the dashboard's rank badge helper
(`python/dashboard/static/js/rank-badge-helper.js`) is pure JS -- it lives in the
client bundle and cannot be invoked from a terminal. The CLI mirrors its logic so
operators can validate the rank-badge contract end-to-end against a running
dashboard without opening a browser. The badge text is the short label shown
next to a task; the rankReason is the longer explanation.

The CLI talks to the dashboard's REST API (default http://localhost:8080, overridable
via --base-url) and prints one line per flag. It makes exactly one HTTP request per
invocation -- no polling, no retry loops. Errors (network failure, non-200, missing
fields) are printed to stderr and exit 1 so scripts can detect failure.
"""
import argparse
import json
import sys
import urllib.request
import urllib.error

DEFAULT_BASE_URL = "http://localhost:8080"


def _fetch_rank(base_url, task_id):
    """(payload, None) for a successful fetch, (None, error_string) on failure.

    payload is the parsed JSON body of the GET /api/feature-rank response. The
    caller is responsible for validating its shape.
    """
    url = base_url.rstrip("/") + "/api/feature-rank"
    req = urllib.request.Request(url, method="GET")
    req.add_header("Accept", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            if resp.status != 200:
                return None, "feature-rank: HTTP %d" % resp.status
            return json.loads(resp.read().decode("utf-8")), None
    except urllib.error.HTTPError as exc:
        return None, "feature-rank: HTTP %d" % exc.code
    except urllib.error.URLError as exc:
        return None, "feature-rank: %s" % exc.reason
    except Exception as exc:  # noqa: BLE001 - network, JSON, or I/O failure
        return None, "feature-rank: %s" % exc


def _badge_text(rank, synced, reason):
    """The short label shown next to a task, mirroring rank-badge-helper.js.

    `rank` may be None (task has no rank), an integer (task has a rank), or any
    truthy non-integer value (treated as "rank set"). `synced` is a boolean: True
    means the rank map is usable, False means it is not. `reason` is the
    dashboard-provided explanation (may be None, a string, or missing).
    """
    if rank is None:
        return "unranked"
    if synced is True:
        return "rank %s" % rank
    return "rank not synced (%s)" % (reason or "unknown")


def _format_rank_tooltip(rank, synced, reason, feature_slug=None, feature_rank=None, rank_reason=None):
    """The longer tooltip string, mirroring formatRankTooltip in rank-badge-helper.js."""
    parts = ["rank: %s" % (rank if rank is not None else "none")]
    parts.append("synced: %s" % ("yes" if synced is True else "no"))
    if feature_slug is not None:
        parts.append("feature: %s" % feature_slug)
    if feature_rank is not None:
        parts.append("feature rank: %s" % feature_rank)
    if rank_reason is not None:
        parts.append("rank reason: %s" % rank_reason)
    if reason is not None:
        parts.append("sync reason: %s" % reason)
    return "; ".join(parts)


def cmd_rank(args):
    """Handle the --rank flag: fetch the map and print the badge for one task."""
    payload, err = _fetch_rank(args.base_url, args.rank)
    if err:
        print("error: %s" % err, file=sys.stderr)
        return 1
    ranks = payload.get("ranks") if isinstance(payload.get("ranks"), dict) else {}
    task_data = ranks.get(args.rank)
    if not isinstance(task_data, dict):
        print("error: task %s not found in rank map" % args.rank, file=sys.stderr)
        return 1
    rank = task_data.get("rank") if "rank" in task_data else None
    synced = task_data.get("synced") is True
    reason = task_data.get("reason")
    feature_slug = task_data.get("featureSlug")
    feature_rank = task_data.get("featureRank")
    rank_reason = task_data.get("rankReason")
    badge = _badge_text(rank, synced, reason)
    print("badge: %s" % badge)
    print("rankReason: %s" % (rank_reason if rank_reason is not None else "none"))
    if args.tooltip:
        print("tooltip: %s" % _format_rank_tooltip(rank, synced, reason, feature_slug, feature_rank, rank_reason))
    return 0


def build_parser():
    """Construct the argparse parser. Exported for tests to override."""
    parser = argparse.ArgumentParser(
        prog="agent-manager-cli",
        description="agent-manager dashboard CLI (rank, etc.)",
    )
    parser.add_argument("--base-url", default=DEFAULT_BASE_URL, help="Dashboard base URL (default: %(default)s)")
    parser.add_argument("--rank", help="Task ID to look up and print rank badge for")
    parser.add_argument("--tooltip", action="store_true", help="Also print the tooltip string (only with --rank)")
    return parser


def main(argv=None):
    """Entry point: parse args and dispatch. Returns an exit code."""
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.rank:
        return cmd_rank(args)
    parser.print_help()
    return 0


if __name__ == "__main__":
    sys.exit(main())
