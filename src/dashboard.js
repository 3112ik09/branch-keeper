#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const runsDir = path.resolve(process.cwd(), "runs");
const panes = [
  { title: "PANE 1: OMEGA NIGHT ORCHESTRATOR", color: "\x1b[36m", file: "live-omega.log" },
  { title: "PANE 2: WORKER A (CLAUDE - ENGINE)", color: "\x1b[35m", file: "live-worker-claude.log" },
  { title: "PANE 3: WORKER B (GEMINI - UI/HUD)", color: "\x1b[32m", file: "live-worker-gemini-ui.log" },
  { title: "PANE 4: WORKER C (GEMINI - WAVES/QA)", color: "\x1b[33m", file: "live-worker-gemini-qa.log" },
];
const RESET = "\x1b[0m";

function tailLines(filePath, maxLines, maxWidth) {
  if (!fs.existsSync(filePath)) return ["(waiting for agent output...)"];
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) return ["(idle / waiting for dispatch...)"];
  return raw
    .split(/\r?\n/)
    .slice(-maxLines)
    .map((l) => l.replace(/^\[[^\]]+\]\s*/, "").slice(0, maxWidth));
}

function render() {
  const cols = Math.max(80, process.stdout.columns || 120);
  const rows = Math.max(24, process.stdout.rows || 32);
  const halfWidth = Math.floor((cols - 5) / 2);
  const paneBodyRows = Math.max(6, Math.floor((rows - 8) / 2));

  const drawRowPair = (leftPane, rightPane) => {
    const leftLines = tailLines(path.join(runsDir, leftPane.file), paneBodyRows, halfWidth - 2);
    const rightLines = tailLines(path.join(runsDir, rightPane.file), paneBodyRows, halfWidth - 2);
    const out = [];

    const lHead = ` ${leftPane.title} `.slice(0, halfWidth).padEnd(halfWidth, "─");
    const rHead = ` ${rightPane.title} `.slice(0, halfWidth).padEnd(halfWidth, "─");
    out.push(`${leftPane.color}┌${lHead}┐${RESET} ${rightPane.color}┌${rHead}┐${RESET}`);

    for (let i = 0; i < paneBodyRows; i++) {
      const l = (leftLines[i] || "").padEnd(halfWidth, " ");
      const r = (rightLines[i] || "").padEnd(halfWidth, " ");
      out.push(`${leftPane.color}│${RESET}${l}${leftPane.color}│${RESET} ${rightPane.color}│${RESET}${r}${rightPane.color}│${RESET}`);
    }

    const border = "─".repeat(halfWidth);
    out.push(`${leftPane.color}└${border}┘${RESET} ${rightPane.color}└${border}┘${RESET}`);
    return out.join("\n");
  };

  process.stdout.write("\x1b[2J\x1b[H");
  process.stdout.write(
    `\x1b[1mBRANCH KEEPER — 4-PANE LIVE MULTI-AGENT MONITOR\x1b[0m  (${new Date().toLocaleTimeString()})  [Ctrl+C to close view]\n`
  );
  process.stdout.write(drawRowPair(panes[0], panes[1]) + "\n");
  process.stdout.write(drawRowPair(panes[2], panes[3]) + "\n");
}

render();
setInterval(render, 1000);
