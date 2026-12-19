import fs from "node:fs";
import path from "node:path";
import { agent, runAgent, tool } from "@future-agi/omega-sdk";
import { defineTeam } from "@future-agi/omega-core";
import { CheckpointStore } from "./checkpoint.js";
import { DEMO_SPRINT_BACKLOG, initDemoTargetRepo } from "./demo-target.js";
import {
  branchExists,
  countRepoTests,
  ensureRealDir,
  getHeadSha,
  git,
  inspectBranchDelta,
  prepareWorktree,
  pushBranchSafely,
  rankBranchesByOverlap,
  rollbackIntegrationTo,
  runRepoTests,
  tryMergeBranch,
} from "./git-worktree.js";
import { createShiftLogger } from "./logger.js";
import { ContractMemory } from "./memory.js";
import { writeMorningReport } from "./reporter.js";
import { redactSecrets } from "./security/redact.js";
import { checkSonarQualityGate } from "./sonarqube.js";
import {
  runTirionPrompt,
  runTirionSecretScan,
} from "./tirion-runner.js";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Defines our formal Omega Multi-Agent Team (`Scout` -> `Detective` -> `Verifier`)
 * using `@future-agi/omega-sdk` and `@future-agi/omega-core`.
 */
export function buildOmegaNightCrew(model) {
  const rankOverlapTool = tool({
    name: "rank_branches_by_file_overlap",
    description: "Orders candidate Git branches from lowest file overlap to highest.",
    inputSchema: {
      type: "object",
      properties: {
        branches: {
          type: "array",
          items: {
            type: "object",
            properties: {
              branch: { type: "string" },
              files: { type: "array", items: { type: "string" } },
            },
            required: ["branch", "files"],
          },
        },
      },
      required: ["branches"],
    },
    execute: ({ branches }) => ({
      ordered: rankBranchesByOverlap(branches).map((b) => b.branch),
    }),
  });

  const scoutAgent = agent({
    id: "night_scout",
    name: "Branch Keeper Scout",
    model,
    instructions:
      "You are the Night Shift Scout. Given candidate parallel agent branches and changed files, " +
      "call rank_branches_by_file_overlap and return a concise 1-sentence merge order rationale.",
    tools: [rankOverlapTool],
  });

  const detectiveAgent = agent({
    id: "conflict_detective",
    name: "Branch Keeper Conflict Detective",
    model,
    instructions:
      "You diagnose cross-branch integration breaks. Classify the failure into one of: " +
      "GIT_CONFLICT, SEMANTIC_BREAK, or OPPOSITE_PRODUCT_INTENT, and state the 1-sentence root cause " +
      "and 1-sentence shared contract rule to save in Omega Memory.",
  });

  const verifierAgent = agent({
    id: "release_verifier",
    name: "Branch Keeper Release Verifier",
    model,
    instructions:
      "You verify deterministic test counts, secret scans, and SonarQube status before updating ready-for-morning.",
  });

  const teamGraph = defineTeam({
    id: "branch_keeper_night_crew",
    name: "Branch Keeper Night Crew",
    agents: [scoutAgent, detectiveAgent, verifierAgent],
  });
  return { scoutAgent, detectiveAgent, verifierAgent, teamGraph };
}

/**
 * Runs the complete crash-safe Night Shift orchestration loop across `maxCycles`
 * separated by `syncEveryMinutes` intervals.
 */
