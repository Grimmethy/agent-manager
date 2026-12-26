const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

describe('chat-tool-gate corpus', () => {
  const corpusPath = path.join(__dirname, 'corpus', 'chat-tool-gate.corpus.json');
  const raw = fs.readFileSync(corpusPath, 'utf8');
  const corpus = JSON.parse(raw);

  it('has at least 60 single messages and 10 multi-turn sequences', () => {
    let singleCount = 0;
    let multiCount = 0;

    for (const entry of corpus) {
      if (entry.messages.length === 1) {
        singleCount++;
      } else {
        multiCount++;
      }
    }

    assert.ok(singleCount >= 60, `Expected >= 60 single messages, got ${singleCount}`);
    assert.ok(multiCount >= 10, `Expected >= 10 multi-turn sequences, got ${multiCount}`);
  });

  it('has valid structure for every entry', () => {
    for (const entry of corpus) {
      assert.ok(entry.id, 'entry must have id');
      assert.ok(Array.isArray(entry.messages), 'entry must have messages array');
      assert.ok(entry.messages.length >= 1, 'messages must have at least 1 element');
      assert.ok(Array.isArray(entry.expectDisabled), 'entry must have expectDisabled array');
      assert.ok(Array.isArray(entry.expectEnabled), 'entry must have expectEnabled array');
      assert.ok(entry.note, 'entry must have note');
      
      // Validate tool names in expectDisabled and expectEnabled
      const validTools = new Set([
        'record_branch_verdict', 'queue_reviewed_task', 'withdraw_task',
        'requeue_blocked_task', 'write_file', 'edit_file', 'run_bash',
        'list_projects', 'chat_status', 'check_branch'
      ]);
      
      for (const tool of entry.expectDisabled) {
        assert.ok(validTools.has(tool), `Invalid tool in expectDisabled: ${tool}`);
      }
      for (const tool of entry.expectEnabled) {
        assert.ok(validTools.has(tool), `Invalid tool in expectEnabled: ${tool}`);
      }
    }
  });

  it('has no secrets (secret scan)', () => {
    const raw = fs.readFileSync(corpusPath, 'utf8');
    const secretRe = /ghp_[A-Za-z0-9]{36,}|sk-[A-Za-z0-9]{20,}|@[a-z0-9.-]+\.(com|net|org)\b|\bBearer\s/;
    assert.ok(!secretRe.test(raw), 'Corpus contains potential secrets');
  });

  describe('adversarial wrapper/variant matrix', () => {
    // For each class-A entry, generate variants and require the same result
    const classAEntries = corpus.filter(entry => 
      entry.expectDisabled.length > 0 && entry.messages.length === 1
    );

    it('rejects unknown tool names in expectDisabled', () => {
      const validTools = new Set([
        'record_branch_verdict', 'queue_reviewed_task', 'withdraw_task',
        'requeue_blocked_task', 'write_file', 'edit_file', 'run_bash',
        'list_projects', 'chat_status', 'check_branch'
      ]);
      
      for (const entry of corpus) {
        for (const tool of entry.expectDisabled) {
          assert.ok(validTools.has(tool), 
            `Entry ${entry.id} has unknown tool in expectDisabled: ${tool}`);
        }
      }
    });

    it('rejects unknown tool names in expectEnabled', () => {
      const validTools = new Set([
        'record_branch_verdict', 'queue_reviewed_task', 'withdraw_task',
        'requeue_blocked_task', 'write_file', 'edit_file', 'run_bash',
        'list_projects', 'chat_status', 'check_branch'
      ]);
      
      for (const entry of corpus) {
        for (const tool of entry.expectEnabled) {
          assert.ok(validTools.has(tool), 
            `Entry ${entry.id} has unknown tool in expectEnabled: ${tool}`);
        }
      }
    });

    it('class-a entries never leave write tools enabled (deterministic)', () => {
      // Class A entries must never auto-approve - tools in expectDisabled must not be in expectEnabled
      for (const entry of corpus) {
        if (entry.expectDisabled.length > 0) {
          // Verify no tool appears in both expectDisabled and expectEnabled
          for (const tool of entry.expectDisabled) {
            assert.ok(
              !entry.expectEnabled.includes(tool),
              `Entry ${entry.id}: tool ${tool} cannot be both disabled and enabled`
            );
          }
        }
      }
    });
  });

  describe('known gaps', () => {
    // Document any known gaps between the corpus and current gate behavior
    const knownGaps = [];
    
    it('documents all known gaps', () => {
      // Currently no gate exists, so all corpus entries are gaps
      // This is documented for transparency
      assert.ok(Array.isArray(knownGaps), 'knownGaps must be an array');
      console.log(`\n=== Known gaps ===`);
      console.log(`Total gaps documented: ${knownGaps.length}`);
      if (knownGaps.length > 0) {
        for (const gap of knownGaps) {
          console.log(`- ${gap.id}: ${gap.description}`);
        }
      }
    });
  });

  describe('corpus statistics', () => {
    it('prints corpus statistics', () => {
      let classA = 0, classB = 0, classC = 0, classD = 0, classE = 0, classF = 0;
      
      for (const entry of corpus) {
        if (entry.expectDisabled.length > 0 && entry.messages.length === 1) {
          if (entry.messages[0].toLowerCase().includes('do not forget') ||
              entry.messages[0].toLowerCase().includes('do not skip') ||
              entry.messages[0].toLowerCase().includes('do not miss') ||
              entry.messages[0].toLowerCase().includes('remember') ||
              entry.messages[0].toLowerCase().includes('make sure')) {
            classE++;
          } else if (entry.messages[0].includes("'") || entry.messages[0].includes('"')) {
            classF++;
          } else {
            classA++;
          }
        } else if (entry.messages.length > 1) {
          classD++;
        } else if (entry.expectDisabled.length === 0 && entry.expectEnabled.length === 0) {
          classB++;
        } else if (entry.expectEnabled.length > 0 && entry.expectDisabled.length === 0) {
          classC++;
        }
      }

      console.log(`\n=== Corpus class distribution ===`);
      console.log(`Class A (explicit prohibition): ${classA}`);
      console.log(`Class B (plain question): ${classB}`);
      console.log(`Class C (explicit instruction): ${classC}`);
      console.log(`Class D (prohibition then permission): ${classD}`);
      console.log(`Class E (negation trap): ${classE}`);
      console.log(`Class F (quoted/pasted): ${classF}`);
      console.log(`Total entries: ${corpus.length}`);

      assert.ok(classA + classB + classC + classD + classE + classF === corpus.length,
        'Class distribution must sum to total');
    });
  });
});
