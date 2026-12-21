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

function sanitizePullRequest(pullRequest) {
  const num = Number.parseInt(String(pullRequest ?? ""), 10);
  return Number.isInteger(num) && num > 0 ? String(num) : null;
}

function sonarGet(endpoint, params, sonarToken, fetchImpl) {
  const url = new URL(`${SONAR_API}${endpoint}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  const basic = Buffer.from(`${sonarToken}:`).toString("base64");
  return fetchImpl(url.toString(), { headers: { Authorization: `Basic ${basic}` } });
}

/** Finds an active SonarQube Cloud pull request key for `branch`, or `null` if none exists. */
export async function resolvePullRequestKey({
  projectKey,
  sonarToken,
  branch,
  fetchImpl = fetch,
}) {
  if (!sonarToken || !projectKey || !branch) return null;
  try {
    const res = await sonarGet("/project_pull_requests/list", { project: projectKey }, sonarToken, fetchImpl);
    if (!res.ok) return null;
    const data = await res.json();
    const match = (data?.pullRequests || []).find((pr) => pr.branch === branch);
    return sanitizePullRequest(match?.key);
  } catch {
    return null;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Queries SonarQube Cloud Quality Gate and open issues for a project.
 */
export async function checkSonarQualityGate({
  projectKey,
  sonarToken,
  pullRequest,
  knownSecrets = [],
  fetchImpl = fetch,
}) {
  if (!sonarToken || !projectKey) {
    return { ok: true, status: "SKIPPED_NO_CONFIG", conditions: [] };
  }

  try {
    const res = await sonarGet(
      "/qualitygates/project_status",
      { projectKey, pullRequest: sanitizePullRequest(pullRequest) },
      sonarToken,
      fetchImpl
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
  pullRequest,
  knownSecrets = [],
  fetchImpl = fetch,
}) {
  try {
    const res = await sonarGet(
      "/measures/component",
      {
        component: projectKey,
        metricKeys: MEASURE_KEYS.join(","),
        pullRequest: sanitizePullRequest(pullRequest),
      },
      sonarToken,
      fetchImpl
    );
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
async function isCommitAnalyzed({ projectKey, sonarToken, commitSha, pullRequest, fetchImpl }) {
  const safePr = sanitizePullRequest(pullRequest);
  if (safePr) {
    const res = await sonarGet("/project_pull_requests/list", { project: projectKey }, sonarToken, fetchImpl);
    if (!res.ok) throw new Error(`SonarQube HTTP ${res.status}`);
    const data = await res.json();
    return (data?.pullRequests || []).some(
      (pr) => sanitizePullRequest(pr.key) === safePr && pr.commit?.sha === commitSha
    );
  }
  const res = await sonarGet("/project_analyses/search", { project: projectKey }, sonarToken, fetchImpl);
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
  pullRequest,
  timeoutMs = 180000,
  pollMs = 5000,
  knownSecrets = [],
  fetchImpl = fetch,
}) {
  const deferred = { ok: true, deferred: true, status: DEFERRED, failedConditions: [] };
  const deadline = Date.now() + timeoutMs;
  try {
    while (!(await isCommitAnalyzed({ projectKey, sonarToken, commitSha, pullRequest, fetchImpl }))) {
      if (Date.now() + pollMs >= deadline) return deferred;
      await sleep(pollMs);
    }
  } catch {
    return deferred;
  }

  const gate = await checkSonarQualityGate({ projectKey, sonarToken, pullRequest, knownSecrets, fetchImpl });
  if (gate.ok) return { ok: true, deferred: false, status: gate.status, failedConditions: [] };
  if (gate.status !== "ERROR") return deferred;
  const failedConditions = gate.conditions.filter((c) => c.status === "ERROR");
  return { ok: false, deferred: false, status: "ERROR", failedConditions };
}

/**
 * Fetches up to `limit` open SonarQube issues for overnight cleanup or red-gate repair.
 */
export async function fetchOpenSonarIssues({
  projectKey,
  sonarToken,
  pullRequest,
  limit = 5,
  knownSecrets = [],
  fetchImpl = fetch,
}) {
  if (!sonarToken || !projectKey) return [];

  try {
    const res = await sonarGet(
      "/issues/search",
      {
        componentKeys: projectKey,
        resolved: "false",
        ps: limit,
        pullRequest: sanitizePullRequest(pullRequest),
      },
      sonarToken,
      fetchImpl
    );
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

/** Formats failed quality gate conditions and open issues into a concise repair prompt. */
export function formatSonarIssuesForPrompt(issues = [], failedConditions = []) {
  const lines = [];
  if (failedConditions.length > 0) {
    lines.push("Failed Quality Gate conditions:");
    for (const c of failedConditions) {
      lines.push(`- ${c.metricKey}: actual=${c.actualValue} (threshold=${c.errorThreshold})`);
    }
  }
  if (issues.length > 0) {
    lines.push("Open SonarQube issues to fix:");
    for (const issue of issues) {
      const loc = issue.line ? `${issue.component}:${issue.line}` : issue.component;
      lines.push(`- [${issue.rule} | ${issue.severity}] ${loc} — ${issue.message}`);
    }
  }
  return lines.join("\n");
}

function buildSonarRepairPrompt({ projectKey, issues, failedConditions, testCommand }) {
  const details = formatSonarIssuesForPrompt(issues, failedConditions) || "Quality Gate status: ERROR";
  return (
    `SonarQube Cloud Quality Gate failed for project "${projectKey}".\n` +
    `${details}\n\n` +
    `RULES:\n` +
    `1. Fix every listed SonarQube issue at its root cause with the smallest clean change.\n` +
    `2. Do NOT add NOSONAR or suppression comments.\n` +
    `3. Do NOT delete or weaken any test in test/.\n` +
    `4. Ensure \`${testCommand || "npm test"}\` passes.\n` +
    `5. Do NOT run git commit or git push; Branch Keeper commits and pushes after verification.`
  );
}

