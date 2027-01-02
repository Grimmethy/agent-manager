'use strict';

const fs = require('fs');

// Upper bound on how much of a file is read when the caller gives no cap.
const DEFAULT_MAX_BYTES = 1024 * 1024;

// Fills buf[offset..offset+length) from fd starting at file position `position`.
// Returns the number of bytes actually read (less than length only at end of file).
function readFully(fd, buf, offset, length, position) {
  let read = 0;
  while (read < length) {
    const n = fs.readSync(fd, buf, offset + read, length - read, position + read);
    if (n === 0) break;
    read += n;
  }
  return read;
}

// Returns the last `maxBytes` of a file as text, without reading the rest of it.
//
// Returns { text, truncated, totalSize }:
//   - file size <= maxBytes: the whole file, truncated false.
//   - file size > maxBytes: only the tail, truncated true. When the cut lands in the
//     middle of a line, the partial first line is dropped so text starts on a line
//     boundary. When the tail holds no line break at all, text is '' by design: a
//     fragment with no line boundary is not a usable record.
//
// Errors (missing file, read failure) propagate unchanged to the caller. The file is
// opened read-only and never written or resized.
function readLogTail(filePath, maxBytes = DEFAULT_MAX_BYTES) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size <= maxBytes) {
      const buf = Buffer.alloc(size);
      const read = readFully(fd, buf, 0, size, 0);
      return { text: buf.subarray(0, read).toString('utf8'), truncated: false, totalSize: size };
    }

    const start = size - maxBytes;
    const buf = Buffer.alloc(maxBytes);
    const read = readFully(fd, buf, 0, maxBytes, start);
    let body = buf.subarray(0, read);

    // If the byte just before the window is a line break, the window already starts on
    // a line boundary and nothing needs dropping. Otherwise the first segment is partial.
    const before = Buffer.alloc(1);
    const prevRead = fs.readSync(fd, before, 0, 1, start - 1);
    const atLineStart = prevRead === 1 && before[0] === 0x0a;
    if (!atLineStart) {
      const nl = body.indexOf(0x0a);
      body = nl === -1 ? body.subarray(body.length) : body.subarray(nl + 1);
    }

    // Decoded only after the partial line is removed, so a multi-byte character cut at
    // the start of the window never reaches the caller.
    return { text: body.toString('utf8'), truncated: true, totalSize: size };
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { readLogTail, DEFAULT_MAX_BYTES };
