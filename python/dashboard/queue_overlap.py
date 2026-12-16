"""Pure matcher for overlapping task pairs and open hub pieces.

This module provides a single pure function ``find_overlaps`` that identifies
which open hub pieces match a set of (file, route) task pairs. The function
performs no I/O, uses no timers, sleeps, or model calls, and produces no
side effects. It is safe to call from any context.

A "match" requires both ``file`` and ``route`` to be equal after normalization
(strip whitespace, backslash to forward slash). A file-only match (same file,
different route) produces no warning and is not considered an overlap.
"""


def find_overlaps(task_pairs, open_pieces):
    """Find open hub pieces that match any (file, route) in task_pairs.

    Args:
        task_pairs: Iterable of (file, route) string tuples to match against.
        open_pieces: Iterable of hub piece dicts with keys:
            - hub_id (str): The hub identifier
            - file (str): The file path
            - route (str): The route path
            - status (str): The piece status

    Returns:
        list of (hub_id, piece) tuples in input order with no duplicates.
        Pieces with status "done" or "retired" are excluded.
    """
    # Normalize all task pairs into a set for O(1) lookup
    normalized_pairs = set()
    for file_path, route in task_pairs:
        # Normalize: strip whitespace, backslash to forward slash
        norm_file = file_path.strip().replace("\\", "/")
        norm_route = route.strip().replace("\\", "/")
        normalized_pairs.add((norm_file, norm_route))

    # Iterate open_pieces in input order, exclude done/retired, deduplicate
    result = []
    seen_hub_ids = set()

    for piece in open_pieces:
        # Skip closed pieces
        status = piece.get("status", "")
        if status in ("done", "retired"):
            continue

        # Normalize piece file and route
        piece_file = piece.get("file", "").strip().replace("\\", "/")
        piece_route = piece.get("route", "").strip().replace("\\", "/")

        # Check if this piece matches any task pair
        if (piece_file, piece_route) in normalized_pairs:
            hub_id = piece.get("hub_id", "")
            # Deduplicate by hub_id
            if hub_id not in seen_hub_ids:
                seen_hub_ids.add(hub_id)
                result.append((hub_id, piece))

    return result
