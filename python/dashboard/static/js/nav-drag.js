'use strict';

// FF-3: drag-sort for the nav. Desktop uses HTML5 drag; a phone uses a ~400 ms long-press (one setTimeout, cleared on release, cancel or movement, so a
// normal swipe still scrolls) that shows a grip and then follows the finger. On drop the full order is POSTed to /api/nav/order (stored server-side in
// nav-state.json, so phone and desktop share it); a failed save puts the previous order back. Reset order calls DELETE /api/nav/order.
// Event driven only: no timers besides the one-shot long-press, no polling.

const NAV_LONG_PRESS_MS = 400;
const NAV_LONG_PRESS_SLOP = 8;

// The full order of a sections list ({sections, tabs}); Quick select is computed and never stored.
function navOrderFromSections(sections) {
  const order = { sections: [], tabs: {} };
  for (const s of sections || []) {
    if (s.key === 'quick') continue;
    order.sections.push(s.key);
    if (s.subgroups) for (const sg of s.subgroups) order.tabs[`${s.key}.${sg.key}`] = sg.items.map((t) => t.key);
    else order.tabs[s.key] = (s.items || []).map((t) => t.key);
  }
  return order;
}

// list with `key` moved to just before (or after) `targetKey`; an unknown key or target leaves the list as it was.
function navMoveKey(list, key, targetKey, after) {
  const out = list.slice();
  if (key === targetKey || !out.includes(key) || !out.includes(targetKey)) return out;
  out.splice(out.indexOf(key), 1);
  out.splice(out.indexOf(targetKey) + (after ? 1 : 0), 0, key);
  return out;
}

// drag {kind:'tab'|'section', key, group} dropped on target {kind, key, group} -> the new full order, or null when that drop is not allowed
// (a tab only moves inside its own section; sections only drop on sections).
function navOrderAfterDrop(sections, drag, target, after) {
  if (!drag || !target || drag.kind !== target.kind || drag.key === target.key) return null;
  const order = navOrderFromSections(sections);
  if (drag.kind === 'section') {
    order.sections = navMoveKey(order.sections, drag.key, target.key, after);
  } else {
    if (drag.group !== target.group || !order.tabs[drag.group]) return null;
    order.tabs[drag.group] = navMoveKey(order.tabs[drag.group], drag.key, target.key, after);
  }
  return order;
}

async function navSaveOrder(order) {
  const previous = typeof navGetOrder === 'function' ? navGetOrder() : null;
  navSetOrder(order);   // show the new order at once
  try {
    const res = await fetch('/api/nav/order', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(order) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data && data.order) navSetOrder(data.order);
  } catch (e) {
    console.warn('navSaveOrder: could not save the nav order', e);
    navSetOrder(previous);
    if (typeof showToast === 'function') showToast('Could not save the tab order, put it back as it was');
  }
}

