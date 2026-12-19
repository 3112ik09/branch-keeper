import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { FileMemoryStore } from "@future-agi/omega-memory";
import { redactSecrets } from "./security/redact.js";

/**
 * Governed cross-cycle memory backed by `@future-agi/omega-memory` (`FileMemoryStore`).
 * Stores contract lessons discovered when parallel Claude + Gemini branches clash,
 * and exports `OMEGA-MEMORY.md` into worker worktrees before the next sprint.
 */
export class ContractMemory {
  constructor({ omegaDir, workspaceId = "target-repo", knownSecrets = [] }) {
    fs.mkdirSync(omegaDir, { recursive: true });
    this.knownSecrets = knownSecrets;
    this.workspaceId = workspaceId;
    this.storePath = path.join(omegaDir, "contract-memory.json");

    // Deterministic local 32-byte key derived per machine workspace (never contains API keys)
    const keySeed = crypto.createHash("sha256").update(`branch-keeper:${omegaDir}`).digest();
    this.store = new FileMemoryStore(this.storePath, { encryptionKey: keySeed });
  }

  async recordLesson({ id, lesson, branches = [], cycle = 1 }) {
    const cleanLesson = redactSecrets(lesson, this.knownSecrets);
    await this.store.put({
      id: id || `lesson-c${cycle}-${Date.now()}`,
      content: cleanLesson,
      scope: "workspace",
      workspaceId: this.workspaceId,
      importance: 0.95,
      tags: ["contract", `cycle-${cycle}`, ...branches],
    });
    return cleanLesson;
  }

  async listLessons() {
    const records = await this.store.list("workspace", { workspaceId: this.workspaceId });
    return records.map((r) => ({
      id: r.id,
      content: redactSecrets(r.content, this.knownSecrets),
      tags: r.tags || [],
    }));
  }

  async writeMemoryBriefTo(worktreeDir) {
    const lessons = await this.listLessons();
    const lines = [
      "# OMEGA-MEMORY: Shared Cross-Agent Contract Rules",
      "",
      "Read this brief before editing shared state or interfaces so parallel branches stay compatible:",
      "",
    ];

    if (lessons.length === 0) {
      lines.push("- No cross-branch contract changes recorded yet. Keep exported signatures backwards-compatible.");
    } else {
      for (const item of lessons) {
        lines.push(`- ${item.content}`);
      }
    }

    const outPath = path.join(worktreeDir, "OMEGA-MEMORY.md");
    fs.writeFileSync(outPath, `${lines.join("\n")}\n`, "utf8");
    return { outPath, lessonCount: lessons.length };
  }
}
