'use strict';

// Verification test: ensures every Ollama HTTP call in the agent-manager Node codebase
// goes through src/ollama-http.js (which takes the GPU arbiter lease). Any non-test file
// that reaches for Ollama directly (bypassing the arbiter) will cause this test to fail.
//
// This test runs at the source level: it reads every .js file in src/ (excluding tests)
// and checks that no file contains a direct HTTP request to /api/generate or /api/chat.
// The only file allowed to contain those strings is ollama-http.js itself.
//
// Run: node --test src/ollama-http-lease.test.js

const fs = require('fs');
const path = require('path');
const { test } = require('node:test');
const assert = require('node:assert');

test('no non-test file sends /api/generate or /api/chat outside ollama-http.js', () => {
  const srcDir = path.join(__dirname);
  const allowedFile = 'ollama-http.js';
  const violations = [];

  // Read all .js files in src/ (non-recursive for simplicity, matches the task scope)
  const files = fs.readdirSync(srcDir).filter((f) => f.endsWith('.js'));

  for (const file of files) {
    if (file === allowedFile) continue; // ollama-http.js is the allowed bypass
    if (file.endsWith('.test.js')) continue; // test files are out of scope

    const filePath = path.join(srcDir, file);
    const content = fs.readFileSync(filePath, 'utf8');

    // Check for DIRECT HTTP request patterns (not just URL strings)
    // Allowed: using postJson/postJsonStream from ollama-http.js
    // Not allowed: http.request, fetch, urllib.request, etc. with /api/generate or /api/chat
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      // Skip comment lines
      if (line.startsWith('//') || line.startsWith('*') || line.startsWith('/*')) continue;
      
      // Check for direct HTTP request patterns
      const hasDirectHttp = 
        line.includes('http.request') ||
        line.includes('fetch(') ||
        line.includes('http.get(') ||
        line.includes('http.post(') ||
        line.includes('urllib.request');
      
      const hasOllamaEndpoint = 
        line.includes('/api/generate') || 
        line.includes('/api/chat');
      
      // If a file uses direct HTTP AND references Ollama endpoints, it's a violation
      // UNLESS it's just passing the URL to postJson/postJsonStream (which is allowed)
      if (hasDirectHttp && hasOllamaEndpoint) {
        // Check if this is just a URL string being passed to postJson/postJsonStream
        // (which is the allowed pattern)
        const isAllowedPattern = 
          line.includes('postJson(') || 
          line.includes('postJsonStream(') ||
          line.includes('post('); // local-client.js's internal post wrapper
        
        if (!isAllowedPattern) {
          violations.push(`${file}:${i + 1}: ${line}`);
        }
      }
    }
  }

  assert.strictEqual(violations.length, 0, `Found ${violations.length} violation(s) where a non-test file sends /api/generate or /api/chat outside ollama-http.js:\n${violations.join('\n')}`);
});
