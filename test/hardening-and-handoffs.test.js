import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { git, getHeadSha } from "../src/git-worktree.js";
import { upsertReadyPullRequest } from "../src/github-pr.js";
import { syncBackMergedBranches, tagReleaseCandidate, writeAgentHandoffs } from "../src/handoffs.js";
import {
  fetchOpenSonarIssues,
  fetchSonarMeasures,
  repairSonarGateWithTirion,
  resolvePullRequestKey,
  waitForSonarAnalysis,
} from "../src/sonarqube.js";

const TOKEN = "test-token-123456";
const json = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });

/** Fake fetch routing by URL substring; records every call. */
function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method || "GET", body: opts.body });
    for (const [match, respond] of routes) {
      if (String(url).includes(match)) return respond(opts);
    }
    throw new Error(`unrouted ${url}`);
  };
  return { impl, calls };
}

const sonarArgs = { projectKey: "proj", sonarToken: TOKEN, commitSha: "abc123", pollMs: 5 };

test("fetchSonarMeasures returns measures and degrades on a 5xx outage", async () => {
  const ok = fakeFetch([
    ["/measures/component", () => json({ component: { measures: [{ metric: "bugs", value: "2" }, { metric: "coverage", value: "81.5" }] } })],
  ]);
  const res = await fetchSonarMeasures({ projectKey: "proj", sonarToken: TOKEN, fetchImpl: ok.impl });
  assert.equal(res.ok, true);
  assert.equal(res.measures.bugs, "2");
  assert.equal(res.measures.coverage, "81.5");
  assert.equal(res.measures.alert_status, null);

  const down = fakeFetch([["/measures/component", () => json({}, 503)]]);
  const outage = await fetchSonarMeasures({ projectKey: "proj", sonarToken: TOKEN, fetchImpl: down.impl });
  assert.deepEqual(outage, { ok: false, status: "SONAR_UNAVAILABLE_DEFERRED" });
});

test("waitForSonarAnalysis passes on OK and fails on ERROR gate", async () => {
  const analyses = ["/project_analyses/search", () => json({ analyses: [{ revision: "abc123" }] })];
  const pass = fakeFetch([analyses, ["/project_status", () => json({ projectStatus: { status: "OK", conditions: [] } })]]);
  const passed = await waitForSonarAnalysis({ ...sonarArgs, fetchImpl: pass.impl });
  assert.equal(passed.ok, true);
  assert.equal(passed.deferred, false);

  const conditions = [
    { metricKey: "bugs", status: "ERROR" },
    { metricKey: "coverage", status: "OK" },
  ];
  const fail = fakeFetch([analyses, ["/project_status", () => json({ projectStatus: { status: "ERROR", conditions } })]]);
  const failed = await waitForSonarAnalysis({ ...sonarArgs, fetchImpl: fail.impl });
  assert.equal(failed.ok, false);
  assert.equal(failed.deferred, false);
  assert.equal(failed.status, "ERROR");
  assert.deepEqual(failed.failedConditions, [conditions[0]]);
});

test("waitForSonarAnalysis defers on timeout and outages instead of failing", async () => {
  const deferred = { ok: true, deferred: true, status: "SONAR_UNAVAILABLE_DEFERRED", failedConditions: [] };

  const never = fakeFetch([["/project_analyses/search", () => json({ analyses: [{ revision: "other" }] })]]);
  assert.deepEqual(await waitForSonarAnalysis({ ...sonarArgs, timeoutMs: 20, fetchImpl: never.impl }), deferred);

  const serverError = fakeFetch([["/project_analyses/search", () => json({}, 502)]]);
  assert.deepEqual(await waitForSonarAnalysis({ ...sonarArgs, fetchImpl: serverError.impl }), deferred);

  const unreachable = fakeFetch([]);
  assert.deepEqual(await waitForSonarAnalysis({ ...sonarArgs, fetchImpl: unreachable.impl }), deferred);
});

test("upsertReadyPullRequest creates a PR when none is open", async () => {
  const gh = fakeFetch([
    ["/pulls?", () => json([])],
    ["/pulls", () => json({ number: 7, html_url: "https://github.com/o/r/pull/7" }, 201)],
  ]);
  const args = { repoSlug: "o/r", headBranch: "ready", title: "T", body: "B", githubToken: TOKEN, fetchImpl: gh.impl };
  const res = await upsertReadyPullRequest(args);
  assert.deepEqual(res, { ok: true, action: "created", number: 7, url: "https://github.com/o/r/pull/7" });
  assert.match(gh.calls[0].url, /pulls\?state=open&head=o%3Aready&base=main/);
  assert.equal(gh.calls[1].method, "POST");

  const skipped = await upsertReadyPullRequest({ ...args, githubToken: "" });
  assert.deepEqual(skipped, { ok: false, skipped: true, reason: "NO_GITHUB_CONFIG" });
});

