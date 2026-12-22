#!/usr/bin/env node
'use strict';

// Mutation testing for the two substantive changes in this task:
// 1. Plausible-project-file exception in deep-dive-grounding-check.js
// 2. 429 retry with backoff in ollama-http.js
//
// For each mutation, we verify that at least one test fails (catches the mutation).
// If a test passes after a mutation, the mutation is "survived" and the test doesn't
// pin that rule.

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const GROUNDING_SRC = path.join(__dirname, '..', 'src', 'deep-dive-grounding-check.js');
const OLLAMA_SRC = path.join(__dirname, '..', 'src', 'ollama-http.js');
const GROUNDING_TEST = path.join(__dirname, 'draft-grounding.test.js');
const RETRY_TEST = path.join(__dirname, 'draft-429-retry.test.js');

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

function write(file, content) {
  fs.writeFileSync(file, content);
}

function runTest(testFile) {
  try {
    execSync(`node --test ${testFile}`, { stdio: 'pipe', timeout: 60000 });
    return true; // pass
  } catch {
    return false; // fail
  }
}

// --- Mutation 1: Remove plausible-path exception ---
console.log('Mutation 1: Remove plausible-path exception (continue line)');
let src = read(GROUNDING_SRC);
const backup1 = src;
// Replace the 'continue;' line after isPlausibleProjectPath with a no-op
src = src.replace(
  /(if \(isPlausibleProjectPath\(symbol, files\)\) \{\s*\n)\s*continue;/,
  '$1// MUTATED: removed continue'
);
write(GROUNDING_SRC, src);
const m1Pass = runTest(GROUNDING_TEST);
console.log(`  Result: ${m1Pass ? 'PASS (mutation survived - BAD)' : 'FAIL (mutation caught - GOOD)'}`);
write(GROUNDING_SRC, backup1);

// --- Mutation 2: Remove isPlausibleProjectPath function entirely ---
console.log('Mutation 2: Remove isPlausibleProjectPath function');
src = read(GROUNDING_SRC);
const backup2 = src;
// Remove the function definition and its call site
src = src.replace(
  /\/\/ A cited path is a plausible reference.*?function isPlausibleProjectPath.*?\n\}/s,
  '// MUTATED: removed isPlausibleProjectPath'
);
src = src.replace(
  /      if \(isPlausibleProjectPath\(symbol, files\)\) \{\s*\n.*?\n      \}\s*\n/,
      '      // MUTATED: removed isPlausibleProjectPath call\n'
);
write(GROUNDING_SRC, src);
const m2Pass = runTest(GROUNDING_TEST);
console.log(`  Result: ${m2Pass ? 'PASS (mutation survived - BAD)' : 'FAIL (mutation caught - GOOD)'}`);
write(GROUNDING_SRC, backup2);

// --- Mutation 3: Set MAX_429_ATTEMPTS to 1 ---
console.log('Mutation 3: Set MAX_429_ATTEMPTS to 1');
src = read(OLLAMA_SRC);
const backup3 = src;
src = src.replace('const MAX_429_ATTEMPTS = 5;', 'const MAX_429_ATTEMPTS = 1; // MUTATED');
write(OLLAMA_SRC, src);
const m3Pass = runTest(RETRY_TEST);
console.log(`  Result: ${m3Pass ? 'PASS (mutation survived - BAD)' : 'FAIL (mutation caught - GOOD)'}`);
write(OLLAMA_SRC, backup3);

// --- Mutation 4: Remove backoff delay (use 0ms) ---
console.log('Mutation 4: Remove backoff delay (use 0ms)');
src = read(OLLAMA_SRC);
const backup4 = src;
src = src.replace('const BASE_429_DELAY_MS = 1000;', 'const BASE_429_DELAY_MS = 0; // MUTATED');
write(OLLAMA_SRC, src);
const m4Pass = runTest(RETRY_TEST);
console.log(`  Result: ${m4Pass ? 'PASS (mutation survived - BAD)' : 'FAIL (mutation caught - GOOD)'}`);
write(OLLAMA_SRC, backup4);

// --- Mutation 5: Remove 429 retry entirely (just call through) ---
console.log('Mutation 5: Remove 429 retry (call postJsonInner directly)');
src = read(OLLAMA_SRC);
const backup5 = src;
// Replace the entire postJson function body to bypass retry
// Find the postJson function and replace its return statement
const lines5 = src.split('\n');
let inPostJson = false;
let braceCount = 0;
let started = false;
const newLines5 = [];
for (const line of lines5) {
  if (line.includes('function postJson(')) {
    inPostJson = true;
    started = true;
    newLines5.push(line);
    continue;
  }
  if (started) {
    if (line.includes('return retryOn429')) {
      newLines5.push('  return postJsonInner(urlString, bodyObj, timeoutMs, extraHeaders); // MUTATED: removed retry');
      // Skip remaining lines until function closing brace
      braceCount = 1;
      continue;
    }
    if (braceCount > 0) {
      if (line.includes('{')) braceCount++;
      if (line.includes('}')) braceCount--;
      if (braceCount === 0) {
        newLines5.push('}');
        started = false;
        inPostJson = false;
      }
      continue;
    }
  }
  newLines5.push(line);
}
write(OLLAMA_SRC, newLines5.join('\n'));
const m5Pass = runTest(RETRY_TEST);
console.log(`  Result: ${m5Pass ? 'PASS (mutation survived - BAD)' : 'FAIL (mutation caught - GOOD)'}`);
write(OLLAMA_SRC, backup5);

console.log('\n--- Summary ---');
console.log('All mutations should be caught (tests should FAIL after mutation).');
console.log('If a mutation is "survived", the corresponding test does not pin that rule.');
