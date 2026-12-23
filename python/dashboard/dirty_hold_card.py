"""Dirty-repo card: lists each held repo (files, writer, time) with stash / commit / Requeue blocked buttons.

GET  /api/dirty-hold/card             -> the card HTML
POST /api/dirty-hold/stash            -> runs the Node stashDirtyFiles for form field `repo`, answers the refreshed card
POST /api/dirty-hold/commit           -> runs the Node commitDirtyFiles
POST /api/dirty-hold/requeue-blocked  -> runs the Node requeueBlocked

The holds come from src/lib/dirty-hold-card.js (listDirtyHolds) and the actions from src/lib/dirty-hold-actions.js,
both run through `node -e` with an argv list (no shell), the same subprocess pattern routes/cloud_dial.py uses.
The repo is sent as the value of the pressed button, so the card has no text-entry elements and no way to throw files away.
A repo that is not in the current held list is a 404 and never reaches Node. Refresh happens only on a button press or page load.
"""
import html
import json
import os
import subprocess
from pathlib import Path

from flask import Blueprint, Response, request

dirty_hold_bp = Blueprint("dirty-hold-bp", __name__)

PACKAGE_ROOT = str(Path(__file__).resolve().parent.parent.parent)
NODE_TIMEOUT_S = 60
ACTIONS = {"stash": "stash", "commit": "commit", "requeue-blocked": "requeue"}
LABELS = {"stash": "stash", "commit": "commit", "requeue-blocked": "Requeue blocked"}

_READ_JS = (
    "const {listDirtyHolds}=require(process.argv[1]+'/src/lib/dirty-hold-card.js');"
    "process.stdout.write(JSON.stringify(listDirtyHolds()))"
)
_ACTION_JS = (
    "const root=process.argv[1],action=process.argv[2],repo=process.argv[3];"
    "const a=require(root+'/src/lib/dirty-hold-actions.js');let r;"
    "if(action==='stash')r=a.stashDirtyFiles(repo);"
    "else if(action==='commit')r=a.commitDirtyFiles(repo);"
    "else{const fs=require('fs'),path=require('path');"
    "const pd=require(root+'/src/config.js').getConfig().pipelineDir;"
    "const b=path.join(pd,'queue','blocked'),ap=path.join(pd,'queue','approved');"
    "const listBlocked=()=>fs.existsSync(b)?fs.readdirSync(b).filter(n=>n.endsWith('.json'))"
    ".flatMap(n=>{try{return [JSON.parse(fs.readFileSync(path.join(b,n),'utf8'))]}catch{return []}}):[];"
    "const saveRecord=rec=>{fs.mkdirSync(ap,{recursive:true});"
    "fs.writeFileSync(path.join(ap,rec.id+'.json'),JSON.stringify(rec,null,2));"
    "fs.unlinkSync(path.join(b,rec.id+'.json'))};"
    "r=a.requeueBlocked(repo,{listBlocked,saveRecord});}"
    "process.stdout.write(JSON.stringify(r))"
)

_CSS = (
    "<style>#dirty-hold-card{max-width:100%;box-sizing:border-box;padding:12px;border:1px solid #888;border-radius:8px}"
    "#dirty-hold-card .dh-repo{display:flex;flex-direction:column;gap:6px;margin:10px 0;padding-top:8px;border-top:1px solid #ccc}"
    "#dirty-hold-card ul{margin:0;padding-left:18px;overflow-wrap:anywhere}"
    "#dirty-hold-card form{display:flex;flex-wrap:wrap;gap:8px}"
    "#dirty-hold-card button{min-height:44px;min-width:44px;padding:8px 14px}"
    "#dirty-hold-card .dh-error{color:#b00020}</style>"
)
_JS = (
    "<script>document.addEventListener('submit',function(e){var f=e.target;"
    "if(!f.closest||!f.closest('#dirty-hold-card'))return;e.preventDefault();"
    "fetch(f.action,{method:'POST',body:new FormData(f,e.submitter)}).then(function(r){return r.text()})"
    ".then(function(t){var c=document.getElementById('dirty-hold-card');c.outerHTML=t;});});</script>"
)


