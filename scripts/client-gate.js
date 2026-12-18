#!/usr/bin/env node
'use strict';

/*
 * client-gate.js — gate command for the client-agnostic repos feature.
 *
 * Usage:
 *   node scripts/client-gate.js gate  <diff-file-or-> [--report <report-path>]
 *
 * Reads a unified diff, rejects ADDED listed terms, id patterns, secret
 * patterns, and hard-coded paths into the client-data root; reports
 * `already-tainted` for touched lines that merely contain old terms.
 *
 * Exit codes:
 *   0  no blocking findings (clean or only advisory)
 *   1  blocking findings present
 *   2  error (malformed deny-list, bad args, etc.)
 *
 * No deny-list configured → every invocation is a no-op (exit 0).
 * `AGNOSTIC_GATE_MODE` set → advisory only, never exit 1.
 */

const path = require('path');
const fs = require('fs');
const { loadDenylist, scanText } = require('../src/denylist.js');

const DENY_LIST_ENV = 'CLIENT_DENY_LIST';
const DEFAULT_DENY_LIST = '/media/model-cache/client-data/denylist.txt';
const CLIENT_DATA_ROOT = '/media/model-cache/client-data';
const AGNOSTIC_GATE_MODE = 'AGNOSTIC_GATE_MODE';

// ---------------------------------------------------------------------------
// Deny-list resolution
// ---------------------------------------------------------------------------

