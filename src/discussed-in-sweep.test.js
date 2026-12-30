'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { rebuildDiscussedIn, walkMd, START, MACHINE_SUBDIR } = require('./discussed-in-sweep.js');

const FIXTURES = path.join(__dirname, 'fixtures');

function restoreEnv(key, value) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function seed(root) {
  const machine = path.join(root, MACHINE_SUBDIR);
  fs.mkdirSync(path.join(root, 'Entries'), { recursive: true });
  fs.mkdirSync(machine, { recursive: true });
  fs.writeFileSync(path.join(root, 'Entries', 'Entry X.md'), '# Entry X\n\nBody.\n');
  fs.writeFileSync(path.join(machine, 'session-a.md'), 'Worked on [[Entry X]].\n');
  fs.writeFileSync(path.join(machine, 'session-b.md'), 'Also [[Entry X]] and [[Decoy]].\n');
  fs.writeFileSync(path.join(machine, 'Decoy.md'), '# Decoy\n');
}

function withBrain(fn) {
  fs.mkdirSync(FIXTURES, { recursive: true });
  const root = fs.mkdtempSync(path.join(FIXTURES, 'discussed-in-'));
  const saved = {
    root: process.env.SECOND_BRAIN_DIR,
    gate: process.env.AGENT_MANAGER_DISCUSSED_IN_SWEEP,
  };
  process.env.SECOND_BRAIN_DIR = root;
  process.env.AGENT_MANAGER_DISCUSSED_IN_SWEEP = '1';
  try {
    seed(root);
    return fn(root);
  } finally {
    restoreEnv('SECOND_BRAIN_DIR', saved.root);
    restoreEnv('AGENT_MANAGER_DISCUSSED_IN_SWEEP', saved.gate);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function snapshot(dir, rel = '', out = new Map()) {
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = path.join(rel, e.name);
    if (e.isDirectory()) snapshot(dir, r, out);
    else out.set(r, fs.readFileSync(path.join(dir, r), 'utf8'));
  }
  return out;
}

const entryPath = (root) => path.join(root, 'Entries', 'Entry X.md');
const sessionA = (root) => path.join(root, MACHINE_SUBDIR, 'session-a.md');

test('two sessions linking one entry produce one section with two links', () => {
  withBrain((root) => {
    const r = rebuildDiscussedIn(sessionA(root));
    assert.equal(r.status, 'rebuilt');
    const text = fs.readFileSync(entryPath(root), 'utf8');
    assert.equal(text.split(START).length - 1, 1);
    assert.ok(text.includes('- [[session-a]]'));
    assert.ok(text.includes('- [[session-b]]'));
    assert.equal(text.split('\n').filter((l) => l.startsWith('- [[')).length, 2);
  });
});

test('a second run over the same fixture is byte-identical', () => {
  withBrain((root) => {
    rebuildDiscussedIn(sessionA(root));
    const first = fs.readFileSync(entryPath(root), 'utf8');
    rebuildDiscussedIn(sessionA(root));
    const second = fs.readFileSync(entryPath(root), 'utf8');
    assert.equal(second, first);
  });
});

test('text outside the markers is unchanged', () => {
  withBrain((root) => {
    const prefix = '# Entry X\n\nBefore.\n\n## Discussed in\n';
    const suffix = '\nAfter text.\n';
    fs.writeFileSync(entryPath(root), prefix + START + '\n- [[old]]\n<!-- discussed-in:end -->' + suffix);
    rebuildDiscussedIn(sessionA(root));
    const after = fs.readFileSync(entryPath(root), 'utf8');
    assert.ok(after.startsWith(prefix));
    assert.ok(after.endsWith(suffix));
    assert.ok(!after.includes('[[old]]'));
  });
});

test('a session link that names no brain note creates no note and reports rebuilt', () => {
  withBrain((root) => {
    fs.writeFileSync(sessionA(root), 'Worked on [[No Such Entry]].\n');
    fs.writeFileSync(path.join(root, MACHINE_SUBDIR, 'session-b.md'), 'No links here.\n');
    const before = snapshot(root);
    const r = rebuildDiscussedIn(sessionA(root));
    assert.equal(r.status, 'rebuilt');
    assert.deepEqual(r.updated, []);
    assert.equal(fs.existsSync(path.join(root, 'No Such Entry.md')), false);
    const after = snapshot(root);
    assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort());
  });
});

