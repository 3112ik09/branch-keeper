import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureRealDir, git, sanitizeGitRef } from "./git-worktree.js";

const REBASE_IDENTITY = {
  GIT_COMMITTER_NAME: "Branch Keeper Sync",
  GIT_COMMITTER_EMAIL: "sync@nightshift.local",
};

/** Tags the integrated commit as release candidate `v0.<cycle>.0-rc.1` and returns the tag name. */
export function tagReleaseCandidate(repoDir, cycleNum, sha) {
  const tag = sanitizeGitRef(`v0.${cycleNum}.0-rc.1`, "tag");
  const safeSha = sanitizeGitRef(sha, "sha");
  git(repoDir, ["tag", "-f", tag, safeSha]);
  return tag;
}

/** Rebases `branch` onto `integrationSha` in a throwaway worktree; the main working tree is untouched. */
function rebaseInTempWorktree(repoDir, branch, integrationSha) {
  const safeBranch = sanitizeGitRef(branch, "branch");
  const safeSha = sanitizeGitRef(integrationSha, "integrationSha");
  const wtDir = fs.mkdtempSync(path.join(ensureRealDir(os.tmpdir()), "bk-sync-"));
  try {
    git(repoDir, ["worktree", "add", "--detach", wtDir, safeBranch]);
    try {
      git(wtDir, ["rebase", safeSha], REBASE_IDENTITY);
    } catch {
      try {
        git(wtDir, ["rebase", "--abort"]);
      } catch {
        // no rebase in progress
      }
      return { branch: safeBranch, synced: false, reason: "REBASE_CONFLICT" };
    }
    const sha = git(wtDir, ["rev-parse", "HEAD"]);
    git(repoDir, ["update-ref", `refs/heads/${safeBranch}`, sha]);
    return { branch: safeBranch, synced: true, sha };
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
 * Rebases every merged branch onto the integrated commit; quarantined branches are never touched.
 */
export function syncBackMergedBranches({
  repoDir,
  integrationSha,
  mergedBranches = [],
  quarantinedBranches = [],
}) {
  const quarantined = new Set(quarantinedBranches);
  const skipped = quarantinedBranches.map((branch) => ({ branch, synced: false, reason: "QUARANTINED" }));
  const synced = mergedBranches
    .filter((branch) => !quarantined.has(branch))
    .map((branch) => rebaseInTempWorktree(repoDir, branch, integrationSha));
  return [...skipped, ...synced];
}

function safeAgentId(branch) {
  return String(branch).replace(/[^a-z0-9._-]+/gi, "-");
}

function bullets(items, fallback) {
  return items.length > 0 ? items.map((item) => `- ${item}`).join("\n") : fallback;
}

function renderHandoff({ branch, merged, ctx }) {
  const { cycleNum, integrationBranch, integrationSha, tag, fixes, escalations, featureSummary } = ctx;
  const branchFixes = fixes.filter((f) => f.branch === branch);
  const cards = escalations.filter((e) => e.branch === branch);
  const nextCommand = merged
    ? `git checkout ${branch} && git log --oneline -3   # already rebased onto ${integrationSha.slice(0, 7)}`
    : `git checkout ${branch} && git rebase ${integrationBranch}   # after resolving the Decision Card`;

  return [
    `# Handoff: ${branch}`,
    "",
    `- **Cycle:** ${cycleNum}`,
    `- **Status:** ${merged ? "MERGED into the integration branch" : "QUARANTINED (not merged)"}`,
    `- **Integration branch:** ${integrationBranch}`,
    `- **New base:** \`${integrationSha}\`${tag ? ` (tag \`${tag}\`)` : ""}`,
    "",
    "## Overnight fixes",
    bullets(
      branchFixes.map((f) => `${f.kind}: ${f.diagnosis} (${f.attempts} attempt(s))`),
      "None."
    ),
    "",
    "## Decision Card",
    bullets(
      cards.map((c) => `${c.classification}: ${c.reason} Options: ${(c.suggestedOptions || []).join(" | ")}`),
      "None needed."
    ),
    ...(featureSummary ? ["", "## Feature summary", String(featureSummary)] : []),
    "",
    "## Next starting command",
    "```sh",
    nextCommand,
    "```",
    "",
  ].join("\n");
}

/**
 * Writes `<repoDir>/handoffs/<agent>.md` for every merged and quarantined branch; returns the file paths.
 */
export function writeAgentHandoffs({
  repoDir,
  cycleNum,
  integrationBranch,
  integrationSha,
  tag,
  mergedBranches = [],
  quarantinedBranches = [],
  fixes = [],
  escalations = [],
  featureSummary = null,
}) {
  const dir = path.join(repoDir, "handoffs");
  fs.mkdirSync(dir, { recursive: true });
  const ctx = { cycleNum, integrationBranch, integrationSha, tag, fixes, escalations, featureSummary };
  const entries = [
    ...mergedBranches.map((branch) => ({ branch, merged: true })),
    ...quarantinedBranches.map((branch) => ({ branch, merged: false })),
  ];

  return entries.map(({ branch, merged }) => {
    const file = path.join(dir, `${safeAgentId(branch)}.md`);
    fs.writeFileSync(file, renderHandoff({ branch, merged, ctx }));
    return file;
  });
}
