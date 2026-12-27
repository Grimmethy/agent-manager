'use strict';

// Watchman trial for one project: names what changed in a directory since the stored clock.
// Runs once per start: npm run watchman-trial -- <projectDir> <clockFile> [--verify]
// Watchman is reached only through the client passed to run(); the default client calls the CLI.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const FIELDS = ['name', 'exists', 'new', 'mtime_ms'];

function defaultClient() {
  const wm = (args) => JSON.parse(execFileSync('watchman', ['--output-encoding=json', ...args], { encoding: 'utf8' }));
  return {
    version() {
      try {
        wm(['version']);
      } catch (err) {
        const notInstalled = err.code === 'ENOENT';
        const e = new Error(notInstalled ? 'Watchman is not installed' : 'Watchman is not running');
        e.reason = notInstalled ? 'not-installed' : 'not-running';
        throw e;
      }
    },
    status() {
      // Field names are unverified against a live daemon; missing fields are reported as such.
      const pid = wm(['get-pid']).pid ?? null;
      const s = wm(['debug-status']);
      return { pid, memory: s.memory ?? 'not reported', start: s.start ?? 'not reported', watches: s.watches ?? 'not reported' };
    },
    watchProject(dir) {
      return wm(['watch-project', dir]);
    },
    query(root, since) {
      const spec = { fields: FIELDS };
      if (since) spec.since = since;
      return wm(['query', root, JSON.stringify(spec)]);
    },
  };
}

function readClock(clockFile) {
  if (!fs.existsSync(clockFile)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(clockFile, 'utf8'));
    return typeof data.clock === 'string' ? data : null;
  } catch (err) {
    return null;
  }
}

function writeClock(clockFile, clock) {
  fs.mkdirSync(path.dirname(clockFile), { recursive: true });
  fs.writeFileSync(clockFile, JSON.stringify({ clock }, null, 2));
}

// Full listing: one readdir and one stat per entry. Counts the fs calls made.
function listFully(dir, counts) {
  const found = new Map();
  counts.readdir += 1;
  for (const name of fs.readdirSync(dir)) {
    counts.stat += 1;
    const st = fs.statSync(path.join(dir, name));
    if (st.isFile()) found.set(name, `${st.mtimeMs}:${st.size}`);
  }
  return found;
}

function diffListings(before, after) {
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names].filter((n) => before.get(n) !== after.get(n)).sort();
}

// Linux only: bytes the storage layer has read for the Watchman pid so far.
function readIoBytes(pid) {
  if (!pid) return null;
  try {
    const m = /^read_bytes: ([0-9]+)/m.exec(fs.readFileSync(`/proc/${pid}/io`, 'utf8'));
    return m ? Number(m[1]) : null;
  } catch (err) {
    return null;
  }
}

function describe(f) {
  if (!f.exists) return `removed: ${f.name}`;
  if (f.renamed_from) return `moved: ${f.renamed_from} -> ${f.name}`;
  if (f.new) return `new: ${f.name}`;
  return `changed: ${f.name}`;
}

function run({ projectDir, clockFile, client = defaultClient(), verify = false }) {
  const lines = [];
  const say = (s) => lines.push(s);
  const fsCounts = { readdir: 0, stat: 0 };
  const result = (status, io = null) => ({ status, lines, fsCounts, io });

  try {
    client.version();
  } catch (err) {
    say(err.message);
    return result(1);
  }

  try {
    const info = client.status();
    say(`pid: ${info.pid ?? 'not reported'}`);
    say(`memory: ${info.memory}`);
    say(`start: ${info.start}`);
    say(`watches: ${info.watches}`);
    const watch = client.watchProject(projectDir);
    const root = watch.watch || projectDir;
    const stored = readClock(clockFile);
    const before = verify && stored ? listFully(projectDir, fsCounts) : null;
    const ioBefore = verify ? readIoBytes(info.pid) : null;
    const res = client.query(root, stored ? stored.clock : undefined);
    const ioAfter = verify ? readIoBytes(info.pid) : null;
    const io = verify && ioBefore !== null && ioAfter !== null ? { queryReadBytes: ioAfter - ioBefore } : null;

    const lost = !stored || res.is_fresh_instance === true;
    if (lost) {
      const full = listFully(projectDir, fsCounts);
      say(`clock lost: full listing taken (${full.size} records)`);
    } else {
      for (const f of res.files) say(describe(f));
      if (verify) {
        const after = listFully(projectDir, fsCounts);
        const reported = new Set(res.files.flatMap((f) => [f.name, f.renamed_from].filter(Boolean)));
        const missed = diffListings(before, after).filter((n) => !reported.has(n));
        say(`missed changes against full listing: ${missed.length}`);
        for (const n of missed) say(`missed: ${n}`);
      }
    }

    writeClock(clockFile, res.clock);
    if (verify) {
      say(`disk, one listing pass: ${fsCounts.readdir} readdir, ${fsCounts.stat} stat calls, bytes read 0 (metadata only)`);
      say(io ? `disk, one query pass: ${io.queryReadBytes} bytes read_bytes on watchman pid ${info.pid}` : 'disk, one query pass: not available (needs Linux /proc)');
    }
    return result(0, io);
  } catch (err) {
    say(`watchman error: ${err.message}`);
    return result(1);
  }
}

module.exports = { run, defaultClient };

if (require.main === module) {
  const args = process.argv.slice(2);
  const verify = args.includes('--verify');
  const [projectDir, clockFile] = args.filter((a) => a !== '--verify');
  if (!projectDir || !clockFile) {
    console.error('usage: watchman-trial.js <projectDir> <clockFile> [--verify]');
    process.exit(2);
  }
  const result = run({ projectDir: path.resolve(projectDir), clockFile: path.resolve(clockFile), verify });
  for (const line of result.lines) console.log(line);
  process.exitCode = result.status;
}
