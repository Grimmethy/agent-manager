'use strict';
// peer-resolve.js -- identify the local process on the other end of a loopback connection (feature 'local-model-access-is-enforced-through-the-arbiter-not-just-documented', FF-2/2b).
//
// Given the client's port and the proxy's port, find the client socket's inode in /proc/net/tcp(6), the pid that owns it (scanning /proc/<pid>/fd),
// that pid's cmdline and its parent's cmdline. Triggered once per incoming request. Nothing is cached: ports are reused. Never throws.
//
// Caveat: an inherited fd can make the owner a best-guess (the first process found holding the socket), not the connecting process itself.

const nodefs = require('node:fs/promises');
const path = require('node:path');

const CMD_MAX = 200;

function portOf(hexAddr) {
  return parseInt(hexAddr.slice(hexAddr.lastIndexOf(':') + 1), 16);
}

async function readCmd(fsp, procRoot, pid) {
  const raw = await fsp.readFile(path.join(procRoot, String(pid), 'cmdline'));
  const s = raw.toString('utf8').replace(/\0/g, ' ').trim();
  return s ? s.slice(0, CMD_MAX) : null;
}

// The inode of the client's end of the connection: local port = clientPort, remote port = proxyPort.
async function findInode(fsp, procRoot, clientPort, proxyPort) {
  for (const name of ['tcp', 'tcp6']) {
    let text;
    try {
      text = await fsp.readFile(path.join(procRoot, 'net', name), 'utf8');
    } catch {
      continue;
    }
    for (const row of text.split('\n').slice(1)) {
      const cols = row.trim().split(/\s+/);
      if (cols.length < 10) continue;
      const inode = cols[9];
      if (portOf(cols[1]) === clientPort && portOf(cols[2]) === proxyPort && inode !== '0') return inode;
    }
  }
  return null;
}

// The first pid holding socket:[inode] in its fd table. Unreadable pids are skipped silently.
async function findOwner(fsp, procRoot, inode) {
  const target = `socket:[${inode}]`;
  let pids;
  try {
    pids = await fsp.readdir(procRoot);
  } catch {
    return null;
  }
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) continue;
    let fds;
    try {
      fds = await fsp.readdir(path.join(procRoot, pid, 'fd'));
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        if (await fsp.readlink(path.join(procRoot, pid, 'fd', fd)) === target) return Number(pid);
      } catch {
        // fd closed or unreadable: keep looking
      }
    }
  }
  return null;
}

// ppid is the second field after the LAST ')' in /proc/<pid>/stat (comm may contain spaces and ')').
async function parentPidOf(fsp, procRoot, pid) {
  const stat = await fsp.readFile(path.join(procRoot, String(pid), 'stat'), 'utf8');
  const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const ppid = Number(after[1]);
  return Number.isInteger(ppid) && ppid > 0 ? ppid : null;
}

// resolvePeer({ clientPort, proxyPort }, deps?) -> { peerPid, peerCmd, parentCmd } or { peerPid: null, resolveError }.
// deps (for tests): { procRoot = '/proc', fs = require('node:fs/promises') }.
async function resolvePeer({ clientPort, proxyPort }, deps = {}) {
  const fsp = deps.fs || nodefs;
  const procRoot = deps.procRoot || '/proc';
  try {
    const inode = await findInode(fsp, procRoot, clientPort, proxyPort);
    if (!inode) return { peerPid: null, resolveError: 'no-socket-row' };
    const peerPid = await findOwner(fsp, procRoot, inode);
    if (peerPid == null) return { peerPid: null, resolveError: 'no-owner-pid' };
    const peerCmd = await readCmd(fsp, procRoot, peerPid);
    if (!peerCmd) return { peerPid: null, resolveError: 'no-cmdline' };
    let parentCmd = null;
    try {
      const ppid = await parentPidOf(fsp, procRoot, peerPid);
      if (ppid) parentCmd = await readCmd(fsp, procRoot, ppid);
    } catch {
      // the parent is optional: keep the successful result
    }
    return { peerPid, peerCmd, parentCmd };
  } catch (err) {
    return { peerPid: null, resolveError: `lookup-failed: ${err.code || err.message}` };
  }
}

module.exports = { resolvePeer, CMD_MAX };
