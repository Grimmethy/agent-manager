"""Tests for the /wiki-page view: the real route on a small app, the real script over made-up pages in a made-up index folder."""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from flask import Flask

sys.path.insert(0, str(Path(__file__).resolve().parent))
from routes import wikilink_card  # noqa: E402
from wiki_page_render import body_of, page_html  # noqa: E402


class WikiPageRender(unittest.TestCase):
    def test_a_table_becomes_blocks_so_a_phone_never_scrolls_sideways(self):
        out = body_of("| Name | Size |\n| --- | --- |\n| a\\|b.txt | 3 bytes |\n")
        self.assertNotIn("<table", out)
        self.assertIn('<div class="row">a|b.txt<div class="meta">Size: 3 bytes</div></div>', out)
        page = page_html({"ok": True, "content": "# x"})
        self.assertIn('content="width=device-width, initial-scale=1"', page)
        self.assertIn("overflow-wrap: anywhere", page)

    def test_only_links_to_index_pages_are_links_and_all_text_is_escaped(self):
        out = body_of(
            "- [<b>sub</b>](folder-0123456789abcdef.md)\n- [[machine|alpha]]\n- [[doc/index/repo|Repo]]\n"
            "- [bad](../../etc/passwd)\n- [x](javascript:alert(1))\n<script>alert(1)</script>\n"
        )
        self.assertIn('<a href="/wiki-page?name=folder-0123456789abcdef.md">&lt;b&gt;sub&lt;/b&gt;</a>', out)
        self.assertIn('<a href="/wiki-page?name=machine.md">alpha</a>', out)
        self.assertIn('<div class="row">Repo</div>', out)
        self.assertEqual(out.count("<a "), 2)
        self.assertNotIn("<script", out)

    def test_a_notice_is_shown_and_escaped(self):
        page = page_html({"ok": True, "content": "", "notice": "This page may be old. <x>", "status": "failed"})
        self.assertIn('<div class="notice">This page may be old. &lt;x&gt;</div>', page)


class WikiPageRoute(unittest.TestCase):
    def setUp(self):
        app = Flask(__name__, template_folder=str(Path(wikilink_card.__file__).resolve().parents[1] / "templates"))
        app.register_blueprint(wikilink_card.wikilink_card_bp)
        self.client = app.test_client()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        (self.base / "state").mkdir()
        (self.base / "state" / "machine.md").write_text("# Machine\n\nmade-up page\n")
        (self.base / "outside.md").write_text("OUTSIDE")
        os.symlink(self.base / "outside.md", self.base / "state" / "system-index.md")
        env = mock.patch.dict(os.environ, {"WIKI_INDEX_STATE_DIR": str(self.base / "state"), "HOME": str(self.base)})
        env.start()
        self.addCleanup(env.stop)

    def test_a_page_of_the_index_is_served(self):
        got = self.client.get("/wiki-page")
        self.assertEqual(got.status_code, 200)
        self.assertIn("made-up page", got.get_data(as_text=True))

    def test_outside_the_index_folder_is_refused_also_through_a_link(self):
        for name in ("../outside.md", "system-index.md", str(self.base / "outside.md")):
            got = self.client.get("/wiki-page", query_string={"name": name})
            self.assertEqual(got.status_code, 404, name)
            self.assertNotIn("OUTSIDE", got.get_data(as_text=True))

    def test_links_keep_the_machine_and_the_page_names_it(self):
        page = page_html({"ok": True, "content": "- [sub](folder-0123456789abcdef.md)\n- [[machine|alpha]]\n", "machine": "beta", "machines": ["beta", "gamma"]})
        self.assertIn('href="/wiki-page?name=folder-0123456789abcdef.md&amp;machine=beta"', page)
        self.assertIn('href="/wiki-page?name=machine.md&amp;machine=beta"', page)
        self.assertIn('href="/wiki-page?machine=beta">Index start', page)
        self.assertIn('href="/wiki-page">This dashboard', page)
        self.assertIn('href="/wiki-page?machine=gamma">Machine gamma', page)
        self.assertIn("<h2>Machine: beta</h2>", page)
        self.assertNotIn("Machine beta</a>", page)
        local = page_html({"ok": True, "content": "- [[machine|alpha]]\n", "machines": ["beta"]})
        self.assertIn('href="/wiki-page?name=machine.md"', local)
        self.assertIn('href="/wiki-page?machine=beta">Machine beta', local)

    def test_the_route_hands_the_machine_name_on_and_an_unknown_one_is_refused(self):
        config = self.base / "wiki-index.json"
        config.write_text('{"machineName": "alpha", "machines": ["alpha"]}')
        with mock.patch.dict(os.environ, {"WIKI_INDEX_CONFIG": str(config)}):
            got = self.client.get("/wiki-page", query_string={"machine": "beta"})
            self.assertEqual(got.status_code, 404)
            self.assertIn("not a configured machine", got.get_data(as_text=True))
            self.assertEqual(self.client.get("/wiki-page", query_string={"machine": "alpha"}).status_code, 200)
            self.assertEqual(self.client.get("/wiki-page", query_string={"name": "--stdin"}).status_code, 404)

    def test_the_wiki_links_card_leads_to_the_view(self):
        self.assertIn('href="/wiki-page"', self.client.get("/wikilink-card").get_data(as_text=True))


if __name__ == "__main__":
    unittest.main()
