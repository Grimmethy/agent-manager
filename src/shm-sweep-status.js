'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Read the last non-empty line of a ledger file (up to 4096 bytes from the end).
 *
 * Returns null if the file does not exist (ENOENT).
 * Throws on parse errors in the last line.
 *
 * @param {string} ledgerPath - Absolute path to the ledger file.
 * @returns {{ lastRun: number | null, removed: number } | null}
 */
function readLastLedgerLine(ledgerPath) {
  let stats;
  try {
    stats = fs.statSync(ledgerPath);
  } catch (err) {
    if (err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }

  const fileSize = stats.size;
  const readSize = Math.min(4096, fileSize);
  const offset = Math.max(0, fileSize - readSize);

  const buffer = fs.readFileSync(ledgerPath, {
    encoding: 'utf8',
    start: offset,
    end: fileSize - 1,
  });

  const lines = buffer.split('\n');
  // Filter out empty lines and take the last one
  const nonEmptyLines = lines.filter((line) => line.trim().length > 0);
  const lastLine = nonEmptyLines[nonEmptyLines.length - 1];

  if (!lastLine) {
    return null;
  }

  const parsed = JSON.parse(lastLine);
  return {
    lastRun: parsed.timestamp ?? null,
    removed: parsed.removed,
  };
}

/**
 * Get inode statistics for a mount point.
 *
 * @param {string} [mount='/dev/shm'] - Path to the mount point.
 * @returns {{ inodesTotal: number | null, inodesFree: number | null }}
 */
function shmInodeStats(mount = '/dev/shm') {
  try {
    const stat = fs.statfsSync(mount);
    return {
      inodesTotal: stat.files,
      inodesFree: stat.ffree,
    };
  } catch (err) {
    return {
      inodesTotal: null,
      inodesFree: null,
    };
  }
}

module.exports = {
  readLastLedgerLine,
  shmInodeStats,
};
