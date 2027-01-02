'use strict';

// The single owner of local-model (GPU) access. Every lane that calls the resident model
// -- worker draft, reviewer vote, chat/Discuss turn -- goes through here instead of each
// re-deriving "may I run now?" from six advisory files on its own unsynchronised tick
// (see the "Worker Queue Under One GPU" analysis). The arbiter is built ON TOP of
// single-flight-lock.js's kernel flock (still the real mutual exclusion); what it adds:
//
//   1. PRIORITY CLASSES. critical > interactive > review > draft > audit. A waiter goes only when nobody holds the GPU, no HIGHER class waits and it is the
//      earliest of its OWN class; lower classes yield. Critical = the request names it or AGENT_MANAGER_GPU_CLASS=critical is set; it never interrupts
//      running work.
//   2. CROSS-PROCESS CANCELLATION. cancelBelow(cls) marks every lower-class ticket
//      `cancelRequested` and SIGKILLs any that is actively holding; the holder's daemon
//      requeues its task. This replaces _preempt_pipeline_for_chat's heartbeat/pidfile/
//      mtime archaeology with one call.
//   3. ONE VIEW. status() reads every ticket -> who holds, who waits, per class. The
//      dashboard reads this instead of stitching .model-locks + heartbeats + pidfiles.
//
// Tickets are files under <instancesDir>/.gpu-tickets<.key>/ -- same filesystem-durable
// discipline as queue/ and instances/. A ticket is <seq-ms>.<pid>.<rand>.json holding
// { pid, cls, taskId, phase, startedAt, holding, cancelRequested }, re-touched by its
// owner every REFRESH_MS; one not refreshed within TICKET_STALE_MS (or whose pid is gone)
// is swept by any reader.
//
// Retires: single-flight-lock.js's .discuss-waiting marker protocol + AGENT_MANAGER_
// PRIORITY_HOLDER, the FIFO-ticket duplication in agent-manager-common.sh /
// single_flight_lock.py, and the body of _preempt_pipeline_for_chat.
//
// lockKey vs model (2026-09-08, Grimmethy: "fix worker-1" -- root-caused live: worker-1's
// qwen2.5:3b calls hit OLLAMA_TIMEOUT dozens of times in a row while worker-reasoning's
// qwen3.8:27b-q4_K_M generated concurrently on the SAME physical GPU, 96% util). Every
// ticket/lock function below defaults its serialization key to `model` -- deliberate,
// 2026-08-25 (see single-flight-lock.js's own header): two DIFFERENT models were made to
// stop serializing against each other at all, on the assumption that once both fit in
// resident VRAM (OLLAMA_MAX_LOADED_MODELS=2) they don't meaningfully contend. Confirmed
// FALSE under real sustained load: concurrent generation on one physical GPU is COMPUTE-
// bound, not just VRAM-bound, and a light model can be starved into hard timeouts by a
// heavy one regardless of which two models they are. `lockKey`, when a caller passes it,
// overrides `model` as the actual serialization key while `model` is still stored/shown
// as ticket metadata -- local-draft.js's two draft-class call sites now pass the resolved
// Ollama ENDPOINT (OLLAMA_URL) as lockKey, so any two local models sharing that one
// endpoint correctly serialize against each other again, while a call to a genuinely
// separate endpoint (e.g. the P40 VM's AGENT_MANAGER_P40_OLLAMA_URL) still runs fully
// independently, unaffected. Every caller that omits lockKey keeps today's per-model
// behavior unchanged (interactive chat, holdPlace, the CLI's cancel-below/status).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const sfl = require('./single-flight-lock.js');
const memGuard = require('./mem-guard.js');

