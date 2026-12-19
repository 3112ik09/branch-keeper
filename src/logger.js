import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "./security/redact.js";

/**
 * Creates a zero-leak structured logger that writes:
 * 1. Timestamped JSONL audit events (`runs/<runId>.jsonl`)
 * 2. Human-readable chronological shift log (`runs/<runId>.log`)
 * 3. Per-agent live pane streams (`runs/live-<pane>.log`) for 4-pane split terminals
 */
export function createShiftLogger({ runsDir, runId, knownSecrets = [], quiet = false }) {
  fs.mkdirSync(runsDir, { recursive: true });

  const jsonlPath = path.join(runsDir, `${runId}.jsonl`);
  const textLogPath = path.join(runsDir, `${runId}.log`);
  const paneFiles = {
    omega: path.join(runsDir, "live-omega.log"),
    claude: path.join(runsDir, "live-worker-claude.log"),
    "gemini-ui": path.join(runsDir, "live-worker-gemini-ui.log"),
    "gemini-qa": path.join(runsDir, "live-worker-gemini-qa.log"),
  };

  for (const file of Object.values(paneFiles)) {
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, "", "utf8");
    }
  }

  function writeEvent({ pane = "omega", agent = "Omega", step = "INFO", message, meta = {} }) {
    const timestamp = new Date().toISOString();
    const safeMessage = redactSecrets(message, knownSecrets);
    const safeMetaJson = redactSecrets(JSON.stringify(meta), knownSecrets);
    const safeMeta = JSON.parse(safeMetaJson);

    const record = {
      timestamp,
      runId,
      pane,
      agent,
      step,
      message: safeMessage,
      ...(Object.keys(safeMeta).length > 0 ? { meta: safeMeta } : {}),
    };

    fs.appendFileSync(jsonlPath, `${JSON.stringify(record)}\n`, "utf8");

    const humanLine = `[${timestamp}] [${agent}] (${step}) ${safeMessage}\n`;
    fs.appendFileSync(textLogPath, humanLine, "utf8");

    const targetPaneFile = paneFiles[pane] || paneFiles.omega;
    fs.appendFileSync(targetPaneFile, humanLine, "utf8");

    if (!quiet) {
      process.stdout.write(humanLine);
    }

    return record;
  }

  return {
    jsonlPath,
    textLogPath,
    paneFiles,
    info: (message, opts = {}) => writeEvent({ ...opts, message }),
    paneLog: (pane, agent, step, message, meta = {}) =>
      writeEvent({ pane, agent, step, message, meta }),
  };
}
