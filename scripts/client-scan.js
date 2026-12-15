#!/usr/bin/env node
'use strict';

/*
 * client-scan.js — scan and mask commands for the client-agnostic repos feature.
 *
 * Usage:
 *   node scripts/client-scan.js scan  <repo-path> --report <report-path>
 *   node scripts/client-scan.js mask  <repo-path> [--dry-run]
 *
 * Exit codes:
 *   0  success / clean
 *   1  scan found findings
 *   2  error (malformed deny-list, bad args, etc.)
 *
 * Both commands are no-ops when no deny-list is configured.
 * The deny-list file itself is never written out by the scanner;
 * its location is resolved from an env var or a convention path.
 *
 * The scanner never prints a listed term. Reports and stdout carry
 * only { file, line, kind } per finding.
 */

const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { loadDenylist, scanText } = require('../src/denylist.js');

const DENY_LIST_ENV = 'CLIENT_DENY_LIST';
const DEFAULT_DENY_LIST = '/media/model-cache/client-data/denylist.txt';
const BINARY_PROBE_BYTES = 8192;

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
// Authorship check
// ---------------------------------------------------------------------------

function isOwnerAuthored({ repoPath, ownerIds }) {
  // Fail open: no identities configured → scan the repo.
  if (!ownerIds || ownerIds.size === 0) return true;
  try {
    const out = execFileSync(
      'git',
      ['log', '--format=%ae%n%ce', '--no-merges', '--diff-filter=A'],
      { cwd: repoPath, encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 }
    );
    const emails = new Set(out.split('\n').filter(Boolean));
    for (const email of emails) {
      if (ownerIds.has(email)) return true;
    }
    return false;
  } catch {
    // Git error, empty history, or no commits → fail open, scan anyway.
    return true;
  }
}

// ---------------------------------------------------------------------------
// File walking
// ---------------------------------------------------------------------------

function walkTrackedFiles(repoPath) {
  try {
    const out = execFileSync('git', ['ls-files', '-z'], {
      cwd: repoPath,
      encoding: 'utf8',
    });
    return out.split('\0').filter(Boolean);
  } catch {
    // Not a git repo: fall back to a directory walk.
    return walkDir(repoPath);
  }
}

function walkDir(dir) {
  const results = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    if (entry.isDirectory()) {
      results.push(...walkDir(full));
    } else if (entry.isFile()) {
      results.push(path.relative(dir, full));
    }
  }
  return results;
}

function isBinaryFile(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(BINARY_PROBE_BYTES);
    const n = fs.readSync(fd, buf, 0, BINARY_PROBE_BYTES, 0);
    fs.closeSync(fd);
    for (let i = 0; i < n; i++) {
      if (buf[i] === 0) return true;
    }
    return false;
  } catch {
    return true;
  }
}

// ---------------------------------------------------------------------------
// Core: scan
// ---------------------------------------------------------------------------

