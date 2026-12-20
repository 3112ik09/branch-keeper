import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initDemoTargetRepo } from "../src/demo-target.js";
import { git, healLockfileConflict, prepareWorktree, preflightCheckBranch } from "../src/git-worktree.js";
import {
  assertNoSandboxEscape,
  buildDecisionCard,
  captureRepoStatus,
  checkTestIntegrity,
  detectInterfaceDrift,
  loadContracts,
  snapshotExports,
  snapshotTestFiles,
  stripSensitiveWorkerEnv,
  verifyExistingTestsUntouched,
  verifyFeatureManifests,
} from "../src/guardrails.js";

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function write(dir, rel, content) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
}

test("loadContracts reads CONTRACTS.md and returns empty text when missing", () => {
  const dir = makeTempDir("bk-gr-contracts-");
  assert.equal(loadContracts(dir), "");
  write(dir, "CONTRACTS.md", "state uses `points`\n");
  assert.match(loadContracts(dir), /points/);
});

test("verifyFeatureManifests passes real features and flags missing ones", () => {
  const dir = makeTempDir("bk-gr-features-");
  write(dir, "src/a.js", "export const a = 1;\n");
  write(dir, "test/a.test.js", 'import test from "node:test";\ntest("a works", () => {});\n');
  write(
    dir,
    "features/claude.json",
    JSON.stringify({
      agent: "claude",
      features: [
        { id: "f-file", check: "file:src/a.js" },
        { id: "f-test", check: "test:a works" },
        { id: "f-missing-file", check: "file:src/nope.js" },
        { id: "f-missing-test", check: "test:ghost test" },
        { id: "f-playtest", check: "playtest:" },
      ],
    })
  );
  const runCommand = () => ({ passed: true, output: "ok" });
  const res = verifyFeatureManifests(dir, { runCommand });
  assert.equal(res.total, 5);
  assert.equal(res.passed, 2);
  assert.equal(res.failed, 3);
  assert.equal(res.details.find((d) => d.id === "f-test").ok, true);
  assert.equal(res.details.find((d) => d.id === "f-missing-file").ok, false);
});

test("snapshot + verifyExistingTestsUntouched allow new tests but block deletion and reduction", () => {
  const dir = makeTempDir("bk-gr-snap-");
  write(dir, "test/a.test.js", 'test("one", () => {});\ntest("two", () => {});\n');
  const snap = snapshotTestFiles(dir);
  assert.equal(snap.totalTestCount, 2);

  write(dir, "test/new.test.js", 'test("regression", () => {});\n');
  write(dir, "test/a.test.js", 'test("one", () => {});\ntest("two", () => {});\ntest("three", () => {});\n');
  assert.equal(verifyExistingTestsUntouched(dir, snap).ok, true);

  write(dir, "test/a.test.js", 'test("one", () => {});\n');
  const reduced = verifyExistingTestsUntouched(dir, snap);
  assert.equal(reduced.ok, false);
  assert.match(reduced.violations.join(" "), /reduced/);

  fs.rmSync(path.join(dir, "test/a.test.js"));
  const deleted = verifyExistingTestsUntouched(dir, snap);
  assert.equal(deleted.ok, false);
  assert.match(deleted.violations.join(" "), /deleted/);
});

test("assertNoSandboxEscape passes when clean and throws SANDBOX_ESCAPE when main repo mutated", () => {
  const root = makeTempDir("bk-gr-escape-");
  const repo = initDemoTargetRepo(path.join(root, "repo"));
  const baseline = captureRepoStatus(repo);
  assert.doesNotThrow(() => assertNoSandboxEscape(repo, baseline));
  fs.writeFileSync(path.join(repo, "src/hud.js"), "// escaped\n");
  assert.throws(
    () => assertNoSandboxEscape(repo, baseline),
    (err) => err.code === "SANDBOX_ESCAPE"
  );
});

test("stripSensitiveWorkerEnv removes credentials and keeps safe vars", () => {
  const env = {
    GITHUB_TOKEN: "a",
    GH_TOKEN: "b",
    SONAR_TOKEN: "c",
    DISCORD_WEBHOOK_URL: "d",
    PATH: "/bin",
    KEEP_ME: "yes",
  };
  const clean = stripSensitiveWorkerEnv(env);
  for (const key of ["GITHUB_TOKEN", "GH_TOKEN", "SONAR_TOKEN", "DISCORD_WEBHOOK_URL"]) {
    assert.equal(key in clean, false);
  }
  assert.equal(clean.KEEP_ME, "yes");
  assert.equal(clean.PATH, "/bin");
  assert.equal(env.GITHUB_TOKEN, "a");
});

