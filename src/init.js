import fs from "node:fs";
import path from "node:path";
import { TARGET_CONFIG_FILE, defaultTargetRepoConfig, loadTargetRepoConfig } from "./config.js";

/**
 * Writes branch-keeper.config.json, a starter contracts file, CODEOWNERS and AGENT_BRANCH_RULE.md
 * into `repoDir`. Existing files are kept unless `force` is true.
 */
export function initTargetRepo(repoDir, { force = false } = {}) {
  fs.mkdirSync(repoDir, { recursive: true });
  const created = [];
  const skipped = [];
  const write = (name, content) => {
    const file = path.join(repoDir, name);
    if (fs.existsSync(file) && !force) {
      skipped.push(name);
      return;
    }
    fs.writeFileSync(file, content);
    created.push(name);
  };

  write(TARGET_CONFIG_FILE, `${JSON.stringify(defaultTargetRepoConfig(), null, 2)}\n`);
  const cfg = loadTargetRepoConfig(repoDir);

  write(
    cfg.contractsFile,
    "# CONTRACTS\n\nShared rules every agent branch must respect. Add one line per shared field/API.\n\n" +
      "- Example: state field `score` holds the player's points.\n"
  );
  write(
    "CODEOWNERS",
    `${cfg.agents.flatMap((a) => a.owns.map((o) => `${o} @${a.id}`)).join("\n")}\n`
  );
  write(
    "AGENT_BRANCH_RULE.md",
    "# Agent branch rule\n\n" +
      `Work only on your own branch and files you own. Read ${cfg.contractsFile} before changing shared contracts.\n\n` +
      `Allowed branch patterns: ${cfg.branchPatterns.join(", ")}\n\n` +
      `${cfg.agents.map((a) => `- ${a.id}: branch \`${a.branch}\`, owns ${a.owns.join(", ") || "(nothing)"}`).join("\n")}\n`
  );
  return { created, skipped };
}
