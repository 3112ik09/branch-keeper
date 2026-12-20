import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { redactSecrets } from "./security/redact.js";

const GIT_BIN =
  ["/usr/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git"].find((p) => fs.existsSync(p)) ||
  "/usr/bin/git";

const NPM_BIN =
  [
    path.join(path.dirname(process.execPath), "npm"),
    "/opt/homebrew/bin/npm",
    "/usr/local/bin/npm",
    "/usr/bin/npm",
  ].find((p) => fs.existsSync(p)) || "/usr/bin/npm";

const SAFE_GIT_REF = /^[A-Za-z0-9._/@^{}~-]+$/;

export function sanitizeGitRef(ref, label = "git ref") {
  const value = String(ref || "").trim();
  if (!value || value.startsWith("-") || value.includes("..") || !SAFE_GIT_REF.test(value)) {
    throw new Error(`Unsafe ${label}: ${value}`);
  }
  return value;
}

/**
 * Runs a git command inside `cwd` and returns trimmed stdout.
 */
export function git(cwd, args, extraEnv = {}) {
  const safeArgs = args.map((a) => String(a));
  return execFileSync(GIT_BIN, safeArgs, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...extraEnv },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/**
 * Resolves a real canonical directory path (creating it if needed).
 * Prevents macOS /tmp -> /private/tmp symlink rejections in Omega.
 */
export function ensureRealDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
  return fs.realpathSync(dirPath);
}

export function getHeadSha(cwd, ref = "HEAD") {
  return git(cwd, ["rev-parse", ref]);
}

