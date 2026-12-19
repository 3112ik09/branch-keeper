import fs from "node:fs";
import path from "node:path";
import { ensureRealDir, git } from "./git-worktree.js";

/**
 * Bootstraps a clean, modular target Git repository ("Arcade Wave Defender")
 * so our 3 parallel Claude + Gemini agents have real modular code and unit tests
 * to evolve across cycles (including realistic cross-branch contract clashes!).
 */
export function initDemoTargetRepo(targetDir) {
  if (fs.existsSync(path.join(targetDir, ".git"))) {
    return fs.realpathSync(targetDir);
  }

  const repo = ensureRealDir(targetDir);
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.mkdirSync(path.join(repo, "test"), { recursive: true });

  fs.writeFileSync(
    path.join(repo, "package.json"),
    JSON.stringify(
      {
        name: "arcade-wave-defender",
        version: "0.1.0",
        type: "module",
        scripts: { test: "node --test" },
      },
      null,
      2
    ) + "\n"
  );

  fs.writeFileSync(
    path.join(repo, "src/state.js"),
    [
      "export function createGameState() {",
      "  return {",
      "    score: 0,",
      "    lives: 3,",
      "    wave: 1,",
      "    enemiesDefeated: 0,",
      "  };",
      "}",
      "",
    ].join("\n")
  );

  fs.writeFileSync(
    path.join(repo, "src/engine.js"),
    [
      "export function defeatEnemy(state, baseReward = 10) {",
      "  return {",
      "    ...state,",
      "    score: state.score + baseReward,",
      "    enemiesDefeated: state.enemiesDefeated + 1,",
      "  };",
      "}",
      "",
      "export function takeHit(state, damage = 1) {",
      "  return {",
      "    ...state,",
      "    lives: Math.max(0, state.lives - damage),",
      "  };",
      "}",
      "",
    ].join("\n")
  );

  fs.writeFileSync(
    path.join(repo, "src/hud.js"),
    [
      "export function renderHud(state) {",
      "  return `Wave ${state.wave} | Score: ${state.score} | Lives: ${state.lives}`;",
      "}",
      "",
    ].join("\n")
  );

  fs.writeFileSync(
    path.join(repo, "src/waves.js"),
    [
      "export function getWaveEnemyCount(wave) {",
      "  return 3 + wave * 2;",
      "}",
      "",
    ].join("\n")
  );

  fs.writeFileSync(
    path.join(repo, "test/game.test.js"),
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { createGameState } from "../src/state.js";',
      'import { defeatEnemy, takeHit } from "../src/engine.js";',
      'import { renderHud } from "../src/hud.js";',
      'import { getWaveEnemyCount } from "../src/waves.js";',
      "",
      'test("initial state and HUD render cleanly", () => {',
      "  const s0 = createGameState();",
      "  const s1 = defeatEnemy(s0, 15);",
      '  assert.match(renderHud(s1), /Score: 15/);',
      "  assert.equal(s1.enemiesDefeated, 1);",
      "});",
      "",
      'test("taking hits never drops lives below zero and wave count scales", () => {',
      "  const s0 = createGameState();",
      "  const hurt = takeHit(s0, 10);",
      "  assert.equal(hurt.lives, 0);",
      "  assert.equal(getWaveEnemyCount(2), 7);",
      "});",
      "",
    ].join("\n")
  );

  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.name", "Branch Keeper Setup"]);
  git(repo, ["config", "user.email", "nightshift@local.dev"]);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "feat: initial arcade wave defender baseline"]);

  return repo;
}

/**
 * 3-Cycle Parallel Multi-Agent Sprint Backlog:
 * - Worker A (Claude): Core Engine (`src/state.js`, `src/engine.js`)
 * - Worker B (Gemini): UI & HUD (`src/hud.js`)
 * - Worker C (Gemini): Waves & Balancing (`src/waves.js`)
 *
 * Notice Cycle 2 intentionally creates a realistic cross-agent semantic clash:
 * Claude upgrades `score` -> `points` (with combo multiplier) in state/engine,
 * while Gemini UI adds `renderHighScoreBanner(state)` reading the old field unless
 * reconciled — so Git merges with 0 text conflicts, `npm test` fails, and Omega + Tirion repair it!
 */
