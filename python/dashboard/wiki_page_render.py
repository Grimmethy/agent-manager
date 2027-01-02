"""The HTML of one machine index page (src/wiki-index/page-view.js reads it): one column, no table, readable at 375 px.

The pages are the small Markdown machine-pages.js and system.js write. Every piece of text is escaped; only a link to
another page of the index becomes a link, every other link stays as its text.
"""
import html
import re
from urllib.parse import quote

_PAGE = r"(?:system-index|machine|folder-[0-9a-f]{16})\.md"
_LINK = re.compile(r"\[(?P<text>.*?)\]\((?P<to>" + _PAGE + r")\)|\[\[(?P<slug>[^\]|]+)(?:\|(?P<label>[^\]]*))?\]\]")

_STYLE = """
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { background: #15171c; color: #e6e8ec; font: 15px/1.4 system-ui, sans-serif; margin: 0; padding: 10px; overflow-wrap: anywhere; }
  main { max-width: 720px; }
  h1 { font-size: 1.15em; margin: 8px 0; }
  h2 { font-size: 1.05em; margin: 14px 0 4px; }
  p { margin: 6px 0; }
  a { color: #8ab4ff; display: inline-block; min-height: 44px; line-height: 44px; max-width: 100%; }
  .row { border-top: 1px solid #3a4150; padding: 6px 0; }
  .meta { color: #9aa3b2; font-size: 0.9em; }
  .notice { border: 1px solid #e0a030; border-radius: 10px; padding: 10px; margin: 8px 0; }
"""


def _text(raw):
    return html.escape(raw.replace("\\|", "|"))


def _link(name, label, machine=None):
    on = "&amp;machine=%s" % quote(machine, safe="") if machine else ""
    return '<a href="/wiki-page?name=%s%s">%s</a>' % (quote(name), on, _text(label))


def _inline(line, machine=None):
    out, at = [], 0
    for found in _LINK.finditer(line):
        out.append(_text(line[at:found.start()]))
        if found.group("to"):
            out.append(_link(found.group("to"), found.group("text"), machine))
        else:
            name = found.group("slug") + ".md"
            label = found.group("label") or found.group("slug")
            out.append(_link(name, label, machine) if re.fullmatch(_PAGE, name) else _text(label))
        at = found.end()
    out.append(_text(line[at:]))
    return "".join(out)


def _cells(line):
    return [c.strip() for c in re.split(r"(?<!\\)\|", line.strip())[1:-1]]


def body_of(markdown, machine=None):
    """A table row becomes a block: the first cell, then the others each named by its column."""
    out, head = [], None
    for line in markdown.split("\n"):
        if line.startswith("|"):
            cells = _cells(line)
            if head is None:
                head = cells
            elif not all(set(c) <= set("-: ") for c in cells):
                rest = " &middot; ".join("%s: %s" % (_text(h), _inline(c, machine)) for h, c in zip(head[1:], cells[1:]))
                out.append('<div class="row">%s<div class="meta">%s</div></div>' % (_inline(cells[0], machine) if cells else "", rest))
            continue
        head = None
        if line.startswith("## "):
            out.append("<h2>%s</h2>" % _inline(line[3:], machine))
        elif line.startswith("# "):
            out.append("<h1>%s</h1>" % _inline(line[2:], machine))
        elif line.startswith("- "):
            out.append('<div class="row">%s</div>' % _inline(line[2:], machine))
        elif line.strip():
            out.append("<p>%s</p>" % _inline(line, machine))
    return "\n".join(out)


def page_html(answer):
    """answer: what page-view.js printed."""
    machine = answer.get("machine") or None
    start = "/wiki-page?machine=%s" % quote(machine, safe="") if machine else "/wiki-page"
    nav = ['<a href="%s">Index start</a>' % start, '<a href="/wikilink-card">Wiki links</a>']
    if machine:
        nav.append('<a href="/wiki-page">This dashboard\'s machine</a>')
    nav += ['<a href="/wiki-page?machine=%s">Machine %s</a>' % (quote(m, safe=""), html.escape(m)) for m in answer.get("machines") or [] if m != machine]
    parts = [" &nbsp; ".join(nav)]
    if machine:
        parts.append("<h2>Machine: %s</h2>" % html.escape(machine))
    if answer.get("ok") is not True:
        parts.append('<div class="notice">%s</div>' % html.escape(str(answer.get("detail") or "the page was not read")))
    else:
        if answer.get("notice"):
            parts.append('<div class="notice">%s</div>' % html.escape(answer["notice"]))
        said = {"rewritten": "The folder had changed: this page was written again just now.", "fresh": "The folder has not changed since this page was written."}.get(answer.get("status"))
        if said:
            parts.append('<p class="meta">%s</p>' % said)
        parts.append(body_of(answer.get("content") or "", machine))
    return ('<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n'
            "<title>Machine index</title>\n<style>%s</style>\n</head>\n<body>\n<main>\n%s\n</main>\n</body>\n</html>\n") % (_STYLE, "\n".join(parts))
