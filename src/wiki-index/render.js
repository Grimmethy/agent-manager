'use strict';

// One index page as markdown. The generated part stands between two marker lines; everything outside them was written by hand and
// is kept byte for byte. [[doc/...]] links appear only in index pages: a file is a row naming its path, and no source file is edited.

const START = '<!-- wiki-index:start -->';
const END = '<!-- wiki-index:end -->';

// A description is one line of plain words: it must not make a link, open a code span or look like a marker.
function oneLine(text) {
  return String(text || '').replace(/\[\[|\]\]|<!--|-->/g, '').replace(/`/g, "'").replace(/\s+/g, ' ').trim();
}

const linkText = (text) => String(text).replace(/[[\]|#\r\n]/g, ' ').trim();

// A path as a code span, with more backticks than the path holds.
function code(text) {
  const flat = String(text).replace(/[\r\n]/g, '?');
  if (!flat.includes('`')) return `\`${flat}\``;
  let fence = '``';
  while (flat.includes(fence)) fence += '`';
  return `${fence} ${flat} ${fence}`;
}

const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;
const folderName = (folder) => (folder === '' ? './' : `${folder}/`);
const coveredRow = (folder, count) => `- ${code(folderName(folder))} -- ${plural(count, 'binary or data file')} in this folder`;

function fileRow(file, descriptions) {
  const line = oneLine(descriptions && Object.prototype.hasOwnProperty.call(descriptions, file) ? descriptions[file] : '');
  return line ? `- ${code(file)} -- ${line}` : `- ${code(file)}`;
}

// A page under docs/ is a wiki link; a file outside it is a row naming its path.
const noteRow = (file) => (/^docs\/[^[\]|#]+\.md$/.test(file) ? `- [[doc/${file.slice(5, -3)}]]` : `- ${code(file)}`);

function generatedLines(page, descriptions) {
  const out = [];
  const part = (title, rows) => { if (rows.length) out.push(`## ${title}`, '', ...rows, ''); };
  if (page.kind === 'map') {
    part('Written about this repo', (page.notes || []).map(noteRow));
    part('Areas', page.areas.map((a) => `- [[${a.slug}|${linkText(folderName(a.folder))}]] -- ${plural(a.count, 'file')}`));
    part('Folders of binary or data files', page.folderRows.map((r) => coveredRow(r.folder, r.count)));
    part('Files with no area page', page.files.map((f) => fileRow(f, descriptions)));
  } else {
    out.push(`Back to the [[${page.mapSlug}|repo map]].`, '');
    for (const section of page.sections) part(linkText(section.title), section.files.map((f) => fileRow(f, descriptions)));
    part('Binary or data files', page.covered ? [coveredRow(page.folder, page.covered)] : []);
  }
  while (out[out.length - 1] === '') out.pop();
  return out;
}

// Where the marker lines are: a marker counts only as a whole line.
function markers(text) {
  const found = [];
  let at = 0;
  for (const line of text.split('\n')) {
    const bare = line.replace(/\r$/, '');
    if (bare === START || bare === END) found.push({ marker: bare, from: at, to: at + line.length });
    at += line.length + 1;
  }
  return found;
}

// -> { ok: true, text } | { ok: false, damaged: true, reason, text: oldText }. A damaged page is left exactly as it is.
function renderPage(page, descriptions, oldText) {
  const block = [START, ...generatedLines(page, descriptions), END].join('\n');
  if (oldText === undefined || oldText === null || oldText === '') return { ok: true, text: `# ${linkText(page.title)}\n\n${block}\n` };
  const found = markers(oldText);
  if (!found.length) return { ok: true, text: `${oldText}${oldText.endsWith('\n') ? '' : '\n'}\n${block}\n` };
  if (found.length !== 2 || found[0].marker !== START || found[1].marker !== END) {
    return { ok: false, damaged: true, reason: `the marker lines of ${page.path} are damaged: it needs one start line and then one end line`, text: oldText };
  }
  const tail = oldText.slice(found[1].to);
  return { ok: true, text: `${oldText.slice(0, found[0].from)}${block}${tail}` };
}

// The file and folder paths the generated part of a page lists (folders end in `/`): what a reader can reach from that page.
function listedPaths(text) {
  const found = markers(text);
  if (found.length !== 2 || found[0].marker !== START || found[1].marker !== END) return [];
  const out = [];
  for (const line of text.slice(found[0].to, found[1].from).split('\n')) {
    const m = /^- (`+)( ?)([\s\S]*?)\2\1(?: -- .*)?\r?$/.exec(line);
    if (m) out.push(m[3]);
  }
  return out;
}

module.exports = { renderPage, listedPaths, oneLine, code, START, END };
