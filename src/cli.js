#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.js";
import { runNightShift } from "./orchestrator.js";

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--cycles" && argv[i + 1]) opts.maxCycles = Number(argv[++i]);
    else if (arg === "--interval-minutes" && argv[i + 1]) opts.syncEveryMinutes = Number(argv[++i]);
    else if (arg === "--run-id" && argv[i + 1]) opts.runId = argv[++i];
    else if (arg === "--target-repo" && argv[i + 1]) opts.targetRepoPath = argv[++i];
    else if (arg === "--simulate-crash-at" && argv[i + 1]) opts.simulateCrashAt = argv[++i];
    else if (arg === "--reset-demo") opts.resetDemo = true;
    else if (arg === "--push-remote") opts.pushRemote = true;
  }
  return opts;
}

const cliOpts = parseArgs(process.argv.slice(2));
const config = loadConfig(cliOpts);

if (cliOpts.resetDemo) {
  const defaultDemoDir = path.resolve(config.projectRoot, ".test-target-repo");
  if (path.resolve(config.targetRepoPath) === defaultDemoDir) {
    fs.rmSync(defaultDemoDir, { recursive: true, force: true });
  }
  if (cliOpts.runId) {
    fs.rmSync(path.join(config.omegaDir, "checkpoints", `${cliOpts.runId}.checkpoint.json`), {
      force: true,
    });
    fs.rmSync(path.join(config.omegaDir, "checkpoints", `${cliOpts.runId}.checkpoints.jsonl`), {
      force: true,
    });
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

const result = await runNightShift({
  config,
  runId: cliOpts.runId,
  simulateCrashAt: cliOpts.simulateCrashAt || "",
});

console.log("\n============================================================");
console.log(`Run ID:          ${result.runId}`);
console.log(`Run Log:         ${result.logPath}`);
console.log(`JSONL Audit Log: ${result.jsonlPath}`);
console.log(`Morning Report:  ${result.report.mdPath}`);
console.log(`HTML Dashboard:  ${result.report.htmlPath}`);
console.log("============================================================\n");