function resolveDenyListPath() {
  if (process.env[DENY_LIST_ENV]) return process.env[DENY_LIST_ENV];
  try {
    fs.accessSync(DEFAULT_DENY_LIST, fs.constants.R_OK);
    return DEFAULT_DENY_LIST;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Diff parsing
// ---------------------------------------------------------------------------

// Parse a unified diff into a structured list of file-scans.
// Each file has: name, added: [{lineNo, text}], untouched: [{lineNo, text}]
function parseUnifiedDiff(diffText) {
  const files = [];
  const lines = diffText.split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Match diff header: diff --git a/<path> b/<path>
    const diffHeader = /^diff --git (?:"((?:[^"\\]|\\.)*)"|a\/(\S+)) (?:"((?:[^"\\]|\\.)*)"|b\/(\S+))/.exec(line);
    if (!diffHeader) {
      i++;
      continue;
    }

    // Extract file path (b/ side)
    let fileName;
    if (diffHeader[1] !== undefined) {
      fileName = diffHeader[1].replace(/\\(.)/g, '$1'); // unquote
    } else {
      fileName = diffHeader[3] || diffHeader[4];
    }

    // Skip to +++ line
    i++;
    while (i < lines.length && !lines[i].startsWith('+++ ')) {
      i++;
    }
    if (i >= lines.length) break;

    // Parse +++ line for new file path
    const plusLine = lines[i].match(/^\+\+\+ (?:a\/)?(\S+)/);
    i++;

    // Collect hunks
    const added = [];
    const untouched = [];
    let currentLineNo = null;

    while (i < lines.length) {
      const cur = lines[i];

      // New diff header or end of diff
      if (/^diff --git/.test(cur) || /^index /.test(cur) || /^--- /.test(cur)) {
        break;
      }

      // Hunk header: @@ -old_start,old_count +new_start,new_count @@
      const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(cur);
      if (hunkMatch) {
        currentLineNo = parseInt(hunkMatch[3], 10);
        i++;
        continue;
      }

      if (cur.length === 0 && i === lines.length - 1) {
        // Trailing newline at end of file
        break;
      }

      if (cur.startsWith('+') && !cur.startsWith('+++')) {
        const text = cur.slice(1);
        added.push({ lineNo: currentLineNo, text });
        if (currentLineNo !== null) currentLineNo++;
      } else if (cur.startsWith(' ') || cur.startsWith('-') || cur.startsWith('\\')) {
        if (cur.startsWith(' ') && currentLineNo !== null) {
          const text = cur.slice(1);
          untouched.push({ lineNo: currentLineNo, text });
          currentLineNo++;
        }
        // '-' and '\\' lines: skip (removed or EOF marker)
      }

      i++;
    }

    files.push({ fileName, added, untouched });
  }

  return files;
}

// ---------------------------------------------------------------------------
// Hard-coded path detection
// ---------------------------------------------------------------------------

// Check if a line contains a hard-coded path into the client-data root.
function isHardcodedClientDataPath(text) {
  // Match paths like /media/model-cache/client-data/<something>/
  // or /media/model-cache/client-data/<something> (without trailing slash)
  const clientDataPattern = new RegExp(
    String.raw`(?:^|[\s"'=:])(?:${CLIENT_DATA_ROOT.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')})[/\w][^)\s"'\\]*`,
    'i'
  );
  return clientDataPattern.test(text);
}

// ---------------------------------------------------------------------------
// Gate logic
// ---------------------------------------------------------------------------

function gate({ diffText, denyListPath }) {
  const report = {
    timestamp: new Date().toISOString(),
    findings: [],
    advisory: [],
    skipped: [],
    noop: false,
    blockingCount: 0,
    advisoryCount: 0,
  };

  // No deny-list → no-op
  const resolvedDeny = denyListPath || resolveDenyListPath();
  if (!resolvedDeny) {
    report.noop = true;
    console.log('gate: no deny-list configured — no-op.');
    return { report, exitCode: 0 };
  }

  // Load deny-list
  let denyList;
  try {
    denyList = loadDenylist(resolvedDeny);
  } catch (err) {
    console.error(`client-gate: deny-list load error: ${err.message}`);
    return { report: null, exitCode: 2, error: err };
  }

  if (!denyList.present || denyList.rules.length === 0) {
    report.noop = true;
    console.log('gate: deny-list empty or absent — no-op.');
    return { report, exitCode: 0 };
  }

  const rules = denyList.rules;
  const files = parseUnifiedDiff(diffText);

  for (const file of files) {
    // Check added lines for blocking findings
    for (const added of file.added) {
      const result = scanText(added.text, rules, `${file.fileName}:${added.lineNo}`);

      // Check for hard-coded client data paths
      if (isHardcodedClientDataPath(added.text)) {
        report.findings.push({
          file: file.fileName,
          line: added.lineNo,
          kind: 'hardcoded-path',
          text: added.text.trim().slice(0, 100),
          severity: 'blocking',
        });
        report.blockingCount++;
        continue;
      }

      // Check for listed terms (client, person, id, secret)
      for (const match of result.matches) {
        if (['client', 'person', 'id', 'secret'].includes(match.kind)) {
          report.findings.push({
            file: file.fileName,
            line: added.lineNo,
            kind: match.kind,
            term: match.term,
            severity: 'blocking',
          });
          report.blockingCount++;
        }
      }
    }

    // Check untouched lines for already-tainted advisory
    for (const line of file.untouched) {
      const result = scanText(line.text, rules, `${file.fileName}:${line.lineNo}`);
      for (const match of result.matches) {
        if (['client', 'person', 'id', 'secret'].includes(match.kind)) {
          report.advisory.push({
            file: file.fileName,
            line: line.lineNo,
            kind: match.kind,
            term: match.term,
            severity: 'advisory',
            status: 'already-tainted',
          });
          report.advisoryCount++;
        }
      }
    }
  }

  // Sort findings by file and line
  report.findings.sort((a, b) => {
    if (a.file !== b.file) return a.file.localeCompare(b.file);
    return a.line - b.line;
  });

  report.advisory.sort((a, b) => {
    if (a.file !== b.file) return a.file.localeCompare(b.file);
    return a.line - b.line;
  });

  // AGNOSTIC_GATE_MODE: advisory-only, never exit 1
  const isDryRun = process.env[AGNOSTIC_GATE_MODE] === '1' ||
                   process.env[AGNOSTIC_GATE_MODE] === 'true';
  const exitCode = (isDryRun || report.blockingCount === 0) ? 0 : 1;

  console.log(`gate: ${report.blockingCount} blocking finding(s), ${report.advisoryCount} advisory(ies).`);
  for (const f of report.findings) {
    console.log(`BLOCKING: ${f.file}:${f.line}:${f.kind}${f.term ? ` (${f.term})` : ''}`);
  }
  for (const a of report.advisory) {
    console.log(`ADVISORY: ${a.file}:${a.line}:${a.kind} already-tainted`);
  }

  return { report, exitCode };
}

// ---------------------------------------------------------------------------
// CLI entry
// ---------------------------------------------------------------------------

function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error('Usage:');
    console.error('  node scripts/client-gate.js gate  <diff-file-or-> [--report <report-path>]');
    process.exit(2);
  }

  const command = args[0];

  if (command === 'gate') {
    const diffIdx = args.indexOf('gate') + 1;
    const diffFile = args[diffIdx];
    const reportIdx = args.indexOf('--report');

    let diffText;
    if (!diffFile || diffFile === '-') {
      // Read from stdin
      diffText = fs.readFileSync(0, 'utf8');
    } else {
      try {
        diffText = fs.readFileSync(diffFile, 'utf8');
      } catch (err) {
        console.error(`gate: cannot read diff file: ${err.message}`);
        process.exit(2);
      }
    }

    const { report, exitCode } = gate({ diffText });

    if (reportIdx !== -1) {
      const reportPath = args[reportIdx + 1];
      try {
        fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
        console.log(`gate: report written to ${reportPath}`);
      } catch (err) {
        console.error(`gate: cannot write report: ${err.message}`);
        process.exit(2);
      }
    }

    if (exitCode === 1) {
      console.error('gate: BLOCKING findings detected — diff rejected.');
    }
    process.exit(exitCode);
  }

  console.error(`Unknown command: ${command}`);
  process.exit(2);
}

if (require.main === module) {
  main();
}

module.exports = { gate, parseUnifiedDiff, resolveDenyListPath, isHardcodedClientDataPath };