test("upsertReadyPullRequest updates the open PR without creating a duplicate", async () => {
  const gh = fakeFetch([
    ["/pulls?", () => json([{ number: 7 }])],
    ["/pulls/7", () => json({ number: 7, html_url: "https://github.com/o/r/pull/7" })],
  ]);
  const res = await upsertReadyPullRequest({
    repoSlug: "o/r",
    headBranch: "ready",
    title: "New",
    body: "Body",
    githubToken: TOKEN,
    fetchImpl: gh.impl,
  });
  assert.equal(res.action, "updated");
  assert.equal(res.number, 7);
  assert.deepEqual(gh.calls.map((c) => c.method), ["GET", "PATCH"]);
});

function makeRepoWithBranches() {
  const repoDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bk-handoff-")));
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.name", "Tester"]);
  git(repoDir, ["config", "user.email", "tester@example.test"]);
  fs.writeFileSync(path.join(repoDir, "base.txt"), "base\n");
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "base"]);

  for (const name of ["agent/merged", "agent/quarantined"]) {
    git(repoDir, ["checkout", "-b", name, "main"]);
    fs.writeFileSync(path.join(repoDir, `${path.basename(name)}.txt`), `${name}\n`);
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", `work on ${name}`]);
  }
  git(repoDir, ["checkout", "main"]);
  git(repoDir, ["merge", "--no-ff", "--no-edit", "agent/merged"]);
  fs.writeFileSync(path.join(repoDir, "extra.txt"), "extra\n");
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "integration extra"]);
  return repoDir;
}

test("tag, sync-back and handoffs keep quarantined branches untouched", () => {
  const repoDir = makeRepoWithBranches();
  const integrationSha = getHeadSha(repoDir);
  const quarantinedBefore = getHeadSha(repoDir, "agent/quarantined");

  const tag = tagReleaseCandidate(repoDir, 2, integrationSha);
  assert.equal(tag, "v0.2.0-rc.1");
  assert.equal(getHeadSha(repoDir, `${tag}^{commit}`), integrationSha);

  const results = syncBackMergedBranches({
    repoDir,
    integrationSha,
    mergedBranches: ["agent/merged", "agent/quarantined"],
    quarantinedBranches: ["agent/quarantined"],
  });
  const byBranch = Object.fromEntries(results.map((r) => [r.branch, r]));
  assert.deepEqual(byBranch["agent/quarantined"], { branch: "agent/quarantined", synced: false, reason: "QUARANTINED" });
  assert.equal(byBranch["agent/merged"].synced, true);
  assert.equal(getHeadSha(repoDir, "agent/merged"), integrationSha);
  assert.equal(getHeadSha(repoDir, "agent/quarantined"), quarantinedBefore);
  assert.equal(git(repoDir, ["status", "--porcelain"]), "");

  const files = writeAgentHandoffs({
    repoDir,
    cycleNum: 2,
    integrationBranch: "ready-for-morning",
    integrationSha,
    tag,
    mergedBranches: ["agent/merged"],
    quarantinedBranches: ["agent/quarantined"],
    fixes: [{ branch: "agent/merged", kind: "GIT_CONFLICT", diagnosis: "fixed imports", attempts: 1 }],
    escalations: [
      { branch: "agent/quarantined", classification: "REPAIR_EXHAUSTED", reason: "Could not repair.", suggestedOptions: ["Pick A", "Pick B"] },
    ],
  });
  assert.deepEqual(
    files.map((f) => path.basename(f)).sort((a, b) => a.localeCompare(b)),
    ["agent-merged.md", "agent-quarantined.md"]
  );
  const merged = fs.readFileSync(path.join(repoDir, "handoffs", "agent-merged.md"), "utf8");
  assert.match(merged, /MERGED/);
  assert.match(merged, /v0\.2\.0-rc\.1/);
  assert.match(merged, /fixed imports/);
  const quarantined = fs.readFileSync(path.join(repoDir, "handoffs", "agent-quarantined.md"), "utf8");
  assert.match(quarantined, /QUARANTINED/);
  assert.match(quarantined, /REPAIR_EXHAUSTED: Could not repair\. Options: Pick A \| Pick B/);
});

