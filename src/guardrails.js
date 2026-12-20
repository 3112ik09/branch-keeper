import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { git, runConfiguredCommand } from "./git-worktree.js";

/** Env vars a worker Tirion process must never inherit (Omega Cookbook 52). */
export const SENSITIVE_WORKER_ENV_KEYS = [
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "SONAR_TOKEN",
  "DISCORD_WEBHOOK_URL",
];

export const DECISION_CLASSIFICATIONS = [
  "BRANCH_SELF_BROKEN",
  "OPPOSITE_PRODUCT_INTENT",
  "REPAIR_EXHAUSTED",
  "TEST_INTEGRITY_VIOLATION",
];

const DEFAULT_OPTIONS = {
  BRANCH_SELF_BROKEN: [
    "Ask the owning agent to fix the branch's own failing tests, then re-queue it.",
    "Drop the branch from tonight's integration.",
  ],
  OPPOSITE_PRODUCT_INTENT: [
    "Keep this branch's behavior and rework the integration branch around it.",
    "Keep the integration branch's behavior and discard or rewrite this branch.",
    "Split the feature behind a flag so both behaviors can coexist.",
  ],
  REPAIR_EXHAUSTED: [
    "Review the last failing output and hand-fix the integration manually.",
    "Re-run the shift with a higher fix-attempt budget.",
    "Drop the branch from tonight's integration.",
  ],
  TEST_INTEGRITY_VIOLATION: [
    "Inspect the flagged test file(s) and replace skipped or assertionless tests with real assertions.",
    "Drop the branch from tonight's integration.",
  ],
};

/** Reads CONTRACTS.md (or `contractsFile`) from `repoDir`; returns "" when missing. */
export function loadContracts(repoDir, contractsFile = "CONTRACTS.md") {
  const filePath = path.resolve(repoDir, contractsFile);
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// Feature manifests
// ---------------------------------------------------------------------------

function listFiles(dir, predicate) {
  if (!fs.existsSync(dir)) return [];
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") found.push(...listFiles(full, predicate));
    } else if (predicate(entry.name)) {
      found.push(full);
    }
  }
  return found.sort((a, b) => a.localeCompare(b));
}

function testPatternExists(repoDir, pattern) {
  return listFiles(path.join(repoDir, "test"), isTestFile).some((file) =>
    fs.readFileSync(file, "utf8").includes(pattern)
  );
}

function isInside(rootDir, target) {
  const rel = path.relative(rootDir, target);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Runs `cmd` at most once per verification pass; later checks reuse the cached result.
 */
function makeCachedRunner(runCommand, repoDir) {
  const cache = new Map();
  return (cmd) => {
    if (!cache.has(cmd)) cache.set(cmd, runCommand(repoDir, cmd));
    return cache.get(cmd);
  };
}

function checkFeature(check, ctx) {
  const sep = check.indexOf(":");
  const kind = sep === -1 ? "" : check.slice(0, sep).trim();
  const arg = sep === -1 ? "" : check.slice(sep + 1).trim();

  if (kind === "file") {
    const target = path.resolve(ctx.repoDir, arg);
    if (!arg || !isInside(ctx.repoDir, target)) return { ok: false, reason: "invalid file path" };
    return fs.existsSync(target)
      ? { ok: true, reason: "file exists" }
      : { ok: false, reason: `file not found: ${arg}` };
  }

  if (kind === "test") {
    if (!arg || !testPatternExists(ctx.repoDir, arg)) {
      return { ok: false, reason: `no test matching "${arg}" found in test/` };
    }
    const res = ctx.run(ctx.testCommand);
    return res.passed
      ? { ok: true, reason: "test exists and test run passed" }
      : { ok: false, reason: "test exists but the test run failed" };
  }

  if (kind === "playtest") {
    if (!ctx.playtestCommand) return { ok: false, reason: "no playtest command configured" };
    const res = ctx.run(ctx.playtestCommand);
    if (!res.passed) return { ok: false, reason: "playtest command failed" };
    if (arg && !String(res.output ?? "").includes(arg)) {
      return { ok: false, reason: `playtest output is missing assertion "${arg}"` };
    }
    return { ok: true, reason: "playtest passed" };
  }

  return { ok: false, reason: `unknown check type "${kind || check}"` };
}

function readManifest(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!data || typeof data !== "object" || !Array.isArray(data.features)) {
      return { error: "manifest must be an object with a features array" };
    }
    return { agent: String(data.agent ?? path.basename(file, ".json")), features: data.features };
  } catch (err) {
    return { error: `invalid JSON: ${err.message}` };
  }
}

/**
 * Verifies every feature declared in `features/<agent>.json`.
 * Supported checks: `test:<name>`, `playtest:<assertion>`, `file:<relative path>`.
 * `runCommand(cwd, cmd)` must return `{ passed, output }` (defaults to runConfiguredCommand).
 */
