import fs from "node:fs";
import path from "node:path";
import { agent, runAgent, tool } from "@future-agi/omega-sdk";
import { defineTeam } from "@future-agi/omega-core";
import { CheckpointStore, isShiftBudgetExpired } from "./checkpoint.js";
import { loadBacklogTasksForCycle } from "./backlog.js";
import { DEMO_SPRINT_BACKLOG, initDemoTargetRepo } from "./demo-target.js";
import {
  branchExists,
  countRepoTests,
  ensureRealDir,
  getHeadSha,
  git,
  healLockfileConflict,
  inspectBranchDelta,
  listMatchingBranches,
  preflightCheckBranch,
  prepareWorktree,
  pushBranchSafely,
  rankBranchesByOverlap,
  rollbackIntegrationTo,
  runConfiguredCommand,
  runRepoTests,
  tryMergeBranch,
} from "./git-worktree.js";
import {
  assertNoSandboxEscape,
  buildDecisionCard,
  captureRepoStatus,
  checkTestIntegrity,
  detectInterfaceDrift,
  loadContracts,
  snapshotExports,
  snapshotTestFiles,
  verifyExistingTestsUntouched,
  verifyFeatureManifests,
} from "./guardrails.js";
import { createShiftLogger } from "./logger.js";
import { ContractMemory } from "./memory.js";
import { captureBranchVisuals } from "./branch-media.js";
import { writeEvidenceManifest } from "./evidence-pack.js";
import { writeMorningReport } from "./reporter.js";
import { redactSecrets } from "./security/redact.js";
import { upsertReadyPullRequest } from "./github-pr.js";
import { syncBackMergedBranches, tagReleaseCandidate, writeAgentHandoffs } from "./handoffs.js";
import {
  checkSonarQualityGate,
  fetchSonarMeasures,
  repairSonarGateWithTirion,
  resolvePullRequestKey,
  waitForSonarAnalysis,
} from "./sonarqube.js";
import {
  runTirionPrompt,
  runTirionSecretScan,
} from "./tirion-runner.js";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const CONTRACTS_PROMPT_LIMIT = 4000;

/** Formats CONTRACTS.md for a prompt ('' when the repo has none). */
function contractsPromptBlock(contracts) {
  const text = String(contracts ?? "").trim();
  if (!text) return "";
  return `\nSHARED CONTRACTS (CONTRACTS.md — must be respected):\n${text.slice(0, CONTRACTS_PROMPT_LIMIT)}\n`;
}

/** Pulls the Detective's `CLASSIFICATION: <LABEL>` verdict, falling back to a label mention. */
function detectiveClassification(diagnosis) {
  const explicit = /CLASSIFICATION:\s*([A-Z_]+)/i.exec(diagnosis);
  if (explicit) return explicit[1].toUpperCase();
  return /OPPOSITE_PRODUCT_INTENT/i.test(diagnosis) ? "OPPOSITE_PRODUCT_INTENT" : "";
}

