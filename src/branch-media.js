import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureRealDir, git, runConfiguredCommand, sanitizeGitRef } from "./git-worktree.js";

const PREFERRED_FRAME = "frame-02.svg";

/** Returns all sorted SVG frames in `dir`. */
function listFrames(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".svg"))
    .sort((a, b) => a.localeCompare(b))
    .map((name) => path.join(dir, name));
}

/** Picks frame-02.svg, else the first SVG frame (by name) in `dir`; null when none exist. */
function findFrame(dir) {
  if (!fs.existsSync(dir)) return null;
  if (fs.existsSync(path.join(dir, PREFERRED_FRAME))) return path.join(dir, PREFERRED_FRAME);
  return listFrames(dir)[0] || null;
}

/** Summarizes what a branch changed relative to `baseBranch` (files + insertions/deletions). */
function readBranchDiffStat(repoDir, baseBranch, branch) {
  if (!baseBranch || branch === baseBranch) return "Baseline branch";
  try {
    const files = git(repoDir, ["diff", "--name-only", `${baseBranch}...${branch}`])
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(0, 4);
    const shortstat = git(repoDir, ["diff", "--shortstat", `${baseBranch}...${branch}`]).trim();
    if (!files.length && !shortstat) return "No diff vs baseline";
    return `${files.join(", ")}${shortstat ? ` (${shortstat})` : ""}`;
  } catch {
    return "";
  }
}

/** Reads `summary.json` written by the playtest, else falls back to the last line of its output. */
function readSummary(dir, output) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "summary.json"), "utf8"));
  } catch {
    return output.split(/\r?\n/).filter(Boolean).pop()?.slice(0, 200) ?? "";
  }
}

/** Runs `scripts/playtest.js --record` for one branch in a throwaway detached worktree. */
function recordBranch(repoDir, branch, branchOutDir) {
  const wtDir = fs.mkdtempSync(path.join(ensureRealDir(os.tmpdir()), "bk-media-"));
  try {
    git(repoDir, ["worktree", "add", "--detach", wtDir, branch]);
    const cmd = `node scripts/playtest.js --record "${branchOutDir}" --label "${branch}"`;
    return runConfiguredCommand(wtDir, cmd, 60000);
  } finally {
    try {
      git(repoDir, ["worktree", "remove", "--force", wtDir]);
    } catch {
      fs.rmSync(wtDir, { recursive: true, force: true });
    }
    git(repoDir, ["worktree", "prune"]);
  }
}

/**
 * Captures one SVG frame per branch via the target repo's `scripts/playtest.js`.
 * Returns [] when the repo has no playtest script; a failing branch is recorded with `ok: false`.
 */
export function captureBranchVisuals({ repoDir, branches = [], outDir, baseBranch = "main" }) {
  if (!fs.existsSync(path.join(repoDir, "scripts", "playtest.js"))) return [];

  return branches.map((branch) => {
    const branchOutDir = path.join(outDir, branch.replace(/[^a-z0-9._-]+/gi, "-"));
    try {
      sanitizeGitRef(branch, "branch");
      fs.mkdirSync(branchOutDir, { recursive: true });
      const res = recordBranch(repoDir, branch, branchOutDir);
      const framePath = findFrame(branchOutDir);
      const framePaths = listFrames(branchOutDir);
      const diffStat = readBranchDiffStat(repoDir, baseBranch, branch);
      return {
        branch,
        ok: res.passed && Boolean(framePath),
        framePath,
        framePaths,
        diffStat,
        summary: readSummary(branchOutDir, res.output),
      };
    } catch (err) {
      return { branch, ok: false, framePath: null, framePaths: [], diffStat: "", summary: String(err.message).slice(0, 200) };
    }
  });
}
