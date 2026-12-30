'use strict';

// Which index pages a repo gets, so that each file is three steps from the system index:
//   system index -> repo map page (docs/index/<repo>.md) -> area page (docs/index/<repo>-<area>.md) -> file.
// One area page per folder that holds text files. A binary, data or submodule file is counted on one row of its folder; a folder
// that holds nothing else has that row on the map page. There is no page size number.

const INDEX_DIR = 'docs/index';
// What a repo already says about itself: linked from its repo map page and never rewritten.
const HAND_PAGES = ['CONTEXT.md', 'docs/agents/codebase-map.md'];

// Lower case letters, digits and single dashes only, so the page's slug is its file name.
function namePart(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

const pagePath = (name) => `${INDEX_DIR}/${name}.md`;
const pageSlug = (name) => `doc/index/${name}`;
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const baseName = (file) => file.slice(file.lastIndexOf('/') + 1);

// The part of a file name before its first `-`, `_` or `.`: files that share it stand together under one heading.
function groupKey(file) {
  return baseName(file).replace(/^[._-]+/, '').split(/[-_.]/)[0].toLowerCase();
}

function sectionsOf(files) {
  const groups = new Map();
  for (const file of [...files].sort(byText)) {
    const key = groupKey(file);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(file);
  }
  const shared = [...groups].filter(([key, list]) => key && list.length > 1).map(([key, list]) => ({ title: key, files: list }));
  shared.sort((a, b) => byText(a.title, b.title));
  const single = [...groups].filter(([key, list]) => !key || list.length === 1).flatMap(([, list]) => list).sort(byText);
  return single.length ? [...shared, { title: shared.length ? 'other' : 'files', files: single }] : shared;
}

// files: listFiles().files. -> { repoName, pages: [map page, area pages...] }. The pages this plan itself writes are linked, so they
// are not listed again as files.
function planPages(repoName, files) {
  const repo = namePart(repoName);
  if (!repo) throw new Error(`planPages: no page name can be made from the repo name ${JSON.stringify(repoName)}`);
  const folders = new Map();
  for (const file of files) {
    if (!folders.has(file.folder)) folders.set(file.folder, []);
    folders.get(file.folder).push(file);
  }
  const taken = new Set([repo]);
  const areas = [];
  const unplaced = [];
  const folderRows = [];
  for (const folder of [...folders.keys()].sort(byText)) {
    const list = folders.get(folder);
    if (!list.some((f) => f.kind === 'text')) continue;
    const part = folder === '' ? 'root' : namePart(folder);
    if (!part) continue;                                              // no name can be made: listed on the map page below
    let name = `${repo}-${part}`;
    for (let n = 2; taken.has(name); n += 1) name = `${repo}-${part}-${n}`;
    taken.add(name);
    areas.push({ name, folder });
  }
  const planned = new Set([pagePath(repo), ...areas.map((a) => pagePath(a.name))]);
  const inArea = new Map(areas.map((a) => [a.folder, a]));
  for (const [folder, all] of folders) {
    const list = all.filter((f) => !planned.has(f.path));
    const texts = list.filter((f) => f.kind === 'text').map((f) => f.path);
    const covered = list.length - texts.length;
    const area = inArea.get(folder);
    if (!area) {
      unplaced.push(...texts);
      if (covered) folderRows.push({ folder, count: covered });
      continue;
    }
    area.sections = sectionsOf(texts);
    area.covered = covered;
    area.count = texts.length + covered;
  }
  // A folder whose only files are this plan's own pages needs no area page.
  const used = areas.filter((a) => a.count > 0);
  const map = {
    kind: 'map',
    name: repo,
    path: pagePath(repo),
    slug: pageSlug(repo),
    title: `${repo}: repo map`,
    areas: used.map((a) => ({ slug: pageSlug(a.name), folder: a.folder, count: a.count })),
    folderRows: folderRows.sort((a, b) => byText(a.folder, b.folder)),
    files: unplaced.sort(byText),
    notes: HAND_PAGES.filter((p) => files.some((f) => f.path === p)),
  };
  const areaPages = used.map((a) => ({
    kind: 'area',
    name: a.name,
    path: pagePath(a.name),
    slug: pageSlug(a.name),
    title: `${repo}: ${a.folder === '' ? 'root folder' : `${a.folder}/`}`,
    folder: a.folder,
    mapSlug: map.slug,
    sections: a.sections,
    covered: a.covered,
  }));
  return { repoName: repo, pages: [map, ...areaPages] };
}

module.exports = { planPages, namePart, pagePath, pageSlug, INDEX_DIR };
