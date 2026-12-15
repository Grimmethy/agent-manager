'use strict';

// build-exam-tasks.js: builds repo_examination tasks from prior-art rows.
//
// Signature: buildExamTasks({ feature, rows, openTasks, analysisDir })
// - feature: the slug/feature name (from opts.slug in prior-art-runner)
// - rows: array of row objects from readUseAdaptRows
// - openTasks: array of existing task ids in the queue (for dedupe)
// - analysisDir: directory for analysis files (from opts.analysisDir)
//
// Returns: array of task objects with { id, domain, source, title, promptContext }

function buildExamTasks({ feature, rows, openTasks, analysisDir }) {
  if (!feature || !Array.isArray(rows) || rows.length === 0) return [];
  
  const tasks = [];
  const seenUrls = new Set();
  
  for (const row of rows) {
    // Skip duplicates by URL
    if (seenUrls.has(row.url)) continue;
    seenUrls.add(row.url);
    
    // Skip if the row is missing required fields
    if (!row.name || !row.url) continue;
    
    // Generate a unique task ID
    const taskId = `repo-exam-${feature}-${row.url.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 50)}`;
    
    // Check if this task already exists (dedupe)
    if (openTasks && openTasks.includes(taskId)) continue;
    
    const task = {
      id: taskId,
      domain: 'repo_examination',
      source: 'prior_art',
      title: `Examine repo: ${row.name} (${row.url})`,
      promptContext: {
        feature,
        repoUrl: row.url,
        repoName: row.name,
        label: row.label,
        license: row.license,
        stars: row.stars,
        lastCommit: row.lastCommit,
        reason: row.reason,
        analysisDir,
      },
    };
    
    tasks.push(task);
  }
  
  return tasks;
}

module.exports = { buildExamTasks };
