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

export const TARGET_CONFIG_FILE = "branch-keeper.config.json";

/**
 * Fresh copy of the plug-and-play defaults for any target repository.
 */
export function defaultTargetRepoConfig() {
  return {
    baseBranch: "main",
    integrationBranch: "ready-for-morning",
    branchPatterns: ["feature/*", "agent/*", "claude/*", "gemini/*", "sprint-*/*"],
    contractsFile: "CONTRACTS.md",
    agents: [
      {
        id: "claude",
        branch: "claude/core",
        owns: ["src/core/**"],
        model: "anthropic:claude-sonnet-4-5",
      },
      {
        id: "gemini-ui",
        branch: "gemini/ui",
        owns: ["src/ui/**"],
        model: "google:gemini-3.5-flash-lite",
      },
      {
        id: "gemini-qa",
        branch: "gemini/qa",
        owns: ["test/**"],
        model: "google:gemini-3.5-flash-lite",
      },
    ],
    commands: { build: "", test: "npm test", playtest: "" },
    limits: { maxHours: 8, maxCycles: 3, maxFixAttempts: 3, maxTirionCallsPerShift: 60 },
    models: { primary: "google:gemini-3.5-flash-lite", fallbacks: [] },
    sonar: {
      projectKey: "",
      waitForAnalysis: false,
      rollbackOnRedGate: true,
      maxIssuesPerCycle: 3,
    },
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Expands the `{date}` token (e.g. "integration/{date}") to the local YYYY-MM-DD.
 */
export function expandBranchTemplate(template, now = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  return String(template).replaceAll("{date}", date);
}

/**
 * Overlays `override` on `defaults`: known keys must keep the default's type, unknown keys pass through.
 */
function mergeTyped(defaults, override) {
  const merged = { ...defaults };
  if (!isPlainObject(override)) return merged;
  for (const [key, value] of Object.entries(override)) {
    if (!(key in defaults)) {
      merged[key] = value;
      continue;
    }
    const base = defaults[key];
    const sameType = Array.isArray(base)
      ? Array.isArray(value)
      : typeof value === typeof base && (typeof value !== "number" || Number.isFinite(value));
    if (sameType) merged[key] = value;
  }
  return merged;
}

function stringList(value, fallback) {
  if (!Array.isArray(value)) return fallback;
  const cleaned = value.filter((v) => typeof v === "string" && v.trim()).map((v) => v.trim());
  return cleaned.length > 0 ? cleaned : fallback;
}

/**
 * Normalizes any number of agents into `{ id, branch, owns, model }`.
 */
export function normalizeAgents(agents, defaultModel, fallback) {
  if (!Array.isArray(agents) || agents.length === 0) return fallback;
  return agents.map((raw, index) => {
    const agent = isPlainObject(raw) ? raw : {};
    const id = typeof agent.id === "string" && agent.id.trim() ? agent.id.trim() : `agent-${index + 1}`;
    return {
      id,
      branch: typeof agent.branch === "string" && agent.branch.trim() ? agent.branch.trim() : `agent/${id}`,
      owns: stringList(agent.owns, []),
      model: typeof agent.model === "string" && agent.model.trim() ? agent.model.trim() : defaultModel,
    };
  });
}

/**
 * Reads `branch-keeper.config.json` from the target repo (if present) and merges it over the defaults.
 * @param {string} targetRepoPath
 * @param {Date} [now] used for the `{date}` template expansion
 */
export function loadTargetRepoConfig(targetRepoPath, now = new Date()) {
  const defaults = defaultTargetRepoConfig();
  const configPath = targetRepoPath ? path.join(targetRepoPath, TARGET_CONFIG_FILE) : "";
  const loadedFromFile = Boolean(configPath) && fs.existsSync(configPath);

  let user = {};
  if (loadedFromFile) {
    try {
      user = JSON.parse(fs.readFileSync(configPath, "utf8"));
    } catch (err) {
      throw new Error(`Invalid ${TARGET_CONFIG_FILE} at ${configPath}: ${err.message}`);
    }
    if (!isPlainObject(user)) {
      throw new Error(`Invalid ${TARGET_CONFIG_FILE} at ${configPath}: expected a JSON object`);
    }
  }

  const text = (key) =>
    typeof user[key] === "string" && user[key].trim() ? user[key].trim() : defaults[key];
  const models = mergeTyped(defaults.models, user.models);

  return {
    baseBranch: text("baseBranch"),
    integrationBranch: expandBranchTemplate(text("integrationBranch"), now),
    branchPatterns: stringList(user.branchPatterns, defaults.branchPatterns),
    contractsFile: text("contractsFile"),
    agents: normalizeAgents(user.agents, models.primary, defaults.agents),
    commands: mergeTyped(defaults.commands, user.commands),
    limits: mergeTyped(defaults.limits, user.limits),
    models,
    sonar: mergeTyped(defaults.sonar, user.sonar),
    configPath: loadedFromFile ? configPath : "",
    loadedFromFile,
  };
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

  const targetRepoPath = path.resolve(
    projectRoot,
    overrides.targetRepoPath ?? get("TARGET_REPO_PATH", ".test-target-repo")
  );
  const target = loadTargetRepoConfig(targetRepoPath);

  const syncEveryMinutes = Number(
    overrides.syncEveryMinutes ?? get("SYNC_EVERY_MINUTES", "5")
  );
  const runMinutes =
    overrides.runMinutes !== undefined
      ? Number(overrides.runMinutes)
      : Number(get("RUN_HOURS", "0.35")) * 60;
  const maxCycles = Number(overrides.maxCycles ?? get("MAX_CYCLES", String(target.limits.maxCycles)));
  const maxFixAttempts = Number(
    overrides.maxFixAttempts ?? get("MAX_FIX_ATTEMPTS", String(target.limits.maxFixAttempts))
  );

  return {
    projectRoot,
    targetRepoPath,
    target,
    runsDir: path.resolve(projectRoot, overrides.runsDir ?? "runs"),
    omegaDir: path.resolve(projectRoot, overrides.omegaDir ?? ".omega"),
    baseBranch: overrides.baseBranch ?? target.baseBranch,
    integrationBranch: overrides.integrationBranch ?? target.integrationBranch,
    branchPatterns: target.branchPatterns,
    contractsFile: target.contractsFile,
    agents: target.agents,
    commands: target.commands,
    limits: target.limits,
    models: target.models,
    sonar: target.sonar,
    maxHours: Number(overrides.maxHours ?? target.limits.maxHours),
    syncEveryMinutes,
    runMinutes,
    maxCycles,
    maxFixAttempts,
    workerTimeoutSeconds: Number(overrides.workerTimeoutSeconds ?? 180),
    omegaModel: overrides.omegaModel ?? target.models.primary,
    geminiModel: overrides.geminiModel ?? "gemini-3.5-flash-lite",
    sonarOrg: get("SONAR_ORG", "3112ik09"),
    sonarProjectKey:
      overrides.sonarProjectKey ||
      target.sonar.projectKey ||
      get("SONAR_PROJECT_KEY_MAIN", "3112ik09_branch-keeper"),
    tirionBin: overrides.tirionBin ?? "/Users/ishu/.local/bin/tirion",
    omegaBin: overrides.omegaBin ?? "/opt/homebrew/bin/omega",
    pushRemote: Boolean(overrides.pushRemote ?? false),
    repoSlug: overrides.repoSlug ?? get("GITHUB_REPO"),
    secrets,
    knownSecrets,
  };
}
