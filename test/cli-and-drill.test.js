import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CheckpointStore, isShiftBudgetExpired } from "../src/checkpoint.js";
import { loadTargetRepoConfig } from "../src/config.js";
import { runDrill } from "../src/drill.js";
import { commitWithStepTrailer, git, listStepTrailers } from "../src/git-worktree.js";
import { initTargetRepo } from "../src/init.js";

const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));

test("init writes config, contracts, CODEOWNERS and branch rule without overwriting", () => {
  const dir = tmp("bk-init-");
  const first = initTargetRepo(dir);
  assert.deepEqual(first.created.sort(), ["AGENT_BRANCH_RULE.md", "CODEOWNERS", "CONTRACTS.md", "branch-keeper.config.json"]);
  fs.writeFileSync(path.join(dir, "CONTRACTS.md"), "mine");
  const second = initTargetRepo(dir);
  assert.equal(second.created.length, 0);
  assert.equal(fs.readFileSync(path.join(dir, "CONTRACTS.md"), "utf8"), "mine");
});

test("loadTargetRepoConfig supports N agents and {date} expansion", () => {
  const dir = tmp("bk-cfg-");
  const agents = Array.from({ length: 5 }, (_, i) => ({ id: `a${i}`, branch: `agent/a${i}` }));
  fs.writeFileSync(
    path.join(dir, "branch-keeper.config.json"),
    JSON.stringify({ integrationBranch: "integration/{date}", agents, limits: { maxCycles: 9 } })
  );
  const cfg = loadTargetRepoConfig(dir, new Date(2026, 4, 17, 12));
  assert.equal(cfg.integrationBranch, "integration/2026-05-17");
  assert.equal(cfg.agents.length, 5);
  assert.equal(cfg.limits.maxCycles, 9);
  assert.equal(cfg.limits.maxHours, 8);
  assert.equal(loadTargetRepoConfig(tmp("bk-cfg-empty-")).agents.length, 3);
});

test("isShiftBudgetExpired is anchored to startedAt across restarts", () => {
  const dir = tmp("bk-budget-");
  const store = new CheckpointStore({ dir, runId: "r" });
  const { state } = store.loadOrCreate(() => ({}));
  const restarted = new CheckpointStore({ dir, runId: "r" }).loadOrCreate(() => ({})).state;
  assert.equal(restarted.startedAt, state.startedAt);
  const start = Date.parse(state.startedAt);
  assert.equal(isShiftBudgetExpired(restarted, 8, start + 7 * 3600e3), false);
  assert.equal(isShiftBudgetExpired(restarted, 8, start + 9 * 3600e3), true);
});

test("commitWithStepTrailer is idempotent", () => {
  const repo = tmp("bk-trailer-");
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.name", "T"]);
  git(repo, ["config", "user.email", "t@local.dev"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "1");
  const a = commitWithStepTrailer(repo, "step", "S1");
  const b = commitWithStepTrailer(repo, "step", "S1");
  assert.equal(a.skipped, false);
  assert.equal(b.skipped, true);
  assert.equal(b.sha, a.sha);
  assert.deepEqual(listStepTrailers(repo), ["S1"]);
});

test("runDrill survives 2 real SIGKILLs with 0 repeated steps", { timeout: 60000 }, async () => {
  const res = await runDrill({ log: () => {}, stepDelayMs: 150 });
  assert.equal(res.passed, true, JSON.stringify(res.checks));
  assert.equal(res.state.recoveries.length, 2);
  assert.equal(res.state.repeatedStepsAfterRestart, 0);
});
