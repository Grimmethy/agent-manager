'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SQL_FILE = path.join(__dirname, '..', 'features', 'pipeline-workers-get-read-only-access-to-property-forager-production-data-to-investigate-data-defects', 'ff-1', 'create-read-only-role.sql');

test('SQL file exists', () => {
  assert.equal(fs.existsSync(SQL_FILE), true, 'create-read-only-role.sql must exist');
});

test('SQL contains CONNECTION LIMIT 2', () => {
  const sql = fs.readFileSync(SQL_FILE, 'utf8');
  assert.match(sql, /CONNECTION LIMIT 2/i, 'SQL must contain CONNECTION LIMIT 2');
});

test('SQL contains statement_timeout', () => {
  const sql = fs.readFileSync(SQL_FILE, 'utf8');
  assert.match(sql, /statement_timeout/i, 'SQL must contain statement_timeout');
});

test('SQL does not GRANT excluded tables', () => {
  const sql = fs.readFileSync(SQL_FILE, 'utf8');
  const lines = sql.split('\n');
  const excludedTables = ['user', 'supportticket', 'cletus', 'payment', 'contact'];
  for (const line of lines) {
    const trimmed = line.trim().toLowerCase();
    if (trimmed.startsWith('grant')) {
      for (const table of excludedTables) {
        assert.doesNotMatch(trimmed, new RegExp(table, 'i'), `GRANT line must not reference ${table}: ${line}`);
      }
    }
  }
});

test('SQL contains no password literal', () => {
  const sql = fs.readFileSync(SQL_FILE, 'utf8');
  const lines = sql.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    // Skip comment lines
    if (trimmed.startsWith('--') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
      continue;
    }
    assert.doesNotMatch(trimmed, /password\s*=\s*['"][^'"]+['"]/i, 'SQL must not contain password literal: ' + line);
  }
});

test('SQL contains no setInterval/setTimeout/while(true)', () => {
  const sql = fs.readFileSync(SQL_FILE, 'utf8');
  assert.doesNotMatch(sql, /setInterval/i, 'SQL must not contain setInterval');
  assert.doesNotMatch(sql, /setTimeout/i, 'SQL must not contain setTimeout');
  assert.doesNotMatch(sql, /while\s*\(\s*true\s*\)/i, 'SQL must not contain while(true)');
});