// Compat shim (2026-09-02): the bash reviewer (agent-manager-common.sh) still checks
// single-flight-lock.js's .discuss-waiting/ markers to yield for a user-interactive
// waiter. Until the reviewer moves onto the arbiter, an `interactive`-class ticket also
// (critical too) drops one of those markers so that check keeps working with no bash change. Remove this
// shim (and the bash check) in the stage that migrates the reviewer.
//
// The marker MUST be re-touched well inside single-flight-lock.js's DISCUSS_MARKER_FRESH_MS
// (15s) window, or the bash lane sees it go stale between touches and grabs the lock anyway
// -- caught live 2026-09-02: a REFRESH_MS (20s) re-touch left a 5s stale gap every cycle and
// the looping reviewer escaped through it, starving the chat turn. Own a dedicated 5s
// refresher here (matching single_flight_lock.py's priority_marker thread) rather than
// riding the caller's slower ticket-touch interval.
const COMPAT_REFRESH_MS = 5_000;
function interactiveCompatMarker(instancesDir, cls) {
  if (cls !== 'interactive' && cls !== 'critical') return { refresh() {}, remove() {} };
  let m = null;
  try { m = sfl.dropPriorityMarker(instancesDir); } catch (err) { console.warn('interactiveCompatMarker: dropPriorityMarker failed:', err); m = null; }
  const iv = m ? setInterval(() => {
    try { sfl.refreshPriorityMarker(m); } catch (err) { console.warn('interactiveCompatMarker: refreshPriorityMarker (interval) failed:', err); }
  }, COMPAT_REFRESH_MS) : null;
  if (iv && typeof iv.unref === 'function') iv.unref();
  return {
    refresh() { try { if (m) sfl.refreshPriorityMarker(m); } catch (err) { console.warn('interactiveCompatMarker: refreshPriorityMarker (refresh) failed:', err); } },
    remove() {
      if (iv) clearInterval(iv);
      try { if (m) sfl.removePriorityMarker(m); } catch { /* gone */ }
    },
  };
}

const CLASS_RANK = Object.freeze({ critical: -1, interactive: 0, review: 1, draft: 2, audit: 3, direct: 4 });
const DEFAULT_CLASS = 'draft';

const TICKETS_DIRNAME = '.gpu-tickets';
const POLL_MS = 400;                 // how often a waiter re-checks the ticket field
const TICKET_STALE_MS = 90_000;      // a ticket not re-touched in this long is abandoned
const REFRESH_MS = 20_000;           // holder/waiter re-touches its own ticket this often
const CANCEL_KILL_GRACE_MS = 1500;   // after marking cancelRequested, wait this long for a
                                     // cooperative exit before SIGKILL

function overallTimeoutMs() {
  const s = Number(process.env.SINGLE_FLIGHT_LOCK_TIMEOUT_SECS);
  return (Number.isFinite(s) && s > 0 ? s : 600) * 1000;
}

function classRank(cls) {
  return Object.prototype.hasOwnProperty.call(CLASS_RANK, cls) ? CLASS_RANK[cls] : CLASS_RANK[DEFAULT_CLASS];
}
const effectiveClass = (cls) => (process.env.AGENT_MANAGER_GPU_CLASS === 'critical' ? 'critical' : cls); // set for one critical task's run

// Same key-suffix scheme single-flight-lock.js uses, so the ticket dir and the lockfile
// for a given key stay side by side and consistently named. `key` is the resolved
// serialization key (lockKey when a caller passes one, else the bare model name -- see
// this file's own header for why those can now differ).
function keySuffix(key) {
  if (!key) return '';
  return '.' + String(key).replace(/[^A-Za-z0-9._-]+/g, '_');
}

