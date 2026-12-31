"""Wiring check: every render*Tab that renderMain() calls must be defined by a
script the dashboard page actually loads (templates/index.html).

Reads files only -- no server, no browser, no network.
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


def loaded_script_paths():
    with open(INDEX, encoding="utf-8") as f:
        html = f.read()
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


def read_loaded_scripts():
    texts = {}
    for p in loaded_script_paths():
        if os.path.isfile(p):
            with open(p, encoding="utf-8") as f:
                texts[p] = f.read()
    return texts


class ScriptTagWiringTest(unittest.TestCase):
    def test_tokenfold_and_forge_are_loaded_by_index(self):
        paths = loaded_script_paths()
        for rel in ("js/lib/tokenfold.js", "js/lib/forge.js"):
            self.assertIn(os.path.join(STATIC, rel), paths,
                          f"templates/index.html does not load {rel}")

    def test_every_tab_renderer_called_by_renderMain_is_defined_by_a_loaded_script(self):
        texts = read_loaded_scripts()
        body = None
        for text in texts.values():
            m = re.search(r"^(?:async\s+)?function\s+renderMain\s*\(\s*\)\s*\{(.*?)^\}",
                          text, re.S | re.M)
            if m:
                body = m.group(1)
                break
        self.assertIsNotNone(body, "renderMain() is not defined by any script index.html loads")

        names = sorted(set(re.findall(r"\b(render\w*Tab)\s*\(", body)))
        self.assertTrue(names, "renderMain() calls no render*Tab functions")

        missing = []
        for name in names:
            defined = any(
                re.search(r"\bfunction\s+%s\s*\(" % name, t)
                or re.search(r"^(?:var |let |const )?%s\s*=" % name, t, re.M)
                for t in texts.values()
            )
            if not defined:
                missing.append(name)

        self.assertEqual(
            missing, [],
            "renderMain() calls these, but no script index.html loads defines them: "
            + ", ".join(missing)
            + " (add the script that defines each one to templates/index.html)")


if __name__ == "__main__":
    unittest.main()
