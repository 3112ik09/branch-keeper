const TOKEN_PATTERNS = [
  { regex: /AIza[0-9A-Za-z\-_]{35}/g, label: "[REDACTED_GEMINI_KEY]" },
  { regex: /sk-ant-[0-9A-Za-z\-_]+/g, label: "[REDACTED_ANTHROPIC_KEY]" },
  { regex: /sk-[0-9A-Za-z\-_]{20,}/g, label: "[REDACTED_API_KEY]" },
  { regex: /(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}/g, label: "[REDACTED_GITHUB_TOKEN]" },
  { regex: /github_pat_[A-Za-z0-9_]+/g, label: "[REDACTED_GITHUB_PAT]" },
  { regex: /sq[pau]_[0-9a-fA-F]{20,}/g, label: "[REDACTED_SONAR_TOKEN]" },
  {
    regex: /https:\/\/[^/\s:@]+:[^/\s@]+@github\.com/g,
    label: "https://[REDACTED]@github.com",
  },
  {
    regex: /https:\/\/discord(?:app)?\.com\/api\/webhooks\/[^\s"']+/g,
    label: "[REDACTED_DISCORD_WEBHOOK]",
  },
  {
    regex: /(?:Authorization|AUTHORIZATION):\s*(?:Basic|basic|Bearer|bearer)\s+[A-Za-z0-9\-._~+/]+=*/g,
    label: "Authorization: [REDACTED_AUTH_HEADER]",
  },
];

/**
 * Scrubs known secret values and common credential patterns before writing
 * to runs/ logs, checkpoint JSON files, Morning Reports, or terminal panes.
 *
 * @param {string} text - Raw output or log text
 * @param {string[]} [knownSecrets=[]] - Non-empty secret values loaded from .env
 * @returns {string} Sanitized text safe for public logs
 */
export function redactSecrets(text, knownSecrets = []) {
  let sanitized = String(text ?? "");

  for (const secret of knownSecrets) {
    if (typeof secret === "string" && secret.length >= 8) {
      sanitized = sanitized.split(secret).join("[REDACTED]");
    }
  }

  for (const { regex, label } of TOKEN_PATTERNS) {
    sanitized = sanitized.replace(regex, label);
  }

  return sanitized;
}
