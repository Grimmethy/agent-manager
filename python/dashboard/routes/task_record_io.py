"""Atomic read/write and restore helpers for task record files.

Standard library only. No Flask or app imports, so this module can be
unit-tested on its own. Nothing calls it yet in this step.
"""

import contextlib
import os
import tempfile
from pathlib import Path


def read_record_bytes(path):
    """Return the exact raw bytes of the record at path.

    A missing file raises OSError; the caller decides what that means.
    """
    return Path(path).read_bytes()


def write_record_atomic(path, data):
    """Replace the record at path with data, atomically.

    The temp file lives in the same directory so os.replace is atomic.
    On any failure the temp file is removed and the error re-raised; the
    target keeps its previous bytes.
    """
    path = Path(path)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix='.record-', suffix='.tmp')
    try:
        with os.fdopen(fd, 'wb') as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass
        raise


def restore_record_bytes(path, original):
    """Write the original bytes back to path. Errors propagate unswallowed."""
    write_record_atomic(path, original)


@contextlib.contextmanager
def record_transaction(path):
    """Snapshot the record, yield a writer, and restore on body failure.

    The yielded callable writes bytes to path atomically. If the body raises,
    the original bytes are restored and the original exception re-raised. If
    the restore itself fails, its exception chains onto the original.
    """
    snapshot = read_record_bytes(path)

    def write(data):
        write_record_atomic(path, data)

    try:
        yield write
    except BaseException:
        restore_record_bytes(path, snapshot)
        raise
