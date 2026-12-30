'use strict';
// Waits for running drains to exit (step 1 of 3 of the forge-mode pause chain).
// The wait set is built from drain-<name>.pid files in pidDir (the layout written by
// src/drain-registry.js). Liveness comes only from io.processAlive(pid), and the set is
// re-checked on each io.watchDir(pidDir, cb) event. One one-shot timer of timeoutMs bounds
// the wait. This module only reads pidDir: it never signals a process or deletes a pidfile.
// Standard library only; io is injected so tests never read real processes or /proc.

const fs = require('node:fs');
const path = require('node:path');

const DRAIN_PIDFILE = /^drain-(.+)\.pid$/;
const PID_TEXT = /^[1-9]\d*$/;

function secs(ms) {
  return Math.round(ms / 1000);
}

// Returns [{ name, pid }] for every drain pidfile whose pid is alive. Garbled or unreadable
// pidfiles are skipped as stale, with one visible line per name via note().
// A readdir failure throws, so the caller rejects instead of reporting an empty set.
function readRunning(io, pidDir, note) {
  const running = [];
  for (const file of fs.readdirSync(pidDir).sort()) {
    const m = DRAIN_PIDFILE.exec(file);
    if (!m) continue;
    const name = m[1];
    let text;
    try {
      text = fs.readFileSync(path.join(pidDir, file), 'utf8').trim();
    } catch {
      note(name, `skipping unreadable drain pidfile ${name}`);
      continue;
    }
    if (!PID_TEXT.test(text)) {
      note(name, `skipping garbled drain pidfile ${name}`);
      continue;
    }
    const pid = Number(text);
    if (io.processAlive(pid)) running.push({ name, pid });
  }
  return running;
}

/**
 * @param {{processAlive: (pid:number)=>boolean, watchDir: (dir:string, cb:()=>void)=>(()=>void)}} io
 * @param {{pidDir: string, timeoutMs: number, onProgress?: (line:string)=>void}} opts
 * @returns {Promise<{done: boolean, lines: string[], stillRunning: string[]}>}
 */
function waitForDrains(io, { pidDir, timeoutMs, onProgress = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    const lines = [];
    const skipped = new Set();
    const started = Date.now();
    const elapsed = () => secs(Date.now() - started);
    let settled = false;
    let timer = null;
    let closer = null;
    let lastKey = null;

    const emit = (line) => {
      lines.push(line);
      onProgress(line);
    };
    const note = (name, line) => {
      if (skipped.has(name)) return;
      skipped.add(name);
      emit(line);
    };
    // Runs the close step exactly once, on every exit path (finally semantics).
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (closer) {
        try { closer(); } catch { /* closing a watcher must not hide the result */ }
      }
      fn(value);
    };
    const guard = (fn) => {
      if (settled) return;
      try { fn(); } catch (err) { settle(reject, err); }
    };
    const describe = (running) =>
      running.map((r) => `${r.name} (pid ${r.pid}, ${elapsed()}s elapsed)`).join(', ');

    const check = () => {
      const running = readRunning(io, pidDir, note);
      if (running.length === 0) {
        emit(`all drains and sweeps have exited after ${elapsed()}s`);
        settle(resolve, { done: true, lines, stillRunning: [] });
        return;
      }
      const key = running.map((r) => r.name).join(',');
      if (key !== lastKey) {
        lastKey = key;
        emit(`waiting for ${running.length} program(s): ${describe(running)}`);
      }
    };

    // Arm the watch first so no change is missed between the first check and the watch.
    try {
      closer = io.watchDir(pidDir, () => guard(check));
    } catch (err) {
      settle(reject, err);
      return;
    }
    timer = setTimeout(() => guard(() => {
      const running = readRunning(io, pidDir, note);
      if (running.length === 0) {
        emit(`all drains and sweeps have exited after ${elapsed()}s`);
        settle(resolve, { done: true, lines, stillRunning: [] });
        return;
      }
      const names = running.map((r) => r.name);
      emit(`timed out after ${secs(timeoutMs)}s; still running: ${names.join(', ')}`);
      settle(resolve, { done: false, lines, stillRunning: names });
    }), timeoutMs);

    guard(check);
  });
}

module.exports = { waitForDrains };
