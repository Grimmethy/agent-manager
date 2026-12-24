'use strict';

// Sidebar sections: the ~45 nav tabs are grouped into a few collapsible sections (Quick select, Work, Queue, Ideas, Business, Forges, Knowledge, System), the
// Forges section into sub-groups, with a small label per section and a hairline divider between them (owner request 2026-11-02, layout from the
// 'Sidebar UI' reel). This file is the pure part (no DOM, testable from Node): which tab goes in which section, which sections start open,
// and what a closed section summarises. core-ui.js renderNavSections() draws it. The phone layout draws the same sections (only the collapse button and the icon rail are wide-only).

// linkKeys are tabs without a button of their own (FF-7): the Work queue page has a filter for each, and a link or a remembered tab still opens it there
// (work-queue-page.js). The section that lists them still counts them and shows their warning dot.
//
// FF-2 (owner's fixed order): Quick select, Work, Queue, Ideas, Business, Forges, Knowledge, System. Quick select is first and open by default; it holds
// COPIES of the 5 most-opened tabs (pickQuickSelect over FF-1's GET /api/nav/state), each tab still keeps its button in its home section. Feature Forge
// and Grill-bot review are named in Work's items, so they are claimed there before the Forges > Other catch-all runs. Adhoc Tasks has its own Work button
// (human decision 2026-12-23): it is an item of Work, not a link-only key of Queue.
const NAV_QUICK_SECTION_KEY = 'quick';
const NAV_QUICK_SELECT_SIZE = 5;
const NAV_QUICK_SELECT_DAYS = 7;
const NAV_SECTIONS = [
  { key: NAV_QUICK_SECTION_KEY, label: 'Quick select', defaultOpen: true, quick: true, items: [] },
  { key: 'work', label: 'Work', defaultOpen: true, items: ['featureforge', 'grillbot', 'branches', 'adhoc', 'workers', 'project', 'concerns', 'questions', 'wikilinks'] },
  {
    key: 'queue', label: 'Queue',
    items: ['workqueue', 'joblist'],
    linkKeys: ['pending', 'drafting', 'review', 'approved', 'blocked', 'needs-clarification', 'awaiting-confirm', 'coordinating', 'done'],
    badgeKeys: ['pending', 'drafting', 'review', 'approved', 'blocked', 'needs-clarification', 'awaiting-confirm', 'coordinating'],
  },
  { key: 'ideas', label: 'Ideas', items: ['brain-dump', 'filed', 'concepts', 'discovery', 'deepdive', 'hygiene'], badgeKeys: ['brain-dump', 'filed'] },
  { key: 'business', label: 'Business', items: ['books', 'fsbo-callsheet', 'inventory', 'trade-calculator', 'mailroom'] },
  {
    key: 'forges', label: 'Forges',
    subgroups: [
      { key: 'create', label: 'Create', items: ['promptforge', 'adforge', 'scriptforge', 'characterforge', 'postforge', 'cutforge', 'voiceforge', 'storyforge', 'videoforge', 'sceneforge', 'stageforge'] },
      { key: 'practice', label: 'Practice', items: ['sparforge', 'journalforge', 'kaggleforge'] },
      { key: 'other', label: 'Other', items: ['uiforge', 'annieforge', 'recipeforge', 'intakereel'], catchAllForGroup: 'Forges' },
    ],
  },
  { key: 'knowledge', label: 'Knowledge', items: ['secondbrain', 'agent-manager-wiki', 'wikiforge-wiki', 'propertyforager-wiki'] },
  { key: 'system', label: 'System', items: ['hardware', 'models', 'plugins', 'gpu-broker', 'triggers', 'schedule', 'failures', 'reports', 'tokenfold'] },
];

// FF-2: the tab keys ranked for Quick select from FF-1's tabUsage ({tabKey: {'YYYY-MM-DD': {opens, visibleMs}}}): most opens over the last 7 UTC days
// (today and the 6 before it, as the server prunes) first, visible time only breaks a tie, then the key so the order is always the same. Tabs with no
// opens are left out. The whole ranking is returned; buildNavSections keeps the first 5 that are real tabs. Bad input gives [].
function pickQuickSelect(tabUsage, now = Date.now()) {
  if (!tabUsage || typeof tabUsage !== 'object' || Array.isArray(tabUsage)) return [];
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  if (!Number.isFinite(nowMs)) return [];
  const cutoff = new Date(nowMs - (NAV_QUICK_SELECT_DAYS - 1) * 86400000).toISOString().slice(0, 10);
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const ranked = [];
  for (const [key, days] of Object.entries(tabUsage)) {
    if (!key || !days || typeof days !== 'object') continue;
    let opens = 0;
    let visibleMs = 0;
    for (const [day, bucket] of Object.entries(days)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < cutoff || !bucket || typeof bucket !== 'object') continue;
      opens += num(bucket.opens);
      visibleMs += num(bucket.visibleMs);
    }
    if (opens > 0) ranked.push({ key, opens, visibleMs });
  }
  ranked.sort((a, b) => b.opens - a.opens || b.visibleMs - a.visibleMs || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return ranked.map((r) => r.key);
}

