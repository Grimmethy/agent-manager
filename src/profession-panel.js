'use strict';

// Profession row renderer and panel mount (step 3 of 4). renderProfessionRow is a pure string
// build. mountProfessionRows renders one row per registry entry, wires switch and count events
// to profession-state.js, and re-renders only on user action or on fs.watch events for the state
// file and the heartbeat directory. There are no timers of any kind.
// Browser-safe: in a plain <script> there is no require, so the Node modules are loaded only under Node.
let fs;
let path;
let state;
if (typeof require === 'function') {
  fs = require('fs');
  path = require('path');
  state = require('./profession-state.js');
}
const st = state || {};

const COST_CONFIRM_ABOVE = 3;

function esc(v) {
  return String(v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/'/g, '&#39;');
}

function formatSince(updatedAt) {
  if (typeof updatedAt === 'number' && Number.isFinite(updatedAt)) return new Date(updatedAt).toISOString();
  return updatedAt ? String(updatedAt) : 'unknown time';
}

// Pure: returns markup for one profession. count defaults to 0. laneStill is shown only when it is exactly true.
function renderProfessionRow(entry, laneStill) {
  const s = entry || {};
  const profession = esc(s.profession == null ? '' : s.profession);
  const on = s.on !== false;
  const count = Number.isInteger(s.count) && s.count >= 0 ? s.count : 0;
  const lastGood = Number.isInteger(s.lastGoodCount) && s.lastGoodCount >= 0 ? s.lastGoodCount : 0;
  const btn = (action, label) =>
    `<button type='button' data-action='${action}' data-profession='${profession}' style='height: 36px; min-width: 36px;'>${label}</button>`;
  const parts = [
    `<div class='profession-row' style='display: flex; flex-wrap: nowrap; align-items: stretch; gap: 8px;'>`,
    `<span class='profession-name'>${profession}</span>`,
    `<span class='profession-indicator'>${on ? 'on' : 'off'}</span>`,
    btn('switch', on ? 'Switch off' : 'Switch on'),
    btn('minus', '-'),
    `<span class='count-box' style='height: 36px; display: inline-block;'>${count}</span>`,
    btn('plus', '+'),
    `</div>`,
  ];
  if (laneStill === true) {
    parts.push(`<div class='profession-lane-still'>lane still on since ${esc(formatSince(s.updatedAt))}</div>`);
  }
  if (s.reason) {
    parts.push(`<div class='profession-refused'>refused: ${esc(s.reason)} (last good count ${lastGood})</div>`);
  }
  if (Number.isInteger(s.pendingCount)) {
    parts.push(
      `<div class='profession-cost-confirm'>Set count to ${s.pendingCount}? Counts above ${COST_CONFIRM_ABOVE} need confirmation. ` +
        btn('confirm', 'Confirm') + btn('cancel', 'Cancel') + `</div>`
    );
  }
  return `<div class='profession-entry'>${parts.join('')}</div>`;
}

// Mounts the rows into container. deps: registry, getState(profession), statePath, heartbeatDir,
// heartbeatPathFor(profession), fsImpl, watch(target, listener), log, and optional overrides for
// setProfessionSwitch, setProfessionCount, laneStillOn. The cost confirm is held in this closure.
function mountProfessionRows(container, deps) {
  const d = deps || {};
  const registry = (Array.isArray(d.registry) ? d.registry : [])
    .filter((e) => e && typeof e.profession === 'string' && e.profession.trim());
  const getState = d.getState || (() => ({}));
  const setSwitch = d.setProfessionSwitch || st.setProfessionSwitch || (() => ({ ok: false }));
  const setCount = d.setProfessionCount || st.setProfessionCount || (() => ({ ok: false }));
  const isLaneStill = d.laneStillOn || st.laneStillOn || (() => false);
  const fsImpl = d.fsImpl || fs;
  const heartbeatPathFor = d.heartbeatPathFor || ((p) => (path ? path.join(d.heartbeatDir || '', p) : `${d.heartbeatDir || ''}/${p}`));
  const watch = d.watch || ((target, listener) => fsImpl.watch(target, listener));
  const log = d.log || ((msg) => console.warn(msg));
  const pending = new Map();
  const watchers = [];

  function entryFor(profession) {
    const s = { ...(getState(profession) || {}), profession };
    if (pending.has(profession)) s.pendingCount = pending.get(profession);
    return s;
  }

  function render() {
    container.innerHTML = registry
      .map((e) => {
        const s = entryFor(e.profession);
        return renderProfessionRow(s, isLaneStill(s, heartbeatPathFor(e.profession), fsImpl) === true);
      })
      .join('');
  }

  function handle(action, profession) {
    const s = entryFor(profession);
    if (action === 'switch') {
      pending.delete(profession);
      setSwitch(profession, !(s.on !== false));
    } else if (action === 'minus' || action === 'plus') {
      const base = pending.has(profession) ? pending.get(profession) : (Number.isInteger(s.count) ? s.count : 0);
      const requested = Math.max(0, base + (action === 'plus' ? 1 : -1));
      if (requested > COST_CONFIRM_ABOVE) {
        pending.set(profession, requested);
      } else {
        pending.delete(profession);
        setCount(profession, requested);
      }
    } else if (action === 'confirm') {
      if (!pending.has(profession)) return;
      const n = pending.get(profession);
      pending.delete(profession);
      setCount(profession, n);
    } else if (action === 'cancel') {
      pending.delete(profession);
    } else {
      return;
    }
    render();
  }

  function onClick(ev) {
    const el = ev && ev.target;
    if (!el || typeof el.getAttribute !== 'function') return;
    const action = el.getAttribute('data-action');
    const profession = el.getAttribute('data-profession');
    if (!action || !profession) return;
    if (!registry.some((e) => e.profession === profession)) return;
    handle(action, profession);
  }
  if (typeof container.addEventListener === 'function') container.addEventListener('click', onClick);

  function arm(label, target) {
    let w;
    try {
      w = watch(target, () => render());
    } catch (err) {
      log(`[profession-panel] could not watch ${label}: ${err.message}`);
      return;
    }
    if (!w || typeof w.on !== 'function') return;
    w.on('error', (err) => {
      log(`[profession-panel] watcher on ${label} failed: ${err && err.message}`);
      try {
        w.close();
      } catch {
        // already closed
      }
    });
    watchers.push(w);
  }
  if (d.statePath) arm('state file', d.statePath);
  if (d.heartbeatDir) arm('heartbeat directory', d.heartbeatDir);

  render();
  return {
    refresh: render,
    close() {
      for (const w of watchers) {
        try {
          w.close();
        } catch {
          // already closed
        }
      }
      watchers.length = 0;
    },
  };
}

if (typeof module === 'undefined') {
  globalThis.mountProfessionRows = mountProfessionRows;
} else {
  module.exports = { renderProfessionRow, mountProfessionRows, COST_CONFIRM_ABOVE };
}
