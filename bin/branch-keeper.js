#!/usr/bin/env node
import path from "node:path";
import { parseCliArgs } from "../src/cli-args.js";

const USAGE = `Usage: branch-keeper <init|watch|crew|drill|dashboard> [options]
  init [--repo <dir>] [--force]
  watch [--repo <dir>] [--interval-minutes <n>] [--cycles <n>] [--run-id <id>]
  crew [--target-repo <dir>] [--cycles <n>] [--interval-minutes <n>] [--run-id <id>] ...
  drill
  dashboard`;

const [command, ...rest] = process.argv.slice(2);
const { opts } = parseCliArgs(rest);

switch (command) {
  case "init": {
    const { initTargetRepo } = await import("../src/init.js");
    const repo = path.resolve(opts.targetRepoPath ?? process.cwd());
    const { created, skipped } = initTargetRepo(repo, { force: Boolean(opts.force) });
    console.log(`Initialized ${repo}\n  created: ${created.join(", ") || "-"}\n  kept: ${skipped.join(", ") || "-"}`);
    break;
  }
  case "watch": {
    const { runCrew, buildWatchBacklog } = await import("../src/crew-runner.js");
    await runCrew(
      { ...opts, targetRepoPath: path.resolve(opts.targetRepoPath ?? process.cwd()) },
      { skipWorkers: true, backlog: buildWatchBacklog }
    );
    break;
  }
  case "crew": {
    const { runCrew } = await import("../src/crew-runner.js");
    await runCrew(opts);
    break;
  }
  case "drill": {
    const { runDrill } = await import("../src/drill.js");
    const result = await runDrill();
    process.exitCode = result.passed ? 0 : 1;
    break;
  }
  case "dashboard":
    await import("../src/dashboard.js");
    break;
  default:
    console.log(USAGE);
    process.exitCode = command && command !== "--help" ? 1 : 0;
}