test('a null root makes no writes', () => {
  withBrain((root) => {
    const before = snapshot(root);
    delete process.env.SECOND_BRAIN_DIR;
    const r = rebuildDiscussedIn(sessionA(root));
    assert.equal(r.status, 'no-root');
    assert.deepEqual(snapshot(root), before);
  });
});

test('FF-5: a chat note under Chat Context Logs appears in the target\'s Discussed in list', () => {
  withBrain((root) => {
    const chatDir = path.join(root, 'Agent Manager Reports', 'Chat Context Logs');
    fs.mkdirSync(chatDir, { recursive: true });
    fs.writeFileSync(path.join(chatDir, 'chat-1-abc.md'), '# chat-1-abc\n\n- [[Entry X]]\n');
    rebuildDiscussedIn(path.join(chatDir, 'chat-1-abc.md'));
    const text = fs.readFileSync(entryPath(root), 'utf8');
    assert.ok(text.includes('- [[chat-1-abc]]'));
    assert.ok(text.includes('- [[session-a]]'));
    assert.ok(!walkMd(root).some((r) => r.startsWith(path.join('Agent Manager Reports', 'Chat Context Logs'))));
  });
});

test('a malformed target note is skipped and later targets still get written', () => {
  withBrain((root) => {
    const bad = path.join(root, 'Entries', 'Aaa Bad.md');
    fs.writeFileSync(bad, '# Bad\n\n' + START + '\n');
    fs.writeFileSync(path.join(root, MACHINE_SUBDIR, 'session-c.md'), 'Links [[Aaa Bad]] and [[Entry X]].\n');
    const beforeBad = fs.readFileSync(bad, 'utf8');
    const logs = [];
    const savedLog = console.log;
    console.log = (...args) => logs.push(args.join(' '));
    let r;
    try {
      r = rebuildDiscussedIn(path.join(root, MACHINE_SUBDIR, 'session-c.md'));
    } finally {
      console.log = savedLog;
    }
    assert.equal(r.status, 'rebuilt');
    assert.deepEqual(Object.keys(r).sort(), ['status', 'updated']);
    assert.equal(fs.readFileSync(bad, 'utf8'), beforeBad);
    assert.ok(fs.readFileSync(entryPath(root), 'utf8').includes('## Discussed in'));
    assert.ok(logs.some((l) => l.startsWith('discussed-in: skipped') && l.includes('Aaa Bad.md')));
  });
});

test('the machine directory is excluded from the brain-dump walk', () => {
  withBrain((root) => {
    const rels = walkMd(root);
    assert.ok(rels.includes(path.join('Entries', 'Entry X.md')));
    assert.ok(!rels.some((r) => path.basename(r) === 'Decoy.md'));
    const decoy = path.join(root, MACHINE_SUBDIR, 'Decoy.md');
    const before = fs.readFileSync(decoy, 'utf8');
    rebuildDiscussedIn(sessionA(root));
    assert.equal(fs.readFileSync(decoy, 'utf8'), before);
  });
});

const bulletLines = (text) => text.split('\n').filter((l) => l.startsWith('- [['));

test('three consecutive runs leave exactly one START marker and one bullet per session', () => {
  withBrain((root) => {
    for (let i = 0; i < 3; i++) rebuildDiscussedIn(sessionA(root));
    const text = fs.readFileSync(entryPath(root), 'utf8');
    assert.equal(text.split(START).length - 1, 1);
    assert.equal(bulletLines(text).length, 2);
  });
});

