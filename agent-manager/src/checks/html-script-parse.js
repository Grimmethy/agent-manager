'use strict';

const vm = require('vm');

// html-script-parse: validate JavaScript inside <script> blocks in HTML files
// and entire .js files via vm.Script. Returns CheckResult[] with parse errors.

const SCRIPT_BLOCK_RE = /<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi;

function validateScriptContent(content, file, startLine) {
  try {
    new vm.Script(content, { filename: file, lineOffset: startLine });
    return [];
  } catch (err) {
    return [{
      type: 'needs-work',
      file,
      line: err.lineNumber || startLine,
      error: err.name || 'SyntaxError',
      message: err.message || 'Invalid JavaScript syntax'
    }];
  }
}

async function run(branch) {
  const results = [];
  const changedFiles = await branch.getChangedFiles();

  for (const file of changedFiles) {
    if (file.endsWith('.html') || file.endsWith('.htm')) {
      // Read file content and extract script blocks
      const fs = require('fs');
      let content;
      try {
        content = fs.readFileSync(file, 'utf8');
      } catch (err) {
        results.push({
          type: 'needs-work',
          file,
          error: 'ReadError',
          message: `Failed to read file: ${err.message}`
        });
        continue;
      }

      // Find all <script> blocks
      let match;
      SCRIPT_BLOCK_RE.lastIndex = 0;
      while ((match = SCRIPT_BLOCK_RE.exec(content)) !== null) {
        const scriptContent = match[1];
        if (!scriptContent.trim()) continue; // Skip empty scripts

        // Calculate line number of the script start
        const scriptStart = match.index;
        const lineOffset = (content.substring(0, scriptStart).match(/\n/g) || []).length + 1;

        const errors = validateScriptContent(scriptContent, file, lineOffset);
        results.push(...errors);
      }
    } else if (file.endsWith('.js')) {
      // Validate entire .js file
      const fs = require('fs');
      let content;
      try {
        content = fs.readFileSync(file, 'utf8');
      } catch (err) {
        results.push({
          type: 'needs-work',
          file,
          error: 'ReadError',
          message: `Failed to read file: ${err.message}`
        });
        continue;
      }

      const errors = validateScriptContent(content, file, 1);
      results.push(...errors);
    }
  }

  return results;
}

module.exports = {
  name: 'html-script-parse',
  run
};
