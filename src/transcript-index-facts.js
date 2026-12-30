'use strict';

// Deterministic facts extractor for parsed Claude Code transcripts.
// Pure functions: no I/O, no clock reads, no side effects.
// Each function takes an array of parsed transcript lines and returns results sorted by line number ascending.
//
// FF-5: factsFromChatRecord() turns one chat-plugin context-log record into the same lines shape and runs
// it through these same extractors (no copy), and renderLinkBlocks() renders the resulting links. The
// chat-log machine dir lives here so context-log-sweep.js and discussed-in-sweep.js share it without a
// require cycle.

const path = require('path');
const { featureSlugOf } = require('./lib/grill-model.js');

// Machine-written chat note dir under the SecondBrain root (excluded from brain_dump_sort).
const CHAT_CONTEXT_LOG_SUBDIR = path.join('Agent Manager Reports', 'Chat Context Logs');

// Extract tool calls whose paths match `feature-forge/features/<slug>/` or target the `:7466` API.
// Returns Array<{ line: number, slug: string, tool: string, target: string }>
function featureForgeEntries(lines) {
  const results = [];
  for (const line of lines) {
    if (!line.toolCalls) continue;
    for (const call of line.toolCalls) {
      const args = call.args || call.input || {};
      const target = args.path || args.target || '';
      if (typeof target !== 'string') continue;
      
      // Match feature-forge/features/<slug>/ pattern
      const featureMatch = target.match(/^feature-forge\/features\/([^/]+)\//);
      if (featureMatch) {
        results.push({
          line: line.line,
          slug: featureMatch[1],
          tool: call.tool,
          target: target,
        });
        continue;
      }
      
      // Match :7466 API endpoint
      if (target.includes(':7466')) {
        results.push({
          line: line.line,
          slug: 'api',
          tool: call.tool,
          target: target,
        });
      }
    }
  }
  return results.sort((a, b) => a.line - b.line);
}

// Extract queue file names filed.
// Returns Array<{ line: number, queueFile: string }>
function tasksFiled(lines) {
  const results = [];
  for (const line of lines) {
    if (!line.toolCalls) continue;
    for (const call of line.toolCalls) {
      const args = call.args || call.input || {};
      const target = args.path || args.target || '';
      if (typeof target !== 'string') continue;
      
      // Match transcript-index-inbox/ pattern
      const match = target.match(/transcript-index-inbox\/([^/]+)/);
      if (match) {
        results.push({
          line: line.line,
          queueFile: match[1],
        });
      }
    }
  }
  return results.sort((a, b) => a.line - b.line);
}

// Extract repos and files touched.
// Returns Array<{ line: number, repo: string, path: string }>
function reposAndFiles(lines) {
  const results = [];
  for (const line of lines) {
    if (!line.toolCalls) continue;
    for (const call of line.toolCalls) {
      const args = call.args || call.input || {};
      const target = args.path || args.target || '';
      if (typeof target !== 'string') continue;
      
      // Skip paths already handled by other extractors or URLs
      if (target.includes('feature-forge/features/') || target.includes('transcript-index-inbox/') || target.includes('docs/design/') || target.startsWith('http://') || target.startsWith('https://')) continue;
      
      // Match repo/path pattern (e.g., "repo: feature-forge" or "feature-forge/src/...")
      const match = target.match(/^(?:repo:\s*)?([^/]+)\/(.+)$/);
      if (match) {
        const repo = match[1];
        const filePath = match[2];
        results.push({
          line: line.line,
          repo: repo,
          path: filePath,
        });
      }
    }
  }
  return results.sort((a, b) => a.line - b.line);
}

// Extract design documents written.
// Returns Array<{ line: number, path: string }>
function designDocsWritten(lines) {
  const results = [];
  for (const line of lines) {
    if (!line.toolCalls) continue;
    for (const call of line.toolCalls) {
      const args = call.args || call.input || {};
      const target = args.path || args.target || '';
      if (typeof target !== 'string') continue;
      
      // Match design doc pattern (e.g., "docs/design/", "design-docs/", "*.md")
      const match = target.match(/^(?:docs\/(?:design|design-docs)\/|design-docs\/)?(.+\.md)$/);
      if (match) {
        results.push({
          line: line.line,
          path: match[1],
        });
      }
    }
  }
  return results.sort((a, b) => a.line - b.line);
}

// Validate that quotes are exact substrings of the referenced user lines.
// Drops decisions with empty quote, missing lineRef, or quote not found in line.
// Returns Array<{ quote: string, lineRef: number }>
function validateDecisions(decisions, lines) {
  if (!Array.isArray(decisions) || !Array.isArray(lines)) return [];
  
  const results = [];
  for (const decision of decisions) {
    if (!decision || typeof decision.quote !== 'string' || typeof decision.lineRef !== 'number') continue;
    if (decision.quote === '') continue; // Drop empty quotes
    
    const line = lines.find(l => l.line === decision.lineRef && l.role === 'user');
    if (!line || typeof line.text !== 'string') continue;
    
    // Keep only if quote is an exact substring of the user line
    if (line.text.includes(decision.quote)) {
      results.push({
        quote: decision.quote,
        lineRef: decision.lineRef,
      });
    }
  }
  return results;
}

// A chat record path as the extractors expect it: relative to the github root ("<repo>/<file>").
// A bare relative path is taken as relative to the chat's own repo; an absolute path outside the
// github root is kept absolute (it can still be a design doc, never a repo). URLs are dropped.
function chatPathArg(p, githubRoot, repoName) {
  if (typeof p !== 'string' || !p.trim()) return null;
  const s = p.trim();
  if (/^https?:\/\//.test(s)) return null;
  if (!path.isAbsolute(s)) {
    const clean = s.replace(/^\.\//, '');
    return repoName ? `${repoName}/${clean}` : clean;
  }
  if (githubRoot) {
    const rel = path.relative(githubRoot, s);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
  }
  return s;
}

const safeName = (n) => String(n || '').replace(/[\[\]|#\n\r]/g, '').trim();

// One chat-plugin context-log record -> { features, repos, designDocs } (note names, deduplicated).
// record: { sessionId, summary, taskRef?, paths? }. findTask(id) returns the task record or null (production
// passes a findTaskAnywhere wrapper); an unresolved taskRef adds nothing. Missing/empty input gives empty
// lists, never a throw.
function factsFromChatRecord(record, { findTask, githubRoot, repoName } = {}) {
  const facts = { features: [], repos: [], designDocs: [] };
  if (!record || typeof record !== 'object') return facts;
  const add = (arr, v) => { const n = safeName(v); if (n && !arr.includes(n)) arr.push(n); };

  if (record.taskRef && typeof findTask === 'function') {
    let task = null;
    try { task = findTask(String(record.taskRef)); } catch { task = null; }
    if (task && typeof task === 'object') {
      try { add(facts.features, featureSlugOf(task, new Map())); } catch { /* no feature origin */ }
    }
  }

  const args = (Array.isArray(record.paths) ? record.paths : [])
    .map((p) => chatPathArg(p, githubRoot, repoName))
    .filter(Boolean);
  if (args.length === 0) return facts;
  const lines = [{
    line: 1,
    role: 'assistant',
    text: String(record.summary || ''),
    toolCalls: args.map((a) => ({ tool: 'chat-path', args: { path: a } })),
  }];
  const featureTargets = new Set();
  for (const f of featureForgeEntries(lines)) {
    featureTargets.add(f.target);
    if (f.slug !== 'api') add(facts.features, f.slug);
  }
  for (const r of reposAndFiles(lines)) add(facts.repos, r.repo);
  for (const call of lines[0].toolCalls) {
    const one = [{ line: 1, toolCalls: [call] }];
    if (featureTargets.has(call.args.path)) continue; // a feature entry's own files are not design docs
    if (reposAndFiles(one).length) continue; // an ordinary repo file (README.md) is not a design doc
    for (const d of designDocsWritten(one)) add(facts.designDocs, path.basename(d.path, '.md'));
  }
  return facts;
}

const LINK_SECTIONS = [
  ['features', 'Feature Forge Entries'],
  ['repos', 'Repos and Files'],
  ['designDocs', 'Design Docs Written'],
];

// Markdown blocks of [[wikilinks]] for the facts, leaving out any link existingText already carries,
// so re-running over the same note adds nothing. Returns '' when there is nothing new.
function renderLinkBlocks(facts, existingText = '') {
  const have = String(existingText || '');
  const out = [];
  for (const [key, heading] of LINK_SECTIONS) {
    const seen = new Set();
    const names = (facts && Array.isArray(facts[key]) ? facts[key] : [])
      .map(safeName)
      .filter((n) => n && !seen.has(n) && seen.add(n) && !have.includes(`[[${n}]]`));
    if (names.length) out.push(`\n## ${heading}\n\n${names.map((n) => `- [[${n}]]`).join('\n')}\n`);
  }
  return out.join('');
}

module.exports = {
  featureForgeEntries,
  tasksFiled,
  reposAndFiles,
  designDocsWritten,
  validateDecisions,
  factsFromChatRecord,
  renderLinkBlocks,
  CHAT_CONTEXT_LOG_SUBDIR,
};