test('gate off: unset or not "1" returns gated-off with no writes', () => {
  for (const value of [undefined, '0', 'true']) {
    withBrain((root) => {
      const before = snapshot(root);
      if (value === undefined) delete process.env.AGENT_MANAGER_DISCUSSED_IN_SWEEP;
      else process.env.AGENT_MANAGER_DISCUSSED_IN_SWEEP = value;
      const r = rebuildDiscussedIn(sessionA(root));
      assert.equal(r.status, 'gated-off');
      assert.deepEqual(r.updated, []);
      assert.deepEqual(snapshot(root), before);
    });
  }
});

test('marker validation: unbalanced or misordered markers leave the target byte-identical', () => {
  const cases = {
    'start without end': '# Entry X\n\n' + START + '\n- [[old]]\n',
    'end before start': '# Entry X\n\n<!-- discussed-in:end -->\n' + START + '\n',
  };
  for (const [name, body] of Object.entries(cases)) {
    withBrain((root) => {
      fs.writeFileSync(entryPath(root), body);
      const logs = [];
      const savedLog = console.log;
      console.log = (...args) => logs.push(args.join(' '));
      let r;
      try {
        r = rebuildDiscussedIn(sessionA(root));
      } finally {
        console.log = savedLog;
      }
      assert.equal(fs.readFileSync(entryPath(root), 'utf8'), body, name);
      assert.ok(!r.updated.includes(path.join('Entries', 'Entry X.md')), name);
      assert.ok(logs.some((l) => l.includes('unbalanced or misordered markers')), name);
    });
  }
});

test('link forms: alias and heading links count as the linking session', () => {
  withBrain((root) => {
    const machine = path.join(root, MACHINE_SUBDIR);
    fs.writeFileSync(path.join(machine, 'session-c.md'), 'Used [[Entry X|shown text]].\n');
    fs.writeFileSync(path.join(machine, 'session-d.md'), 'See [[Entry X#Heading]].\n');
    rebuildDiscussedIn(sessionA(root));
    assert.deepEqual(bulletLines(fs.readFileSync(entryPath(root), 'utf8')), [
      '- [[session-a]]',
      '- [[session-b]]',
      '- [[session-c]]',
      '- [[session-d]]',
    ]);
  });
});

test('a target with no markers gets the exact appended block for each trailing-newline shape', () => {
  const block = '## Discussed in\n<!-- discussed-in:start -->\n- [[session-a]]\n- [[session-b]]\n<!-- discussed-in:end -->\n';
  const cases = [
    ['no trailing newline', '# Entry X\n\nBody.', '\n\n'],
    ['single trailing newline', '# Entry X\n\nBody.\n', '\n'],
    ['double trailing newline', '# Entry X\n\nBody.\n\n', ''],
  ];
  for (const [name, body, sep] of cases) {
    withBrain((root) => {
      fs.writeFileSync(entryPath(root), body);
      rebuildDiscussedIn(sessionA(root));
      assert.equal(fs.readFileSync(entryPath(root), 'utf8'), body + sep + block, name);
    });
  }
});

test('a session linking the same target twice yields one bullet', () => {
  withBrain((root) => {
    fs.writeFileSync(path.join(root, MACHINE_SUBDIR, 'session-c.md'), 'Again [[Entry X]] and [[Entry X]].\n');
    rebuildDiscussedIn(sessionA(root));
    assert.deepEqual(bulletLines(fs.readFileSync(entryPath(root), 'utf8')), [
      '- [[session-a]]',
      '- [[session-b]]',
      '- [[session-c]]',
    ]);
  });
});

test('a relative session note path resolves against the brain root', () => {
  withBrain((root) => {
    fs.writeFileSync(path.join(root, 'Loose.md'), 'Discussed [[Entry X]].\n');
    const r = rebuildDiscussedIn('Loose.md');
    assert.equal(r.status, 'rebuilt');
    assert.ok(bulletLines(fs.readFileSync(entryPath(root), 'utf8')).includes('- [[Loose]]'));
  });
});
