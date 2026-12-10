'use strict';

// Deterministic facts extractor for parsed Claude Code transcripts.
// Pure functions: no I/O, no clock reads, no side effects.
// Each function takes an array of parsed transcript lines and returns results sorted by line number ascending.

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

module.exports = {
  featureForgeEntries,
  tasksFiled,
  reposAndFiles,
  designDocsWritten,
  validateDecisions,
};
