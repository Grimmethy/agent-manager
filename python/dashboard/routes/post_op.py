'''Finished features page (FF-37): reads instances/post-op.jsonl on each open. Writes nothing.

A row is one finished feature's post-op record, appended by src/wiki-index/on-merge.js.
A line that is not a JSON object is skipped and logged; a missing file shows the empty message.
'''
import json
import logging
import os
from pathlib import Path

from flask import Blueprint, render_template

post_op_bp = Blueprint('post-op-bp', __name__)
logger = logging.getLogger(__name__)


def _dict(value):
    return value if isinstance(value, dict) else {}


def _count(value):
    return value if isinstance(value, int) and not isinstance(value, bool) else 0


def _text(value):
    return '' if value is None else str(value)


def _read_rows():
    base = (os.environ.get('AGENT_MANAGER_PIPELINE_DIR') or '').strip()
    if not base:
        return []
    path = Path(base) / 'instances' / 'post-op.jsonl'
    try:
        lines = path.read_text(encoding='utf-8').splitlines()
    except FileNotFoundError:
        return []
    except (OSError, UnicodeDecodeError) as exc:
        logger.warning('post-op page: %s could not be read: %s', path, exc)
        return []
    rows = []
    for number, line in enumerate(lines, 1):
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except ValueError as exc:
            logger.warning('post-op page: %s line %d is not JSON, skipped: %s', path, number, exc)
            continue
        if isinstance(row, dict):
            rows.append(row)
        else:
            logger.warning('post-op page: %s line %d is not a JSON object, skipped', path, number)
    return rows


def _minutes(stall):
    ms = stall.get('durationMs')
    if isinstance(ms, (int, float)) and not isinstance(ms, bool):
        return round(ms / 60000, 1)
    return '?'


def _answer(role, answer):
    if answer.get('status') == 'failed':
        return {'role': role, 'failed': True, 'text': 'no answer: ' + (_text(answer.get('error')) or 'unknown error')}
    return {'role': role, 'failed': False, 'text': _text(answer.get('answer')) or 'no answer recorded'}


def _card(row):
    record = _dict(row.get('record'))
    tries = _dict(record.get('triesPerPiece'))
    stalls = record.get('stalls') if isinstance(record.get('stalls'), list) else []
    tokens = _dict(record.get('tokensByModel'))
    answers = _dict(row.get('answers'))
    return {
        'feature': _text(record.get('featureId') or row.get('featureId') or 'unnamed feature'),
        'date': _text(row.get('at'))[:16].replace('T', ' '),
        'pieces': len(tries),
        'tries': sum(_count(n) for n in tries.values()),
        'firstTryPasses': _count(record.get('firstTryPasses')),
        'stalls': [{'minutes': _minutes(_dict(s)), 'actor': _text(_dict(s).get('actor')) or 'unknown'} for s in stalls],
        'tokens': sorted((_text(m), _count(n)) for m, n in tokens.items()),
        'answers': [_answer(role, _dict(a)) for role, a in sorted(answers.items())],
    }


@post_op_bp.route('/post-op')
def post_op_page():
    rows = sorted(_read_rows(), key=lambda r: _text(r.get('at')), reverse=True)
    return render_template('post_op.html', cards=[_card(r) for r in rows])