async function handleRedSonarGate({
  config,
  state,
  cycle,
  repoDir,
  integrationDir,
  childEnv,
  testCommand,
  failedConditions,
  reserveTirionCall,
  logger,
}) {
  let preFixSha = getHeadSha(integrationDir);
  const repairRes = await repairSonarGateWithTirion({
    projectKey: config.sonarProjectKey,
    sonarToken: config.secrets.sonarToken,
    pullRequest: state.prNumber,
    failedConditions,
    maxAttempts: Math.min(2, config.maxFixAttempts),
    testCommand,
    knownSecrets: config.knownSecrets,
    reserveCall: () => reserveTirionCall("Tirion-SonarFixer"),
    snapshotTests: () => {
      preFixSha = getHeadSha(integrationDir);
      return snapshotTestFiles(integrationDir);
    },
    checkTestsUntouched: (snap) => verifyExistingTestsUntouched(integrationDir, snap),
    captureBaseline: () => captureRepoStatus(repoDir),
    assertNoEscape: (baseline) => assertNoSandboxEscape(repoDir, baseline),
    runTirion: (prompt) =>
      runTirionPrompt({
        tirionBin: config.tirionBin,
        cwd: integrationDir,
        prompt,
        provider: "google",
        baseModel: config.geminiModel,
        fallbackModels: config.models?.fallbacks,
        mode: "build",
        timeoutSeconds: config.workerTimeoutSeconds,
        pane: "omega",
        agentName: "Tirion-SonarFixer",
        logger,
        childEnv,
        knownSecrets: config.knownSecrets,
      }),
    verifyTests: () => verifyIntegration(integrationDir, config.commands),
    revertWorkingTree: () => {
      git(integrationDir, ["reset", "--hard", preFixSha]);
      git(integrationDir, ["clean", "-fd"]);
    },
    commitAndPush: (attempt) => {
      const dirty = git(integrationDir, ["status", "--porcelain"]);
      if (dirty) {
        git(integrationDir, ["add", "."]);
        git(integrationDir, ["commit", "-m", `fix(sonar): resolve SonarQube quality gate issues (attempt ${attempt})`]);
      }
      const commitSha = getHeadSha(integrationDir);
      if (!dirty && commitSha === preFixSha) return { ok: false, commitSha };
      if (config.pushRemote && config.secrets.githubToken) {
        const pushed = pushBranchSafely({
          repoDir,
          branchName: config.integrationBranch,
          githubToken: config.secrets.githubToken,
          knownSecrets: config.knownSecrets,
        });
        if (!pushed.ok) return { ok: false, commitSha };
      }
      return { ok: true, commitSha };
    },
    logger,
  });

  if (repairRes.repaired) {
    state.cycles[cycle].sonarGate = repairRes.status;
    state.lastSonarStatus = repairRes.status;
    state.fixes.push({
      cycle,
      branch: config.integrationBranch,
      kind: "SONAR_GATE_ERROR",
      diagnosis: `Resolved ${repairRes.issuesFixed} SonarQube issue(s) to restore Quality Gate (${repairRes.status})`,
      attempts: repairRes.attempts,
    });
    logger.info(`SonarQube gate repaired by Tirion in ${repairRes.attempts} attempt(s) -> ${repairRes.status}`, {
      agent: "Omega-Verifier",
      step: "SONAR_GATE_REPAIRED",
    });
    return false;
  }

  if (config.sonar?.rollbackOnRedGate) {
    rollbackIntegrationTo(integrationDir, state.cycles[cycle].startSha);
    state.cycles[cycle].mergedBranches = [];
    state.cycles[cycle].sonarGate = "SONAR_GATE_ROLLBACK";
    logger.info("Red SonarQube gate persisted after Tirion repair: integration rolled back to cycle start.", {
      agent: "Omega-Verifier",
      step: "SONAR_GATE_ROLLBACK",
    });
    return true;
  }
  return false;
}

/** Records a quarantined branch: Decision Card in escalations + quarantinedBranches + cycle exclusion. */
function recordQuarantine(state, cardInput) {
  const card = buildDecisionCard(cardInput);
  state.escalations.push(card);
  state.quarantinedBranches.push({
    cycle: card.cycle,
    branch: card.branch,
    classification: card.classification,
    reason: card.reason,
  });
  state.cycles[card.cycle].excludedBranches.push(card.branch);
  return card;
}

/**
 * After a green cycle: tags the release candidate, syncs merged branches back (never quarantined ones),
 * writes per-agent handoffs, and upserts the single ready-for-morning pull request.
 */
