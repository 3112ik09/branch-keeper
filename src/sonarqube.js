import { redactSecrets } from "./security/redact.js";

const SONAR_API = "https://sonarcloud.io/api";
const MEASURE_KEYS = [
  "bugs",
  "vulnerabilities",
  "code_smells",
  "coverage",
  "duplicated_lines_density",
  "alert_status",
];
const DEFERRED = "SONAR_UNAVAILABLE_DEFERRED";
const GATE_STATUS_MAP = { OK: "OK", ERROR: "ERROR", WARN: "WARN", NONE: "NONE" };

function normalizeGateStatus(raw) {
  return Object.hasOwn(GATE_STATUS_MAP, raw) ? GATE_STATUS_MAP[raw] : "UNKNOWN";
}

function sonarGet(path, sonarToken, fetchImpl) {
  const basic = Buffer.from(`${sonarToken}:`).toString("base64");
  return fetchImpl(`${SONAR_API}${path}`, { headers: { Authorization: `Basic ${basic}` } });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Queries SonarQube Cloud Quality Gate and open issues for a project.
 */
export async function checkSonarQualityGate({
  projectKey,
  sonarToken,
  knownSecrets = [],
  fetchImpl = fetch,
}) {
  if (!sonarToken || !projectKey) {
    return { ok: true, status: "SKIPPED_NO_CONFIG", conditions: [] };
  }

  const basic = Buffer.from(`${sonarToken}:`).toString("base64");
  try {
    const res = await fetchImpl(
      `https://sonarcloud.io/api/qualitygates/project_status?projectKey=${encodeURIComponent(projectKey)}`,
      { headers: { Authorization: `Basic ${basic}` } }
    );
    const data = await res.json();
    const status = normalizeGateStatus(data?.projectStatus?.status);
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
 * Reads the headline SonarQube measures. Never throws: any outage yields `SONAR_UNAVAILABLE_DEFERRED`.
 */
export async function fetchSonarMeasures({
  projectKey,
  sonarToken,
  knownSecrets = [],
  fetchImpl = fetch,
}) {
  try {
    const path =
      `/measures/component?component=${encodeURIComponent(projectKey)}` +
      `&metricKeys=${MEASURE_KEYS.join(",")}`;
    const res = await sonarGet(path, sonarToken, fetchImpl);
    if (!res.ok) return { ok: false, status: DEFERRED };
    const data = await res.json();
    const byMetric = new Map((data?.component?.measures || []).map((m) => [m.metric, m.value]));
    const measures = Object.fromEntries(MEASURE_KEYS.map((key) => [key, byMetric.get(key) ?? null]));
    return { ok: true, measures };
  } catch (err) {
    return { ok: false, status: DEFERRED, error: redactSecrets(err.message, knownSecrets) };
  }
}

/** True once SonarQube lists an analysis of `commitSha`; throws on a non-OK response. */
async function isCommitAnalyzed({ projectKey, sonarToken, commitSha, fetchImpl }) {
  const res = await sonarGet(
    `/project_analyses/search?project=${encodeURIComponent(projectKey)}`,
    sonarToken,
    fetchImpl
  );
  if (!res.ok) throw new Error(`SonarQube HTTP ${res.status}`);
  const data = await res.json();
  return (data?.analyses || []).some((a) => a.revision === commitSha);
}

/**
 * Waits for SonarQube to analyze `commitSha`, then applies the Quality Gate.
 * A timeout or outage defers (ok + deferred) so the overnight shift never crashes on Sonar.
 */
export async function waitForSonarAnalysis({
  projectKey,
  sonarToken,
  commitSha,
  timeoutMs = 180000,
  pollMs = 5000,
  knownSecrets = [],
  fetchImpl = fetch,
}) {
  const deferred = { ok: true, deferred: true, status: DEFERRED, failedConditions: [] };
  const deadline = Date.now() + timeoutMs;
  try {
    while (!(await isCommitAnalyzed({ projectKey, sonarToken, commitSha, fetchImpl }))) {
      if (Date.now() + pollMs >= deadline) return deferred;
      await sleep(pollMs);
    }
  } catch {
    return deferred;
  }

  const gate = await checkSonarQualityGate({ projectKey, sonarToken, knownSecrets, fetchImpl });
  if (gate.ok) return { ok: true, deferred: false, status: gate.status, failedConditions: [] };
  if (gate.status !== "ERROR") return deferred;
  const failedConditions = gate.conditions.filter((c) => c.status === "ERROR");
  return { ok: false, deferred: false, status: "ERROR", failedConditions };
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