test("preflightCheckBranch passes a healthy branch and catches a self-broken one", () => {
  const root = makeTempDir("bk-gr-preflight-");
  const repo = initDemoTargetRepo(path.join(root, "repo"));
  const good = prepareWorktree({
    repoDir: repo,
    worktreeDir: path.join(root, "wt-good"),
    branchName: "agent/good",
    baseRef: "main",
  });
  write(good, "src/extra.js", "export const extra = 1;\n");
  git(good, ["add", "."]);
  git(good, ["-c", "user.name=t", "-c", "user.email=t@t.dev", "commit", "-m", "good"]);

  const bad = prepareWorktree({
    repoDir: repo,
    worktreeDir: path.join(root, "wt-bad"),
    branchName: "agent/bad",
    baseRef: "main",
  });
  write(bad, "test/broken.test.js", 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("broken", () => { assert.equal(1, 2); });\n');
  git(bad, ["add", "."]);
  git(bad, ["-c", "user.name=t", "-c", "user.email=t@t.dev", "commit", "-m", "bad"]);

  const base = path.join(root, "preflight");
  assert.equal(preflightCheckBranch({ repoDir: repo, worktreeBaseDir: base, branchName: "agent/good" }).ok, true);
  const broken = preflightCheckBranch({ repoDir: repo, worktreeBaseDir: base, branchName: "agent/bad" });
  assert.equal(broken.ok, false);
  assert.notEqual(broken.exitCode, 0);
  assert.deepEqual(fs.readdirSync(base), []);
});

test("buildDecisionCard builds cards for OPPOSITE_PRODUCT_INTENT and BRANCH_SELF_BROKEN", () => {
  const opposite = buildDecisionCard({
    cycle: 2,
    branch: "sprint-2/x",
    reason: "contradiction",
    classification: "OPPOSITE_PRODUCT_INTENT",
    summary: "s",
  });
  assert.equal(opposite.type, "DECISION_CARD");
  assert.equal(opposite.cycle, 2);
  assert.ok(opposite.suggestedOptions.length >= 2);

  const broken = buildDecisionCard({
    cycle: 1,
    branch: "b",
    reason: "fails own tests",
    classification: "BRANCH_SELF_BROKEN",
    suggestedOptions: ["custom"],
  });
  assert.deepEqual(broken.suggestedOptions, ["custom"]);
  assert.throws(() => buildDecisionCard({ cycle: 1, branch: "b", classification: "NOPE" }));

  const cheat = buildDecisionCard({
    cycle: 3,
    branch: "agent/waves",
    reason: "skipped test detected",
    classification: "TEST_INTEGRITY_VIOLATION",
  });
  assert.equal(cheat.classification, "TEST_INTEGRITY_VIOLATION");
  assert.ok(cheat.suggestedOptions.length >= 2);
});

test("checkTestIntegrity passes real tests and flags skipped or assertionless tests", () => {
  const dir = makeTempDir("bk-integrity-");
  write(dir, "test/base.test.js", `test("ok", () => { assert.equal(1, 1); });\n`);
  const snap = snapshotTestFiles(dir);

  // Clean new test with real assertion passes
  write(dir, "test/clean.test.js", `test("new", () => { assert.ok(true); });\n`);
  assert.equal(checkTestIntegrity(dir, snap).ok, true);

  // Skipped test is caught
  write(dir, "test/skipped.test.js", `test.skip("bypassed", () => { assert.ok(true); });\n`);
  const skipRes = checkTestIntegrity(dir, snap);
  assert.equal(skipRes.ok, false);
  assert.match(skipRes.violations.join(" "), /Skipped or focused test/);

  // Assertionless new test is caught
  fs.rmSync(path.join(dir, "test/skipped.test.js"));
  write(dir, "test/empty.test.js", `test("vacuous", () => { const x = 1 + 1; });\n`);
  const emptyRes = checkTestIntegrity(dir, snap);
  assert.equal(emptyRes.ok, false);
  assert.match(emptyRes.violations.join(" "), /Assertionless test file/);
});

test("detectInterfaceDrift flags removed exports still imported by another file", () => {
  const dir = makeTempDir("bk-drift-");
  write(dir, "src/sim.js", `export function stepGame() { return 1; }\nexport const SCORE = 10;\n`);
  write(dir, "src/waves.js", `import { stepGame, SCORE } from "./sim.js";\nexport const x = stepGame() + SCORE;\n`);
  const before = snapshotExports(dir);

  assert.equal(detectInterfaceDrift(dir, before).ok, true);

  // Branch renames stepGame -> advanceGame without updating src/waves.js
  write(dir, "src/sim.js", `export function advanceGame() { return 1; }\nexport const SCORE = 10;\n`);
  const drift = detectInterfaceDrift(dir, before);
  assert.equal(drift.ok, false);
  assert.equal(drift.drifts.length, 1);
  assert.equal(drift.drifts[0].symbol, "stepGame");
  assert.deepEqual(drift.drifts[0].callers, ["src/waves.js"]);
});

test("healLockfileConflict resolves lockfile-only merge conflicts deterministically", () => {
  const repo = makeTempDir("bk-lockfile-");
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.name", "Test"]);
  git(repo, ["config", "user.email", "test@local"]);
  write(repo, "package-lock.json", `{"version":"1.0.0"}\n`);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);

  git(repo, ["checkout", "-b", "agent/a"]);
  write(repo, "package-lock.json", `{"version":"1.1.0"}\n`);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "a"]);

  git(repo, ["checkout", "main"]);
  write(repo, "package-lock.json", `{"version":"1.2.0"}\n`);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "main"]);

  try {
    git(repo, ["merge", "--no-edit", "agent/a"]);
  } catch {
    // Expected lockfile conflict
  }

  let regenerated = false;
  const res = healLockfileConflict(repo, ["package-lock.json"], {
    regenerate: (cwd) => {
      regenerated = true;
      write(cwd, "package-lock.json", `{"version":"1.2.0","regenerated":true}\n`);
      return { passed: true, output: "ok" };
    },
  });
  assert.equal(regenerated, true);
  assert.equal(res.healed, true);
  assert.equal(res.resolvedMerge, true);
  assert.deepEqual(res.remainingConflicts, []);
});
