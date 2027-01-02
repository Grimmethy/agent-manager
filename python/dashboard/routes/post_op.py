'''Finished features page (FF-37, goal checks FF-56): reads instances/post-op.jsonl and
instances/ceo-goal-checks.json on each open. Writes nothing.

A row is one finished feature's post-op record, appended by src/wiki-index/on-merge.js.
A line that is not a JSON object is skipped and logged; a missing file shows the empty message.
A goal-check result is never edited by this page: the page shows the newest result per feature.
An unreadable goal-check store is flagged on the page; the features are still listed.
'''
import json
import logging
import os
from pathlib import Path

from flask import Blueprint, render_template

post_op_bp = Blueprint('post-op-bp', __name__)
logger = logging.getLogger(__name__)

GOAL_LABELS = ['works', 'partly works', 'not connected', 'switched off', 'could not check']
NOT_CHECKED = 'not checked yet'
UNREADABLE = 'cannot be read'


def _dict(value):
    return value if isinstance(value, dict) else {}


def _count(value):
    return value if isinstance(value, int) and not isinstance(value, bool) else 0


def _text(value):
    return '' if value is None else str(value)


def _pipeline_dir():
    return (os.environ.get('AGENT_MANAGER_PIPELINE_DIR') or '').strip()


def _read_rows():
    base = _pipeline_dir()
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


def _read_goal_checks():
    '''-> (newest result per feature, repair records per feature, error flag).

    A missing store is empty, not an error. An unreadable or malformed store sets the error flag.
    Malformed individual rows are skipped.
    '''
    base = _pipeline_dir()
    if not base:
        return {}, {}, False
    path = Path(base) / 'instances' / 'ceo-goal-checks.json'
    try:
        store = json.loads(path.read_text(encoding='utf-8'))
    except FileNotFoundError:
        return {}, {}, False
    except (OSError, UnicodeDecodeError, ValueError) as exc:
        logger.warning('post-op page: %s could not be read: %s', path, exc)
        return {}, {}, True
    if not isinstance(store, dict):
        logger.warning('post-op page: %s is not a JSON object', path)
        return {}, {}, True
    items = store.get('items') if isinstance(store.get('items'), list) else []
    results = store.get('results') if isinstance(store.get('results'), list) else []
    repairs = store.get('repairs') if isinstance(store.get('repairs'), list) else []
    item_feature = {}
    for item in items:
        if isinstance(item, dict) and isinstance(item.get('id'), str):
            item_feature[item['id']] = _text(item.get('featureId'))
    newest = {}
    for result in results:
        if not isinstance(result, dict):
            continue
        feature = _text(result.get('featureId')) or item_feature.get(_text(result.get('itemId')), '')
        if not feature:
            continue
        at = _text(result.get('at'))
        if feature not in newest or at >= newest[feature][0]:
            newest[feature] = (at, result)
    by_feature = {}
    for repair in repairs:
        if not isinstance(repair, dict):
            continue
        feature = _text(repair.get('featureId')) or item_feature.get(_text(repair.get('itemId')), '')
        if feature:
            by_feature.setdefault(feature, []).append(repair)
    return {f: r for f, (_, r) in newest.items()}, by_feature, False


def _verdict_label(value):
    verdict = _text(value)
    return verdict if verdict in GOAL_LABELS else 'could not check'


def _check_view(result, repairs, error):
    if error:
        return {'label': UNREADABLE, 'checked': False, 'unmet': '', 'proof': '',
                'repairs': []}
    if result is None:
        return {'label': NOT_CHECKED, 'checked': False, 'unmet': '', 'proof': '',
                'repairs': []}
    return {
        'label': _verdict_label(result.get('verdict')),
        'checked': True,
        'unmet': _text(result.get('unmetSentence')),
        'proof': _text(_dict(result.get('proof')).get('text')),
        'repairs': [{'label': _verdict_label(r.get('verdict')), 'unmet': _text(r.get('unmetSentence')),
                     'proof': _text(_dict(r.get('proof')).get('text'))} for r in repairs],
    }


def _minutes(stall):
    ms = stall.get('durationMs')
    if isinstance(ms, (int, float)) and not isinstance(ms, bool):
        result = round(ms / 60000, 1)
        if result == int(result):
            return str(int(result))
        return str(result)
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


def _summary(cards, error):
    counts = {label: 0 for label in GOAL_LABELS}
    checked = 0
    for card in cards:
        if card['check']['checked']:
            checked += 1
            counts[card['check']['label']] += 1
    return {'total': len(cards), 'checked': checked, 'error': error,
            'counts': [(label, counts[label]) for label in GOAL_LABELS]}


@post_op_bp.route('/post-op')
def post_op_page():
    rows = sorted(_read_rows(), key=lambda r: _text(r.get('at')), reverse=True)
    results, repairs, error = _read_goal_checks()
    cards = []
    for row in rows:
        card = _card(row)
        card['check'] = _check_view(results.get(card['feature']), repairs.get(card['feature'], []), error)
        cards.append(card)
    return render_template('post_op.html', cards=cards, summary=_summary(cards, error))