/**
 * Bounded SonarQube -> Tirion repair loop: fetches open Sonar issues, asks Tirion to fix them,
 * enforces test/sandbox guards, commits & pushes, and waits for SonarQube to turn OK.
 */
export async function repairSonarGateWithTirion({
  projectKey,
  sonarToken,
  pullRequest,
  failedConditions = [],
  maxAttempts = 2,
  testCommand = "npm test",
  knownSecrets = [],
  reserveCall = () => true,
  fetchIssues = fetchOpenSonarIssues,
  snapshotTests,
  checkTestsUntouched,
  captureBaseline,
  assertNoEscape,
  runTirion,
  verifyTests,
  commitAndPush,
  revertWorkingTree,
  waitForAnalysis = waitForSonarAnalysis,
  logger,
}) {
  let lastStatus = "ERROR";
  let usedAttempts = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (!reserveCall()) break;
    usedAttempts = attempt;

    const issues = await fetchIssues({ projectKey, sonarToken, pullRequest, limit: 8, knownSecrets });
    logger?.info?.(
      `SonarQube gate ERROR — Tirion Sonar-Fixer attempt ${attempt}/${maxAttempts} (${issues.length} open issue(s))...`,
      { agent: "Tirion-SonarFixer", step: `SONAR_FIX_ATTEMPT_${attempt}` }
    );

    const testSnap = snapshotTests();
    const baseline = captureBaseline();
    await runTirion(buildSonarRepairPrompt({ projectKey, issues, failedConditions, testCommand }));

    try {
      assertNoEscape(baseline);
    } catch (err) {
      revertWorkingTree();
      logger?.info?.(`SAFETY BLOCK during Sonar fix: ${redactSecrets(err.message, knownSecrets)}`, {
        agent: "Omega-Verifier",
        step: "SANDBOX_ESCAPE",
      });
      return { repaired: false, attempts: usedAttempts, status: "SANDBOX_ESCAPE", issuesFixed: 0 };
    }

    const guard = checkTestsUntouched(testSnap);
    const testRes = guard.ok ? verifyTests() : { passed: false, output: guard.violations.join("; ") };
    if (!guard.ok || !testRes.passed) {
      revertWorkingTree();
      logger?.info?.(
        `Sonar fix attempt ${attempt} rejected (${guard.ok ? "tests failed" : "test guard violated"}).`,
        { agent: "Omega-Verifier", step: `SONAR_FIX_REJECTED_${attempt}` }
      );
      continue;
    }

    const pushRes = commitAndPush(attempt);
    if (!pushRes.ok) {
      lastStatus = "PUSH_FAILED";
      continue;
    }

    const analysis = await waitForAnalysis({
      projectKey,
      sonarToken,
      commitSha: pushRes.commitSha,
      pullRequest,
      knownSecrets,
    });
    lastStatus = analysis.status;
    if (analysis.ok) {
      return { repaired: true, attempts: usedAttempts, status: analysis.status, issuesFixed: issues.length };
    }
  }

  return { repaired: false, attempts: usedAttempts, status: lastStatus, issuesFixed: 0 };
}