async function navResetOrder() {
  try {
    const res = await fetch('/api/nav/order', { method: 'DELETE' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    navSetOrder(null);
  } catch (e) {
    console.warn('navResetOrder: could not reset the nav order', e);
    if (typeof showToast === 'function') showToast('Could not reset the tab order');
  }
}

function navDragInfo(el) {
  if (!el || !el.getAttribute) return null;
  const tab = el.getAttribute('data-nav-tab');
  if (tab) return { kind: 'tab', key: tab, group: el.getAttribute('data-nav-group') };
  const section = el.getAttribute('data-nav-section');
  if (section) return { kind: 'section', key: section, group: null };
  return null;
}

function navDragClear(nav) {
  for (const el of nav.querySelectorAll('.nav-drop-before, .nav-drop-after')) el.classList.remove('nav-drop-before', 'nav-drop-after');
}

// Is the pointer in the first half of the element (before) or the second (after)? Horizontal on the phone strip, vertical on the sidebar.
function navDropAfter(el, x, y) {
  const r = el.getBoundingClientRect();
  const horizontal = typeof getComputedStyle === 'function' && getComputedStyle(el.parentNode).flexDirection === 'row';
  return horizontal ? x > r.left + r.width / 2 : y > r.top + r.height / 2;
}

function navDragInit(nav) {
  const items = nav.querySelectorAll('[data-nav-tab], [data-nav-section]');
  const mouseLike = typeof matchMedia !== 'function' || matchMedia('(hover: hover) and (pointer: fine)').matches;
  let drag = null;       // what is being dragged
  let overEl = null;     // the element under it, and which side
  let overAfter = false;
  let timer = null;
  let active = false;    // phone drag mode
  let start = null;

  const mark = (el, after) => {
    navDragClear(nav);
    overEl = el;
    overAfter = after;
    if (el) el.classList.add(after ? 'nav-drop-after' : 'nav-drop-before');
  };
  const finish = (drop) => {
    const order = drop && overEl ? navOrderAfterDrop(navBuildSections(), drag, navDragInfo(overEl), overAfter) : null;
    navDragClear(nav);
    for (const el of nav.querySelectorAll('.nav-dragging')) el.classList.remove('nav-dragging');
    drag = null; overEl = null; active = false;
    if (order) navSaveOrder(order);
  };
  const targetAt = (x, y) => {
    const el = document.elementFromPoint(x, y);
    const hit = el && el.closest ? el.closest('[data-nav-tab], [data-nav-section]') : null;
    return hit && navDragInfo(hit) && drag && navOrderAfterDrop(navBuildSections(), drag, navDragInfo(hit), false) ? hit : null;
  };

  for (const el of items) {
    // Desktop: HTML5 drag.
    if (mouseLike) el.draggable = true;
    el.addEventListener('dragstart', (e) => {
      drag = navDragInfo(el);
      if (e.dataTransfer) { e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', drag.key); } catch (_) { /* ignore */ } }
      el.classList.add('nav-dragging');
    });
    el.addEventListener('dragover', (e) => {
      if (!drag) return;
      const info = navDragInfo(el);
      if (!navOrderAfterDrop(navBuildSections(), drag, info, false)) return;
      e.preventDefault();
      mark(el, navDropAfter(el, e.clientX, e.clientY));
    });
    el.addEventListener('drop', (e) => { e.preventDefault(); finish(true); });
    el.addEventListener('dragend', () => finish(false));

    // Phone: long-press, then drag.
    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse') return;
      start = { x: e.clientX, y: e.clientY };
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        active = true;
        drag = navDragInfo(el);
        el.classList.add('nav-dragging');
        if (navigator.vibrate) navigator.vibrate(15);
      }, NAV_LONG_PRESS_MS);
    });
    el.addEventListener('pointermove', (e) => {
      if (timer && start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > NAV_LONG_PRESS_SLOP) { clearTimeout(timer); timer = null; }
    });
    const release = (drop) => () => {
      clearTimeout(timer); timer = null;
      if (active) {
        el.dataset.navDragged = '1';
        finish(drop);
      }
    };
    el.addEventListener('pointerup', release(true));
    el.addEventListener('pointercancel', release(false));
    el.addEventListener('click', (e) => {
      if (el.dataset.navDragged) { delete el.dataset.navDragged; e.stopImmediatePropagation(); e.preventDefault(); }
    }, true);
    el.addEventListener('contextmenu', (e) => { if (active || timer) e.preventDefault(); });
  }

  // Once per nav element: while a phone drag is on, the finger drives the drop marker instead of scrolling the strip.
  if (!nav._navDragWired) {
    nav._navDragWired = true;
    nav.addEventListener('touchmove', (e) => {
      if (!active) return;
      e.preventDefault();
      const t = e.touches[0];
      const hit = targetAt(t.clientX, t.clientY);
      if (hit) mark(hit, navDropAfter(hit, t.clientX, t.clientY));
    }, { passive: false });
    // The pointerup of a drag lands on the pressed element, which may have been re-rendered; this catches a release anywhere.
    document.addEventListener('pointerup', () => { clearTimeout(timer); timer = null; }, true);
  }
}

if (typeof module !== 'undefined') module.exports = { NAV_LONG_PRESS_MS, navOrderFromSections, navMoveKey, navOrderAfterDrop };
