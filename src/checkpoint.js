import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "./security/redact.js";

/**
 * Wall-clock shift budget anchored to the ORIGINAL `state.startedAt`, so a crash restart
 * (which reloads the same state) can never reset the overnight limit.
 * A non-positive / non-finite `maxHours` disables the limit.
 */
export function isShiftBudgetExpired(state, maxHours, nowMs = Date.now()) {
  const limit = Number(maxHours);
  if (!Number.isFinite(limit) || limit <= 0) return false;
  const startedMs = Date.parse(state?.startedAt ?? "");
  if (!Number.isFinite(startedMs)) return false;
  return nowMs - startedMs >= limit * 3600 * 1000;
}

/**
 * Atomic, crash-safe checkpoint manager (modeled after Omega Cookbook 39).
 * Writes to a temporary file and atomically renames so even a hard SIGKILL
 * never leaves a half-written JSON checkpoint on disk.
 */
export class CheckpointStore {
  /**
   * @param {{ dir: string, runId: string, knownSecrets?: string[] }} options
   */
  constructor({ dir, runId, knownSecrets = [] }) {
    this.dir = dir;
    this.runId = runId;
    this.knownSecrets = knownSecrets;
    fs.mkdirSync(this.dir, { recursive: true });
    this.filePath = path.join(this.dir, `${runId}.checkpoint.json`);
    this.historyPath = path.join(this.dir, `${runId}.checkpoints.jsonl`);
  }

  exists() {
    return fs.existsSync(this.filePath);
  }

  load() {
    if (!this.exists()) return null;
    return JSON.parse(fs.readFileSync(this.filePath, "utf8"));
  }

  /**
   * Atomically persists the latest state and appends an immutable step receipt.
   * @param {object} state
   * @param {string} stepLabel
   */
  save(state, stepLabel) {
    const updated = {
      ...state,
      runId: this.runId,
      lastSavedStep: stepLabel,
      updatedAt: new Date().toISOString(),
    };

    const rawJson = redactSecrets(JSON.stringify(updated, null, 2), this.knownSecrets);
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, rawJson, "utf8");
    fs.renameSync(tmpPath, this.filePath);

    const receipt = redactSecrets(
      JSON.stringify({
        timestamp: updated.updatedAt,
        cycle: updated.currentCycle,
        step: stepLabel,
      }),
      this.knownSecrets
    );
    fs.appendFileSync(this.historyPath, `${receipt}\n`, "utf8");

    return JSON.parse(rawJson);
  }

  /**
   * Initializes a brand-new run state or loads an interrupted run (recording the recovery!).
   */
  loadOrCreate(initialFactory) {
    const existing = this.load();
    if (existing && existing.status !== "COMPLETED") {
      const resumedAt = new Date().toISOString();
      existing.recoveries = existing.recoveries || [];
      existing.repeatedStepsAfterRestart = existing.repeatedStepsAfterRestart ?? 0;
      existing.recoveries.push({
        resumedAt,
        fromCycle: existing.currentCycle,
        fromStep: existing.lastSavedStep,
      });
      this.save(existing, `RESUMED_FROM_${existing.lastSavedStep}`);
      return { state: existing, resumed: true };
    }
    const fresh = this.save(
      {
        status: "RUNNING",
        startedAt: new Date().toISOString(),
        currentCycle: 1,
        completedSteps: {},
        cycles: {},
        lessons: [],
        fixes: [],
        escalations: [],
        recoveries: [],
        repeatedStepsAfterRestart: 0,
        ...initialFactory(),
      },
      "RUN_INITIALIZED"
    );
    return { state: fresh, resumed: false };
  }

  isStepDone(state, cycleNum, stepId) {
    const key = `cycle-${cycleNum}:${stepId}`;
    return Boolean(state.completedSteps?.[key]);
  }

  /**
   * Call right before executing a step body. If the checkpoint already marks the step done
   * the body is a REPEAT: count it in `repeatedStepsAfterRestart` (only after a recovery).
   * @returns {boolean} true when the step is a repeat
   */
  incrementRepeatedStepCheck(state, cycleNum, stepId) {
    if (!this.isStepDone(state, cycleNum, stepId)) return false;
    if ((state.recoveries?.length ?? 0) > 0) {
      state.repeatedStepsAfterRestart = (state.repeatedStepsAfterRestart ?? 0) + 1;
      this.save(state, `REPEATED_STEP_DETECTED_cycle-${cycleNum}:${stepId}`);
    }
    return true;
  }

  markStepDone(state, cycleNum, stepId, payload = true) {
    const key = `cycle-${cycleNum}:${stepId}`;
    this.incrementRepeatedStepCheck(state, cycleNum, stepId);
    state.completedSteps = state.completedSteps || {};
    state.completedSteps[key] = {
      completedAt: new Date().toISOString(),
      payload,
    };
    return this.save(state, key);
  }
}
