#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CheckpointStore } from "./checkpoint.js";
import {
  commitWithStepTrailer,
  countRepoTests,
  git,
  hasStepTrailer,
  listStepTrailers,
  runRepoTests,
} from "./git-worktree.js";

const SELF = fileURLToPath(import.meta.url);
const INTEGRATION = "ready-for-morning";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const FILES = {
  "package.json": `${JSON.stringify({ name: "drill-target", type: "module", scripts: { test: "node --test" } }, null, 2)}\n`,
  "CONTRACTS.md": "# CONTRACTS\n\n- State field `score` holds the player's points.\n",
  "src/state.js": "export function createState() { return { score: 0, lives: 3 }; }\n",
  "src/hud.js": "export function renderHud(s) { return `Score: ${s.score}`; }\n",
  "test/state.test.js":
    'import test from "node:test";\nimport assert from "node:assert/strict";\n' +
    'import { createState } from "../src/state.js";\nimport { renderHud } from "../src/hud.js";\n' +
    'test("hud renders", () => { assert.match(renderHud(createState()), /Score: 0/); });\n',
};

const POINTS_FILES = {
  "src/state.js": "export function createState() { return { points: 0, lives: 3 }; }\n",
  "src/hud.js": "export function renderHud(s) { return `Score: ${s.points}`; }\n",
};

const BANNER_FILES = {
  "src/banner.js": "export function renderBanner(s) { return `Points=${s.score}`; }\n",
  "test/banner.test.js":
    'import test from "node:test";\nimport assert from "node:assert/strict";\n' +
    'import { createState } from "../src/state.js";\nimport { renderBanner } from "../src/banner.js";\n' +
    'test("banner", () => { assert.equal(renderBanner(createState()), "Points=0"); });\n',
};

const REGRESSION_TEST =
  'import test from "node:test";\nimport assert from "node:assert/strict";\n' +
  'import { createState } from "../src/state.js";\nimport { renderBanner } from "../src/banner.js";\n' +
  'test("contract: points field is used everywhere", () => {\n' +
  '  assert.equal("score" in createState(), false);\n  assert.equal(renderBanner({ points: 5 }), "Points=5");\n});\n';

function writeFiles(repo, files) {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), content);
  }
}

function setupDrillRepo(repo) {
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.name", "Drill"]);
  git(repo, ["config", "user.email", "drill@local.dev"]);
  writeFiles(repo, FILES);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "baseline"]);
  for (const [branch, files] of [["agent/points", POINTS_FILES], ["agent/banner", BANNER_FILES]]) {
    git(repo, ["checkout", "-b", branch, "main"]);
    writeFiles(repo, files);
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", `${branch} work`]);
  }
  git(repo, ["checkout", "-b", INTEGRATION, "main"]);
}

function mergeWithTrailer(repo, branch, tag) {
  if (hasStepTrailer(repo, tag)) return { skipped: true };
  try {
    git(repo, ["merge", "--abort"]); // clear a half-finished merge left by a kill
  } catch {
    /* nothing in progress */
  }
  git(repo, ["merge", "--no-ff", "--no-commit", branch]);
  return commitWithStepTrailer(repo, `merge ${branch}`, tag);
}

/** Child process: runs the checkpointed integration steps, resuming from the checkpoint. */
export async function runDrillWorker({ repo, omegaDir, runId, delayMs = 0 }) {
  const store = new CheckpointStore({ dir: path.join(omegaDir, "checkpoints"), runId });
  const { state } = store.loadOrCreate(() => ({}));
  const emit = async (line) => {
    process.stdout.write(`${line}\n`);
    if (delayMs > 0) await sleep(delayMs);
  };
  const step = async (id, body) => {
    if (store.isStepDone(state, 1, id)) return;
    store.incrementRepeatedStepCheck(state, 1, id);
    const payload = await body();
    store.markStepDone(state, 1, id, payload ?? true);
    await emit(`STEP_DONE ${id}`);
  };
  const merge = (id, branch) => async () => {
    const res = mergeWithTrailer(repo, branch, id);
    if (!res.skipped) await emit(`COMMITTED ${id}`);
    return { sha: res.sha };
  };

  await step("MERGE_points", merge("MERGE_points", "agent/points"));
  await step("MERGE_banner", merge("MERGE_banner", "agent/banner"));
  await step("DETECT_BREAK", () => ({ broken: !runRepoTests(repo).passed }));
  await step("REPAIR", () => {
    const banner = path.join(repo, "src/banner.js");
    fs.writeFileSync(banner, fs.readFileSync(banner, "utf8").replaceAll("s.score", "s.points"));
    writeFiles(repo, { "test/contract-points.test.js": REGRESSION_TEST });
    fs.appendFileSync(path.join(repo, "CONTRACTS.md"), "- Renamed `score` to `points` everywhere.\n");
    return { sha: commitWithStepTrailer(repo, "fix: banner reads points", "REPAIR").sha };
  });
  await step("VERIFY", () => ({ passed: runRepoTests(repo).passed }));
  state.status = "COMPLETED";
  store.save(state, "DRILL_COMPLETED");
  process.stdout.write("DRILL_COMPLETE\n");
}

