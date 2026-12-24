#!/usr/bin/env node
'use strict';

// Claude Code SessionEnd / Stop hook (FF-1 transcript index). Reads the hook JSON on stdin
// ({ session_id, transcript_path, ... }) and writes ONE marker file:
//   <repo>/queue/transcript-index-inbox/<sessionId>.json = { sessionId, transcriptPath, endedAt }
// Repeated Stop/SessionEnd events for one session overwrite the same file, so the latest endedAt wins.
// FAILS OPEN: any error is swallowed and the process still exits 0 with no stdout, so it can never
// block the hook. It writes nothing else. No timers: it runs only when Claude Code fires the hook.

const path = require('path');
const { writeJsonAtomicSync } = require('../src/atomic-write.js');

const REPO_ROOT = path.resolve(__dirname, '..');
const INBOX_DIR = path.join(REPO_ROOT, 'queue', 'transcript-index-inbox');

// A session id becomes a file name, so it must not carry a path separator or a '..' segment.
function isSafeSessionId(id) {
  return typeof id === 'string' && id.length > 0 && !id.includes('/') && !id.includes('\\') && !id.includes('..');
}

// Returns the marker written, or null when the input is rejected or any step fails.
function main(raw, opts = {}) {
  try {
    const input = JSON.parse(raw);
    if (!input || !isSafeSessionId(input.session_id)) return null;
    const inboxDir = opts.inboxDir || INBOX_DIR;
    const marker = {
      sessionId: input.session_id,
      transcriptPath: typeof input.transcript_path === 'string' ? input.transcript_path : null,
      endedAt: new Date().toISOString(),
    };
    writeJsonAtomicSync(path.join(inboxDir, `${input.session_id}.json`), marker);
    try {
      const { onTranscriptEnd } = require('../src/transcript-index-sweep.js');
      // onTranscriptEnd is async (the model call is awaited); a rejection must not go unhandled.
      Promise.resolve(onTranscriptEnd(marker.transcriptPath)).catch(() => {
        // fail open: the sweep must never block the hook
      });
    } catch {
      // fail open: the sweep must never block the hook
    }
    return marker;
  } catch {
    return null;
  }
}

if (require.main === module) {
  const chunks = [];
  process.stdin.on('data', (c) => chunks.push(c));
  process.stdin.on('end', () => {
    main(Buffer.concat(chunks).toString('utf8'));
    process.exitCode = 0;
  });
}

module.exports = { main, isSafeSessionId, INBOX_DIR };
