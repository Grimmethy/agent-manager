"""Wiring check: every render*Tab that renderMain() calls must be defined by a
script the dashboard page actually loads (templates/index.html).

Reads files only -- no server, no browser, no network. The mutant tests build
modified copies of the index.html text in memory and assert that the same checks
fail on them.
"""
import os
import re
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
DASH = os.path.dirname(HERE)
INDEX = os.path.join(DASH, "templates", "index.html")
STATIC = os.path.join(DASH, "static")

SCRIPT_RE = re.compile(r'<script\s+src="([^"]+)"\s*>')
URL_FOR_RE = re.compile(r"url_for\('static',\s*filename='([^']+)'\)")
HTML_COMMENT_RE = re.compile(r"<!--.*?-->", re.S)

REQUIRED_SCRIPTS = ("js/lib/tokenfold.js", "js/lib/forge.js")

TOKENFOLD_TAG = "<script src=\"{{ url_for('static', filename='js/lib/tokenfold.js') }}\"></script>"
FORGE_TAG = "<script src=\"{{ url_for('static', filename='js/lib/forge.js') }}\"></script>"


def read_index_html():
    with open(INDEX, encoding="utf-8") as f:
        return f.read()


def loaded_script_paths(html=None):
    if html is None:
        html = read_index_html()
    # A script tag inside an HTML comment is not loaded by the page.
    html = HTML_COMMENT_RE.sub("", html)
    paths = []
    for src in SCRIPT_RE.findall(html):
        m = URL_FOR_RE.search(src)
        if m:
            rel = m.group(1)
        elif src.startswith("/static/"):
            rel = src[len("/static/"):]
        else:
            continue
        paths.append(os.path.join(STATIC, rel))
    return paths


def missing_required_scripts(html=None):
    paths = loaded_script_paths(html)
    return [rel for rel in REQUIRED_SCRIPTS if os.path.join(STATIC, rel) not in paths]


def read_loaded_scripts(html=None):
    texts = {}
    for p in loaded_script_paths(html):
        if os.path.isfile(p):
            with open(p, encoding="utf-8") as f:
                texts[p] = f.read()
    return texts


def renderer_problems(html=None):
    """Returns a list of problem messages; an empty list means the wiring holds."""
    texts = read_loaded_scripts(html)
    body = None
    for text in texts.values():
        m = re.search(r"^(?:async\s+)?function\s+renderMain\s*\(\s*\)\s*\{(.*?)^\}",
                      text, re.S | re.M)
        if m:
            body = m.group(1)
            break
    if body is None:
        return ["renderMain() is not defined by any script index.html loads"]

    names = sorted(set(re.findall(r"\b(render\w*Tab)\s*\(", body)))
    if not names:
        return ["renderMain() calls no render*Tab functions"]

    missing = []
    for name in names:
        defined = any(
            re.search(r"\bfunction\s+%s\s*\(" % name, t)
            or re.search(r"^(?:var |let |const )?%s\s*=" % name, t, re.M)
            for t in texts.values()
        )
        if not defined:
            missing.append(name)

    if missing:
        return ["renderMain() calls these, but no script index.html loads defines them: "
                + ", ".join(missing)
                + " (add the script that defines each one to templates/index.html)"]
    return []


class ScriptTagWiringTest(unittest.TestCase):
    def test_tokenfold_and_forge_are_loaded_by_index(self):
        paths = loaded_script_paths()
        for rel in REQUIRED_SCRIPTS:
            self.assertIn(os.path.join(STATIC, rel), paths,
                          f"templates/index.html does not load {rel}")

    def test_every_tab_renderer_called_by_renderMain_is_defined_by_a_loaded_script(self):
        self.assertEqual(renderer_problems(), [])


class ScriptTagMutantTest(unittest.TestCase):
    """Each mutant is a modified copy of the real index.html text; the matching check must fail on it."""

    def setUp(self):
        self.html = read_index_html()
        self.assertEqual(self.html.count(TOKENFOLD_TAG), 1)
        self.assertEqual(self.html.count(FORGE_TAG), 1)

    def test_real_index_has_no_missing_required_scripts_or_renderers(self):
        self.assertEqual(missing_required_scripts(self.html), [])
        self.assertEqual(renderer_problems(self.html), [])

    def test_commented_out_tokenfold_tag_is_caught(self):
        mutant = self.html.replace(TOKENFOLD_TAG, "<!-- " + TOKENFOLD_TAG + " -->")
        self.assertNotIn(os.path.join(STATIC, "js/lib/tokenfold.js"), loaded_script_paths(mutant))
        self.assertEqual(missing_required_scripts(mutant), ["js/lib/tokenfold.js"])
        problems = renderer_problems(mutant)
        self.assertTrue(any("renderTokenfoldTab" in p for p in problems), problems)

    def test_removed_tokenfold_and_forge_tags_are_caught(self):
        mutant = self.html.replace(TOKENFOLD_TAG, "").replace(FORGE_TAG, "")
        self.assertEqual(sorted(missing_required_scripts(mutant)),
                         sorted(REQUIRED_SCRIPTS))

    def test_misspelt_savings_script_src_is_caught_by_renderer_check(self):
        mutant = self.html.replace(TOKENFOLD_TAG, TOKENFOLD_TAG.replace("tokenfold.js", "tokenfold.jss"))
        self.assertNotEqual(mutant, self.html)
        problems = renderer_problems(mutant)
        self.assertTrue(any("renderTokenfoldTab" in p for p in problems), problems)


if __name__ == "__main__":
    unittest.main()
