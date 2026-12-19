import { spawn, spawnSync } from "node:child_process";
import { stripSensitiveWorkerEnv } from "./guardrails.js";
import { redactSecrets } from "./security/redact.js";

const SAFETY_CONTRACT = [
  "SECURITY & QUALITY CONTRACT:",
  "1. NEVER read .env, print environment variables, or hardcode tokens/keys.",
  "2. NEVER delete, skip, or weaken existing unit tests to make tests pass.",
  "3. Keep changes focused and minimal inside this workspace, and run `npm test` to verify.",
].join("\n");

/**
 * Single headless Tirion launch (`tirion --prompt`) inside `cwd` with live streaming to the pane log.
 * The child env is stripped of GITHUB_TOKEN / SONAR_TOKEN / DISCORD_WEBHOOK_URL.
 */
function spawnTirionOnce({
  tirionBin,
  cwd,
  prompt,
  provider = "google", // "anthropic" | "google"
  baseModel = "",
  mode = "build", // "ask" | "build"
  timeoutSeconds = 180,
  pane = "omega",
  agentName = "Tirion",
  logger,
  childEnv = {},
  knownSecrets = [],
}) {
  return new Promise((resolve) => {
    const args = [
      "-C",
      cwd,
      "--prompt",
      prompt,
      "--ephemeral",
      "--mode",
      mode,
      "--build-provider-profile",
      provider,
      "--timeout",
      String(timeoutSeconds),
      "--extra-instructions",
      SAFETY_CONTRACT,
    ];

    if (mode === "build") {
      args.push("--access", "workspace");
    }

    if (baseModel) {
      args.push("--build-base-model", baseModel);
    }

    logger?.paneLog(
      pane,
      agentName,
      `TIRION_${mode.toUpperCase()}_START`,
      `Launching Tirion (${provider}${baseModel ? `:${baseModel}` : ""}) in ${cwd}`
    );

    const proc = spawn(tirionBin, args, {
      cwd,
      env: stripSensitiveWorkerEnv({ ...process.env, ...childEnv }),
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    proc.stdout.on("data", (chunk) => {
      const text = redactSecrets(chunk.toString("utf8"), knownSecrets);
      stdout += text;
      const trimmed = text.trim();
      if (trimmed) {
        logger?.paneLog(pane, agentName, "STREAM", trimmed.slice(0, 400));
      }
    });

    proc.stderr.on("data", (chunk) => {
      stderr += redactSecrets(chunk.toString("utf8"), knownSecrets);
    });

    proc.on("close", (code) => {
      const ok = code === 0;
      const errSnippet = !ok && stderr ? ` (${stderr.trim().slice(0, 220)})` : "";
      logger?.paneLog(
        pane,
        agentName,
        ok ? "TIRION_DONE" : "TIRION_EXIT",
        `Tirion exited with code ${code}${errSnippet}`
      );
      resolve({
        ok,
        exitCode: code ?? 1,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
      });
    });
  });
}

/** Splits a fallback entry (`provider:model` or bare `model`) into provider + model. */
function parseFallbackModel(entry, defaultProvider) {
  const text = String(entry);
  const sep = text.indexOf(":");
  if (sep === -1) return { provider: defaultProvider, baseModel: text };
  return { provider: text.slice(0, sep) || defaultProvider, baseModel: text.slice(sep + 1) };
}

/**
 * Runs Tirion headlessly inside `cwd`. Supports Anthropic Claude and Google Gemini per worker.
 * If the primary model exits non-zero and `fallbackModels` is set, retries once with the first fallback.
 */
export async function runTirionPrompt({ fallbackModels = [], ...options }) {
  const primary = await spawnTirionOnce(options);
  const fallback = fallbackModels.find((m) => typeof m === "string" && m.trim());
  if (primary.ok || !fallback) return primary;

  const next = parseFallbackModel(fallback.trim(), options.provider ?? "google");
  options.logger?.paneLog(
    options.pane ?? "omega",
    options.agentName ?? "Tirion",
    "TIRION_MODEL_FALLBACK",
    `Primary model failed (exit ${primary.exitCode}); retrying once with fallback ${next.provider}:${next.baseModel}`
  );
  return spawnTirionOnce({ ...options, ...next });
}

/**
 * Uses Tirion's built-in local secret scanner (`tirion secrets scan`) before pushing/committing.
 */
export function runTirionSecretScan({ tirionBin, dir, knownSecrets = [] }) {
  const res = spawnSync(tirionBin, ["secrets", "scan", dir], {
    cwd: dir,
    encoding: "utf8",
    timeout: 20000,
  });
  return {
    clean: res.status === 0,
    exitCode: res.status ?? 1,
    report: redactSecrets(`${res.stdout || ""}\n${res.stderr || ""}`.trim(), knownSecrets),
  };
}

/**
 * Reads Tirion's context-trimming token/cost savings (`tirion savings --json`) for the Morning Report.
 */
export function getTirionSavingsSummary({ tirionBin, dir, knownSecrets = [] }) {
  const res = spawnSync(tirionBin, ["savings", "--json"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 15000,
  });
  if (res.status !== 0 || !res.stdout) return null;
  try {
    return JSON.parse(redactSecrets(res.stdout, knownSecrets));
  } catch {
    return null;
  }
}
