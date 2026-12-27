'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { run } = require('./html-script-parse.js');

// Helper to create a temporary directory with test files
function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'html-script-parse-test-'));
}

// Helper to create a mock branch with getChangedFiles
function createMockBranch(files) {
  return {
    getChangedFiles: async () => files
  };
}

// Helper to write a file in temp dir
function writeFile(dir, relativePath, content) {
  const fullPath = path.join(dir, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
  return fullPath;
}

test('html-script-parse: valid HTML with valid scripts passes', async () => {
  const dir = createTempDir();
  const htmlFile = writeFile(dir, 'test.html', `
    <!DOCTYPE html>
    <html>
    <head>
      <script>
        console.log('hello');
      </script>
    </head>
    <body>
      <script>
        const x = 1;
      </script>
    </body>
    </html>
  `);

  const branch = createMockBranch([htmlFile]);
  const results = await run(branch);

  assert.equal(results.length, 0, 'Should have no errors for valid HTML with valid scripts');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('html-script-parse: invalid HTML scripts report errors', async () => {
  const dir = createTempDir();
  const htmlFile = writeFile(dir, 'test.html', `
    <!DOCTYPE html>
    <html>
    <body>
      <script>
        const x = ; // Invalid syntax
      </script>
    </body>
    </html>
  `);

  const branch = createMockBranch([htmlFile]);
  const results = await run(branch);

  assert.equal(results.length, 1, 'Should report one error');
  assert.equal(results[0].type, 'needs-work');
  assert.ok(results[0].file.includes('test.html'));
  assert.ok(results[0].line > 0);
  assert.ok(results[0].error);
  assert.ok(results[0].message);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('html-script-parse: valid .js files pass', async () => {
  const dir = createTempDir();
  const jsFile = writeFile(dir, 'test.js', `
    const x = 1;
    function foo() {
      return x + 1;
    }
    module.exports = { foo };
  `);

  const branch = createMockBranch([jsFile]);
  const results = await run(branch);

  assert.equal(results.length, 0, 'Should have no errors for valid .js file');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('html-script-parse: invalid .js files report errors', async () => {
  const dir = createTempDir();
  const jsFile = writeFile(dir, 'test.js', `
    const x = ; // Invalid syntax
  `);

  const branch = createMockBranch([jsFile]);
  const results = await run(branch);

  assert.equal(results.length, 1, 'Should report one error');
  assert.equal(results[0].type, 'needs-work');
  assert.ok(results[0].file.includes('test.js'));
  assert.ok(results[0].line > 0);
  assert.ok(results[0].error);
  assert.ok(results[0].message);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('html-script-parse: empty branch returns empty array', async () => {
  const branch = createMockBranch([]);
  const results = await run(branch);

  assert.equal(results.length, 0, 'Should return empty array for empty branch');
});

test('html-script-parse: non-HTML/JS files are ignored', async () => {
  const dir = createTempDir();
  const pyFile = writeFile(dir, 'test.py', 'print("hello")');

  const branch = createMockBranch([pyFile]);
  const results = await run(branch);

  assert.equal(results.length, 0, 'Should ignore non-HTML/JS files');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('html-script-parse: multiple script blocks in one HTML file', async () => {
  const dir = createTempDir();
  const htmlFile = writeFile(dir, 'test.html', `
    <html>
    <body>
      <script>
        const x = 1;
      </script>
      <script>
        const y = ; // Invalid
      </script>
    </body>
    </html>
  `);

  const branch = createMockBranch([htmlFile]);
  const results = await run(branch);

  assert.equal(results.length, 1, 'Should report one error for the invalid script');
  assert.equal(results[0].type, 'needs-work');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('html-script-parse: empty script blocks are skipped', async () => {
  const dir = createTempDir();
  const htmlFile = writeFile(dir, 'test.html', `
    <html>
    <body>
      <script></script>
      <script>
      </script>
    </body>
    </html>
  `);

  const branch = createMockBranch([htmlFile]);
  const results = await run(branch);

  assert.equal(results.length, 0, 'Should skip empty script blocks');
  fs.rmSync(dir, { recursive: true, force: true });
});
