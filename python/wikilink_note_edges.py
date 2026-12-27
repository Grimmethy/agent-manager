"""The note graph's links as the wikilink command reads them (Feature Forge 'WikiLinks callers in agent-manager' FF-1).

`through_wikilink` asks the command (registry-build, then backlinks --all) for the links of the same folder and compares them with
the links build_note_graph.py read itself. Equal: the command's links are used. Different, or the command could not answer: the
old links are kept and the run says why. The old reader is dropped by a later item, after real runs agree. Nothing is written
under the notes folder; the registry goes to a temporary folder.

The command's path is WIKILINK_BIN.
"""

import json
import os
import subprocess
import tempfile
from pathlib import Path


def _answer(args):
    """One run of the command: its JSON object, or a RuntimeError that says why there is none."""
    try:
        done = subprocess.run(args, capture_output=True, text=True, errors="replace")
    except OSError as exc:
        raise RuntimeError("cannot run %s: %s" % (args[0], exc))
    try:
        data = json.loads(done.stdout.strip())
    except ValueError:
        data = None
    if not isinstance(data, dict) or data.get("ok") is not True:
        said = data.get("detail") if isinstance(data, dict) else (done.stderr or done.stdout).strip()[:300]
        raise RuntimeError(said or "the command ended with code %s and said nothing" % done.returncode)
    return data


def command_edges(binary: str, root: Path, notes: set) -> set:
    """The links between `notes` (paths relative to `root`) as the command reads them, each a frozenset of the two paths."""
    roots = ["--root", "doc=%s" % root]
    with tempfile.TemporaryDirectory(prefix="note-graph-") as scratch:
        registry = os.path.join(scratch, "registry.txt")
        _answer([binary, *roots, "--out", registry, "registry-build"])
        pages = {}
        for line in Path(registry).read_text(encoding="utf-8").splitlines():
            fields = line.split("\t")
            if len(fields) == 3 and fields[0] == "S":
                pages[fields[1]] = fields[2].split("/", 1)[1]
        found = _answer([binary, "--registry", registry, *roots, "backlinks", "--all"])
    if found.get("unreadable"):
        raise RuntimeError("it could not read %d folder(s) or file(s), first: %s" % (len(found["unreadable"]), found["unreadable"][0]))
    edges = set()
    for slug, links in found["backlinks"].items():
        target = pages.get(slug)
        for link in links:
            source = link["page"].split("/", 1)[1]
            if target in notes and source in notes and source != target:
                edges.add(frozenset((source, target)))
    return edges


def _named(edges):
    return ", ".join(" - ".join(sorted(e)) for e in sorted(edges, key=sorted)[:3])


def through_wikilink(graph, root: Path, progress=print):
    """`graph` with its links replaced by the command's when the two agree; `graph` as it is otherwise."""
    binary = os.environ.get("WIKILINK_BIN")
    if not binary:
        progress("Links read by the old code: WIKILINK_BIN is not set, so the wikilink command was not asked.")
        return graph
    try:
        new = command_edges(binary, root, set(graph.nodes))
    except (RuntimeError, OSError, KeyError, IndexError, TypeError, AttributeError) as exc:
        progress("Links read by the old code: the wikilink command did not answer (%s)." % exc)
        return graph
    old = {frozenset(e) for e in graph.edges}
    if new != old:
        progress(
            "Links read by the old code: the wikilink command differs (%d only old%s; %d only new%s)."
            % (len(old - new), ": " + _named(old - new) if old - new else "", len(new - old), ": " + _named(new - old) if new - old else "")
        )
        return graph
    progress("Links read by the wikilink command (the same %d as the old code)." % len(new))
    checked = graph.__class__()
    checked.add_edges_from(tuple(e) for e in sorted(new, key=sorted))
    return checked