const NAV_MORE_SECTION = { key: 'more', label: 'More' };

// TABS holds plain tabs and {group, children} rows (plugin tabs bring their own group); this flattens it, remembering the group a tab came from.
function navFlattenTabs(tabs) {
  const out = [];
  for (const t of tabs || []) {
    if (t && t.group && Array.isArray(t.children)) for (const c of t.children) out.push({ tab: c, group: t.group });
    else if (t && t.key) out.push({ tab: t, group: null });
  }
  return out;
}

// -> [{key, label, defaultOpen, items: [tab], subgroups: [{key, label, items: [tab]}] | null}] in display order. Every tab appears exactly once, except
// the linkKeys ones, which get no button; empty sections and sub-groups are left out. A plugin tab in the 'Forges' group that is not listed lands in Forges > Other, any other
// unlisted tab in a final 'More' section, so a newly added tab is never lost.
// FF-2: quickKeys (pickQuickSelect's frozen ranking) adds the Quick select section first: the first 5 of those keys that are tabs with a button, in that
// order. They are extra references, never claimed, so each still appears in its home section too; no usable key means no Quick select section.
function buildNavSections(tabs, { quickKeys = [], order = null } = {}) {
  const flat = navFlattenTabs(tabs);
  const byKey = new Map();
  for (const f of flat) if (!byKey.has(f.tab.key)) byKey.set(f.tab.key, f);
  const claimed = new Set(NAV_SECTIONS.flatMap((def) => def.linkKeys || []));
  const take = (keys) => {
    const items = [];
    for (const k of keys || []) {
      if (byKey.has(k) && !claimed.has(k)) { claimed.add(k); items.push(byKey.get(k).tab); }
    }
    return items;
  };
  const linkOnly = new Set(claimed);
  // A key some section names explicitly is never swept up by a catch-all, wherever that section sits in the order (FF-2: Forges now comes before System,
  // and Feature Forge / Grill-bot are named in Work).
  const named = new Set(NAV_SECTIONS.flatMap((def) => (def.items || []).concat(...(def.subgroups || []).map((sg) => sg.items || []))));
  const sections = [];
  for (const def of NAV_SECTIONS) {
    if (def.quick) {
      const items = [];
      for (const k of Array.isArray(quickKeys) ? quickKeys : []) {
        if (items.length >= NAV_QUICK_SELECT_SIZE) break;
        if (typeof k === 'string' && byKey.has(k) && !linkOnly.has(k) && !items.some((x) => x.key === k)) items.push(byKey.get(k).tab);
      }
      if (items.length) sections.push({ key: def.key, label: def.label, defaultOpen: !!def.defaultOpen, items, subgroups: null });
    } else if (def.subgroups) {
      const subgroups = def.subgroups.map((sg) => ({ key: sg.key, label: sg.label, items: take(sg.items), catchAllForGroup: sg.catchAllForGroup }));
      for (const sg of subgroups) {
        if (!sg.catchAllForGroup) continue;
        for (const f of flat) if (f.group === sg.catchAllForGroup && !claimed.has(f.tab.key) && !named.has(f.tab.key)) { claimed.add(f.tab.key); sg.items.push(f.tab); }
      }
      const kept = subgroups.filter((sg) => sg.items.length).map(({ key, label, items }) => ({ key, label, items }));
      if (kept.length) sections.push({ key: def.key, label: def.label, defaultOpen: false, items: [], subgroups: kept });
    } else {
      const items = take(def.items);
      if (items.length) sections.push({ key: def.key, label: def.label, defaultOpen: !!def.defaultOpen, items, subgroups: null });
    }
  }
  const rest = flat.filter((f) => !claimed.has(f.tab.key) && byKey.get(f.tab.key) === f).map((f) => f.tab);
  if (rest.length) sections.push({ key: NAV_MORE_SECTION.key, label: NAV_MORE_SECTION.label, defaultOpen: false, items: rest, subgroups: null });
  return applyNavOrder(sections, order);
}

// FF-3: the owner's saved order, {sections: [sectionKey], tabs: {sectionKey | 'section.subKey': [tabKey]}}. Pure. Saved keys come first in saved order; a section or tab
// the order does not know (new) keeps its default place after them; a saved key that no longer exists is skipped; a tab saved under another section is ignored there
// (a tab only reorders inside its own section). Quick select is computed and always stays first. Bad or missing order returns the sections unchanged.
function navSortByKeys(list, keys, keyOf) {
  if (!Array.isArray(keys) || !keys.length) return list;
  const rank = new Map();
  keys.forEach((k) => { if (typeof k === 'string' && !rank.has(k)) rank.set(k, rank.size); });
  const known = list.filter((x) => rank.has(keyOf(x))).sort((a, b) => rank.get(keyOf(a)) - rank.get(keyOf(b)));
  return known.concat(list.filter((x) => !rank.has(keyOf(x))));
}