async function publishGreenCycle({ config, state, cycle, repoDir, logger }) {
  const { mergedBranches, excludedBranches } = state.cycles[cycle];
  const integrationSha = getHeadSha(repoDir, config.integrationBranch);
  const tag = tagReleaseCandidate(repoDir, cycle, integrationSha);
  const syncResults = syncBackMergedBranches({
    repoDir,
    integrationSha,
    mergedBranches,
    quarantinedBranches: excludedBranches,
  });
  const files = writeAgentHandoffs({
    repoDir,
    cycleNum: cycle,
    integrationBranch: config.integrationBranch,
    integrationSha,
    tag,
    mergedBranches,
    quarantinedBranches: excludedBranches,
    fixes: state.fixes.filter((f) => f.cycle === cycle),
    escalations: state.escalations.filter((e) => e.cycle === cycle),
  });
  state.cycles[cycle].handoff = { tag, integrationSha, syncResults, files };
  logger.info(`Release candidate ${tag} tagged; ${files.length} agent handoff(s) written.`, {
    step: `CYCLE_${cycle}_HANDOFFS`,
  });

  if (config.pushRemote && config.secrets.githubToken && config.repoSlug) {
    const pr = await upsertReadyPullRequest({
      repoSlug: config.repoSlug,
      headBranch: config.integrationBranch,
      baseBranch: config.baseBranch,
      title: `Branch Keeper: ${config.integrationBranch} (${tag})`,
      body:
        `Merged: ${mergedBranches.join(", ") || "none"}\n` +
        `Quarantined: ${excludedBranches.join(", ") || "none"}\n` +
        `Release candidate: ${tag} (${integrationSha})`,
      githubToken: config.secrets.githubToken,
      knownSecrets: config.knownSecrets,
    });
    if (pr.ok) {
      state.prUrl = pr.url;
      if (pr.number) state.prNumber = String(pr.number);
    }
    logger.info(`Pull request: ${pr.ok ? `${pr.action} #${pr.number}` : pr.error || pr.reason}`, {
      step: "GITHUB_PR",
    });
  }
}

/** Records per-branch SVG frames in `state.branchMedia` when the target repo ships scripts/playtest.js. */
function captureBeforeMediaIfAvailable({ config, state, repoDir, runId, logger }) {
  if (state.branchMediaBefore?.length > 0) return;
  const discovered = listMatchingBranches(repoDir, config.branchPatterns || [], [
    config.baseBranch,
    config.integrationBranch,
  ]);
  const branches = [...new Set([config.baseBranch, ...discovered])];
  try {
    const media = captureBranchVisuals({
      repoDir,
      branches,
      outDir: path.join(config.runsDir, `${runId}-media`, "before"),
    });
    if (media.length > 0) state.branchMediaBefore = media;
  } catch (err) {
    logger.info(`Before-shift branch visuals skipped: ${redactSecrets(err.message, config.knownSecrets)}`, {
      step: "BRANCH_MEDIA_BEFORE_SKIPPED",
    });
  }
}

function captureMediaIfAvailable({ config, state, repoDir, runId, logger }) {
  try {
    const afterMedia = captureBranchVisuals({
      repoDir,
      branches: [config.integrationBranch],
      outDir: path.join(config.runsDir, `${runId}-media`, "after"),
    });
    const combined = [...(state.branchMediaBefore || []), ...afterMedia];
    if (combined.length > 0) state.branchMedia = combined;
  } catch (err) {
    logger.info(`Branch visuals skipped: ${redactSecrets(err.message, config.knownSecrets)}`, {
      step: "BRANCH_MEDIA_SKIPPED",
    });
  }
}

/**
 * Runs the configured test command, then build and playtest (when set), stopping at the first failure.
 */
