import fs from "node:fs";
import path from "node:path";

function parseChecklistLine(raw) {
  const line = raw.trim();
  if (!line.startsWith("- [") || line.length < 6) return "";
  const mark = line[3];
  if ((mark !== " " && mark !== "x" && mark !== "X") || line[4] !== "]" || line[5] !== " ") {
    return "";
  }
  return line.slice(6).trim();
}

/**
 * Parses markdown checklist items (`- [ ] ...` or `- [x] ...`) from a backlog file.
 * @param {string} markdown
 * @returns {string[]}
 */
export function parseBacklogTasks(markdown) {
  return markdown.split(/\r?\n/).map(parseChecklistLine).filter(Boolean);
}

function parseProviderModel(modelSpec = "") {
  const raw = String(modelSpec || "");
  if (raw.startsWith("anthropic:")) {
    return { provider: "anthropic", baseModel: "" };
  }
  if (raw.startsWith("google:")) {
    return { provider: "google", baseModel: raw.slice("google:".length) || "gemini-3.5-flash-lite" };
  }
  return { provider: "google", baseModel: "gemini-3.5-flash-lite" };
}

/**
 * Loads Cycle N worker tasks from `backlog/<agent.id>.md` in `repoDir`.
 * Returns `null` if the target repo does not have a `backlog/` directory.
 * On Cycle 1 returns `[]` so pre-existing diverging agent branches are integrated first;
 * on Cycle 2+ picks task index `cycleNum - 2` for each configured agent.
 */
export function loadBacklogTasksForCycle(repoDir, agents = [], cycleNum = 1) {
  const backlogDir = path.join(repoDir, "backlog");
  if (!fs.existsSync(backlogDir)) return null;
  if (cycleNum <= 1) return [];

  const taskIndex = cycleNum - 2;
  const panes = ["claude", "gemini-ui", "gemini-qa"];
  const workers = [];

  agents.forEach((agentCfg, i) => {
    const filePath = path.join(backlogDir, `${agentCfg.id}.md`);
    if (!fs.existsSync(filePath)) return;
    const tasks = parseBacklogTasks(fs.readFileSync(filePath, "utf8"));
    const taskText = tasks[taskIndex];
    if (!taskText) return;

    const { provider, baseModel } = parseProviderModel(agentCfg.model);
    workers.push({
      id: agentCfg.id,
      agentName: `Agent-${agentCfg.id} (${provider})`,
      pane: panes[i % panes.length],
      provider,
      baseModel,
      branch: agentCfg.branch || `agent/${agentCfg.id}`,
      task: `${taskText} Follow CONTRACTS.md and OMEGA-MEMORY.md if present. Run \`npm test\` and \`npm run playtest\` until both pass, then commit your changes with git.`,
    });
  });

  return workers;
}