function ticketsDir(instancesDir, key) {
  return path.join(instancesDir, TICKETS_DIRNAME + keySuffix(key));
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function safeUnlink(fp) {
  try { fs.unlinkSync(fp); } catch { /* raced / already gone */ }
}

function parseSeq(name) {
  const m = /^(\d+)\./.exec(name);
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}

function readTicket(fp) {
  try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { return null; }
}

function writeTicketAtomic(fp, data) {
  const tmp = `${fp}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, fp);
}

// Every live ticket for this key (fresh mtime + live pid), oldest seq first. Sweeps the
// abandoned ones it passes -- any reader keeps the dir clean, same as
// single-flight-lock.js's sweepStaleTickets.
function liveTickets(instancesDir, key) {
  const dir = ticketsDir(instancesDir, key);
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const now = Date.now();
  const out = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const fp = path.join(dir, name);
    let st;
    try { st = fs.statSync(fp); } catch { continue; }
    const t = readTicket(fp);
    if (!t || !t.pid) { safeUnlink(fp); continue; }
    if (now - st.mtimeMs > TICKET_STALE_MS || !pidAlive(t.pid)) { safeUnlink(fp); continue; }
    out.push({ ...t, _name: name, _fp: fp, _seq: parseSeq(name) });
  }
  out.sort((a, b) => a._seq - b._seq);
  return out;
}

function touch(fp) {
  try { const now = new Date(); fs.utimesSync(fp, now, now); } catch { /* gone */ }
}

function patchTicket(fp, patch) {
  const cur = readTicket(fp);
  if (!cur) return;
  try { writeTicketAtomic(fp, { ...cur, ...patch }); } catch (err) { console.warn(`[gpu-arbiter] ticket write failed (best-effort, continuing) fp=${fp} state=${JSON.stringify({ ...cur, ...patch }).slice(0, 200)} err=${err.message}`); }
}
function nowIso() { return new Date().toISOString(); }

// Synchronous sleep -- this module blocks the calling process by design, same as
// single-flight-lock.js. Atomics.wait on a throwaway shared buffer that is never notified
// just times out after `ms`.
function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ms));
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* spin fallback if SharedArrayBuffer is unavailable */ }
  }
}

// ---- the primary API --------------------------------------------------------------------

// The wait-for-our-turn loop, extracted from acquire so its five exit/continue paths can
// be unit-tested in isolation (mock ticket dir + controlled Date.now/pidAlive) without
// exercising the flock/compat lifecycle that follows. Body is verbatim from the old
// inline loop: (1) deadline -> safeUnlink + timeout throw,
// (2) sweep re-write + continue, (3) cancelRequested -> cleanup + marked throw,
// (4) no higher-rank ticket and no earlier same-rank peer -> break. Returns void on
// success; throws on timeout or cancellation. All ticket fields (fp, name, myRank,
// mySeqNum, key, cls, taskId, phase, model) are read from the ticket object.
function waitForSlot(ticket, instancesDir, { deadline }) {
  const { fp, name, myRank, mySeqNum, key, cls, taskId, phase, model } = ticket;
  try {
    while (true) {
      if (Date.now() >= deadline) {
        safeUnlink(fp);
        throw new Error(`gpu-arbiter: '${cls}' ticket for '${key || '(default)'}' timed out waiting to reach the head of the queue`);
      }
      touch(fp);
      const tickets = liveTickets(instancesDir, key);
      const mine = tickets.find((t) => t._name === name);
      if (!mine) {
        // our ticket was swept (we were too slow to re-touch, or a clock jump) -- re-add.
        writeTicketAtomic(fp, { pid: process.pid, cls, taskId, phase, model, startedAt: nowIso(), holding: false, cancelRequested: false });
        continue;
      }
      if (mine.cancelRequested) {
        safeUnlink(fp);
        const err = new Error('gpu-arbiter: cancelled while waiting');
        err.gpuArbiterCancelled = true;
        throw err;
      }
      const higherExists = tickets.some((t) => t._name !== name && t.pid !== process.pid && (t.holding || classRank(t.cls) < myRank)); // a holder too: never queue in the flock
      // A ticket owned by THIS pid at our own class (typically a holdPlace() place-holder
      // for a chat tool loop, or a re-added ticket after a sweep) is not a competitor --
      // this process already has its spot.
      const earlierPeer = tickets.some((t) => t._name !== name && t.pid !== process.pid
        && classRank(t.cls) === myRank && t._seq < mySeqNum);
      if (!higherExists && !earlierPeer) break;
      sleepSync(POLL_MS);
    }
  } catch (err) {
    safeUnlink(fp);
    throw err;
  }
}

// True when `dir` resolves to os.tmpdir(), /tmp or /dev/shm, or to a folder under one of them.
// The separator check stops a sibling such as /tmpfoo from matching /tmp.
function inTempDir(dir) {
  const d = path.resolve(String(dir));
  return [os.tmpdir(), '/tmp', '/dev/shm'].some((root) => {
    const r = path.resolve(root);
    return d === r || d.startsWith(r + path.sep);
  });
}

// Under the test runner (NODE_TEST_CONTEXT set), ticket folders may only be created in a temp folder.
// Any other folder is refused before it is made, so a test cannot leave real ticket state behind.
function assertNotRealLineUnderTest(instancesDir) {
  if (!process.env.NODE_TEST_CONTEXT) return;
  if (inTempDir(instancesDir)) return;
  throw new Error(`gpu-arbiter: ticket folder ${path.resolve(String(instancesDir))} refused inside a test run (use a temp folder)`);
}

// Register a ticket and block (busy-wait with sleeps, like single-flight-lock.js -- this
// whole module blocks the calling process by design) until this ticket may proceed:
// no higher-priority-class ticket exists, and this is the earliest ticket of its own
// class. Then acquire the underlying flock. Returns a handle:
//   { release(), cancelled: () => boolean, ticketPath }
// The caller MUST call handle.release() (use withGpu() to make that automatic). While
// holding, a background interval re-touches the ticket and, if cancelRequested lands,
// invokes onCancel() exactly once -- the caller wires that to abort its model call.
function createTicket(instancesDir, { cls, key, model, taskId, phase, oneCall }) {
  assertNotRealLineUnderTest(instancesDir);
  const dir = ticketsDir(instancesDir, key);
  fs.mkdirSync(dir, { recursive: true });

  const myRank = classRank(cls);
  const seq = String(Date.now()).padStart(16, '0');
  const name = `${seq}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.json`;
  const fp = path.join(dir, name);
  const mySeqNum = Number(seq);

  writeTicketAtomic(fp, {
    pid: process.pid, cls, taskId, phase, model,
    startedAt: nowIso(), holding: false, cancelRequested: false, ...(oneCall ? { oneCall: true } : {}),
  });

  return { fp, name, myRank, mySeqNum, dir, key, cls, model, taskId, phase };
}

// This pid already has its spot for this key: a place ticket (holdPlace) or a ticket it is HOLDING right now (an outer withGpu around a
// call that takes its own per-call ticket, e.g. runPlanWithTools inside a draft pass). A place counts only in an equal or higher class. Waiting in the queue
// then would deadlock: the outer holder keeps the flock while the inner waits behind a higher-class waiter that itself waits for the flock.
// The tickets alone do not show every holder: withLock (a draft pass) takes the flock without a ticket, and a ticket that waited more than
// TICKET_STALE_MS for the flock was swept (a hygiene sweep). So the lock's own in-process record is asked first (2026-12-30: the card idled 76% of 39 minutes).
function shouldSkipWait(instancesDir, key, myRank) {
  if (sfl.heldHere(instancesDir, key)) return true;
  return liveTickets(instancesDir, key).some(
    (t) => t.pid === process.pid && (t.holding || (t.place && classRank(t.cls) <= myRank)),
  );
}

// Take the real mutex after winning the ticket queue: create the compat marker FIRST,
// then acquire the flock; if the flock fails, undo the marker and unlink the ticket
// before rethrowing. On success, mark the ticket as holding and hand back both handles.
function acquireFlockWithCompat(instancesDir, key, cls, fp, holder) {
  const compat = interactiveCompatMarker(instancesDir, cls);
  let flockHandle;
  try {
    flockHandle = sfl.acquire(instancesDir, key, { skipPriorityBackoff: true, rank: classRank(cls), holder });
  } catch (err) {
    compat.remove();
    safeUnlink(fp);
    throw err;
  }
  patchTicket(fp, { holding: true });
  return { flockHandle, compat };
}

// Acquire the GPU for `model` (or `lockKey` if provided) by registering a ticket,
// waiting for the queue, then taking the underlying flock. Returns a handle:
//   {
//     release(),               // release the flock and unlink the ticket
//     cancelled: () => boolean,// true once cancelRequested has landed
//     ticketPath: string,      // absolute path to this ticket's .json file
//     ticketId: string,        // ticket filename without the .json extension
//   }
// The caller MUST call handle.release() (use withGpu() to make that automatic). While
// holding, a background interval re-touches the ticket and, if cancelRequested lands,
// invokes onCancel() exactly once -- the caller wires that to abort its model call.
function acquire(instancesDir, { cls = DEFAULT_CLASS, model, lockKey, taskId = null, phase = null, onCancel = null, oneCall = false } = {}) {
  // lockKey overrides model as the actual serialization key when a caller passes one
  // (see this file's own header) -- model is still carried on the ticket as metadata.
  const key = lockKey || model; cls = effectiveClass(cls);
  const ticket = createTicket(instancesDir, { cls, key, model, taskId, phase, oneCall });
  const { fp, name, myRank } = ticket;
  const ticketId = name.replace(/\.json$/, '');

  // If this pid already holds a place ticket (holdPlace) of equal-or-higher priority for
  // this key, FIFO position is already reserved -- an inner per-turn acquire must not
  // re-queue behind peers that arrived AFTER the place (that would deadlock: the place
  // blocks those peers, and those peers would block this turn). Skip the wait loop; the
  // real flock still serialises the actual model call.
  const holdsPlace = shouldSkipWait(instancesDir, key, myRank);

  if (!holdsPlace) {
    waitForSlot(ticket, instancesDir, { deadline: Date.now() + overallTimeoutMs() });
  }

  // At the head -- take the real mutex (compat marker + flock + ticket patch, with the
  // failure invariant, encapsulated in acquireFlockWithCompat).
  const { flockHandle, compat } = acquireFlockWithCompat(instancesDir, key, cls, fp, { cls, phase, model });

  let cancelled = false;
  let released = false;
  const watcher = setInterval(() => {
    if (released) return;
    touch(fp);
    compat.refresh();
    const cur = readTicket(fp);
    if (cur && cur.cancelRequested && !cancelled) {
      cancelled = true;
      if (typeof onCancel === 'function') {
        try { onCancel(); } catch { /* best-effort */ }
      }
    }
  }, REFRESH_MS);
  if (typeof watcher.unref === 'function') watcher.unref();

  return {
    release() {
      if (released) return;
      released = true;
      clearInterval(watcher);
      try { sfl.release(flockHandle); } catch { /* already released */ }
      compat.remove();
      safeUnlink(fp);
    },
    cancelled: () => cancelled,
    ticketPath: fp,   // for a caller that wants to WATCH its ticket for cancelRequested (scripts/gpu-arbiter-cli.js lease) and not wait for the refresh above
    ticketId,        // ticket filename sans .json -- stable across re-touches, useful as a short handle
  };
}

// acquire -> run fn -> always release. Re-throws whatever fn throws (including the
// cancellation error) after releasing.
async function withGpu(instancesDir, opts, fn) {
  const handle = acquire(instancesDir, opts);
  try {
    return await fn(handle);
  } finally {
    handle.release();
  }
}

// A place-holding ticket held across MANY separate acquire() calls -- the chat tool loop
// holds one for its whole run so a worker spawning between the loop's per-turn model
// calls still sees an interactive waiter and yields. The inner per-call acquire() sees
// this same-pid same-class earlier ticket and treats it as a peer it is already ahead of
// (earlierPeer only counts a LOWER seq, and this outer ticket has a lower seq, so...) --
// handled explicitly: an acquire() whose pid already owns an equal-or-higher-priority
// ticket skips the earlier-peer check for that ticket.
// ownerPid (2026-10-18, brain-dump 1902): the process a reservation is held FOR, when the
// holder is a stand-in -- scripts/gpu-arbiter-cli.js `hold` keeps the ticket alive on behalf
// of a non-Node runner. Metadata only: liveness still follows the ticket's own pid.
function holdPlace(instancesDir, { cls = 'interactive', model, lockKey, taskId = null, phase = 'session', ownerPid = null } = {}) {
  const key = lockKey || model; cls = effectiveClass(cls);
  const dir = ticketsDir(instancesDir, key);
  fs.mkdirSync(dir, { recursive: true });
  const seq = String(Date.now()).padStart(16, '0');
  const name = `${seq}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.hold.json`;
  const fp = path.join(dir, name);
  writeTicketAtomic(fp, { pid: process.pid, cls, taskId, phase, model, startedAt: nowIso(), holding: false, cancelRequested: false, place: true, ...(ownerPid ? { ownerPid } : {}) });
  const compat = interactiveCompatMarker(instancesDir, cls);
  const iv = setInterval(() => { touch(fp); compat.refresh(); }, REFRESH_MS);
  if (typeof iv.unref === 'function') iv.unref();
  let released = false;
  return {
    release() { if (released) return; released = true; clearInterval(iv); compat.remove(); safeUnlink(fp); },
    cancelled: () => { const t = readTicket(fp); return !!(t && t.cancelRequested); },
  };
}

// Mark every ticket whose class is strictly LOWER priority than `cls` as cancelRequested,
// and SIGKILL any that is actively holding after a short grace (the holder's daemon
// requeues its drafting task -- same net effect as the old preempt). Returns
// [{ pid, cls, taskId, action }].
function cancelBelow(instancesDir, model, cls) {
  const myRank = cls === 'critical' ? Infinity : classRank(cls); // a critical request never interrupts running work
  const affected = [];
  for (const t of liveTickets(instancesDir, model)) {
    if (classRank(t.cls) <= myRank) continue;
    // The lease of one model call (src/ollama-http.js): it ends with its answer, and the higher class is next in the line already. Killing the process would throw away
    // a whole review or sweep for one answer.
    if (t.oneCall) continue;
    patchTicket(t._fp, { cancelRequested: true });
    affected.push({ pid: t.pid, cls: t.cls, taskId: t.taskId, holding: !!t.holding });
  }
  const holders = affected.filter((a) => a.holding && a.pid !== process.pid);
  if (holders.length) {
    const wake = Date.now() + CANCEL_KILL_GRACE_MS;
    try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, CANCEL_KILL_GRACE_MS); }
    catch { while (Date.now() < wake) { /* spin */ } }
    for (const h of holders) {
      if (!pidAlive(h.pid)) { h.action = 'exited'; continue; }
      try { process.kill(h.pid, 'SIGKILL'); h.action = 'killed'; }
      catch { h.action = 'kill-failed'; }
    }
  }
  for (const a of affected) if (!a.action) a.action = a.holding ? 'kill-skipped' : 'cancel-marked';
  return affected;
}

// { holder: {...}|null, waiting: [{cls, pid, taskId, phase, seq}], reserved: [...] } for the
// dashboard. reserved (2026-10-18, brain-dump 1902) lists live place tickets (holdPlace /
// gpu-arbiter-cli.js hold): before it, a reservation was invisible here -- never `holding`,
// and filtered out of waiting -- although it blocks every lower class on the key.
function status(instancesDir, model) {
  const tickets = liveTickets(instancesDir, model);
  const holder = tickets.find((t) => t.holding) || null;
  const waiting = tickets
    .filter((t) => !t.holding && !t.place)
    .map((t) => ({ cls: t.cls, pid: t.pid, taskId: t.taskId, phase: t.phase, model: t.model, seq: t._seq }));
  const reserved = tickets
    .filter((t) => t.place)
    .map((t) => ({ cls: t.cls, pid: t.pid, ownerPid: t.ownerPid || null, taskId: t.taskId, phase: t.phase, model: t.model, startedAt: t.startedAt, seq: t._seq }));
  return {
    holder: holder ? { cls: holder.cls, pid: holder.pid, taskId: holder.taskId, phase: holder.phase, model: holder.model, startedAt: holder.startedAt } : null,
    waiting,
    reserved,
    loadGuard: loadGuardStatus(instancesDir, model),
  };
}

// ---- load gate + OOM-kill hold (2026-12-21) -----------------------------------------------------------------------------------------
// Seen live 2026-12-17 on wok: the kernel OOM-killed llama-server every ~80-100 s for over 20 minutes. About 18 GB was free, the 35b model
// peaks near 17 GB while loading, ollama restarted the server and the next caller loaded it again. Nothing remembered the kill. The
// arbiter now owns two checks that src/model-resident.js asks for (under its model-warmup lock) before it starts a load:
//   1. checkLoadFits: MemAvailable (src/mem-guard.js readMemory, injectable) against the model's configured load size, when one is set.
//   2. the kill hold: recordLoadKill stores the MemAvailable at which a load was killed. Until a later load request finds MORE than that,
//      every load request is refused with a plain reason. This is the ONE backoff and the arbiter owns it. It is not a timer: it ends on
//      the first request that finds more memory, or on recordLoadSuccess.
// The state is one small JSON file <instancesDir>/.gpu-load-guard.json { models: { <model>: { model, held, killCount, lastKillAt,
// lastKillMemAvailableMb, reason } } }, written atomically (tmp + rename). status().loadGuard shows it.
const LOAD_GUARD_FILE = '.gpu-load-guard.json';
function loadGuardPath(instancesDir) { return path.join(instancesDir, LOAD_GUARD_FILE); }

function readLoadGuard(instancesDir) {
  try {
    const j = JSON.parse(fs.readFileSync(loadGuardPath(instancesDir), 'utf8'));
    return j && typeof j === 'object' && j.models && typeof j.models === 'object' ? j : { models: {} };
  } catch { return { models: {} }; }
}

function writeLoadGuard(instancesDir, data) {
  try {
    fs.mkdirSync(instancesDir, { recursive: true });
    writeTicketAtomic(loadGuardPath(instancesDir), data);
    return true;
  } catch (err) {
    console.warn(`[gpu-arbiter] load-guard write failed (the gate falls back to the plain memory check): ${err.message}`);
    return false;
  }
}

const gbOf = (mb) => (Number(mb) / 1024).toFixed(1);

// { ok: true, availableMb } or { ok: false, reason, availableMb, requiredMb }. Never throws; an unreadable meminfo does not gate (fail open,
// same charter as mem-guard.js).
function checkLoadFits({ instancesDir, model, requiredMb = 0, readMem = memGuard.readMemory } = {}) {
  const rec = instancesDir ? readLoadGuard(instancesDir).models[model] || null : null;
  let mem = null;
  try { mem = readMem(); } catch { mem = null; }
  const need = Number(requiredMb) > 0 ? Number(requiredMb) : 0;
  if (!mem || !Number.isFinite(mem.availableMb)) return { ok: true, availableMb: null, requiredMb: need, note: 'meminfo unavailable: load not gated' };
  const avail = mem.availableMb;
  const held = !!(rec && rec.held && Number.isFinite(rec.lastKillMemAvailableMb));
  const killPart = held ? `; last load was killed at ${rec.lastKillAt} with ${gbOf(rec.lastKillMemAvailableMb)} GB available (kills: ${rec.killCount})` : '';
  if (held && avail <= rec.lastKillMemAvailableMb) {
    const needPart = need ? `needs ~${gbOf(need)} GB to load` : `needs more than ${gbOf(rec.lastKillMemAvailableMb)} GB to load`;
    return { ok: false, availableMb: avail, requiredMb: need, reason: `held: ${model} ${needPart}, ${gbOf(avail)} GB available${killPart}` };
  }
  if (need && avail < need) {
    return { ok: false, availableMb: avail, requiredMb: need, reason: `held: ${model} needs ~${gbOf(need)} GB to load, ${gbOf(avail)} GB available${killPart}` };
  }
  return { ok: true, availableMb: avail, requiredMb: need };
}

// A load of `model` was killed (OOM) with memAvailableMb free when it started. A repeated kill while still held keeps the HIGHEST such value,
// so the floor only rises. Returns the stored record.
function recordLoadKill({ instancesDir, model, memAvailableMb = null, at = nowIso(), detail = '' } = {}) {
  const g = readLoadGuard(instancesDir);
  const prev = g.models[model] || { killCount: 0 };
  const now = Number.isFinite(memAvailableMb) ? memAvailableMb : null;
  const floor = prev.held && Number.isFinite(prev.lastKillMemAvailableMb) ? Math.max(prev.lastKillMemAvailableMb, now ?? 0) : now;
  const rec = {
    model,
    held: floor !== null,
    killCount: (prev.killCount || 0) + 1,
    lastKillAt: at,
    lastKillMemAvailableMb: floor,
    reason: `${model} was killed while loading${detail ? ` (${String(detail).slice(0, 200)})` : ''}${now !== null ? ` with ${gbOf(now)} GB available` : ''}`,
  };
  g.models[model] = rec;
  writeLoadGuard(instancesDir, g);
  return rec;
}

// A load of `model` completed: clear the hold, keep killCount as history. Writes nothing when there is no record (no churn on healthy loads).
function recordLoadSuccess({ instancesDir, model, at = nowIso() } = {}) {
  const g = readLoadGuard(instancesDir);
  const prev = g.models[model];
  if (!prev) return null;
  g.models[model] = { ...prev, held: false, lastLoadAt: at };
  writeLoadGuard(instancesDir, g);
  return g.models[model];
}

// { held, reason, killCount, lastKillAt, line } for `model`; when `model` has no record (status() is often keyed by an endpoint lockKey),
// the held record if any, else the first one.
function loadGuardStatus(instancesDir, model) {
  const g = readLoadGuard(instancesDir);
  const recs = Object.values(g.models);
  const r = (model && g.models[model]) || recs.find((x) => x && x.held) || recs[0] || null;
  if (!r) return { held: false, reason: null, killCount: 0, lastKillAt: null, line: '' };
  const held = !!r.held;
  return {
    held, model: r.model, reason: r.reason || null, killCount: r.killCount || 0, lastKillAt: r.lastKillAt || null,
    line: held ? `load held since ${r.lastKillAt}: ${r.reason} (kills ${r.killCount})` : '',
  };
}

// Per-lane model unload (rx580 site-yield FF-2, owner decision R2 2026-12-09: "the model is unloaded through the GPU arbiter /
// proper unload path, never a direct session call"). When the lane on a host that serves a live website must get out of the way
// (the RX580 lane on grimm), its model has to leave that host's memory at once so the site's database gets it back.
// unloadLane(idOrGpu) finds the lane in the lanes registry (lanes.js getLanes: id like 'worker-rx580', or the gpu slug 'rx580'),
// and unloads EXACTLY that lane's model on that lane's own endpoint (env.OLLAMA_URL) with Ollama's standard per-model unload: a
// POST to /api/generate with {model, keep_alive: 0}. It does not take a GPU ticket (the lane being unloaded may be the holder; an
// unload must not wait behind it), it never touches other models on the host (the owner-gated whole-host unload in the GPU broker is
// the wrong tool here and is left alone), and the arbiter is the only module that sends it. This is the one owner-approved exception to
// keep-alive.js's 2026-11-06 rule that the local model is never unloaded: it applies only when a caller asks to unload a named lane.
// Returns true when the endpoint answered 2xx, false otherwise (unknown lane, cloud lane, no endpoint or model, HTTP error, network
// error); it never throws. One log line per call. Inside a node --test run the real HTTP call is refused unless the caller injects
// `post`, so no test and no mutation run can reach a real model.
const http = require('http');

const UNLOAD_TIMEOUT_MS = 15_000;

function realPost(urlString, body, timeoutMs) {
  if (process.env.NODE_TEST_CONTEXT) {
    return Promise.reject(new Error('gpu-arbiter: real Ollama call refused inside a test run (inject opts.post)'));
  }
  const url = new URL(urlString);
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname, port: url.port || 80, path: url.pathname, method: 'POST', agent: false, timeout: timeoutMs,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    }, (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode })); });
    req.on('timeout', () => req.destroy(new Error(`timeout after ${timeoutMs} ms`)));
    req.on('error', reject);
    req.end(payload);
  });
}

function findLane(idOrGpu, lanes) {
  return (lanes || []).find((l) => l && (l.id === idOrGpu || l.gpu === idOrGpu)) || null;
}

async function unloadLane(idOrGpu, { lanes, post = realPost, log = (m) => console.log(m), timeoutMs = UNLOAD_TIMEOUT_MS } = {}) {
  const all = lanes || require('./lanes.js').getLanes();
  const lane = findLane(idOrGpu, all);
  if (!lane) { log(`[gpu-arbiter] unload ${idOrGpu}: no such lane or GPU`); return false; }
  const base = lane.env && lane.env.OLLAMA_URL;
  const model = lane.model || (lane.env && lane.env.LOCAL_MODEL);
  if (lane.provider === 'cloud' || !base || !model) {
    log(`[gpu-arbiter] unload ${lane.id}: no local model endpoint to unload`);
    return false;
  }
  const url = base.replace(/\/+$/, '') + '/api/generate';
  try {
    const res = await post(url, { model, keep_alive: 0 }, timeoutMs);
    const ok = !!res && res.status >= 200 && res.status < 300;
    log(`[gpu-arbiter] unload ${lane.id}: ${model} at ${base} -> ${ok ? 'unloaded' : `HTTP ${res && res.status}`}`);
    return ok;
  } catch (e) {
    log(`[gpu-arbiter] unload ${lane.id}: ${model} at ${base} -> failed: ${e.message}`);
    return false;
  }
}

module.exports = {
  acquire, withGpu, holdPlace, cancelBelow, status,
  waitForSlot,
  liveTickets, ticketsDir, pidAlive, inTempDir,
  CLASS_RANK, classRank,
  unloadLane, findLane,
  checkLoadFits, recordLoadKill, recordLoadSuccess, loadGuardStatus, readLoadGuard,
};