export function branchExists(repoDir, branchName) {
  const res = spawnSync(GIT_BIN, ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`], {
    cwd: repoDir,
  });
  return res.status === 0;
}

/**
 * Creates or resets an isolated git worktree folder on `branchName` starting from `baseRef`.
 */
export function prepareWorktree({ repoDir, worktreeDir, branchName, baseRef }) {
  const safeBranch = sanitizeGitRef(branchName, "branchName");
  const safeBase = sanitizeGitRef(baseRef, "baseRef");
  const realRepo = ensureRealDir(repoDir);
  const parentDir = ensureRealDir(path.dirname(worktreeDir));
  const targetDir = path.join(parentDir, path.basename(worktreeDir));

  git(realRepo, ["worktree", "prune"]);

  if (fs.existsSync(targetDir)) {
    spawnSync(GIT_BIN, ["worktree", "remove", "--force", targetDir], { cwd: realRepo });
    fs.rmSync(targetDir, { recursive: true, force: true });
  }

  git(realRepo, ["worktree", "add", "-B", safeBranch, targetDir, safeBase]);
  return fs.realpathSync(targetDir);
}

/**
 * Checks whether `branchName` has commits ahead of `baseRef`, and lists changed files.
 */
export function inspectBranchDelta(repoDir, baseRef, branchName) {
  if (!branchExists(repoDir, branchName)) {
    return { exists: false, commitCount: 0, files: [], headSha: null };
  }
  const countStr = git(repoDir, ["rev-list", "--count", `${baseRef}..${branchName}`]);
  const commitCount = Number(countStr) || 0;
  const filesOut =
    commitCount > 0
      ? git(repoDir, ["diff", "--name-only", `${baseRef}...${branchName}`])
      : "";
  const files = filesOut ? filesOut.split(/\r?\n/).filter(Boolean) : [];
  const headSha = getHeadSha(repoDir, branchName);
  return { exists: true, commitCount, files, headSha };
}

/**
 * Ranks candidate branches from lowest file-overlap to highest so clean non-overlapping
 * branches land first and any clash is isolated cleanly.
 */
export function rankBranchesByOverlap(branchDeltas) {
  const fileFrequency = new Map();
  for (const b of branchDeltas) {
    for (const f of b.files) {
      fileFrequency.set(f, (fileFrequency.get(f) || 0) + 1);
    }
  }

  return [...branchDeltas].sort((a, b) => {
    const overlapA = a.files.reduce((sum, f) => sum + ((fileFrequency.get(f) || 1) - 1), 0);
    const overlapB = b.files.reduce((sum, f) => sum + ((fileFrequency.get(f) || 1) - 1), 0);
    if (overlapA !== overlapB) return overlapA - overlapB;
    return a.files.length - b.files.length;
  });
}

/**
 * Attempts `git merge --no-edit <branchName>` inside `integrationDir`.
 */
export function tryMergeBranch(integrationDir, branchName) {
  const safeBranch = sanitizeGitRef(branchName, "branchName");
  const preMergeSha = getHeadSha(integrationDir);
  const res = spawnSync(GIT_BIN, ["merge", "--no-edit", "--", safeBranch], {
    cwd: integrationDir,
    encoding: "utf8",
  });

  if (res.status === 0) {
    return {
      mergedCleanly: true,
      hasGitConflict: false,
      preMergeSha,
      output: (res.stdout || "").trim(),
      conflictedFiles: [],
    };
  }

  const unmerged = spawnSync(GIT_BIN, ["diff", "--name-only", "--diff-filter=U"], {
    cwd: integrationDir,
    encoding: "utf8",
  });
  const conflictedFiles = (unmerged.stdout || "")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);

  return {
    mergedCleanly: false,
    hasGitConflict: true,
    preMergeSha,
    output: `${res.stdout || ""}\n${res.stderr || ""}`.trim(),
    conflictedFiles,
  };
}

const LOCKFILES = new Set(["package-lock.json", "npm-shrinkwrap.json"]);

/**
 * Resolves `package-lock.json` merge conflicts deterministically so an LLM never hand-edits
 * lockfile JSON. If only lockfiles conflicted, regenerates and commits the merge cleanly.
 */
export function healLockfileConflict(
  integrationDir,
  conflictedFiles = [],
  { regenerate } = {}
) {
  const lockConflicts = conflictedFiles.filter((f) => LOCKFILES.has(path.basename(f)));
  if (lockConflicts.length === 0) {
    return { healed: false, resolvedMerge: false, remainingConflicts: conflictedFiles };
  }

  for (const lf of lockConflicts) {
    spawnSync(GIT_BIN, ["checkout", "--ours", "--", lf], { cwd: integrationDir, encoding: "utf8" });
    spawnSync(GIT_BIN, ["add", "--", lf], { cwd: integrationDir, encoding: "utf8" });
  }

  const remaining = conflictedFiles.filter((f) => !LOCKFILES.has(path.basename(f)));
  if (remaining.length > 0) {
    return { healed: true, resolvedMerge: false, remainingConflicts: remaining };
  }

  const regenRes = regenerate
    ? regenerate(integrationDir)
    : runConfiguredCommand(integrationDir, "npm install --package-lock-only --ignore-scripts", 60000);
  if (!regenRes.passed) {
    return { healed: false, resolvedMerge: false, remainingConflicts: lockConflicts, output: regenRes.output };
  }

  for (const lf of lockConflicts) {
    spawnSync(GIT_BIN, ["add", "--", lf], { cwd: integrationDir, encoding: "utf8" });
  }
  const commitRes = spawnSync(GIT_BIN, ["commit", "--no-edit"], {
    cwd: integrationDir,
    encoding: "utf8",
  });
  return {
    healed: commitRes.status === 0,
    resolvedMerge: commitRes.status === 0,
    remainingConflicts: commitRes.status === 0 ? [] : lockConflicts,
  };
}

/**
 * Restores `integrationDir` back to `goodSha` if a branch repair fails or must be excluded.
 */
export function rollbackIntegrationTo(integrationDir, goodSha) {
  const safeSha = sanitizeGitRef(goodSha, "goodSha");
  spawnSync(GIT_BIN, ["merge", "--abort"], { cwd: integrationDir });
  git(integrationDir, ["reset", "--hard", safeSha]);
  git(integrationDir, ["clean", "-fd"]);
}

/**
 * Runs `npm test` deterministically inside a repo/worktree directory.
 */
export function runRepoTests(cwd, timeoutMs = 45000, cmd = "npm test") {
  const { passed, exitCode, output } = runConfiguredCommand(cwd, cmd, timeoutMs);
  return { passed, exitCode, output };
}

const NPX_BIN = path.join(path.dirname(NPM_BIN), "npx");

function resolveExecutable(name) {
  if (name === "npm") return NPM_BIN;
  if (name === "npx") return NPX_BIN;
  if (name === "node") return process.execPath;
  if (name === "git") return GIT_BIN;
  return path.isAbsolute(name) ? name : null;
}

/** Splits a command line on whitespace, honouring simple single/double quotes. */
function splitCommand(cmd) {
  const parts = [];
  for (const match of cmd.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    parts.push(match[1] ?? match[2] ?? match[3]);
  }
  return parts;
}

/**
 * Runs a configured command (no shell) with NODE_TEST_CONTEXT stripped.
 * `npm`/`npx`/`node`/`git` map to fixed absolute binaries; other programs must be absolute paths.
 * An empty command is skipped and counts as passed.
 */
export function runConfiguredCommand(cwd, cmd, timeoutMs = 60000) {
  const [program, ...args] = splitCommand(String(cmd ?? ""));
  if (!program) return { skipped: true, passed: true, exitCode: 0, output: "" };

  const executable = resolveExecutable(program);
  if (!executable) {
    return {
      skipped: false,
      passed: false,
      exitCode: 127,
      output: `Unsupported command "${program}": use npm, npx, node, git or an absolute path.`,
    };
  }

  const cleanEnv = { ...process.env };
  delete cleanEnv.NODE_TEST_CONTEXT;
  const res = spawnSync(executable, args, {
    cwd,
    env: cleanEnv,
    encoding: "utf8",
    timeout: timeoutMs,
  });
  const errorText = res.error ? `\n${res.error.message}` : "";
  return {
    skipped: false,
    passed: res.status === 0,
    exitCode: res.status ?? 1,
    output: `${res.stdout || ""}\n${res.stderr || ""}${errorText}`.trim(),
  };
}

/**
 * Counts test assertions/files in `test/` so we can deterministically block any
 * rogue AI fix that tries to delete test files or remove `test(...)` blocks!
 */
export function countRepoTests(cwd) {
  const testDir = path.join(cwd, "test");
  if (!fs.existsSync(testDir)) return 0;
  let count = 0;
  for (const entry of fs.readdirSync(testDir)) {
    if (!entry.endsWith(".js") && !entry.endsWith(".mjs")) continue;
    const content = fs.readFileSync(path.join(testDir, entry), "utf8");
    const matches = content.match(/\btest\s*\(/g);
    count += matches ? matches.length : 0;
  }
  return count;
}

/**
 * Pre-flight health check: runs `testCommand` against `branchName` alone in a throwaway
 * detached worktree (so it works even if the branch is checked out elsewhere), then cleans up.
 * A failure means the branch is BRANCH_SELF_BROKEN and must not be merged.
 */
export function preflightCheckBranch({
  repoDir,
  worktreeBaseDir,
  branchName,
  testCommand = "npm test",
  timeoutMs = 45000,
}) {
  const realRepo = ensureRealDir(repoDir);
  const baseDir = ensureRealDir(worktreeBaseDir);
  const wtDir = fs.mkdtempSync(path.join(baseDir, "preflight-"));

  try {
    git(realRepo, ["worktree", "add", "--detach", wtDir, branchName]);
    const { passed, exitCode, output } = runConfiguredCommand(wtDir, testCommand, timeoutMs);
    return { ok: passed, exitCode, output };
  } catch (err) {
    return { ok: false, exitCode: 1, output: String(err.stderr || err.message).trim() };
  } finally {
    spawnSync(GIT_BIN, ["worktree", "remove", "--force", wtDir], { cwd: realRepo });
    fs.rmSync(wtDir, { recursive: true, force: true });
    spawnSync(GIT_BIN, ["worktree", "prune"], { cwd: realRepo });
  }
}

export const STEP_TRAILER_KEY = "Branch-Keeper-Step";

function escapeBasicRegex(text) {
  return text.replace(/[.[\]*^$\\]/g, "\\$&");
}

function findStepTrailerSha(cwd, stepTag) {
  try {
    return git(cwd, [
      "log",
      `--grep=^${STEP_TRAILER_KEY}: ${escapeBasicRegex(stepTag)}$`,
      "-n",
      "1",
      "--format=%H",
    ]);
  } catch {
    return ""; // e.g. repo without commits yet
  }
}

/**
 * True when HEAD's history already contains a commit carrying `Branch-Keeper-Step: <stepTag>`.
 */
export function hasStepTrailer(cwd, stepTag) {
  return Boolean(findStepTrailerSha(cwd, stepTag));
}

/**
 * Lists every `Branch-Keeper-Step` trailer value reachable from `ref` (one entry per commit that has it).
 */
export function listStepTrailers(cwd, ref = "HEAD") {
  const out = git(cwd, [
    "log",
    ref,
    `--format=%(trailers:key=${STEP_TRAILER_KEY},valueonly,separator=%x1f)`,
  ]);
  return out
    .split(/\r?\n/)
    .flatMap((line) => line.split("\x1f"))
    .map((v) => v.trim())
    .filter(Boolean);
}

/**
 * Idempotent commit: stages everything and commits with a `Branch-Keeper-Step: <stepTag>` trailer,
 * unless that step was already committed (e.g. before a crash) — then returns `{ skipped: true, sha }`.
 * Also completes an in-progress `git merge --no-commit`.
 */
export function commitWithStepTrailer(cwd, message, stepTag) {
  const existing = findStepTrailerSha(cwd, stepTag);
  if (existing) return { skipped: true, sha: existing };

  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "--allow-empty", "-m", message, "-m", `${STEP_TRAILER_KEY}: ${stepTag}`]);
  return { skipped: false, sha: getHeadSha(cwd) };
}

function globToRegExp(pattern) {
  const body = pattern
    .split("")
    .map((ch) => {
      if (ch === "*") return ".*";
      if (ch === "?") return ".";
      return ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  return new RegExp(`^${body}$`);
}

/**
 * Lists local branches matching any glob in `patterns` (e.g. "agent/*", "sprint-*\/*"), sorted by name.
 */
export function listMatchingBranches(repoDir, patterns, excludeBranches = []) {
  const matchers = patterns.map(globToRegExp);
  const excluded = new Set(excludeBranches);
  return git(repoDir, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])
    .split(/\r?\n/)
    .filter(Boolean)
    .filter((name) => !excluded.has(name) && matchers.some((re) => re.test(name)))
    .sort((a, b) => a.localeCompare(b));
}

/**
 * Zero-leak Git push using an ephemeral 0o700 GIT_ASKPASS script (never touches .git/config or argv).
 */
export function pushBranchSafely({ repoDir, branchName, githubToken, knownSecrets = [] }) {
  const safeBranch = sanitizeGitRef(branchName, "branchName");
  const askpassPath = path.join(os.tmpdir(), `bk-askpass-${process.pid}-${Date.now()}.sh`);
  fs.writeFileSync(
    askpassPath,
    '#!/bin/sh\ncase "$1" in\n  *Username*) echo "x-access-token" ;;\n  *) echo "$BK_EPHEMERAL_GH_TOKEN" ;;\nesac\n',
    { mode: 0o700 }
  );

  try {
    const out = execFileSync(GIT_BIN, ["push", "-u", "origin", "--force-with-lease", "--", safeBranch], {
      cwd: repoDir,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: askpassPath,
        BK_EPHEMERAL_GH_TOKEN: githubToken,
      },
      encoding: "utf8",
      timeout: 30000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, output: redactSecrets(out, knownSecrets) };
  } catch (err) {
    return {
      ok: false,
      output: redactSecrets(err.stderr || err.message, knownSecrets),
    };
  } finally {
    fs.rmSync(askpassPath, { force: true });
  }
}