function scan({ path: repoPath, reportPath, denyListPath, ownerIds }) {
  const resolvedDeny = denyListPath || resolveDenyListPath();
  const report = {
    repo: repoPath,
    timestamp: new Date().toISOString(),
    findings: [],
    skipped: [],
    allowed: 0,
    skippedBinary: 0,
    noop: false,
  };

  // --- No-op path: no deny-list configured ---
  if (!resolvedDeny) {
    report.noop = true;
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
    console.log(`scan: no deny-list configured — no-op.`);
    return { report, exitCode: 0 };
  }

  // --- Load deny-list (throws on malformed) ---
  let denyList;
  try {
    denyList = loadDenylist(resolvedDeny);
  } catch (err) {
    // Malformed deny-list → exit 2, no report written.
    console.error(`client-scan: deny-list load error: ${err.message}`);
    return { report: null, exitCode: 2, error: err };
  }

  if (!denyList.present || denyList.rules.length === 0) {
    report.noop = true;
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
    console.log(`scan: deny-list empty or absent — no-op.`);
    return { report, exitCode: 0 };
  }

  // --- Authorship check ---
  const ownerSet = ownerIds instanceof Set ? ownerIds : new Set(Array.from(ownerIds || []));
  if (ownerSet.size > 0) {
    const authored = isOwnerAuthored({ repoPath, ownerIds: ownerSet });
    if (!authored) {
      let authorCount = 0;
      try {
        const n = parseInt(
          execFileSync('git', ['rev-list', '--count', '--all'], {
            cwd: repoPath,
            encoding: 'utf8',
          }).trim(),
          10
        );
        if (Number.isFinite(n)) authorCount = n;
      } catch {
        // ignore
      }
      report.skipped.push({ repo: repoPath, reason: 'not-owner-authored', authorCount });
      fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
      console.log(`scan: ${repoPath} skipped (not owner-authored).`);
      return { report, exitCode: 0 };
    }
  }

  // --- Walk files ---
  const allFiles = walkTrackedFiles(repoPath);
  // Exclude the deny-list file itself if it lives inside the repo.
  const absDeny = path.resolve(resolvedDeny);
  const files = allFiles.filter((f) => path.resolve(path.join(repoPath, f)) !== absDeny);

  const rules = denyList.rules;

  for (const file of files) {
    const abs = path.join(repoPath, file);
    if (isBinaryFile(abs)) {
      report.skippedBinary++;
      continue;
    }
    let text;
    try {
      text = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    const result = scanText(text, rules, file);
    for (const m of result.matches) {
      report.findings.push({ file: m.file, line: m.line, kind: m.kind });
    }
    report.allowed += result.stats.dismissedByAllow;
  }

  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');

  const hasFindings = report.findings.length > 0;
  const exitCode = hasFindings ? 1 : 0;

  console.log(
    `scan: ${report.findings.length} findings, ${report.allowed} allowed, ${report.skippedBinary} binary skipped.`
  );
  for (const f of report.findings) {
    console.log(`${f.file}:${f.line}:${f.kind}`);
  }

  return { report, exitCode };
}

// ---------------------------------------------------------------------------
// Core: mask
// ---------------------------------------------------------------------------

function mask({ path: repoPath, dryRun, denyListPath, ownerIds }) {
  const resolvedDeny = denyListPath || resolveDenyListPath();

  // No deny-list → no-op, write nothing.
  if (!resolvedDeny) {
    console.log(`mask: no deny-list configured — no-op.`);
    return { exitCode: 0 };
  }

  let denyList;
  try {
    denyList = loadDenylist(resolvedDeny);
  } catch (err) {
    console.error(`client-scan: deny-list load error: ${err.message}`);
    return { exitCode: 2, error: err };
  }

  if (!denyList.present || denyList.rules.length === 0) {
    console.log(`mask: deny-list empty or absent — no-op.`);
    return { exitCode: 0 };
  }

  // Authorship check.
  const ownerSet = ownerIds instanceof Set ? ownerIds : new Set(Array.from(ownerIds || []));
  if (ownerSet.size > 0) {
    const authored = isOwnerAuthored({ repoPath, ownerIds: ownerSet });
    if (!authored) {
      console.log(`mask: ${repoPath} skipped (not owner-authored).`);
      return { exitCode: 0 };
    }
  }

  const allFiles = walkTrackedFiles(repoPath);
  const absDeny = path.resolve(resolvedDeny);
  const files = allFiles.filter((f) => path.resolve(path.join(repoPath, f)) !== absDeny);
  const rules = denyList.rules;

  let totalReplacements = 0;

  for (const file of files) {
    const abs = path.join(repoPath, file);
    if (isBinaryFile(abs)) continue;
    let text;
    try {
      text = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }

    const result = scanText(text, rules, file);
    if (result.matches.length === 0) continue;

    // Build replacements: process from end to start so offsets stay valid.
    const replacements = result.matches.map((m) => ({
      start: m.start,
      end: m.end,
      placeholder: m.placeholder,
    }));
    replacements.sort((a, b) => b.start - a.start);

    let modified = text;
    for (const r of replacements) {
      modified = modified.slice(0, r.start) + r.placeholder + modified.slice(r.end);
    }

    const count = replacements.length;
    totalReplacements += count;

    if (dryRun) {
      console.log(`${file}: ${count} replacement(s)`);
      continue;
    }

    // Atomic write: temp file in the same directory, then rename.
    const dir = path.dirname(abs);
    const base = path.basename(abs);
    const tmp = path.join(dir, `.tmp-${base}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
    try {
      fs.writeFileSync(tmp, modified, 'utf8');
      // Preserve original file mode if readable.
      try {
        const st = fs.statSync(abs);
        fs.chmodSync(tmp, st.mode);
      } catch {
        // ignore
      }
      fs.renameSync(tmp, abs);
    } catch (err) {
      // Clean up temp on failure.
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore
      }
      console.error(`mask: failed to write ${abs}: ${err.message}`);
      return { exitCode: 2, error: err };
    }

    console.log(`${file}: ${count} replacement(s)`);
  }

  console.log(`mask: ${totalReplacements} total replacement(s) across all files.`);
  return { exitCode: 0 };
}

// ---------------------------------------------------------------------------
// CLI entry
// ---------------------------------------------------------------------------

function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error('Usage:');
    console.error('  node scripts/client-scan.js scan  <repo-path> --report <report-path>');
    console.error('  node scripts/client-scan.js mask  <repo-path> [--dry-run]');
    process.exit(2);
  }

  const command = args[0];

  if (command === 'scan') {
    const repoIdx = args.indexOf('scan') + 1;
    const repoPath = args[repoIdx];
    const reportIdx = args.indexOf('--report');
    if (!repoPath) {
      console.error('scan: missing <repo-path>');
      process.exit(2);
    }
    if (reportIdx === -1) {
      console.error('scan: --report <report-path> is required');
      process.exit(2);
    }
    const reportPath = args[reportIdx + 1];

    // Guard: report path must not be inside the scanned repo.
    const absRepo = path.resolve(repoPath);
    const absReport = path.resolve(reportPath);
    if (absReport.startsWith(absRepo + path.sep)) {
      console.error(`scan: report path must not be inside the scanned repo`);
      process.exit(2);
    }

    const { exitCode } = scan({ path: repoPath, reportPath });
    process.exit(exitCode);
  }

  if (command === 'mask') {
    const repoIdx = args.indexOf('mask') + 1;
    const repoPath = args[repoIdx];
    const dryRun = args.includes('--dry-run');
    if (!repoPath) {
      console.error('mask: missing <repo-path>');
      process.exit(2);
    }
    const { exitCode } = mask({ path: repoPath, dryRun });
    process.exit(exitCode);
  }

  console.error(`Unknown command: ${command}`);
  process.exit(2);
}

if (require.main === module) {
  main();
}

module.exports = { scan, mask, resolveDenyListPath, isOwnerAuthored };
