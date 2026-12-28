'use strict';

// Watchman trial for one project: names what changed in a directory since the stored clock.
// Runs once per start: npm run watchman-trial -- <projectDir> <clockFile> [--verify]
// Watchman is reached only through the client passed to run(); the default client calls the CLI.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const FIELDS = ['name', 'exists', 'new', 'mtime_ms'];

// One Watchman command. The command list goes in as JSON on stdin (watchman -j).
// An answer with an error field is thrown here, so no caller reads it as data.
function wm(args) {
  const out = execFileSync('watchman', ['-j'], { input: JSON.stringify(args), encoding: 'utf8' });
  let answer;
  try {
    answer = JSON.parse(out);
  } catch (err) {
    throw fromWatchman(`watchman answer is not JSON: ${out.slice(0, 200)}`);
  }
  if (answer && answer.error) throw fromWatchman(answer.error);
  return answer;
}

function fromWatchman(message) {
  const e = new Error(message);
  e.fromWatchman = true;
  return e;
}

function defaultClient() {
  return {
    version() {
      try {
        wm(['version']);
      } catch (err) {
        if (err.fromWatchman) throw err;
        const notInstalled = err.code === 'ENOENT';
        const e = new Error(notInstalled ? 'Watchman is not installed' : 'Watchman is not running');
        e.reason = notInstalled ? 'not-installed' : 'not-running';
        throw e;
      }
    },
    status() {
      const pid = wm(['get-pid']).pid ?? null;
      const roots = wm(['watch-list']).roots;
      return {
        pid,
        memory: readMemory(pid),
        start: 'not reported',
        watches: Array.isArray(roots) ? roots.length : 'not reported',
      };
    },
    // watch, not watch-project: only the folder given is watched, never a parent that holds .git.
    watchProject(dir) {
      return wm(['watch', dir]);
    },
    query(root, since) {
      const spec = { fields: FIELDS };
      if (since) spec.since = since;
      return wm(['query', root, spec]);
    },
  };
}

// Linux only: VmRSS from /proc/<pid>/status; 'not reported' when it cannot be read.
function readMemory(pid) {
  if (!pid) return 'not reported';
  try {
    const m = /^VmRSS:\s+(\d+ kB)/m.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
    return m ? m[1] : 'not reported';
  } catch (err) {
    return 'not reported';
  }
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

// The listing saved beside the clock: the state of the folder when that clock was taken.
function listingPath(clockFile) {
  return `${clockFile}.listing.json`;
}

function readListing(file) {
  if (!fs.existsSync(file)) return null;
  try {
    return new Map(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (err) {
    return null;
  }
}

function writeListing(file, listing) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify([...listing]));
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

function checkAnswer(answer) {
  if (answer && answer.error) throw new Error(answer.error);
  return answer;
}

function run({ projectDir, clockFile, client = defaultClient(), verify = false }) {
  const lines = [];
  const say = (s) => lines.push(s);
  const fsCounts = { readdir: 0, stat: 0 };
  const result = (status, io = null) => ({ status, lines, fsCounts, io });
  const listingFile = listingPath(clockFile);

  try {
    client.version();
  } catch (err) {
    say(err.message);
    return result(1);
  }

  try {
    const info = checkAnswer(client.status());
    say(`pid: ${info.pid ?? 'not reported'}`);
    say(`memory: ${info.memory}`);
    say(`start: ${info.start}`);
    say(`watches: ${info.watches}`);
    const watch = checkAnswer(client.watchProject(projectDir));
    const root = watch.watch || projectDir;
    const stored = readClock(clockFile);
    // Taken before the query, so it describes the state the new clock will stand for.
    const snapshot = verify || !stored ? listFully(projectDir, fsCounts) : null;
    const ioBefore = verify ? readIoBytes(info.pid) : null;
    const res = checkAnswer(client.query(root, stored ? stored.clock : undefined));
    const ioAfter = verify ? readIoBytes(info.pid) : null;
    const io = verify && ioBefore !== null && ioAfter !== null ? { queryReadBytes: ioAfter - ioBefore } : null;

    const lost = !stored || res.is_fresh_instance === true;
    let listing = snapshot;
    if (lost) {
      listing = snapshot ?? listFully(projectDir, fsCounts);
      say(`clock lost: full listing taken (${listing.size} records)`);
    } else {
      for (const f of res.files) say(describe(f));
      if (verify) {
        const previous = readListing(listingFile);
        if (!previous) {
          say('missed changes: not checked, no listing saved by the previous run');
        } else {
          const reported = new Set(res.files.flatMap((f) => [f.name, f.renamed_from].filter(Boolean)));
          const missed = diffListings(previous, snapshot).filter((n) => !reported.has(n));
          say(`missed changes against saved listing: ${missed.length}`);
          for (const n of missed) say(`missed: ${n}`);
        }
      }
    }

    // Listing first, then clock. A run without a listing removes the old one, so a later
    // check never compares against a state that is older than the stored clock.
    if (listing) writeListing(listingFile, listing);
    else fs.rmSync(listingFile, { force: true });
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
