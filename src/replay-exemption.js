'use strict';

// Replay the newly-declared-identifier exemption against historical ungrounded-field blocks.
// Reads pipeline-history.log for fact-check-block entries, looks up each task to get the
// draft text, runs extractNewlyDeclaredIdentifiers, and reports which blocks would now pass.

const fs = require('fs');
const path = require('path');

// Load the fact-checker module for extractNewlyDeclaredIdentifiers
const factChecker = require('./fact-checker.js');
const { extractNewlyDeclaredIdentifiers } = factChecker;

// Load pipeline history reader
const { readPipelineHistory } = require('./pipeline-history.js');

// Load task-anywhere for looking up historical tasks
const { findTaskAnywhere } = require('./task-anywhere.js');

// Find the pipeline directory
function findPipelineDir() {
  // Check common locations
  const candidates = [
    './pipeline',
    process.env.AGENT_MANAGER_PIPELINE_DIR,
  ].filter(Boolean);
  
  for (const dir of candidates) {
    const absDir = path.resolve(dir);
    if (fs.existsSync(path.join(absDir, 'instances', 'pipeline-history.log'))) {
      return absDir;
    }
  }
  
  // Check if pipeline directory exists at all
  const pipelineDir = path.resolve('./pipeline');
  if (fs.existsSync(pipelineDir)) {
    return pipelineDir;
  }
  
  return null;
}

function main() {
  const pipelineDir = findPipelineDir();
  
  if (!pipelineDir) {
    console.error('No pipeline directory found');
    process.exit(1);
  }
  
  const historyLog = path.join(pipelineDir, 'instances', 'pipeline-history.log');
  
  if (!fs.existsSync(historyLog)) {
    console.error('No pipeline-history.log found at', historyLog);
    // Create empty report
    const report = {
      totalBlocks: 0,
      flippedToPass: 0,
      stillBlocks: 0,
      flippedBlocks: [],
      stillBlockingBlocks: [],
    };
    writeReport(report);
    return;
  }
  
  // Read all fact-check-block entries
  const entries = readPipelineHistory(pipelineDir, { type: 'fact-check-block' });
  
  const flippedBlocks = [];
  const stillBlockingBlocks = [];
  
  for (const entry of entries) {
    const ungroundedFields = (entry.flags || []).filter(f => f.type === 'ungrounded-field');
    if (ungroundedFields.length === 0) continue;
    
    // Look up the task to get draft text
    let taskData = null;
    try {
      taskData = findTaskAnywhere(pipelineDir, entry.taskId);
    } catch (e) {
      // Task not found, skip
      continue;
    }
    
    if (!taskData || !taskData.data) continue;
    
    const task = taskData.data;
    const draftText = task.implementResponse || task.planResponse || '';
    
    if (!draftText) continue;
    
    // Run the exemption check
    const newlyDeclared = extractNewlyDeclaredIdentifiers(draftText);
    const flippedFields = [];
    const stillBlockingFields = [];
    
    for (const flag of ungroundedFields) {
      const field = flag.detail || flag.citedValue;
      if (!field) continue;
      
      if (newlyDeclared.has(field)) {
        flippedFields.push({
          field,
          taskId: entry.taskId,
          line: findDeclarationLine(draftText, field),
        });
      } else {
        stillBlockingFields.push({
          field,
          taskId: entry.taskId,
        });
      }
    }
    
    if (flippedFields.length > 0) {
      flippedBlocks.push({
        taskId: entry.taskId,
        source: entry.source,
        flags: flippedFields,
      });
    }
    
    if (stillBlockingFields.length > 0) {
      stillBlockingBlocks.push({
        taskId: entry.taskId,
        source: entry.source,
        flags: stillBlockingFields,
      });
    }
  }
  
  const report = {
    totalBlocks: flippedBlocks.length + stillBlockingBlocks.length,
    flippedToPass: flippedBlocks.length,
    stillBlocks: stillBlockingBlocks.length,
    flippedBlocks,
    stillBlockingBlocks,
  };
  
  writeReport(report);
}

function findDeclarationLine(draftText, fieldName) {
  const lines = draftText.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('+') && line.includes(fieldName)) {
      return i + 1; // 1-indexed
    }
  }
  return null;
}

function writeReport(report) {
  const docsDir = './docs';
  const outputPath = path.join(docsDir, 'fact-checker-exemption-replay.md');
  
  fs.mkdirSync(docsDir, { recursive: true });
  
  let md = '# Fact-Checker Exemption Replay\n\n';
  md += `Replayed the newly-declared-identifier exemption against all historical ungrounded-field blocks.\n\n`;
  md += `**Summary:**\n`;
  md += `- Total historical blocks: ${report.totalBlocks}\n`;
  md += `- Flipped to pass: ${report.flippedToPass}\n`;
  md += `- Still block: ${report.stillBlocks}\n\n`;
  
  if (report.flippedBlocks.length > 0) {
    md += `## Blocks Flipped to Pass\n\n`;
    for (const block of report.flippedBlocks) {
      md += `### ${block.taskId} (${block.source})\n\n`;
      for (const flag of block.flags) {
        const lineInfo = flag.line ? ` on line ${flag.line}` : '';
        md += `- \`${flag.field}\`${lineInfo}: declared on a + line of that draft\n`;
      }
      md += '\n';
    }
  }
  
  if (report.stillBlockingBlocks.length > 0) {
    md += `## Blocks That Still Block\n\n`;
    for (const block of report.stillBlockingBlocks) {
      const fieldList = block.flags.map(f => `\`${f.field}\``).join(', ');
      md += `- ${block.taskId} (${block.source}): ${fieldList}\n`;
    }
    md += '\n';
  }
  
  if (report.totalBlocks === 0) {
    md += `No historical ungrounded-field blocks found in pipeline history.\n\n`;
    md += `To run this replay after data has accumulated:\n`;
    md += `1. Ensure pipeline-history.log exists in the pipeline directory\n`;
    md += `2. Run: node src/replay-exemption.js\n`;
    md += `3. Review docs/fact-checker-exemption-replay.md\n`;
  }
  
  fs.writeFileSync(outputPath, md, 'utf8');
  console.log(`Report written to ${outputPath}`);
}

main();