function runChild(args, killOnLine, timeoutMs) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, [SELF, "--worker", ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let buf = "";
    let killed = false;
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (d) => {
      buf += d;
      if (killOnLine && !killed && buf.includes(killOnLine)) {
        killed = true;
        child.kill("SIGKILL");
      }
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, killed, output: buf });
    });
  });
}

/** Zero-API-key crash-recovery drill: two real SIGKILLs, restart on the same runId, verify. */
export async function runDrill({ log = console.log, stepDelayMs = 250, keepTemp = false } = {}) {
  const started = Date.now();
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "bk-drill-")));
  const repo = path.join(tmp, "repo");
  const omegaDir = path.join(tmp, "omega");
  const runId = "drill";
  try {
    setupDrillRepo(repo);
    git(repo, ["checkout", "main"]);
    const testsBefore = countRepoTests(repo);
    git(repo, ["checkout", INTEGRATION]);

    const args = ["--repo", repo, "--omega", omegaDir, "--run-id", runId, "--delay", String(stepDelayMs)];
    const plan = ["STEP_DONE MERGE_points", "COMMITTED MERGE_banner", null];
    const runs = [];
    for (const killOn of plan) {
      runs.push(await runChild(args, killOn, 60000));
      log(killOn ? `  SIGKILL sent after "${killOn}"` : "  final run finished");
    }

    const store = new CheckpointStore({ dir: path.join(omegaDir, "checkpoints"), runId });
    const state = store.load() ?? {};
    const trailers = listStepTrailers(repo, INTEGRATION);
    const counts = trailers.reduce((m, t) => m.set(t, (m.get(t) || 0) + 1), new Map());
    const testsAfter = countRepoTests(repo);
    const checks = {
      twoSigkills: runs[0].signal === "SIGKILL" && runs[1].signal === "SIGKILL",
      recoveries: state.recoveries?.length === 2,
      noRepeatedSteps: (state.repeatedStepsAfterRestart ?? -1) === 0,
      trailersUnique: trailers.length > 0 && [...counts.values()].every((n) => n === 1),
      semanticBreakDetected: state.completedSteps?.["cycle-1:DETECT_BREAK"]?.payload?.broken === true,
      finalTestsPass: runs[2].code === 0 && runRepoTests(repo).passed,
      testCountIncreased: testsAfter > testsBefore,
    };
    const passed = Object.values(checks).every(Boolean);
    const lines = [
      `recoveries=${state.recoveries?.length} repeatedStepsAfterRestart=${state.repeatedStepsAfterRestart}`,
      `trailers=${trailers.join(",")} tests ${testsBefore} -> ${testsAfter}`,
      ...Object.entries(checks).map(([k, v]) => `${v ? "PASS" : "FAIL"}  ${k}`),
    ];
    log(`\n+${"-".repeat(60)}+\n  DRILL ${passed ? "PASS" : "FAIL"} (${Date.now() - started}ms)\n${lines.map((l) => `  ${l}`).join("\n")}\n+${"-".repeat(60)}+`);
    return { passed, checks, state, trailers, testsBefore, testsAfter, durationMs: Date.now() - started };
  } finally {
    if (!keepTemp) fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === SELF && process.argv[2] === "--worker") {
  const argv = process.argv.slice(3);
  const val = (flag) => argv[argv.indexOf(flag) + 1];
  await runDrillWorker({
    repo: val("--repo"),
    omegaDir: val("--omega"),
    runId: val("--run-id"),
    delayMs: Number(val("--delay") || 0),
  });
}