export async function runNightShift({
  config,
  runId = `shift-${new Date().toISOString().replace(/[:.]/g, "-")}`,
  backlog = DEMO_SPRINT_BACKLOG,
  simulateCrashAt = "",
  skipWorkers = false,
}) {
  const logger = createShiftLogger({
    runsDir: config.runsDir,
    runId,
    knownSecrets: config.knownSecrets,
  });

  const checkpoints = new CheckpointStore({
    dir: path.join(config.omegaDir, "checkpoints"),
    runId,
    knownSecrets: config.knownSecrets,
  });

  const memory = new ContractMemory({
    omegaDir: config.omegaDir,
    workspaceId: path.basename(config.targetRepoPath),
    knownSecrets: config.knownSecrets,
  });

  // Expose Gemini key safely to in-process Omega SDK calls without printing
  const childEnv = {
    GEMINI_API_KEY: config.secrets.geminiApiKey,
    GOOGLE_API_KEY: config.secrets.geminiApiKey,
    GOOGLE_GENERATIVE_AI_API_KEY: config.secrets.geminiApiKey,
    ANTHROPIC_API_KEY: config.secrets.anthropicApiKey,
    OMEGA_TELEMETRY: "0",
  };
  Object.assign(process.env, childEnv);

  const repoDir = initDemoTargetRepo(config.targetRepoPath);
  const worktreesRoot = ensureRealDir(path.join(config.projectRoot, ".worktrees", runId));
  const crew = buildOmegaNightCrew(config.omegaModel);

  const { state, resumed } = checkpoints.loadOrCreate(() => ({
    integrationBranch: config.integrationBranch,
    targetRepoPath: repoDir,
    maxCycles: config.maxCycles,
    syncEveryMinutes: config.syncEveryMinutes,
    omegaTeamNodes: crew.teamGraph.nodes.map((n) => n.id),
  }));

  if (resumed) {
    logger.info(
      `PULL-THE-PLUG RECOVERY: Resuming run ${runId} at Cycle ${state.currentCycle} from checkpoint ${state.lastSavedStep} (0 finished steps repeated!)`,
      { step: "CRASH_RECOVERY" }
    );
  } else {
    logger.info(
      `Starting Night Shift ${runId} (${config.maxCycles} cycles, sync every ${config.syncEveryMinutes} min) on ${repoDir}`,
      { step: "SHIFT_START" }
    );
  }

  // Ensure integration branch exists starting from baseBranch
  if (!branchExists(repoDir, config.integrationBranch)) {
    git(repoDir, ["branch", config.integrationBranch, config.baseBranch]);
  }

  for (let cycle = state.currentCycle; cycle <= config.maxCycles; cycle++) {
    const cycleStartMs = Date.now();
    state.currentCycle = cycle;
    state.cycles[cycle] = state.cycles[cycle] || {
      startedAt: new Date().toISOString(),
      mergedBranches: [],
      excludedBranches: [],
      branchesChecked: 0,
    };
    checkpoints.save(state, `cycle-${cycle}:START`);

    logger.info(`=== Cycle ${cycle}/${config.maxCycles} started ===`, {
      step: `CYCLE_${cycle}_START`,
    });

    const baseRef = config.integrationBranch;
    const cycleWorkers = backlog[cycle] || [];

    // -------------------------------------------------------------------------
    // STEP 1 & 2: Prepare isolated worktrees + run 3 parallel Claude & Gemini workers
    // -------------------------------------------------------------------------
    if (!skipWorkers && cycleWorkers.length > 0) {
      if (!checkpoints.isStepDone(state, cycle, "PARALLEL_WORKERS_COMPLETE")) {
        logger.info(
          `Dispatching ${cycleWorkers.length} parallel workers (Claude + Gemini) in isolated git worktrees...`,
          { step: `CYCLE_${cycle}_DISPATCH` }
        );

        await Promise.all(
          cycleWorkers.map(async (w) => {
            const workerStepKey = `WORKER_${w.id}_DONE`;
            if (checkpoints.isStepDone(state, cycle, workerStepKey)) {
              logger.paneLog(
                w.pane,
                w.agentName,
                "SKIP_COMPLETED",
                `Checkpoint shows ${w.branch} already finished before crash — skipping repeat work.`
              );
              return;
            }

            const wtDir = prepareWorktree({
              repoDir,
              worktreeDir: path.join(worktreesRoot, `wt-${w.id}`),
              branchName: w.branch,
              baseRef,
            });
            git(wtDir, ["config", "user.name", w.agentName]);
            git(wtDir, ["config", "user.email", `${w.id}@nightshift.local`]);

            await memory.writeMemoryBriefTo(wtDir);

            const beforeSha = getHeadSha(wtDir);
            await runTirionPrompt({
              tirionBin: config.tirionBin,
              cwd: wtDir,
              prompt: w.task,
              provider: w.provider,
              baseModel: w.baseModel,
              mode: "build",
              timeoutSeconds: config.workerTimeoutSeconds,
              pane: w.pane,
              agentName: w.agentName,
              logger,
              childEnv,
              knownSecrets: config.knownSecrets,
            });

            // Auto-commit if the worker edited files cleanly but forgot the final `git commit`
            const dirty = git(wtDir, ["status", "--porcelain"]);
            if (dirty) {
              // Remove OMEGA-MEMORY.md scratch file before committing target repo work
              fs.rmSync(path.join(wtDir, "OMEGA-MEMORY.md"), { force: true });
              const stillDirty = git(wtDir, ["status", "--porcelain"]);
              if (stillDirty) {
                git(wtDir, ["add", "."]);
                git(wtDir, ["commit", "-m", `feat(${w.id}): complete sprint ${cycle} task`]);
              }
            }

            const afterSha = getHeadSha(wtDir);
            checkpoints.markStepDone(state, cycle, workerStepKey, {
              branch: w.branch,
              committed: afterSha !== beforeSha,
              headSha: afterSha,
            });
          })
        );

        checkpoints.markStepDone(state, cycle, "PARALLEL_WORKERS_COMPLETE");
      } else {
        logger.info(`Cycle ${cycle} parallel workers already checkpointed — skipping.`, {
          step: `CYCLE_${cycle}_WORKERS_SKIPPED`,
        });
      }
    }

    if (simulateCrashAt === `${cycle}:after-workers`) {
      logger.info(`Simulating sudden mid-shift crash at ${simulateCrashAt}!`, {
        step: "SIMULATED_CRASH",
      });
      process.exit(137);
    }

    // -------------------------------------------------------------------------
    // STEP 3: Omega Scout — Discover branches with new commits & rank merge order
    // -------------------------------------------------------------------------
    const candidateNames = cycleWorkers.map((w) => w.branch);
    const deltas = candidateNames
      .map((branch) => ({ branch, ...inspectBranchDelta(repoDir, baseRef, branch) }))
      .filter((d) => d.exists && d.commitCount > 0);

    state.cycles[cycle].branchesChecked = candidateNames.length;

    if (deltas.length === 0) {
      logger.info("No branches have new commits ahead of integration branch — making 0 AI calls.", {
        step: `CYCLE_${cycle}_NO_CHANGES`,
      });
    } else {
      let orderedBranches = rankBranchesByOverlap(deltas).map((d) => d.branch);

      if (!checkpoints.isStepDone(state, cycle, "SCOUT_RANKED")) {
        try {
          const scoutRes = await runAgent(
            crew.scoutAgent,
            `Rank these branches for safe sequential integration: ${JSON.stringify(
              deltas.map((d) => ({ branch: d.branch, files: d.files }))
            )}`
          );
          logger.info(`Omega Scout rationale: ${redactSecrets(scoutRes.content || "Ordered by lowest overlap", config.knownSecrets)}`, {
            agent: "Omega-Scout",
            step: `CYCLE_${cycle}_SCOUT`,
          });
        } catch (err) {
          logger.info(
            `Omega Scout fallback to deterministic overlap ranking (${redactSecrets(err.message, config.knownSecrets)})`,
            { agent: "Omega-Scout", step: `CYCLE_${cycle}_SCOUT_FALLBACK` }
          );
        }
        checkpoints.markStepDone(state, cycle, "SCOUT_RANKED", { orderedBranches });
      } else {
        orderedBranches =
          state.completedSteps[`cycle-${cycle}:SCOUT_RANKED`]?.payload?.orderedBranches ||
          orderedBranches;
      }

      // -----------------------------------------------------------------------
      // STEP 4: Sequential Integration + Detective + Tirion Fixer (max 3 tries)
      // -----------------------------------------------------------------------
      const integrationDir = prepareWorktree({
        repoDir,
        worktreeDir: path.join(worktreesRoot, "wt-integration"),
        branchName: config.integrationBranch,
        baseRef: config.integrationBranch,
      });
      git(integrationDir, ["config", "user.name", "Branch Keeper Integrator"]);
      git(integrationDir, ["config", "user.email", "integrator@nightshift.local"]);

      for (const branchName of orderedBranches) {
        const mergeStepKey = `MERGE_${branchName}`;
        if (checkpoints.isStepDone(state, cycle, mergeStepKey)) {
          logger.info(`Branch ${branchName} already integrated before crash — skipping.`, {
            step: "SKIP_MERGED_BRANCH",
          });
          continue;
        }

        const goodSha = getHeadSha(integrationDir);
        const baselineTestCount = countRepoTests(integrationDir);
        logger.info(`Integrating branch ${branchName} onto ${config.integrationBranch}...`, {
          agent: "Omega-Integrator",
          step: "MERGE_ATTEMPT",
        });

        const mergeRes = tryMergeBranch(integrationDir, branchName);
        fs.rmSync(path.join(integrationDir, "OMEGA-MEMORY.md"), { force: true });
        let testRes = mergeRes.mergedCleanly
          ? runRepoTests(integrationDir)
          : { passed: false, output: mergeRes.output };

        if (mergeRes.mergedCleanly && testRes.passed) {
          logger.info(`Branch ${branchName} merged cleanly and all unit tests passed!`, {
            agent: "Omega-Integrator",
            step: "MERGE_CLEAN_PASS",
          });
          state.cycles[cycle].mergedBranches.push(branchName);
          checkpoints.markStepDone(state, cycle, mergeStepKey, { outcome: "CLEAN" });
          continue;
        }

        // A break happened! Either a Git conflict OR a silent semantic break!
        const failureKind = mergeRes.hasGitConflict ? "GIT_CONFLICT" : "SILENT_SEMANTIC_BREAK";
        logger.info(
          `Caught ${failureKind} while integrating ${branchName}! Invoking Omega Detective + Tirion...`,
          { agent: "Omega-Detective", step: failureKind }
        );

        let diagnosis = `${failureKind} on ${branchName}`;
        try {
          const detRes = await runAgent(
            crew.detectiveAgent,
            `Branch "${branchName}" failed integration onto "${config.integrationBranch}".\n` +
              `Failure type: ${failureKind}\n` +
              `Conflicted files: ${mergeRes.conflictedFiles.join(", ") || "none (Git merged cleanly!)"}\n` +
              `Test/Git output:\n${testRes.output.slice(0, 1800)}`
          );
          diagnosis = redactSecrets(
            (detRes.content || diagnosis).replace(/\s+/g, " ").trim().slice(0, 260),
            config.knownSecrets
          );
          logger.info(`Detective diagnosis: ${diagnosis}`, {
            agent: "Omega-Detective",
            step: "DIAGNOSIS",
          });
        } catch (err) {
          logger.info(`Detective summary fallback: ${redactSecrets(err.message, config.knownSecrets)}`, {
            agent: "Omega-Detective",
            step: "DIAGNOSIS_FALLBACK",
          });
        }

        if (/OPPOSITE_PRODUCT_INTENT/i.test(diagnosis)) {
          rollbackIntegrationTo(integrationDir, goodSha);
          state.cycles[cycle].excludedBranches.push(branchName);
          state.escalations.push({
            cycle,
            branch: branchName,
            reason: `Opposite product behavior detected — left out safely for human decision: ${diagnosis}`,
          });
          checkpoints.markStepDone(state, cycle, mergeStepKey, { outcome: "ESCALATED" });
          continue;
        }

        // Bounded Tirion Repair Loop (max 3 attempts, never deleting tests!)
        let repaired = false;
        let usedAttempts = 0;
        for (let attempt = 1; attempt <= config.maxFixAttempts; attempt++) {
          usedAttempts = attempt;
          logger.info(
            `Tirion Fixer attempt ${attempt}/${config.maxFixAttempts} for ${branchName}...`,
            { agent: "Tirion-Fixer", step: `FIX_ATTEMPT_${attempt}` }
          );

          await runTirionPrompt({
            tirionBin: config.tirionBin,
            cwd: integrationDir,
            prompt:
              `Fix the ${failureKind} caused by merging branch "${branchName}" into "${config.integrationBranch}".\n` +
              `Diagnosis: ${diagnosis}\n` +
              `Failing output:\n${testRes.output.slice(0, 1800)}\n\n` +
              `RULES: Do NOT delete or weaken any test in test/. Update application code so both branches' features work together and \`npm test\` passes.`,
            provider: "google",
            baseModel: config.geminiModel,
            mode: "build",
            timeoutSeconds: config.workerTimeoutSeconds,
            pane: "omega",
            agentName: "Tirion-Fixer",
            logger,
            childEnv,
            knownSecrets: config.knownSecrets,
          });

          fs.rmSync(path.join(integrationDir, "OMEGA-MEMORY.md"), { force: true });
          const currentTestCount = countRepoTests(integrationDir);
          testRes = runRepoTests(integrationDir);

          if (currentTestCount < baselineTestCount) {
            logger.info(
              `SAFETY BLOCK: Fix attempt reduced test count (${currentTestCount} < ${baselineTestCount}). Rejecting!`,
              { agent: "Omega-Verifier", step: "TEST_WEAKENING_BLOCKED" }
            );
            repaired = false;
            continue;
          }

          if (testRes.passed) {
            const dirty = git(integrationDir, ["status", "--porcelain"]);
            if (dirty) {
              git(integrationDir, ["add", "."]);
              git(integrationDir, [
                "commit",
                "-m",
                `fix(integration): reconcile ${branchName} (${failureKind.toLowerCase()})`,
              ]);
            }
            repaired = true;
            break;
          }
        }

        if (repaired) {
          logger.info(
            `Repaired ${branchName} in ${usedAttempts} attempt(s)! Recording lesson in @future-agi/omega-memory.`,
            { agent: "Omega-Verifier", step: "FIX_VERIFIED" }
          );
          const lessonText = await memory.recordLesson({
            id: `lesson-c${cycle}-${branchName.replace(/[^a-z0-9]/gi, "-")}`,
            lesson: `Resolved ${failureKind} on ${branchName}: ${diagnosis}`,
            branches: [branchName],
            cycle,
          });
          state.lessons.push(lessonText);
          state.fixes.push({
            cycle,
            branch: branchName,
            kind: failureKind,
            diagnosis,
            attempts: usedAttempts,
          });
          state.cycles[cycle].mergedBranches.push(branchName);
          checkpoints.markStepDone(state, cycle, mergeStepKey, {
            outcome: "REPAIRED",
            attempts: usedAttempts,
          });
        } else {
          logger.info(
            `Could not safely repair ${branchName} after ${config.maxFixAttempts} attempts — rolling back to last good commit and flagging in Morning Report.`,
            { agent: "Omega-Verifier", step: "ROLLBACK_EXCLUDED" }
          );
          rollbackIntegrationTo(integrationDir, goodSha);
          state.cycles[cycle].excludedBranches.push(branchName);
          state.escalations.push({
            cycle,
            branch: branchName,
            reason: `Excluded after ${config.maxFixAttempts} failed repair attempts. Last error: ${testRes.output.slice(0, 180)}`,
          });
          checkpoints.markStepDone(state, cycle, mergeStepKey, { outcome: "EXCLUDED" });
        }
      }

      state.cycles[cycle].finalTestCount = countRepoTests(integrationDir);
    }

    // -------------------------------------------------------------------------
    // STEP 5: Secret Scan + SonarQube Cloud Quality Gate Check
    // -------------------------------------------------------------------------
    if (!checkpoints.isStepDone(state, cycle, "QUALITY_GATES")) {
      const secretScan = runTirionSecretScan({
        tirionBin: config.tirionBin,
        dir: repoDir,
        knownSecrets: config.knownSecrets,
      });
      state.lastSecretScanClean = secretScan.clean;

      const sonar = await checkSonarQualityGate({
        projectKey: config.sonarProjectKey,
        sonarToken: config.secrets.sonarToken,
        knownSecrets: config.knownSecrets,
      });
      state.lastSonarStatus = sonar.status;

      logger.info(
        `Quality gates checked -> Tirion secret scan: ${secretScan.clean ? "CLEAN" : "FLAGGED"} | SonarQube (${config.sonarProjectKey}): ${sonar.status}`,
        { agent: "Omega-Verifier", step: `CYCLE_${cycle}_QUALITY_GATE` }
      );

      if (config.pushRemote && secretScan.clean && config.secrets.githubToken) {
        const pushRes = pushBranchSafely({
          repoDir,
          branchName: config.integrationBranch,
          githubToken: config.secrets.githubToken,
          knownSecrets: config.knownSecrets,
        });
        logger.info(`Remote push (${config.integrationBranch}): ${pushRes.ok ? "OK" : pushRes.output}`, {
          step: "GIT_PUSH",
        });
      }

      checkpoints.markStepDone(state, cycle, "QUALITY_GATES", {
        secretScanClean: secretScan.clean,
        sonarStatus: sonar.status,
      });
    }

    // -------------------------------------------------------------------------
    // STEP 6: Scheduled Wait Until Next Sync Trigger (e.g., every 5 minutes!)
    // -------------------------------------------------------------------------
    if (cycle < config.maxCycles && config.syncEveryMinutes > 0) {
      const intervalMs = config.syncEveryMinutes * 60 * 1000;
      const elapsedMs = Date.now() - cycleStartMs;
      const remainingMs = Math.max(0, intervalMs - elapsedMs);

      if (remainingMs > 0) {
        logger.info(
          `Cycle ${cycle} complete. Scheduler waiting ${Math.ceil(remainingMs / 1000)}s until Cycle ${cycle + 1} trigger (interval=${config.syncEveryMinutes}m)...`,
          { step: "SCHEDULER_WAIT" }
        );
        let left = remainingMs;
        while (left > 0) {
          const chunk = Math.min(30000, left);
          await sleep(chunk);
          left -= chunk;
          if (left > 0) {
            logger.info(
              `Scheduler heartbeat — next sync (Cycle ${cycle + 1}/${config.maxCycles}) triggers in ${Math.ceil(left / 1000)}s`,
              { step: "HEARTBEAT" }
            );
          }
        }
      }
    }
  }

  state.status = "COMPLETED";
  checkpoints.save(state, "SHIFT_COMPLETED");

  const storedLessons = await memory.listLessons();
  const report = writeMorningReport({
    runsDir: config.runsDir,
    runId,
    state,
    lessons: storedLessons,
    knownSecrets: config.knownSecrets,
  });

  logger.info(`Shift complete! Morning Report written to ${report.mdPath}`, {
    step: "MORNING_REPORT_READY",
  });

  return { runId, state, report, logPath: logger.textLogPath, jsonlPath: logger.jsonlPath };
}
