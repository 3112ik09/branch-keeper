import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.js";
import { listMatchingBranches } from "./git-worktree.js";
import { runNightShift } from "./orchestrator.js";

function resetDemoArtifacts(config, runId) {
  const defaultDemoDir = path.resolve(config.projectRoot, ".test-target-repo");
  if (path.resolve(config.targetRepoPath) === defaultDemoDir) {
    fs.rmSync(defaultDemoDir, { recursive: true, force: true });
  }
  const checkpointsDir = path.join(config.omegaDir, "checkpoints");
  if (runId) {
    fs.rmSync(path.join(checkpointsDir, `${runId}.checkpoint.json`), { force: true });
    fs.rmSync(path.join(checkpointsDir, `${runId}.checkpoints.jsonl`), { force: true });
  }
  for (const name of [
    "live-omega.log",
    "live-worker-claude.log",
    "live-worker-gemini-ui.log",
    "live-worker-gemini-qa.log",
  ]) {
    fs.rmSync(path.join(config.runsDir, name), { force: true });
  }
}

/**
 * Builds a backlog whose every cycle re-discovers the branches matching the target repo's
 * `branchPatterns` at the moment that cycle starts (so late-arriving agent branches are picked up).
 */
export function buildWatchBacklog(config) {
  const exclude = [config.baseBranch, config.integrationBranch];
  const backlog = {};
  for (let cycle = 1; cycle <= config.maxCycles; cycle++) {
    Object.defineProperty(backlog, cycle, {
      enumerable: true,
      get: () =>
        listMatchingBranches(config.targetRepoPath, config.branchPatterns, exclude).map((branch) => ({
          id: branch.replace(/[^a-z0-9]+/gi, "-"),
          branch,
        })),
    });
  }
  return backlog;
}

/**
 * Loads config from CLI options and runs the crash-safe Night Shift, printing the run summary.
 * @param {Record<string, any>} opts parsed CLI options (see cli-args.js)
 * @param {{ skipWorkers?: boolean, backlog?: (config: object) => object, log?: (line: string) => void }} [mode]
 */
export async function runCrew(opts, { skipWorkers = false, backlog, log = console.log } = {}) {
  const config = loadConfig(opts);
  if (opts.resetDemo) resetDemoArtifacts(config, opts.runId);

  const result = await runNightShift({
    config,
    runId: opts.runId,
    simulateCrashAt: opts.simulateCrashAt || "",
    skipWorkers,
    backlog: backlog ? backlog(config) : undefined,
  });

  log("\n============================================================");
  log(`Run ID:          ${result.runId}`);
  log(`Run Log:         ${result.logPath}`);
  log(`JSONL Audit Log: ${result.jsonlPath}`);
  log(`Morning Report:  ${result.report.mdPath}`);
  log(`HTML Dashboard:  ${result.report.htmlPath}`);
  log("============================================================\n");
  return result;
}