export const DEMO_SPRINT_BACKLOG = {
  1: [
    {
      id: "engine",
      agentName: "Worker-A (Claude Engine)",
      pane: "claude",
      provider: "anthropic",
      baseModel: "",
      branch: "sprint-1/claude-engine",
      task:
        "In src/engine.js, add and export `healPlayer(state, amount = 1)` that increases `state.lives` capped at max 5 lives. Add a unit test in test/engine-s1.test.js and ensure `npm test` passes. Commit your changes with git.",
    },
    {
      id: "ui",
      agentName: "Worker-B (Gemini UI)",
      pane: "gemini-ui",
      provider: "google",
      baseModel: "gemini-3.5-flash-lite",
      branch: "sprint-1/gemini-ui",
      task:
        "In src/hud.js, add and export `renderStatusBadge(state)` that returns `'GAME OVER'` when `state.lives === 0` and `'ACTIVE'` otherwise. Add a unit test in test/ui-s1.test.js and ensure `npm test` passes. Commit your changes with git.",
    },
    {
      id: "qa",
      agentName: "Worker-C (Gemini Waves)",
      pane: "gemini-qa",
      provider: "google",
      baseModel: "gemini-3.5-flash-lite",
      branch: "sprint-1/gemini-waves",
      task:
        "In src/waves.js, add and export `isBossWave(wave)` that returns `true` for every 5th wave (5, 10, 15...) and `false` otherwise. Add a unit test in test/waves-s1.test.js and ensure `npm test` passes. Commit your changes with git.",
    },
  ],
  2: [
    {
      id: "engine",
      agentName: "Worker-A (Claude Engine)",
      pane: "claude",
      provider: "anthropic",
      baseModel: "",
      branch: "sprint-2/claude-points-refactor",
      task:
        "Refactor the scoring field from `score` to `points` in `src/state.js` and `src/engine.js` (remove `score` from createGameState and use `points: 0`, and update `defeatEnemy` to add to `state.points`), and update existing callers/tests in this branch so `npm test` passes. Commit all changes with git.",
    },
    {
      id: "ui",
      agentName: "Worker-B (Gemini UI)",
      pane: "gemini-ui",
      provider: "google",
      baseModel: "gemini-3.5-flash-lite",
      branch: "sprint-2/gemini-highscore-banner",
      task:
        "Without touching src/state.js or src/engine.js, add and export `renderScoreBanner(state)` in `src/hud.js` returning `Banner: ${state.score} pts` (and ensure numeric formatting is not undefined or NaN in test/ui-s2.test.js where `assert.equal(renderScoreBanner(defeatEnemy(createGameState(), 25)), 'Banner: 25 pts')`). Run `npm test` and commit your changes with git.",
    },
    {
      id: "qa",
      agentName: "Worker-C (Gemini Waves)",
      pane: "gemini-qa",
      provider: "google",
      baseModel: "gemini-3.5-flash-lite",
      branch: "sprint-2/gemini-wave-reward",
      task:
        "In src/waves.js, add and export `getWaveClearBonus(wave)` returning `wave * 50`. Add a unit test in test/waves-s2.test.js, run `npm test`, and commit your changes with git.",
    },
  ],
  3: [
    {
      id: "engine",
      agentName: "Worker-A (Claude Engine)",
      pane: "claude",
      provider: "anthropic",
      baseModel: "",
      branch: "sprint-3/claude-advance-wave",
      task:
        "Read OMEGA-MEMORY.md if present to respect shared state field names. In src/engine.js, add and export `advanceWave(state, bonus = 50)` that increments `wave` by 1 and adds `bonus` to the current points/score field on state. Add a test in test/engine-s3.test.js, run `npm test`, and commit with git.",
    },
    {
      id: "ui",
      agentName: "Worker-B (Gemini UI)",
      pane: "gemini-ui",
      provider: "google",
      baseModel: "gemini-3.5-flash-lite",
      branch: "sprint-3/gemini-victory-summary",
      task:
        "Read OMEGA-MEMORY.md if present to respect shared state field names. In src/hud.js, add and export `renderRunSummary(state)` returning `Reached Wave ${state.wave} with ${state.points ?? state.score} pts (${state.enemiesDefeated} defeated)`. Add a test in test/ui-s3.test.js using `defeatEnemy(createGameState(), 30)`, run `npm test`, and commit with git.",
    },
    {
      id: "qa",
      agentName: "Worker-C (Gemini Waves)",
      pane: "gemini-qa",
      provider: "google",
      baseModel: "gemini-3.5-flash-lite",
      branch: "sprint-3/gemini-difficulty-label",
      task:
        "In src/waves.js, add and export `getDifficultyLabel(wave)` returning `'EASY'` for wave < 3, `'NORMAL'` for 3..6, and `'HARD'` for > 6. Add a test in test/waves-s3.test.js, run `npm test`, and commit with git.",
    },
  ],
};
