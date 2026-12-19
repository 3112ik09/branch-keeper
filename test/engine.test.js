import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CheckpointStore } from "../src/checkpoint.js";
import { initDemoTargetRepo } from "../src/demo-target.js";
import {
  countRepoTests,
  git,
  prepareWorktree,
  rankBranchesByOverlap,
  rollbackIntegrationTo,
  runRepoTests,
  tryMergeBranch,
  getHeadSha,
} from "../src/git-worktree.js";
import { ContractMemory } from "../src/memory.js";
import { buildOmegaNightCrew } from "../src/orchestrator.js";

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test("CheckpointStore persists steps atomically and records crash recovery on restart", () => {
  const dir = makeTempDir("bk-cp-test-");
  const store1 = new CheckpointStore({ dir, runId: "run-42", knownSecrets: ["secret-token-1234"] });

  const first = store1.loadOrCreate(() => ({ maxCycles: 3 }));
  assert.equal(first.resumed, false);
  store1.markStepDone(first.state, 1, "WORKER_engine_DONE", { tokenUsed: "secret-token-1234" });

  // Simulate process crash and restart on same runId
  const store2 = new CheckpointStore({ dir, runId: "run-42", knownSecrets: ["secret-token-1234"] });
  const second = store2.loadOrCreate(() => ({ maxCycles: 3 }));
  assert.equal(second.resumed, true);
  assert.equal(second.state.recoveries.length, 1);
  assert.equal(store2.isStepDone(second.state, 1, "WORKER_engine_DONE"), true);
  assert.equal(store2.isStepDone(second.state, 1, "WORKER_ui_DONE"), false);

  const rawOnDisk = fs.readFileSync(store2.filePath, "utf8");
  assert.ok(!rawOnDisk.includes("secret-token-1234"));
});

test("ContractMemory stores governed lessons via @future-agi/omega-memory and writes OMEGA-MEMORY.md", async () => {
  const dir = makeTempDir("bk-mem-test-");
  const wtDir = makeTempDir("bk-wt-test-");
  const mem = new ContractMemory({ omegaDir: dir, workspaceId: "wave-defender" });

  await mem.recordLesson({
    id: "l1",
    lesson: "src/state.js uses `points` instead of `score`",
    branches: ["sprint-2/claude-points-refactor"],
    cycle: 2,
  });

  const lessons = await mem.listLessons();
  assert.equal(lessons.length, 1);
  assert.match(lessons[0].content, /points/);

  const brief = await mem.writeMemoryBriefTo(wtDir);
  assert.equal(brief.lessonCount, 1);
  assert.match(fs.readFileSync(brief.outPath, "utf8"), /OMEGA-MEMORY/);
});

test("Git worktree sequential merge catches silent semantic break and supports clean rollback", () => {
  const root = makeTempDir("bk-git-test-");
  const repoDir = initDemoTargetRepo(path.join(root, "repo"));
  assert.equal(runRepoTests(repoDir).passed, true);
  assert.equal(countRepoTests(repoDir), 2);

  // Branch A renames score -> points in state.js & engine.js & hud.js
  const wtA = prepareWorktree({
    repoDir,
    worktreeDir: path.join(root, "wt-a"),
    branchName: "agent-a/points",
    baseRef: "main",
  });
  fs.writeFileSync(
    path.join(wtA, "src/state.js"),
    "export function createGameState() { return { points: 0, lives: 3, wave: 1, enemiesDefeated: 0 }; }\n"
  );
  fs.writeFileSync(
    path.join(wtA, "src/engine.js"),
    "export function defeatEnemy(s, r = 10) { return { ...s, points: s.points + r, enemiesDefeated: s.enemiesDefeated + 1 }; }\n" +
      "export function takeHit(s, d = 1) { return { ...s, lives: Math.max(0, s.lives - d) }; }\n"
  );
  fs.writeFileSync(
    path.join(wtA, "src/hud.js"),
    "export function renderHud(s) { return `Wave ${s.wave} | Score: ${s.points} | Lives: ${s.lives}`; }\n"
  );
  git(wtA, ["add", "."]);
  git(wtA, ["commit", "-m", "refactor score to points"]);

  // Branch B (off original main!) adds a new file reading state.score (0 Git conflict with Branch A!)
  const wtB = prepareWorktree({
    repoDir,
    worktreeDir: path.join(root, "wt-b"),
    branchName: "agent-b/banner",
    baseRef: "main",
  });
  fs.writeFileSync(
    path.join(wtB, "src/banner.js"),
    "export function renderBanner(s) { return `Points=${s.score}`; }\n"
  );
  fs.writeFileSync(
    path.join(wtB, "test/banner.test.js"),
    'import test from "node:test";\nimport assert from "node:assert/strict";\n' +
      'import { createGameState } from "../src/state.js";\nimport { renderBanner } from "../src/banner.js";\n' +
      'test("banner shows numeric points", () => { assert.equal(renderBanner(createGameState()), "Points=0"); });\n'
  );
  git(wtB, ["add", "."]);
  git(wtB, ["commit", "-m", "add banner reading old score field"]);

  // Integrate sequentially onto ready-for-morning
  const wtInt = prepareWorktree({
    repoDir,
    worktreeDir: path.join(root, "wt-int"),
    branchName: "ready-for-morning",
    baseRef: "main",
  });

  const m1 = tryMergeBranch(wtInt, "agent-a/points");
  assert.equal(m1.mergedCleanly, true);
  assert.equal(runRepoTests(wtInt).passed, true);

  const goodSha = getHeadSha(wtInt);
  const m2 = tryMergeBranch(wtInt, "agent-b/banner");
  // Git merges cleanly with ZERO text conflicts, YET unit tests catch the silent semantic break!
  assert.equal(m2.mergedCleanly, true);
  assert.equal(m2.hasGitConflict, false);
  assert.equal(runRepoTests(wtInt).passed, false);

  // Rollback restores clean passing state
  rollbackIntegrationTo(wtInt, goodSha);
  assert.equal(runRepoTests(wtInt).passed, true);
});

test("buildOmegaNightCrew constructs Omega Scout, Detective, and Verifier team graph", () => {
  const crew = buildOmegaNightCrew("google:gemini-3.5-flash-lite");
  assert.equal(crew.teamGraph.nodes.length, 5); // input -> scout -> detective -> verifier -> final
  const ranked = rankBranchesByOverlap([
    { branch: "b-high", files: ["src/a.js", "src/b.js"] },
    { branch: "b-isolated", files: ["src/waves.js"] },
    { branch: "b-overlap", files: ["src/a.js"] },
  ]);
  assert.equal(ranked[0].branch, "b-isolated");
});
