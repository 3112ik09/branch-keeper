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

/**
 * Runs a git command inside `cwd` and returns trimmed stdout.
 */
export function git(cwd, args, extraEnv = {}) {
  return execFileSync(GIT_BIN, args, {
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
  const realRepo = ensureRealDir(repoDir);
  const parentDir = ensureRealDir(path.dirname(worktreeDir));
  const targetDir = path.join(parentDir, path.basename(worktreeDir));

  git(realRepo, ["worktree", "prune"]);

  if (fs.existsSync(targetDir)) {
    spawnSync(GIT_BIN, ["worktree", "remove", "--force", targetDir], { cwd: realRepo });
    fs.rmSync(targetDir, { recursive: true, force: true });
  }

  git(realRepo, ["worktree", "add", "-B", branchName, targetDir, baseRef]);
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
  const preMergeSha = getHeadSha(integrationDir);
  const res = spawnSync(GIT_BIN, ["merge", "--no-edit", branchName], {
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

/**
 * Restores `integrationDir` back to `goodSha` if a branch repair fails or must be excluded.
 */
export function rollbackIntegrationTo(integrationDir, goodSha) {
  spawnSync(GIT_BIN, ["merge", "--abort"], { cwd: integrationDir });
  git(integrationDir, ["reset", "--hard", goodSha]);
  git(integrationDir, ["clean", "-fd"]);
}

/**
 * Runs `npm test` deterministically inside a repo/worktree directory.
 */
export function runRepoTests(cwd, timeoutMs = 45000) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.NODE_TEST_CONTEXT;
  const res = spawnSync(NPM_BIN, ["test"], {
    cwd,
    env: cleanEnv,
    encoding: "utf8",
    timeout: timeoutMs,
  });
  return {
    passed: res.status === 0,
    exitCode: res.status ?? 1,
    output: `${res.stdout || ""}\n${res.stderr || ""}`.trim(),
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
 * Zero-leak Git push using an ephemeral 0o700 GIT_ASKPASS script (never touches .git/config or argv).
 */
export function pushBranchSafely({ repoDir, branchName, githubToken, knownSecrets = [] }) {
  const askpassPath = path.join(os.tmpdir(), `bk-askpass-${process.pid}-${Date.now()}.sh`);
  fs.writeFileSync(
    askpassPath,
    '#!/bin/sh\ncase "$1" in\n  *Username*) echo "x-access-token" ;;\n  *) echo "$BK_EPHEMERAL_GH_TOKEN" ;;\nesac\n',
    { mode: 0o700 }
  );

  try {
    const out = execFileSync(GIT_BIN, ["push", "-u", "origin", branchName, "--force-with-lease"], {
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