export function verifyFeatureManifests(
  repoDir,
  { runCommand = runConfiguredCommand, testCommand = "npm test", playtestCommand = "" } = {}
) {
  const details = [];
  const ctx = {
    repoDir,
    testCommand,
    playtestCommand,
    run: makeCachedRunner(runCommand, repoDir),
  };

  const files = listFiles(path.join(repoDir, "features"), (name) => name.endsWith(".json"));
  for (const file of files) {
    const manifest = readManifest(file);
    if (manifest.error) {
      const agent = path.basename(file, ".json");
      details.push({ agent, id: "(manifest)", check: "", ok: false, reason: manifest.error });
      continue;
    }
    for (const feature of manifest.features) {
      const id = String(feature?.id ?? "(missing id)");
      const check = String(feature?.check ?? "");
      details.push({ agent: manifest.agent, id, check, ...checkFeature(check, ctx) });
    }
  }

  const passed = details.filter((d) => d.ok).length;
  return { total: details.length, passed, failed: details.length - passed, details };
}

// ---------------------------------------------------------------------------
// Immutable existing tests
// ---------------------------------------------------------------------------

function isTestFile(name) {
  return name.endsWith(".test.js") || name.endsWith(".test.mjs");
}

function countTests(content) {
  const matches = content.match(/\btest\s*\(/g);
  return matches ? matches.length : 0;
}

function countAssertions(content) {
  const matches = content.match(/\bassert\s*\.\s*[a-zA-Z_$]+|\bassert\s*\(|\bexpect\s*\(/g);
  return matches ? matches.length : 0;
}

const SKIP_OR_ONLY_PATTERNS = [
  { label: "test.skip/only/todo", regex: /\b(?:test|it|describe)\s*\.\s*(?:skip|only|todo)\s*\(/ },
  { label: "xit/xtest/xdescribe", regex: /\b(?:xit|xtest|xdescribe)\s*\(/ },
  { label: "skip/only/todo option", regex: /\{\s*(?:skip|only|todo)\s*:\s*true\b/ },
];

/**
 * Snapshots every `*.test.js` / `*.test.mjs` under `test/`:
 * `{ files: { "test/a.test.js": { count, assertions, contentHash } }, totalTestCount }`.
 */
export function snapshotTestFiles(cwd) {
  const files = {};
  let totalTestCount = 0;
  for (const file of listFiles(path.join(cwd, "test"), isTestFile)) {
    const content = fs.readFileSync(file, "utf8");
    const count = countTests(content);
    const rel = path.relative(cwd, file).split(path.sep).join("/");
    files[rel] = {
      count,
      assertions: countAssertions(content),
      contentHash: crypto.createHash("sha256").update(content).digest("hex"),
    };
    totalTestCount += count;
  }
  return { files, totalTestCount };
}

/**
 * Checks newly added or modified test files for reward-hacking signals:
 * skipped/focused tests (.skip/.only/xit/todo) or tests added without assertions.
 */
export function checkTestIntegrity(cwd, preMergeSnapshot) {
  const beforeFiles = preMergeSnapshot?.files ?? {};
  const violations = [];

  for (const file of listFiles(path.join(cwd, "test"), isTestFile)) {
    const rel = path.relative(cwd, file).split(path.sep).join("/");
    const content = fs.readFileSync(file, "utf8");
    const contentHash = crypto.createHash("sha256").update(content).digest("hex");
    const before = beforeFiles[rel];
    if (before && before.contentHash === contentHash) continue;

    for (const pat of SKIP_OR_ONLY_PATTERNS) {
      if (pat.regex.test(content)) {
        violations.push(`Skipped or focused test (${pat.label}) detected in ${rel}`);
      }
    }

    const nowCount = countTests(content);
    const nowAssertions = countAssertions(content);
    if (nowCount > 0 && nowAssertions === 0) {
      violations.push(`Assertionless test file (${nowCount} test(s), 0 assertions) in ${rel}`);
    } else if (before && nowCount > before.count && nowAssertions <= (before.assertions ?? 0)) {
      violations.push(
        `New test(s) added in ${rel} without increasing assertion count (${before.assertions ?? 0} -> ${nowAssertions})`
      );
    }
  }

  return { ok: violations.length === 0, violations };
}

/**
 * Blocks deleted test files, reduced `test()` counts and a lower total, but allows
 * new regression test files and extra `test()` blocks.
 */
export function verifyExistingTestsUntouched(cwd, snapshot) {
  const current = snapshotTestFiles(cwd);
  const violations = [];

  for (const [rel, before] of Object.entries(snapshot.files ?? {})) {
    const now = current.files[rel];
    if (!now) {
      violations.push(`Existing test file was deleted: ${rel}`);
    } else if (now.count < before.count) {
      violations.push(`Test count reduced in ${rel}: ${before.count} -> ${now.count}`);
    }
  }

  if (current.totalTestCount < (snapshot.totalTestCount ?? 0)) {
    violations.push(
      `Total test count dropped: ${snapshot.totalTestCount} -> ${current.totalTestCount}`
    );
  }
  return { ok: violations.length === 0, violations };
}

// ---------------------------------------------------------------------------
// Exported-symbol drift (INTERFACE_DRIFT)
// ---------------------------------------------------------------------------

function isJsSourceFile(name) {
  return name.endsWith(".js") || name.endsWith(".mjs");
}

function extractExportedNames(content) {
  const names = new Set();
  for (const m of content.matchAll(/\bexport\s+(?:async\s+)?(?:function|class|const|let|var)\s+([a-zA-Z_$][\w$]*)/g)) {
    names.add(m[1]);
  }
  for (const m of content.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
    for (const part of m[1].split(",")) {
      const alias = part.trim().split(/\s+as\s+/i).pop()?.trim();
      if (alias && /^[a-zA-Z_$][\w$]*$/.test(alias)) names.add(alias);
    }
  }
  return names;
}

/** Snapshots exported symbol names for every JS module under `src/`. */
export function snapshotExports(cwd) {
  const map = {};
  for (const file of listFiles(path.join(cwd, "src"), isJsSourceFile)) {
    const rel = path.relative(cwd, file).split(path.sep).join("/");
    map[rel] = [...extractExportedNames(fs.readFileSync(file, "utf8"))];
  }
  return map;
}

function findStaleCallers(cwd, targetRel, removedSymbol) {
  const baseName = path.basename(targetRel);
  const callers = [];
  const dirs = [path.join(cwd, "src"), path.join(cwd, "test")];
  const symWord = new RegExp(`\\b${removedSymbol}\\b`);

  for (const dir of dirs) {
    for (const file of listFiles(dir, isJsSourceFile)) {
      const rel = path.relative(cwd, file).split(path.sep).join("/");
      if (rel === targetRel) continue;
      for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
        if (!line.includes("import") || !line.includes(baseName)) continue;
        const open = line.indexOf("{");
        const close = line.indexOf("}", open + 1);
        if (open !== -1 && close !== -1 && symWord.test(line.slice(open + 1, close))) {
          callers.push(rel);
          break;
        }
      }
    }
  }
  return callers;
}

/**
 * Detects removed or renamed exports in `src/` that other files still import (INTERFACE_DRIFT).
 */
export function detectInterfaceDrift(cwd, beforeExports = {}) {
  const current = snapshotExports(cwd);
  const drifts = [];

  for (const [rel, beforeList] of Object.entries(beforeExports)) {
    const nowSet = new Set(current[rel] ?? []);
    for (const sym of beforeList) {
      if (nowSet.has(sym)) continue;
      const callers = findStaleCallers(cwd, rel, sym);
      if (callers.length > 0) {
        drifts.push({ file: rel, symbol: sym, callers });
      }
    }
  }

  const summary = drifts
    .map((d) => `${d.file} removed export "${d.symbol}" still imported by ${d.callers.join(", ")}`)
    .join("; ");
  return { ok: drifts.length === 0, drifts, summary };
}

// ---------------------------------------------------------------------------
// Sandbox escape + worker env
// ---------------------------------------------------------------------------

/** Trimmed `git status --porcelain` of the main repo. */
export function captureRepoStatus(repoDir) {
  return git(repoDir, ["status", "--porcelain"]).trim();
}

/** Throws `SANDBOX_ESCAPE` when the main repo changed since `baselineStatus` was captured. */
export function assertNoSandboxEscape(mainRepoDir, baselineStatus) {
  const current = captureRepoStatus(mainRepoDir);
  if (current === String(baselineStatus ?? "").trim()) return;
  const err = new Error(
    `Worktree worker mutated the main repo (${mainRepoDir}). Status now: ${current || "(clean)"}`
  );
  err.code = "SANDBOX_ESCAPE";
  throw err;
}

/** Shallow env copy without credentials a worker must never see. */
export function stripSensitiveWorkerEnv(env = process.env) {
  const clean = { ...env };
  for (const key of SENSITIVE_WORKER_ENV_KEYS) delete clean[key];
  return clean;
}

// ---------------------------------------------------------------------------
// Decision cards
// ---------------------------------------------------------------------------

/** Structured human-decision record for a quarantined branch. */
export function buildDecisionCard({
  cycle,
  branch,
  reason,
  classification,
  summary = "",
  suggestedOptions,
}) {
  if (!DECISION_CLASSIFICATIONS.includes(classification)) {
    throw new RangeError(`Unknown decision card classification: ${classification}`);
  }
  return {
    type: "DECISION_CARD",
    id: `decision-c${cycle}-${String(branch).replace(/[^a-z0-9]+/gi, "-")}`,
    cycle,
    branch,
    classification,
    reason,
    summary,
    suggestedOptions:
      Array.isArray(suggestedOptions) && suggestedOptions.length > 0
        ? suggestedOptions
        : DEFAULT_OPTIONS[classification],
    status: "NEEDS_HUMAN_DECISION",
    createdAt: new Date().toISOString(),
  };
}
