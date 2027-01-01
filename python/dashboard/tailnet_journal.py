"""Pure parser for the tailnet gateway's per-connection journal lines.

The gateway (scripts/tailnet-gateway.js, logAdmitted) writes one line per admitted connection:
  conn <node> <login> <caller ip> -> :<port> in <bytes> out <bytes> ms <duration> <how it ended>
This module is the only reader of that format. It takes text and returns a dict; it never reads the system log.
"""
import re

_CONN = re.compile(
    r'^conn (\S+) (\S+) (\S+) -> :(\d+) in (\d+) out (\d+) ms (\d+) (.+)$'
)

_PLAIN_ENDINGS = {
    'closed by client': 'client closed',
    'closed by upstream': 'plugin closed',
    'upstream refused': 'plugin not running',
    'upstream connect timeout': 'timeout',
}


def _ending(raw):
    if raw in _PLAIN_ENDINGS:
        return _PLAIN_ENDINGS[raw]
    if raw.startswith('upstream reset (') and raw.endswith(')'):
        return 'plugin reset ' + raw[len('upstream reset '):]
    return raw


def parse_conn_lines(text, per_port=10):
    """Parse gateway conn lines (oldest first, as the journal emits them).

    Returns {ports: [{port, rows: [{login, node, peer, ending, bytes_in, bytes_out, ms}]}], skipped: int}.
    Rows are newest first per port, capped at per_port. Non-empty lines that do not match count as skipped.
    """
    skipped = 0
    by_port = {}
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        m = _CONN.match(line)
        if not m:
            skipped += 1
            continue
        node, login, peer, port, bytes_in, bytes_out, ms, ending = m.groups()
        row = {
            'login': login,
            'node': node,
            'peer': peer,
            'ending': _ending(ending),
            'bytes_in': int(bytes_in),
            'bytes_out': int(bytes_out),
            'ms': int(ms),
        }
        by_port.setdefault(int(port), []).append(row)
    ports = []
    for port in sorted(by_port):
        rows = list(reversed(by_port[port]))[:per_port]
        ports.append({'port': port, 'rows': rows})
    return {'ports': ports, 'skipped': skipped}
