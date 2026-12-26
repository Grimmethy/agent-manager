'use strict';
// FF-1: client tab usage counter. Counts an open per `dashboard:tab-open` event (dispatched by
// switchToTab in core-ui.js) and the time each tab is visible, measured from start/stop
// timestamps taken on visibilitychange / focus / blur / pagehide. Counts are flushed to
// POST /api/nav/usage on hide and on every tab switch. Purely event-driven: no ticking timer and
// no poll. A failed send keeps the counts pending; they ride along with the next event's flush.
//
// Browser: loaded by templates/index.html after core-ui.js, exposes window.NavUsage.
// Node: module.exports = { createNavUsage } for nav-usage.test.js.

const NAV_USAGE_URL = '/api/nav/usage';
const NAV_TAB_OPEN_EVENT = 'dashboard:tab-open';

// Default transport: sendBeacon while the page is going away (it outlives the page), else a
// keepalive fetch. Returns true / a Promise<boolean> for whether the batch was accepted.
function navUsageDefaultSend(items, opts) {
  const body = JSON.stringify({ items });
  const nav = typeof navigator !== 'undefined' ? navigator : null;
  if (opts && opts.hiding && nav && typeof nav.sendBeacon === 'function' && typeof Blob === 'function') {
    return nav.sendBeacon(NAV_USAGE_URL, new Blob([body], { type: 'application/json' }));
  }
  if (typeof fetch !== 'function') return false;
  return fetch(NAV_USAGE_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true })
    .then((r) => !!(r && r.ok), () => false);
}

function createNavUsage(opts) {
  const o = opts || {};
  const now = o.now || (() => Date.now());
  const send = o.send || navUsageDefaultSend;
  const doc = o.doc || null;
  let pending = {};          // tabKey -> { opens, visibleMs }
  let currentTab = o.initialTab || null;
  let segStart = null;       // timestamp the current visible segment started, or null
  let segTab = null;

  function bucket(key) {
    if (!pending[key]) pending[key] = { opens: 0, visibleMs: 0 };
    return pending[key];
  }
  function isActive() {
    if (!doc) return true;
    if (doc.visibilityState === 'hidden') return false;
    if (typeof doc.hasFocus === 'function' && !doc.hasFocus()) return false;
    return true;
  }
  function startSegment() {
    if (!currentTab && typeof o.resolveTab === 'function') currentTab = o.resolveTab() || null;
    if (!currentTab || segStart !== null || !isActive()) return;
    segStart = now();
    segTab = currentTab;
  }
  function stopSegment() {
    if (segStart === null) return;
    const ms = Math.max(0, Math.round(now() - segStart));
    if (ms > 0) bucket(segTab).visibleMs += ms;
    segStart = null;
    segTab = null;
  }
  function mergeBack(items) {
    for (const it of items) {
      const b = bucket(it.tabKey);
      b.opens += it.opens;
      b.visibleMs += it.visibleMs;
    }
  }
  // Sends everything pending. On failure the batch is merged back into pending for the next flush.
  function flush(hiding) {
    const items = Object.keys(pending)
      .map((k) => ({ tabKey: k, opens: pending[k].opens, visibleMs: pending[k].visibleMs }))
      .filter((it) => it.opens > 0 || it.visibleMs > 0);
    pending = {};
    if (!items.length) return null;
    let result;
    try { result = send(items, { hiding: !!hiding }); } catch (e) { result = false; }
    if (result && typeof result.then === 'function') {
      return result.then((ok) => { if (!ok) mergeBack(items); return !!ok; }, () => { mergeBack(items); return false; });
    }
    if (!result) mergeBack(items);
    return !!result;
  }
  function onTabOpen(tabKey) {
    if (typeof tabKey !== 'string' || !tabKey) return null;
    stopSegment();                 // the tab being left gets its visible time up to now
    bucket(tabKey).opens += 1;
    currentTab = tabKey;
    const r = flush(false);
    startSegment();
    return r;
  }
  function onHide() {
    stopSegment();
    return flush(true);
  }
  function onShow() {
    startSegment();
  }
  function attach(target, winTarget) {
    const d = target || doc;
    if (d && typeof d.addEventListener === 'function') {
      d.addEventListener(NAV_TAB_OPEN_EVENT, (e) => onTabOpen(e && e.detail && e.detail.tabKey));
      d.addEventListener('visibilitychange', () => (d.visibilityState === 'hidden' ? onHide() : onShow()));
    }
    const w = winTarget || o.win;
    if (w && typeof w.addEventListener === 'function') {
      w.addEventListener('blur', onHide);
      w.addEventListener('pagehide', onHide);
      w.addEventListener('focus', onShow);
      w.addEventListener('load', onShow);   // the page's activeTab exists by now: start the startup tab's segment
    }
  }
  startSegment();
  return {
    onTabOpen, onHide, onShow, flush, attach,
    pending: () => JSON.parse(JSON.stringify(pending)),
    currentTab: () => currentTab,
  };
}

// Browser wiring: one counter for the page. The startup tab is the page's `activeTab` global,
// declared by index.html's inline script AFTER this file loads, so it is resolved lazily on the
// first focus/visible event; it is tracked for visible time, and only real switches count as opens.
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function' && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.NavUsage = createNavUsage({ doc: document, win: window, resolveTab: () => (typeof activeTab === 'string' ? activeTab : null) });
  window.NavUsage.attach();
}

if (typeof module !== 'undefined') module.exports = { createNavUsage, navUsageDefaultSend, NAV_USAGE_URL, NAV_TAB_OPEN_EVENT };