test("fetchOpenSonarIssues returns redacted open issues", async () => {
  const secret = "super-secret-value-99";
  const api = fakeFetch([
    [
      "issues/search",
      () =>
        json({
          issues: [
            {
              key: "AX1",
              rule: "javascript:S3776",
              severity: "CRITICAL",
              component: "proj:src/sim.js",
              line: 42,
              message: `Cognitive complexity too high near ${secret}`,
            },
          ],
        }),
    ],
  ]);
  const issues = await fetchOpenSonarIssues({
    projectKey: "proj",
    sonarToken: TOKEN,
    knownSecrets: [secret],
    fetchImpl: api.impl,
  });
  assert.equal(issues.length, 1);
  assert.equal(issues[0].rule, "javascript:S3776");
  assert.doesNotMatch(issues[0].message, new RegExp(secret));
});

test("repairSonarGateWithTirion feeds Sonar issues to Tirion and turns gate OK", async () => {
  const prompts = [];
  let pushed = 0;
  const res = await repairSonarGateWithTirion({
    projectKey: "proj",
    sonarToken: TOKEN,
    failedConditions: [{ metricKey: "new_bugs", actualValue: "1", errorThreshold: "0" }],
    fetchIssues: async () => [
      { key: "AX2", rule: "javascript:S1234", severity: "MAJOR", component: "src/sim.js", line: 10, message: "Unused var" },
    ],
    snapshotTests: () => ({ totalTestCount: 10 }),
    checkTestsUntouched: () => ({ ok: true, violations: [] }),
    captureBaseline: () => "",
    assertNoEscape: () => {},
    runTirion: async (prompt) => {
      prompts.push(prompt);
    },
    verifyTests: () => ({ passed: true, output: "ok" }),
    commitAndPush: () => {
      pushed += 1;
      return { ok: true, commitSha: "fixed-sha-1" };
    },
    revertWorkingTree: () => {},
    waitForAnalysis: async ({ commitSha }) => ({ ok: commitSha === "fixed-sha-1", deferred: false, status: "OK" }),
  });

  assert.equal(res.repaired, true);
  assert.equal(res.attempts, 1);
  assert.equal(res.status, "OK");
  assert.equal(pushed, 1);
  assert.match(prompts[0], /javascript:S1234/);
  assert.match(prompts[0], /new_bugs/);
});

test("repairSonarGateWithTirion rejects and reverts when Tirion weakens tests", async () => {
  let reverts = 0;
  let pushes = 0;
  const res = await repairSonarGateWithTirion({
    projectKey: "proj",
    sonarToken: TOKEN,
    maxAttempts: 2,
    fetchIssues: async () => [],
    snapshotTests: () => ({ totalTestCount: 10 }),
    checkTestsUntouched: () => ({ ok: false, violations: ["Test count reduced"] }),
    captureBaseline: () => "",
    assertNoEscape: () => {},
    runTirion: async () => {},
    verifyTests: () => ({ passed: true, output: "ok" }),
    commitAndPush: () => {
      pushes += 1;
      return { ok: true, commitSha: "never" };
    },
    revertWorkingTree: () => {
      reverts += 1;
    },
    waitForAnalysis: async () => ({ ok: true, status: "OK" }),
  });

  assert.equal(res.repaired, false);
  assert.equal(reverts, 2);
  assert.equal(pushes, 0);
});

test("resolvePullRequestKey and waitForSonarAnalysis scope SonarQube queries to pullRequest", async () => {
  const api = fakeFetch([
    [
      "project_pull_requests/list",
      () =>
        json({
          pullRequests: [
            { key: "1", branch: "ready-for-morning", commit: { sha: "pr-sha-99" } },
          ],
        }),
    ],
    [
      "qualitygates/project_status",
      () => json({ projectStatus: { status: "OK", conditions: [] } }),
    ],
  ]);

  const prKey = await resolvePullRequestKey({
    projectKey: "proj",
    sonarToken: TOKEN,
    branch: "ready-for-morning",
    fetchImpl: api.impl,
  });
  assert.equal(prKey, "1");

  const res = await waitForSonarAnalysis({
    projectKey: "proj",
    sonarToken: TOKEN,
    commitSha: "pr-sha-99",
    pullRequest: prKey,
    timeoutMs: 200,
    pollMs: 10,
    fetchImpl: api.impl,
  });
  assert.equal(res.ok, true);
  assert.equal(res.status, "OK");
  assert.ok(api.calls.some((c) => c.url.includes("qualitygates/project_status") && c.url.includes("pullRequest=1")));
});
