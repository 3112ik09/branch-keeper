#!/usr/bin/env node
/**
 * Official 7-Hour Unattended Overnight Shift Supervisor (Step 7).
 *
 * Runs Branch Keeper in `crew` mode against `arcade-wave-defender` for 10 cycles
 * (~40 min interval = ~6.7-7h unattended), armed with TWO real mid-work SIGKILL
 * crash-recovery tests (at Cycle 3 and Cycle 7) plus automatic restart on the
 * exact same runId.
 *
 * Usage (keep Mac awake overnight):
 *   caffeinate -dims node scripts/run-overnight-shift.mjs
 */
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const PROJECT_ROOT = "/Users/ishu/Kaggle_comp/branch_keeper";
const TARGET_REPO = process.env.OVERNIGHT_TARGET_REPO || "/Users/ishu/Kaggle_comp/arcade-wave-defender";
const RUN_ID = process.env.OVERNIGHT_RUN_ID || "official-6hr-shift";
const CYCLES = process.env.OVERNIGHT_CYCLES || "10";
const INTERVAL_MINUTES = process.env.OVERNIGHT_INTERVAL_MINUTES || "40";
const GITHUB_REPO = process.env.GITHUB_REPO || "3112ik09/arcade-wave-defender";

const killTriggers = [
  { marker: "CYCLE_3_START", fired: false },
  { marker: "CYCLE_7_START", fired: false },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runOnce(attempt) {
  return new Promise((resolve) => {
    const args = [
      path.join(PROJECT_ROOT, "bin", "branch-keeper.js"),
      "crew",
      "--repo",
      TARGET_REPO,
      "--cycles",
      String(CYCLES),
      "--interval-minutes",
      String(INTERVAL_MINUTES),
      "--run-id",
      RUN_ID,
      "--push-remote",
    ];

    console.log(`\n[Supervisor] ${new Date().toISOString()} Launching attempt #${attempt}: runId=${RUN_ID} cycles=${CYCLES} interval=${INTERVAL_MINUTES}m`);

    const child = spawn(process.execPath, args, {
      cwd: PROJECT_ROOT,
      env: { ...process.env, GITHUB_REPO },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const inspectChunk = (chunk) => {
      const text = chunk.toString("utf8");
      process.stdout.write(text);
      for (const trigger of killTriggers) {
        if (!trigger.fired && text.includes(trigger.marker)) {
          trigger.fired = true;
          console.log(
            `\n[Supervisor] ${new Date().toISOString()} ARMED CHAOS TEST: Firing real SIGKILL (pid=${child.pid}) at ${trigger.marker}!`
          );
          setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // already exited
            }
          }, 1500);
        }
      }
    };

    child.stdout.on("data", inspectChunk);
    child.stderr.on("data", (c) => process.stderr.write(c));

    child.on("close", (code, signal) => {
      console.log(`\n[Supervisor] ${new Date().toISOString()} Child exited (code=${code}, signal=${signal})`);
      resolve({ code, signal });
    });
  });
}

let attempt = 1;
while (attempt <= 10) {
  const { code, signal } = await runOnce(attempt);
  if (code === 0) {
    console.log(`\n[Supervisor] ${new Date().toISOString()} Overnight shift ${RUN_ID} COMPLETED cleanly!`);
    console.log("[Supervisor] Rendering final before/after gameplay comparison video...");
    spawnSync("/bin/bash", [path.join(PROJECT_ROOT, "scripts", "render-gameplay-videos.sh"), TARGET_REPO, TARGET_REPO], {
      cwd: PROJECT_ROOT,
      stdio: "inherit",
    });
    process.exit(0);
  }
  console.log(`[Supervisor] Restarting from last atomic checkpoint in 5 seconds (signal=${signal})...`);
  await sleep(5000);
  attempt += 1;
}

console.error("[Supervisor] Reached max restart attempts without clean exit.");
process.exit(1);
