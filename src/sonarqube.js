import { redactSecrets } from "./security/redact.js";

/**
 * Queries SonarQube Cloud Quality Gate and open issues for a project.
 */
export async function checkSonarQualityGate({ projectKey, sonarToken, knownSecrets = [] }) {
  if (!sonarToken || !projectKey) {
    return { ok: true, status: "SKIPPED_NO_CONFIG", conditions: [] };
  }

  const basic = Buffer.from(`${sonarToken}:`).toString("base64");
  try {
    const res = await fetch(
      `https://sonarcloud.io/api/qualitygates/project_status?projectKey=${encodeURIComponent(projectKey)}`,
      { headers: { Authorization: `Basic ${basic}` } }
    );
    const data = await res.json();
    const status = data?.projectStatus?.status || "UNKNOWN";
    // "OK" = Passed, "NONE" = initial baseline commit before New Code period has delta
    return {
      ok: res.ok && (status === "OK" || status === "NONE"),
      status,
      conditions: data?.projectStatus?.conditions || [],
    };
  } catch (err) {
    return {
      ok: false,
      status: "UNREACHABLE",
      error: redactSecrets(err.message, knownSecrets),
      conditions: [],
    };
  }
}

/**
 * Fetches up to `limit` open safe SonarQube issues (Code Smells / minor Bugs) for overnight cleanup.
 */
export async function fetchOpenSonarIssues({
  projectKey,
  sonarToken,
  limit = 3,
  knownSecrets = [],
}) {
  if (!sonarToken || !projectKey) return [];

  const basic = Buffer.from(`${sonarToken}:`).toString("base64");
  try {
    const url =
      `https://sonarcloud.io/api/issues/search?componentKeys=${encodeURIComponent(projectKey)}` +
      `&resolved=false&ps=${limit}`;
    const res = await fetch(url, { headers: { Authorization: `Basic ${basic}` } });
    if (!res.ok) return [];
    const data = await res.json();
    return (data.issues || []).map((issue) => ({
      key: issue.key,
      rule: issue.rule,
      severity: issue.severity,
      component: issue.component,
      line: issue.line,
      message: redactSecrets(issue.message, knownSecrets),
    }));
  } catch {
    return [];
  }
}
