const { test } = require("node:test");
const assert = require("node:assert");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SCRIPT = path.join(__dirname, "provision-node.sh");

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pn-registry-"));
  const repos = path.join(root, "repos");
  fs.mkdirSync(path.join(repos, "alpha", ".git"), { recursive: true });
  fs.mkdirSync(path.join(repos, "beta", ".git"), { recursive: true });
  fs.mkdirSync(path.join(repos, "notrepo"), { recursive: true });
  return { root, repos, registry: path.join(root, "projects.json") };
}

function run(t) {
  return spawnSync("bash", [SCRIPT, "--registry-only"], {
    encoding: "utf8",
    env: { ...process.env, AGENT_MANAGER_PROJECTS_REGISTRY_PATH: t.registry, AGENT_MANAGER_NODE_REPOS_DIR: t.repos },
  });
}

test("adds one repoRoot entry per direct subdirectory with a .git directory", () => {
  const t = setup();
  const r = run(t);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(t.registry, "utf8")), [
    { repoRoot: path.join(t.repos, "alpha") },
    { repoRoot: path.join(t.repos, "beta") },
  ]);
});

test("keeps existing entries as parsed and adds no pipelineDir, label or pool keys", () => {
  const t = setup();
  const existing = [{ repoRoot: path.join(t.repos, "alpha"), label: "a", pipelineDir: "/p", pool: "x" }];
  fs.writeFileSync(t.registry, JSON.stringify(existing));
  const r = run(t);
  assert.equal(r.status, 0, r.stderr);
  const list = JSON.parse(fs.readFileSync(t.registry, "utf8"));
  assert.deepEqual(list[0], existing[0]);
  assert.deepEqual(list[1], { repoRoot: path.join(t.repos, "beta") });
  assert.equal(list.length, 2);
});

test("a second run adds nothing", () => {
  const t = setup();
  run(t);
  const first = fs.readFileSync(t.registry, "utf8");
  const r = run(t);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(t.registry, "utf8"), first);
});

test("an unparseable registry exits non-zero, names the file and is left unchanged", () => {
  const t = setup();
  fs.writeFileSync(t.registry, "{not json");
  const r = run(t);
  assert.notEqual(r.status, 0);
  assert.ok(r.stderr.includes(t.registry), r.stderr);
  assert.equal(fs.readFileSync(t.registry, "utf8"), "{not json");
});

test("no temp file is left next to the registry after success or failure", () => {
  const t = setup();
  run(t);
  assert.deepEqual(fs.readdirSync(t.root).sort(), ["projects.json", "repos"]);
  fs.writeFileSync(t.registry, "{bad");
  run(t);
  assert.deepEqual(fs.readdirSync(t.root).sort(), ["projects.json", "repos"]);
});
