import fs from "node:fs";
import path from "node:path";

const SECRET_KEYS = [
  "GEMINI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GITHUB_TOKEN",
  "SONAR_TOKEN",
  "DISCORD_WEBHOOK_URL",
];

/**
 * Parses a local .env file into a plain object without polluting or printing values.
 * @param {string} envPath
 * @returns {Record<string, string>}
 */
export function parseEnvFile(envPath) {
  const vars = {};
  if (!fs.existsSync(envPath)) return vars;

  for (const raw of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex === -1) continue;
    const key = line.slice(0, eqIndex).trim();
    const val = line
      .slice(eqIndex + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    vars[key] = val;
  }
  return vars;
}

/**
 * Builds the runtime configuration from .env, environment variables, and CLI overrides.
 * Keeps secret values isolated inside `secrets` + `knownSecrets` for automatic redaction.
 *
 * @param {object} [overrides={}]
 */
export function loadConfig(overrides = {}) {
  const projectRoot = overrides.projectRoot || process.cwd();
  const fileVars = parseEnvFile(path.join(projectRoot, ".env"));
  const get = (key, fallback = "") =>
    overrides[key] ?? process.env[key] ?? fileVars[key] ?? fallback;

  const secrets = {
    geminiApiKey: get("GEMINI_API_KEY"),
    anthropicApiKey: get("ANTHROPIC_API_KEY"),
    githubToken: get("GITHUB_TOKEN"),
    sonarToken: get("SONAR_TOKEN"),
    discordWebhookUrl: get("DISCORD_WEBHOOK_URL"),
  };

  const knownSecrets = SECRET_KEYS.map((k) => get(k)).filter(
    (v) => typeof v === "string" && v.length >= 8 && !v.startsWith("your_")
  );

  const syncEveryMinutes = Number(
    overrides.syncEveryMinutes ?? get("SYNC_EVERY_MINUTES", "5")
  );
  const runMinutes =
    overrides.runMinutes !== undefined
      ? Number(overrides.runMinutes)
      : Number(get("RUN_HOURS", "0.35")) * 60;
  const maxCycles = Number(overrides.maxCycles ?? get("MAX_CYCLES", "3"));
  const maxFixAttempts = Number(
    overrides.maxFixAttempts ?? get("MAX_FIX_ATTEMPTS", "3")
  );

  return {
    projectRoot,
    targetRepoPath: path.resolve(
      projectRoot,
      overrides.targetRepoPath ?? get("TARGET_REPO_PATH", ".test-target-repo")
    ),
    runsDir: path.resolve(projectRoot, overrides.runsDir ?? "runs"),
    omegaDir: path.resolve(projectRoot, overrides.omegaDir ?? ".omega"),
    baseBranch: overrides.baseBranch ?? "main",
    integrationBranch: overrides.integrationBranch ?? "ready-for-morning",
    syncEveryMinutes,
    runMinutes,
    maxCycles,
    maxFixAttempts,
    workerTimeoutSeconds: Number(overrides.workerTimeoutSeconds ?? 180),
    omegaModel: overrides.omegaModel ?? "google:gemini-3.5-flash-lite",
    geminiModel: overrides.geminiModel ?? "gemini-3.5-flash-lite",
    sonarOrg: get("SONAR_ORG", "3112ik09"),
    sonarProjectKey: get("SONAR_PROJECT_KEY_MAIN", "3112ik09_branch-keeper"),
    tirionBin: overrides.tirionBin ?? "/Users/ishu/.local/bin/tirion",
    omegaBin: overrides.omegaBin ?? "/opt/homebrew/bin/omega",
    pushRemote: Boolean(overrides.pushRemote ?? false),
    secrets,
    knownSecrets,
  };
}
