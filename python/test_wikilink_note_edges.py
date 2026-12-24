#!/usr/bin/env python3
"""Tests for wikilink_note_edges.py: the note graph asks the wikilink command and keeps the old links when they differ."""

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import build_note_graph  # noqa: E402

FAKE = """#!{python}
import json, sys
args = sys.argv[1:]
answers = json.loads(open({answers!r}).read())
if args[-1] == "registry-build":
    open(args[args.index("--out") + 1], "w").write(answers["registry"])
    print(json.dumps(answers.get("built", {{"ok": True}})))
else:
    print(answers["backlinks"] if isinstance(answers["backlinks"], str) else json.dumps(answers["backlinks"]))
"""

REGISTRY = "S\tdoc/a\tdoc/A.md\nS\tdoc/sub/b\tdoc/sub/B.md\nS\tdoc/c\tdoc/C.md\nA\tdoc/a\tdoc/c\n"


class Through(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.notes = self.tmp / "notes"
        (self.notes / "sub").mkdir(parents=True)
        (self.notes / "A.md").write_text("[[B]] [[A]] [[nothing]]")
        (self.notes / "sub" / "B.md").write_text("back to [[a]]")
        (self.notes / "C.md").write_text("alone")
        self.said = []

    def _run(self, **answers):
        path = self.tmp / "answers.json"
        path.write_text(json.dumps({"registry": REGISTRY, **answers}))
        binary = self.tmp / "wikilink"
        binary.write_text(FAKE.format(python=sys.executable, answers=str(path)))
        binary.chmod(0o755)
        with mock.patch.dict(os.environ, {"WIKILINK_BIN": str(binary)}):
            return build_note_graph.build_note_graph_data(self.notes, progress=self.said.append)

    def _links(self, result):
        return sorted(sorted((l["source"], l["target"])) for l in result["graph"]["links"])

    def _backlinks(self, **pages):
        return {"ok": True, "backlinks": {"doc/" + k.replace("_", "/"): [{"page": "doc/" + p} for p in v] for k, v in pages.items()}, "unreadable": []}

    def test_the_same_links_are_taken_from_the_command(self):
        got = self._run(backlinks=self._backlinks(a=["sub/B.md", "A.md", "gone.md"], sub_b=["A.md"], unlisted=["A.md"]))
        self.assertEqual(self._links(got), [["A.md", "sub/B.md"]])
        self.assertIn("read by the wikilink command (the same 1", "\n".join(self.said))

    def test_a_difference_keeps_the_old_links_and_names_it(self):
        got = self._run(backlinks=self._backlinks(c=["A.md"]))
        self.assertEqual(self._links(got), [["A.md", "sub/B.md"]])
        self.assertIn("differs (1 only old: A.md - sub/B.md; 1 only new: A.md - C.md)", "\n".join(self.said))

    def test_an_extra_link_only_the_command_reads_is_a_difference_too(self):
        got = self._run(backlinks=self._backlinks(a=["sub/B.md"], c=["A.md"]))
        self.assertEqual(self._links(got), [["A.md", "sub/B.md"]])
        self.assertIn("differs (0 only old; 1 only new: A.md - C.md)", "\n".join(self.said))

    def test_a_command_that_cannot_answer_keeps_the_old_links(self):
        for answers, why in (
            ({"backlinks": "not json"}, "not json"),
            ({"backlinks": {"ok": False, "detail": "no registry"}}, "no registry"),
            ({"backlinks": {"ok": True, "backlinks": {}, "unreadable": ["/x"]}}, "could not read 1"),
            ({"backlinks": {"ok": True}}, "backlinks"),
            ({"backlinks": {}, "built": {"ok": False, "detail": "cannot write"}}, "cannot write"),
        ):
            self.said.clear()
            self.assertEqual(self._links(self._run(**answers)), [["A.md", "sub/B.md"]])
            line = next(s for s in self.said if "old code" in s)
            self.assertIn("did not answer", line)
            self.assertIn(why, line)

    def test_a_missing_or_unset_command_keeps_the_old_links_and_says_so(self):
        for env, why in (({"WIKILINK_BIN": str(self.tmp / "none")}, "cannot run"), ({"WIKILINK_BIN": ""}, "WIKILINK_BIN is not set")):
            self.said.clear()
            with mock.patch.dict(os.environ, env):
                got = build_note_graph.build_note_graph_data(self.notes, progress=self.said.append)
            self.assertEqual(self._links(got), [["A.md", "sub/B.md"]])
            self.assertIn(why, "\n".join(self.said))

    @unittest.skipUnless(os.environ.get("WIKILINK_REAL_BIN"), "WIKILINK_REAL_BIN is not set (path of the built wikilink command)")
    def test_the_real_command_agrees_on_these_notes_and_writes_nothing_into_them(self):
        before = sorted(p.name for p in self.notes.rglob("*"))
        with mock.patch.dict(os.environ, {"WIKILINK_BIN": os.environ["WIKILINK_REAL_BIN"]}):
            got = build_note_graph.build_note_graph_data(self.notes, progress=self.said.append)
        self.assertEqual(self._links(got), [["A.md", "sub/B.md"]])
        self.assertIn("read by the wikilink command", "\n".join(self.said))
        self.assertEqual(sorted(p.name for p in self.notes.rglob("*")), before)


if __name__ == "__main__":
    unittest.main()