function applyNavOrder(sections, order) {
  if (!Array.isArray(sections) || !order || typeof order !== 'object' || Array.isArray(order)) return sections;
  const tabsOrder = order.tabs && typeof order.tabs === 'object' && !Array.isArray(order.tabs) ? order.tabs : {};
  const tabKey = (t) => t.key;
  const sorted = sections.map((section) => {
    if (section.key === NAV_QUICK_SECTION_KEY) return section;
    if (section.subgroups) {
      return { ...section, subgroups: section.subgroups.map((sg) => ({ ...sg, items: navSortByKeys(sg.items, tabsOrder[`${section.key}.${sg.key}`], tabKey) })) };
    }
    return { ...section, items: navSortByKeys(section.items, tabsOrder[section.key], tabKey) };
  });
  const quick = sorted.filter((s) => s.key === NAV_QUICK_SECTION_KEY);
  const rest = navSortByKeys(sorted.filter((s) => s.key !== NAV_QUICK_SECTION_KEY), order.sections, (s) => s.key);
  return quick.concat(rest);
}

function navSectionTabs(section) {
  return section.subgroups ? section.subgroups.flatMap((sg) => sg.items) : section.items;
}

// The keys a section stands for: its buttons and its link-only tabs.
function navSectionKeys(section) {
  const def = NAV_SECTIONS.find((s) => s.key === section.key);
  return navSectionTabs(section).map((t) => t.key).concat((def && def.linkKeys) || []);
}

function navSectionContains(section, activeKey) {
  return navSectionKeys(section).includes(activeKey);
}

// stored is what localStorage holds for this section: 'expanded', 'collapsed' or nothing. A choice the user made always wins; otherwise a section
// is open when it starts open or holds the tab that is on screen.
function navSectionOpen({ stored, defaultOpen, containsActive }) {
  if (stored === 'expanded') return true;
  if (stored === 'collapsed') return false;
  return !!defaultOpen || !!containsActive;
}

// What a section header shows when closed: the sum of the counts that mean "work waiting" (only for sections that define badgeKeys) and the worst
// severity among its tabs ('bad' beats 'warn'). countOf(key) -> number|undefined, severityOf(key) -> 'bad'|'warn'|null.
function navSectionSummary(section, { countOf = () => undefined, severityOf = () => null } = {}) {
  const def = NAV_SECTIONS.find((s) => s.key === section.key);
  let badge = null;
  if (def && def.badgeKeys) {
    const sum = def.badgeKeys.reduce((n, k) => n + (typeof countOf(k) === 'number' ? countOf(k) : 0), 0);
    badge = sum > 0 ? sum : null;
  }
  let severity = null;
  for (const key of navSectionKeys(section)) {
    const s = severityOf(key);
    if (s === 'bad') { severity = 'bad'; break; }
    if (s === 'warn') severity = 'warn';
  }
  return { badge, severity };
}

// --- Icon rail (the collapsed sidebar) ---
const NAV_RAIL_KEY = 'agentManagerNavRail';   // localStorage: 'collapsed' or nothing

// The one-character stand-in for a tab in the rail: an explicit tab.icon when a tab has one (the line-icon set will provide it), else the emoji its
// label starts with, else the first letter of the label.
function navTabGlyph(tab) {
  if (tab && tab.icon) return String(tab.icon);
  const label = String((tab && tab.label) || (tab && tab.key) || '').trim();
  const m = /^(\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*)/u.exec(label);
  if (m) return m[1];
  return label ? Array.from(label)[0].toUpperCase() : '?';
}

// The label without a leading emoji, for tooltips and screen readers.
function navTabPlainLabel(tab) {
  const label = String((tab && tab.label) || (tab && tab.key) || '').trim();
  return label.replace(/^(\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*)\s*/u, '') || label;
}

// What the rail draws, in order: for every section a divider (except before the first), then its tabs as icons when the section is open,
// or one section button when it is folded (clicking that opens the section and widens the sidebar). openOf(section) -> boolean.
function navRailEntries(sections, openOf) {
  const out = [];
  sections.forEach((section, i) => {
    if (i > 0) out.push({ type: 'divider' });
    if (openOf(section)) for (const tab of navSectionTabs(section)) out.push({ type: 'tab', tab, section });
    else out.push({ type: 'section', section });
  });
  return out;
}

if (typeof module !== 'undefined') module.exports = { NAV_QUICK_SECTION_KEY, NAV_QUICK_SELECT_SIZE, pickQuickSelect, NAV_RAIL_KEY, navTabGlyph, navTabPlainLabel, navRailEntries, NAV_SECTIONS, NAV_MORE_SECTION, navFlattenTabs, buildNavSections, applyNavOrder, navSectionTabs, navSectionContains, navSectionOpen, navSectionSummary };