def _run_node(*args):
    return subprocess.run(["node", "-e", args[0], PACKAGE_ROOT, *args[1:]], capture_output=True, text=True,
                          timeout=NODE_TIMEOUT_S, env=os.environ.copy())


def read_holds():
    """[{repo, files, writer, at} or {repo, error}] from the Node reader. Raises on failure (callers show it)."""
    done = _run_node(_READ_JS)
    if done.returncode != 0:
        raise RuntimeError((done.stderr or "hold reader failed").strip()[:200])
    data = json.loads(done.stdout)
    if not isinstance(data, list):
        raise RuntimeError("hold reader answered something else")
    return data


def run_action(action, repo):
    """Run the Node action ('stash' | 'commit' | 'requeue') for repo. Returns (ok, error text)."""
    try:
        done = _run_node(_ACTION_JS, action, repo)
    except Exception as exc:  # noqa: BLE001 - node missing or timed out
        return False, str(exc)[:200]
    if done.returncode != 0:
        return False, (done.stderr or f"{action} failed").strip()[:200]
    return True, None


def _e(value):
    return html.escape(str(value), quote=True)


def _writer_of(writer, f):
    if isinstance(writer, dict):
        return writer.get(f) or "unknown"
    return writer if isinstance(writer, str) and writer else "unknown"


def _render_repo(h):
    repo = h.get("repo", "")
    parts = [f'<div class="dh-repo"><strong>{_e(repo)}</strong>']
    if h.get("error"):
        parts.append(f'<div class="dh-error">hold unreadable: {_e(h["error"])}</div>')
    else:
        parts.append(f'<div>held since {_e(h.get("at") or "unknown")}</div><ul>')
        for f in h.get("files") or []:
            parts.append(f"<li>{_e(f)} &mdash; writer: {_e(_writer_of(h.get('writer'), f))}</li>")
        parts.append("</ul>")
    for route, label in LABELS.items():
        parts.append(
            f'<form method="post" action="/api/dirty-hold/{route}">'
            f'<button type="submit" name="repo" value="{_e(repo)}">{_e(label)}</button></form>'
        )
    parts.append("</div>")
    return "".join(parts)


def render_card(holds, error=None):
    """One card element listing every held repo, or an empty-state line."""
    body = ["<h3>Held repos</h3>"]
    if error:
        body.append(f'<div class="dh-error">{_e(error)}</div>')
    if not holds:
        body.append("<div>No held repos</div>")
    body.extend(_render_repo(h) for h in holds)
    return f'<div id="dirty-hold-card">{"".join(body)}</div>' + _CSS + _JS


def _card_response(error=None, status=200):
    try:
        holds = read_holds()
    except Exception as exc:  # noqa: BLE001
        holds, error = [], error or f"could not read holds: {str(exc)[:200]}"
    return Response(render_card(holds, error), status=status, mimetype="text/html")


@dirty_hold_bp.get("/api/dirty-hold/card")
def card():
    return _card_response()


def _act(route):
    repo = request.form.get("repo", "")
    try:
        known = {h.get("repo") for h in read_holds()}
    except Exception as exc:  # noqa: BLE001
        return _card_response(error=f"could not read holds: {str(exc)[:200]}", status=502)
    if not repo or repo not in known:
        return Response(render_card([], "unknown repo"), status=404, mimetype="text/html")
    ok, err = run_action(ACTIONS[route], repo)
    if not ok:
        return _card_response(error=f"{LABELS[route]} failed: {err}", status=502)
    return _card_response()


@dirty_hold_bp.post("/api/dirty-hold/stash")
def stash():
    return _act("stash")


@dirty_hold_bp.post("/api/dirty-hold/commit")
def commit():
    return _act("commit")


@dirty_hold_bp.post("/api/dirty-hold/requeue-blocked")
def requeue_blocked():
    return _act("requeue-blocked")