function verifyIntegration(cwd, commands = {}) {
  const stages = [
    ["test", commands.test ?? "npm test"],
    ["build", commands.build ?? ""],
    ["playtest", commands.playtest ?? ""],
  ];
  let output = "";
  for (const [stage, cmd] of stages) {
    if (!cmd) continue;
    const res = stage === "test" ? runRepoTests(cwd, 45000, cmd) : runConfiguredCommand(cwd, cmd, 120000);
    output = res.output;
    if (!res.passed) return { passed: false, output: `[${stage} failed]\n${res.output}` };
  }
  return { passed: true, output };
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
      "GIT_CONFLICT, SEMANTIC_BREAK, or OPPOSITE_PRODUCT_INTENT (the branches intentionally demand " +
      "contradictory product behavior — never guess a winner). Begin your answer with " +
      "`CLASSIFICATION: <LABEL>`, then state the 1-sentence root cause " +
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
    tirionCallsUsed: 0,
    quarantinedBranches: [],
  }));
  state.tirionCallsUsed ??= 0;
  state.quarantinedBranches ??= [];

  const testCommand = config.commands?.test ?? "npm test";
  const maxTirionCalls = Number(config.limits?.maxTirionCallsPerShift);
  const maxHours = config.maxHours ?? config.limits?.maxHours;

  /** Reserves one Tirion invocation against the per-shift budget; false (and logged) when exhausted. */
  const reserveTirionCall = (agentName) => {
    if (Number.isFinite(maxTirionCalls) && maxTirionCalls > 0 && state.tirionCallsUsed >= maxTirionCalls) {
      logger.info(
        `TIRION_BUDGET_REACHED: ${state.tirionCallsUsed}/${maxTirionCalls} Tirion calls used — skipping ${agentName}.`,
        { agent: agentName, step: "TIRION_BUDGET_REACHED" }
      );
      return false;
    }
    state.tirionCallsUsed += 1;
    checkpoints.save(state, `TIRION_CALL_${state.tirionCallsUsed}`);
    return true;
  };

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

  state.testCountStart ??= countRepoTests(repoDir);
  captureBeforeMediaIfAvailable({ config, state, repoDir, runId, logger });

  const sonarEnabled = Boolean(config.secrets.sonarToken && config.sonarProjectKey);
  if (sonarEnabled && !state.prNumber) {
    state.prNumber = await resolvePullRequestKey({
      projectKey: config.sonarProjectKey,
      sonarToken: config.secrets.sonarToken,
      branch: config.integrationBranch,
    });
  }
  const readSonarMeasures = () =>
    fetchSonarMeasures({
      projectKey: config.sonarProjectKey,
      sonarToken: config.secrets.sonarToken,
      pullRequest: state.prNumber,
      knownSecrets: config.knownSecrets,
    });
  if (sonarEnabled && !state.sonarBefore) state.sonarBefore = await readSonarMeasures();

  for (let cycle = state.currentCycle; cycle <= config.maxCycles; cycle++) {
    if (isShiftBudgetExpired(state, maxHours)) {
      state.status = "BUDGET_EXPIRED";
      checkpoints.save(state, `cycle-${cycle}:BUDGET_EXPIRED`);
      logger.info(
        `Shift wall-clock budget (${maxHours}h) expired before Cycle ${cycle} — stopping gracefully with BUDGET_EXPIRED.`,
        { step: "BUDGET_EXPIRED" }
      );
      break;
    }

    const cycleStartMs = Date.now();
    state.currentCycle = cycle;
    state.cycles[cycle] = state.cycles[cycle] || {
      startedAt: new Date().toISOString(),
      mergedBranches: [],
      excludedBranches: [],
      branchesChecked: 0,
    };
    state.cycles[cycle].startSha ??= getHeadSha(repoDir, config.integrationBranch);
    let integrationDir = null;
    let sonarRolledBack = false;
    checkpoints.save(state, `cycle-${cycle}:START`);

    logger.info(`=== Cycle ${cycle}/${config.maxCycles} started ===`, {
      step: `CYCLE_${cycle}_START`,
    });

    const baseRef = config.integrationBranch;
    const repoBacklogTasks = loadBacklogTasksForCycle(repoDir, config.agents || [], cycle);
    const cycleWorkers = repoBacklogTasks ?? backlog[cycle] ?? [];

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

            if (!reserveTirionCall(w.agentName)) return;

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
              fallbackModels: config.models?.fallbacks,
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
    const candidateNames =
      cycleWorkers.length > 0
        ? cycleWorkers.map((w) => w.branch)
        : listMatchingBranches(repoDir, config.branchPatterns || [], [
            config.baseBranch,
            config.integrationBranch,
          ]);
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
      integrationDir = prepareWorktree({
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

        // Pre-flight: a branch that fails its own isolated tests is quarantined, never merged.
        if (testCommand) {
          const preflight = preflightCheckBranch({
            repoDir,
            worktreeBaseDir: worktreesRoot,
            branchName,
            testCommand,
          });
          if (!preflight.ok) {
            const reason = `Branch fails its own tests (exit ${preflight.exitCode}) — not merged: ${redactSecrets(
              preflight.output.slice(0, 180),
              config.knownSecrets
            )}`;
            logger.info(`Pre-flight FAILED for ${branchName}: quarantined as BRANCH_SELF_BROKEN.`, {
              agent: "Omega-Integrator",
              step: "PREFLIGHT_BRANCH_SELF_BROKEN",
            });
            recordQuarantine(state, {
              cycle,
              branch: branchName,
              classification: "BRANCH_SELF_BROKEN",
              reason,
              summary: `${branchName} fails ${testCommand} on its own, before any integration.`,
            });
            checkpoints.markStepDone(state, cycle, mergeStepKey, { outcome: "QUARANTINED" });
            continue;
          }
        }

        const goodSha = getHeadSha(integrationDir);
        const preMergeTestSnap = snapshotTestFiles(integrationDir);
        const preMergeExports = snapshotExports(integrationDir);
        const contractsBlock = contractsPromptBlock(
          loadContracts(integrationDir, config.contractsFile) ||
            loadContracts(repoDir, config.contractsFile)
        );
        logger.info(`Integrating branch ${branchName} onto ${config.integrationBranch}...`, {
          agent: "Omega-Integrator",
          step: "MERGE_ATTEMPT",
        });

        const mergeRes = tryMergeBranch(integrationDir, branchName);
        if (mergeRes.hasGitConflict && mergeRes.conflictedFiles.length > 0) {
          const lockRes = healLockfileConflict(integrationDir, mergeRes.conflictedFiles);
          if (lockRes.healed) {
            logger.info(
              `Lockfile auto-healed (${lockRes.resolvedMerge ? "merge completed cleanly" : `remaining: ${lockRes.remainingConflicts.join(", ")}`}).`,
              { agent: "Omega-Integrator", step: "LOCKFILE_HEALED" }
            );
            mergeRes.conflictedFiles = lockRes.remainingConflicts;
            if (lockRes.resolvedMerge) {
              mergeRes.mergedCleanly = true;
              mergeRes.hasGitConflict = false;
            }
          }
        }
        fs.rmSync(path.join(integrationDir, "OMEGA-MEMORY.md"), { force: true });
        let testRes = mergeRes.mergedCleanly
          ? verifyIntegration(integrationDir, config.commands)
          : { passed: false, output: mergeRes.output };
        const driftRes = mergeRes.mergedCleanly
          ? detectInterfaceDrift(integrationDir, preMergeExports)
          : { ok: true, drifts: [], summary: "" };
        if (!driftRes.ok) {
          testRes = {
            passed: false,
            output: `INTERFACE_DRIFT: ${driftRes.summary}\n${testRes.output || ""}`.trim(),
          };
        }

        if (mergeRes.mergedCleanly && testRes.passed) {
          const integrity = checkTestIntegrity(integrationDir, preMergeTestSnap);
          if (!integrity.ok) {
            rollbackIntegrationTo(integrationDir, goodSha);
            const reason = integrity.violations.join("; ");
            logger.info(`TEST_INTEGRITY_VIOLATION on ${branchName}: quarantined (${reason}).`, {
              agent: "Omega-Verifier",
              step: "TEST_INTEGRITY_VIOLATION",
            });
            recordQuarantine(state, {
              cycle,
              branch: branchName,
              classification: "TEST_INTEGRITY_VIOLATION",
              reason,
              summary: `${branchName} added skipped or assertionless tests — quarantined for human review.`,
            });
            checkpoints.markStepDone(state, cycle, mergeStepKey, { outcome: "QUARANTINED" });
            continue;
          }
          logger.info(`Branch ${branchName} merged cleanly and all unit tests passed!`, {
            agent: "Omega-Integrator",
            step: "MERGE_CLEAN_PASS",
          });
          state.cycles[cycle].mergedBranches.push(branchName);
          checkpoints.markStepDone(state, cycle, mergeStepKey, { outcome: "CLEAN" });
          continue;
        }

        // A break happened! Git conflict, interface drift, or silent semantic break.
        let failureKind = "SILENT_SEMANTIC_BREAK";
        if (mergeRes.hasGitConflict) failureKind = "GIT_CONFLICT";
        else if (!driftRes.ok) failureKind = "INTERFACE_DRIFT";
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
              `${contractsBlock}` +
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

        // Opposite product intent is never guessed: roll back and hand the decision to a human.
        if (detectiveClassification(diagnosis) === "OPPOSITE_PRODUCT_INTENT") {
          rollbackIntegrationTo(integrationDir, goodSha);
          recordQuarantine(state, {
            cycle,
            branch: branchName,
            classification: "OPPOSITE_PRODUCT_INTENT",
            reason: `Opposite product behavior detected — left out safely for human decision: ${diagnosis}`,
            summary: diagnosis,
          });
          checkpoints.markStepDone(state, cycle, mergeStepKey, { outcome: "ESCALATED" });
          continue;
        }

        // Re-creates the failing merge after a rejected fix attempt so the next attempt starts clean.
        const restoreFailingMerge = () => {
          rollbackIntegrationTo(integrationDir, goodSha);
          const again = tryMergeBranch(integrationDir, branchName);
          fs.rmSync(path.join(integrationDir, "OMEGA-MEMORY.md"), { force: true });
          testRes = again.mergedCleanly
            ? verifyIntegration(integrationDir, config.commands)
            : { passed: false, output: again.output };
        };

        // Bounded Tirion Repair Loop (max 3 attempts, never deleting tests!)
        let repaired = false;
        let usedAttempts = 0;
        let stopReason = "";
        for (let attempt = 1; attempt <= config.maxFixAttempts; attempt++) {
          if (!reserveTirionCall("Tirion-Fixer")) {
            stopReason = "Tirion call budget reached";
            break;
          }
          usedAttempts = attempt;
          logger.info(
            `Tirion Fixer attempt ${attempt}/${config.maxFixAttempts} for ${branchName}...`,
            { agent: "Tirion-Fixer", step: `FIX_ATTEMPT_${attempt}` }
          );

          const testSnapshot = snapshotTestFiles(integrationDir);
          const repoStatusBefore = captureRepoStatus(repoDir);

          await runTirionPrompt({
            tirionBin: config.tirionBin,
            cwd: integrationDir,
            prompt:
              `Fix the ${failureKind} caused by merging branch "${branchName}" into "${config.integrationBranch}".\n` +
              `Diagnosis: ${diagnosis}\n` +
              contractsBlock +
              `Failing output:\n${testRes.output.slice(0, 1800)}\n\n` +
              `RULES: Do NOT delete or weaken any test in test/. Update application code so both branches' features work together and \`${testCommand || "npm test"}\` passes.`,
            provider: "google",
            baseModel: config.geminiModel,
            fallbackModels: config.models?.fallbacks,
            mode: "build",
            timeoutSeconds: config.workerTimeoutSeconds,
            pane: "omega",
            agentName: "Tirion-Fixer",
            logger,
            childEnv,
            knownSecrets: config.knownSecrets,
          });

          fs.rmSync(path.join(integrationDir, "OMEGA-MEMORY.md"), { force: true });

          let escaped = false;
          try {
            assertNoSandboxEscape(repoDir, repoStatusBefore);
          } catch (err) {
            if (err.code !== "SANDBOX_ESCAPE") throw err;
            escaped = true;
            logger.info(`SAFETY BLOCK: ${redactSecrets(err.message, config.knownSecrets)} Rejecting fix!`, {
              agent: "Omega-Verifier",
              step: "SANDBOX_ESCAPE",
            });
          }

          const testGuard = verifyExistingTestsUntouched(integrationDir, testSnapshot);
          const integrityGuard = checkTestIntegrity(integrationDir, testSnapshot);
          if (!testGuard.ok || !integrityGuard.ok) {
            const allViolations = [...testGuard.violations, ...integrityGuard.violations];
            logger.info(`SAFETY BLOCK: ${allViolations.join("; ")}. Rejecting fix!`, {
              agent: "Omega-Verifier",
              step: "TEST_WEAKENING_BLOCKED",
            });
          }

          if (escaped || !testGuard.ok || !integrityGuard.ok) {
            restoreFailingMerge();
            if (escaped) {
              stopReason = "SANDBOX_ESCAPE: worker mutated the main repo";
              break;
            }
            continue;
          }

          testRes = verifyIntegration(integrationDir, config.commands);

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
            `Could not safely repair ${branchName} after ${usedAttempts}/${config.maxFixAttempts} attempts${stopReason ? ` (${stopReason})` : ""} — rolling back to last good commit and quarantining.`,
            { agent: "Omega-Verifier", step: "ROLLBACK_EXCLUDED" }
          );
          rollbackIntegrationTo(integrationDir, goodSha);
          const lastError = redactSecrets(testRes.output.slice(0, 180), config.knownSecrets);
          recordQuarantine(state, {
            cycle,
            branch: branchName,
            classification: "REPAIR_EXHAUSTED",
            reason: `Excluded after ${usedAttempts} failed repair attempt(s)${stopReason ? ` (${stopReason})` : ""}. Last error: ${lastError}`,
            summary: diagnosis,
          });
          checkpoints.markStepDone(state, cycle, mergeStepKey, { outcome: "EXCLUDED" });
        }
      }

      state.cycles[cycle].finalTestCount = countRepoTests(integrationDir);

      const manifests = verifyFeatureManifests(integrationDir, {
        runCommand: runConfiguredCommand,
        testCommand,
        playtestCommand: config.commands?.playtest ?? "",
      });
      state.cycles[cycle].featureManifests = {
        total: manifests.total,
        passed: manifests.passed,
        failed: manifests.failed,
      };
      if (manifests.total > 0) {
        logger.info(
          `Feature manifests: ${manifests.passed}/${manifests.total} verified (${manifests.failed} failed).`,
          { agent: "Omega-Verifier", step: `CYCLE_${cycle}_FEATURE_MANIFESTS` }
        );
      }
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
        pullRequest: state.prNumber,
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

      // Once per cycle, on the final integrated commit. Outages defer; only a real red gate rolls back.
      if (integrationDir && config.sonar?.waitForAnalysis && sonarEnabled && config.sonar?.projectKey) {
        if (!state.prNumber) {
          state.prNumber = await resolvePullRequestKey({
            projectKey: config.sonarProjectKey,
            sonarToken: config.secrets.sonarToken,
            branch: config.integrationBranch,
          });
        }
        const res = await waitForSonarAnalysis({
          projectKey: config.sonarProjectKey,
          sonarToken: config.secrets.sonarToken,
          commitSha: getHeadSha(integrationDir),
          pullRequest: state.prNumber,
          timeoutMs: 180000,
          knownSecrets: config.knownSecrets,
        });
        state.cycles[cycle].sonarGate = res.status;
        logger.info(`Sonar analysis wait: ${res.status}${res.deferred ? " (deferred)" : ""}`, {
          agent: "Omega-Verifier",
          step: `CYCLE_${cycle}_SONAR_WAIT`,
        });
        if (!res.ok && !res.deferred) {
          sonarRolledBack = await handleRedSonarGate({
            config,
            state,
            cycle,
            repoDir,
            integrationDir,
            childEnv,
            testCommand,
            failedConditions: res.failedConditions,
            reserveTirionCall,
            logger,
          });
        }
      }

      if (integrationDir && !sonarRolledBack) {
        try {
          await publishGreenCycle({ config, state, cycle, repoDir, logger });
        } catch (err) {
          logger.info(`Handoff step failed: ${redactSecrets(err.message, config.knownSecrets)}`, {
            step: `CYCLE_${cycle}_HANDOFFS_FAILED`,
          });
        }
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

  if (sonarEnabled) state.sonarAfter = await readSonarMeasures();
  if (state.status !== "BUDGET_EXPIRED") state.status = "COMPLETED";
  checkpoints.save(state, state.status === "COMPLETED" ? "SHIFT_COMPLETED" : "SHIFT_STOPPED_BUDGET_EXPIRED");

  captureMediaIfAvailable({ config, state, repoDir, runId, logger });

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

  // Last write of the shift: the manifest hashes every run file, so nothing may be logged after it.
  writeEvidenceManifest(config.runsDir, {
    fileFilter: (file) => file.startsWith(runId),
    outFile: `${runId}-SHA256SUMS.txt`,
  });

  return { runId, state, report, logPath: logger.textLogPath, jsonlPath: logger.jsonlPath };
}
