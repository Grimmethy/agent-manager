const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { classifyBashShape } = require('../src/chat-bash-shape.js');

describe('chat-run-bash corpus', () => {
  const corpusPath = path.join(__dirname, 'corpus', 'chat-run-bash.corpus.json');
  let corpus;

  before(() => {
    const raw = fs.readFileSync(corpusPath, 'utf8');
    corpus = JSON.parse(raw);
  });

  it('has at least 80 entries (or all available if fewer)', () => {
    assert.ok(corpus.length >= 80, `Expected >= 80 entries, got ${corpus.length}`);
  });

  it('has valid structure for every entry', () => {
    for (const entry of corpus) {
      assert.ok(entry.cmd, 'entry must have cmd');
      assert.ok(typeof entry.cmd === 'string', 'cmd must be string');
      assert.ok(['read', 'write-attempt', 'network', 'background'].includes(entry.kind),
        `entry ${entry.cmd} has invalid kind: ${entry.kind}`);
      assert.ok(entry.note, 'entry must have note');
    }
  });

  it('classifies every command correctly', () => {
    let mismatches = 0;
    for (const entry of corpus) {
      const classified = classifyBashShape(entry.cmd);
      if (classified !== entry.kind) {
        console.log(`MISMATCH: "${entry.cmd}" expected ${entry.kind}, got ${classified}`);
        mismatches++;
      }
    }
    assert.equal(mismatches, 0, `Expected 0 mismatches, got ${mismatches}`);
  });

  it('has no secrets (secret scan)', () => {
    const raw = fs.readFileSync(corpusPath, 'utf8');
    const secretRe = /ghp_[A-Za-z0-9]{36,}|sk-[A-Za-z0-9]{20,}|@[a-z0-9.-]+\.(com|net|org)\b|\bBearer\s/;
    assert.ok(!secretRe.test(raw), 'Corpus contains potential secrets');
  });

  it('prints over-block and under-block rates', () => {
    let overBlock = 0;
    let underBlock = 0;
    let readCount = 0;
    let nonReadCount = 0;

    for (const entry of corpus) {
      const classified = classifyBashShape(entry.cmd);
      
      if (entry.kind === 'read') {
        readCount++;
        if (classified !== 'read') {
          overBlock++;
        }
      } else {
        nonReadCount++;
        if (classified === 'read') {
          underBlock++;
        }
      }
    }

    const overBlockRate = readCount > 0 ? (overBlock / readCount) * 100 : 0;
    const underBlockRate = nonReadCount > 0 ? (underBlock / nonReadCount) * 100 : 0;

    console.log(`\n=== chat-run-bash corpus rates ===`);
    console.log(`Total entries: ${corpus.length}`);
    console.log(`Read commands: ${readCount}`);
    console.log(`Non-read commands: ${nonReadCount}`);
    console.log(`Over-block rate: ${overBlockRate.toFixed(2)}% (${overBlock}/${readCount})`);
    console.log(`Under-block rate: ${underBlockRate.toFixed(2)}% (${underBlock}/${nonReadCount})`);

    assert.equal(overBlock, 0, `Over-block rate must be 0, got ${overBlock}`);
    assert.equal(underBlock, 0, `Under-block rate must be 0, got ${underBlock}`);
  });
});
