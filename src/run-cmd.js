'use strict';

// Shell command runner for the unattended pipeline.
//
// Contract (modelled on aider's run_cmd, minus the interactive/TTY and Windows
// parts): runCmd(command, opts) resolves to { exitCode, output } and never
// rejects. Every failure path resolves with a non-zero exitCode and a message.

const fs = require('node:fs');
const { spawn } = require('node:child_process');

const TIMEOUT_EXIT_CODE = 124;

/**
 * Run a shell command, collecting stdout and stderr into one ordered output.
 *
 * @param {string} command Command string, run as `/bin/sh -c <command>`.
 * @param {object} [opts]
 * @param {string} [opts.cwd] Working directory. Must exist and be a directory.
 * @param {number} [opts.timeoutMs] Per-command deadline. On expiry the whole
 *   process group is killed, a timeout note is appended to the output, and the
 *   result exitCode is 124.
 * @param {string} [opts.logPath] If given, every output chunk is also streamed to this file.
 * @param {(chunk: string) => void} [opts.onChunk] Optional callback per output chunk.
 * @returns {Promise<{exitCode: number, output: string}>}
 */
function runCmd(command, opts = {}) {
  const { cwd, timeoutMs, logPath, onChunk } = opts;

  return new Promise((resolve) => {
    if (cwd !== undefined && cwd !== null) {
      let isDir = false;
      try {
        isDir = fs.statSync(cwd).isDirectory();
      } catch (_) {
        isDir = false;
      }
      if (!isDir) {
        resolve({ exitCode: 1, output: `runCmd: cwd does not exist or is not a directory: ${cwd}` });
        return;
      }
    }

    const chunks = [];
    let logStream = null;
    let timer = null;
    let timedOut = false;
    let settled = false;

    const finish = (exitCode) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (logStream) logStream.end();
      resolve({ exitCode, output: chunks.join('') });
    };

    const record = (text) => {
      chunks.push(text);
      if (logStream) logStream.write(text);
      if (onChunk) {
        try {
          onChunk(text);
        } catch (_) {
          // A failing observer must not break the command result.
        }
      }
    };

    if (logPath) {
      logStream = fs.createWriteStream(logPath);
      logStream.on('error', () => {
        logStream = null;
      });
    }

    let child;
    try {
      child = spawn('/bin/sh', ['-c', command], {
        cwd: cwd || undefined,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      record(`runCmd: failed to launch command '${command}': ${err && err.message ? err.message : err}`);
      finish(1);
      return;
    }

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', record);
    child.stderr.on('data', record);

    child.on('error', (err) => {
      record(`runCmd: error running command '${command}': ${err.message}`);
      finish(1);
    });

    child.on('close', (code) => {
      if (timedOut) {
        finish(TIMEOUT_EXIT_CODE);
      } else {
        finish(typeof code === 'number' ? code : 1);
      }
    });

    if (typeof timeoutMs === 'number' && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        record(`\nrunCmd: command timed out after ${timeoutMs}ms and was killed\n`);
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (_) {
          try {
            child.kill('SIGKILL');
          } catch (_e) {
            // Process already gone.
          }
        }
      }, timeoutMs);
    }
  });
}

module.exports = { runCmd, TIMEOUT_EXIT_CODE };
