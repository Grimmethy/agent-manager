// Known-lead check: finds lead URLs a lead-search draft hands in that are already on the known list.
// Self-contained and read-only: it runs git in the worktree and never writes. No callers yet.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const SKIP_HEADINGS = ['excluded', 'known', 'already known', 'rejected', 'duplicate'];
const URL_RE = /(?:https?:\/\/)?[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+\/[^\s)<>\]"',]+/g;
const HEADING_RE = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;

// Canonical key for a URL: lowercase, no scheme, no www., no query/fragment, no trailing slash or .git.
function normalizeUrl(url) {
  let s = String(url || '').trim().toLowerCase();
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  s = s.replace(/^www\./, '');
  s = s.split(/[?#]/)[0];
  s = s.replace(/\/+$/, '');
  s = s.replace(/\.git$/, '');
  s = s.replace(/\/+$/, '');
  return s;
}

// Collects URLs from the added lines of markdown files in a unified diff.
// Lines under a heading that begins with an excluded word are skipped.
// Context lines and added lines both move the heading state, so a full-context diff gives exact sections.
function handedInUrls(diffText) {
  const out = [];
  let isMd = false;
  let skipping = false;
  let inHunk = false;

  const updateSection = (content) => {
    const m = HEADING_RE.exec(content);
    if (!m) return;
    const h = m[1].toLowerCase().trim();
    skipping = SKIP_HEADINGS.some((p) => h === p || h.startsWith(p));
  };

  for (const line of String(diffText || '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      isMd = false;
      skipping = false;
      continue;
    }
    if (!inHunk) {
      if (line.startsWith('+++ ')) {
        const name = line.slice(4).trim();
        isMd = name !== '/dev/null' && /\.md$/i.test(name);
      } else if (line.startsWith('@@')) {
        inHunk = true;
      }
      continue;
    }
    if (line.startsWith('@@')) continue;
    const kind = line.charAt(0);
    if (kind === ' ') {
      updateSection(line.slice(1));
    } else if (kind === '+') {
      const content = line.slice(1);
      updateSection(content);
      if (isMd && !skipping) {
        const found = content.match(URL_RE);
        if (found) out.push(...found);
      }
    }
    // '-' (removed) and '\' (no newline marker) lines are ignored.
  }
  return out;
}

// Builds a unified-diff block that marks every line of an untracked file as added.
function newFileDiff(rel, text) {
  const body = text.split('\n');
  if (body.length && body[body.length - 1] === '') body.pop();
  return [
    'diff --git a/' + rel + ' b/' + rel,
    '--- /dev/null',
    '+++ b/' + rel,
    '@@ -0,0 +1,' + body.length + ' @@',
    ...body.map((l) => '+' + l),
  ].join('\n');
}

// Returns null when the task has its own request text or no known list.
function knownCount(task) {
  const ctx = (task && task.promptContext) || {};
  if (ctx.rawText) return 0;
  if (!Array.isArray(ctx.knownUrls) || ctx.knownUrls.length === 0) return 0;
  return ctx.knownUrls.length;
}

// Compares the leads the draft handed in (tracked edits vs HEAD, plus new .md files) with the known list.
// Returns null when the check does not apply, { error } when git or a read fails, else the counts and matches.
// Never throws.
function checkKnownLeads(task, worktreeDir) {
  try {
    const ctx = (task && task.promptContext) || {};
    const known = ctx.rawText ? null : ctx.knownUrls;
    if (!Array.isArray(known) || known.length === 0) return null;
    const gitOpts = { cwd: worktreeDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 24 };
    const { draftGitCall } = require('./draft-git.js');
    const git = (args) => { const c = draftGitCall(args, worktreeDir); return execFileSync('git', c.args, { ...gitOpts, env: c.env }); };
    const tracked = git(['diff', 'HEAD', '-U1000000', '--no-color', '--no-ext-diff']);
    const others = git(['ls-files', '--others', '--exclude-standard', '-z'])
      .split('\0')
      .filter((f) => /\.md$/i.test(f));
    const synthetic = others.map((rel) => newFileDiff(rel, fs.readFileSync(path.join(worktreeDir, rel), 'utf8')));
    const urls = handedInUrls([tracked, ...synthetic].join('\n'));
    const set = new Set(known.map((u) => normalizeUrl(u)));
    return {
      known: known.length,
      handedIn: urls.length,
      matches: [...new Set(urls.filter((u) => set.has(normalizeUrl(u))))],
    };
  } catch (e) {
    return { error: String((e && e.message) || e).split('\n')[0].slice(0, 160) };
  }
}

function knownLeadPromptNote(task) {
  const n = knownCount(task);
  if (!n) return '';
  const ctx = (task && task.promptContext) || {};
  const knownUrls = Array.isArray(ctx.knownUrls) ? ctx.knownUrls : [];
  let note = 'Already known leads: ' + n + ' URLs are on the known list.';
  if (knownUrls.length > 0) {
    note += ' First known URL: ' + knownUrls[0] + '.';
  }
  note += ' Do not hand in any of them again.';
  // Cap at 4000 characters to fit in the prompt context
  if (note.length > 4000) {
    note = note.slice(0, 3990) + '... (truncated)';
  }
  return note;
}

function knownLeadFollowUpNote(task) {
  const n = knownCount(task);
  if (!n) return '';
  return 'The known-lead check compares your handed-in leads with ' + n + ' known URLs; remove any that repeat them.';
}

// One line for the result: PASS, FAIL or NOT RUN.
function knownLeadResultLine(check) {
  if (!check || check.error) {
    const why = check && check.error ? ' (' + check.error + ')' : '';
    return 'NOT RUN: known-lead check did not run' + why + '.';
  }
  if (check.matches.length) {
    return 'FAIL: ' + check.matches.length + ' handed-in lead(s) already known: ' + check.matches.join(', ') +
      '. Checked ' + check.handedIn + ' against ' + check.known + ' known.';
  }
  return 'PASS: ' + check.handedIn + ' handed-in lead(s) checked against ' + check.known + ' known; none already known.';
}

module.exports = { normalizeUrl, handedInUrls, checkKnownLeads, knownLeadPromptNote, knownLeadFollowUpNote, knownLeadResultLine };
