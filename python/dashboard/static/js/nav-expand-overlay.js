// Expand overlay: the full sidebar menu that the phone strip's expand button opens.
// The section order comes from nav-sections.js (buildNavSections / navSectionTabs). This file adds no ordering of its own.
// Not wired into core-ui.js yet: that is step 2 of the chain.
import { buildNavSections, navSectionTabs } from './nav-sections.js';

const OVERLAY_STYLE_ID = 'nav-expand-overlay-style';
const OVERLAY_CSS = [
  '.nav-expand-overlay{position:fixed;z-index:1000;left:0;right:0;bottom:0;max-height:70vh;overflow:auto;padding:8px 0;background:var(--panel,#1b1d22);color:inherit;box-shadow:0 -4px 16px rgba(0,0,0,.4)}',
  '.nav-expand-overlay h3{margin:0;padding:8px 16px 4px;font-size:12px;opacity:.7;text-transform:uppercase;letter-spacing:.04em}',
  '.nav-expand-overlay ul{list-style:none;margin:0;padding:0}',
  '.nav-expand-overlay li button{display:block;width:100%;min-height:44px;padding:0 16px;text-align:left;background:none;border:0;color:inherit;font:inherit;cursor:pointer}',
].join('\n');

function ensureOverlayStyle() {
  if (document.getElementById(OVERLAY_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = OVERLAY_STYLE_ID;
  style.textContent = OVERLAY_CSS;
  document.head.appendChild(style);
}

// The sections the overlay draws: buildNavSections' order, with Quick select first when quickKeys gives it.
export function buildExpandOverlaySections(tabs, quickKeys = []) {
  return buildNavSections(tabs, { quickKeys });
}

// Renders one list per section, tabs in display order. Returns {el, open, close, toggle, isOpen}.
// onPick(key) is optional; a tab pick always closes the overlay.
export function buildExpandOverlay(sections, opts = {}) {
  const onPick = opts && typeof opts.onPick === 'function' ? opts.onPick : null;
  ensureOverlayStyle();

  const el = document.createElement('nav');
  el.className = 'nav-expand-overlay';
  let isOpen = false;
  // Events that toggle() has already handled: the document listener must ignore them.
  const handledByToggle = new WeakSet();

  for (const section of Array.isArray(sections) ? sections : []) {
    const wrap = document.createElement('section');
    wrap.className = 'nav-expand-overlay-section';
    const heading = document.createElement('h3');
    heading.textContent = section.label || section.key || '';
    wrap.appendChild(heading);
    const list = document.createElement('ul');
    for (const tab of navSectionTabs(section)) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.key = tab.key;
      btn.textContent = tab.label || tab.key;
      btn.addEventListener('click', () => pick(tab.key));
      li.appendChild(btn);
      list.appendChild(li);
    }
    wrap.appendChild(list);
    el.appendChild(wrap);
  }

  function pick(key) {
    if (onPick) onPick(key);
    close();
  }

  function onDocumentClick(ev) {
    if (handledByToggle.has(ev)) return;
    if (el.contains(ev.target)) return;
    close();
  }

  function open() {
    if (isOpen) return;
    isOpen = true;
    document.body.appendChild(el);
    document.addEventListener('click', onDocumentClick);
  }

  function close() {
    if (!isOpen) return;
    isOpen = false;
    document.removeEventListener('click', onDocumentClick);
    if (el.parentNode) el.parentNode.removeChild(el);
  }

  // Call from the expand button's click handler with the event. Recording the event first stops the
  // same click from reaching the outside-tap handler (it would close the overlay right after opening it).
  function toggle(ev) {
    if (ev && typeof ev === 'object') handledByToggle.add(ev);
    if (isOpen) close();
    else open();
  }

  return { el, open, close, toggle, isOpen: () => isOpen };
}
