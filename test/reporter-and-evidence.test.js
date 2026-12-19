import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { captureBranchVisuals } from "../src/branch-media.js";
import { writeEvidenceManifest } from "../src/evidence-pack.js";
import { writeMorningReport } from "../src/reporter.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "bk-report-"));
const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex");

const SVG = (label) => `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><text>${label}</text></svg>`;

function sampleState(runsDir) {
  const frames = ["main", "ready-for-morning"].map((branch) => {
    const framePath = path.join(runsDir, `${branch}-frame-02.svg`);
    fs.writeFileSync(framePath, SVG(branch));
    return { branch, ok: true, framePath, summary: { score: 3 } };
  });
  return {
    startedAt: "2026-01-01T00:00:00.000Z",
    status: "COMPLETED",
    integrationBranch: "ready-for-morning",
    testCountStart: 5,
    prUrl: "https://github.com/acme/demo/pull/7",
    sonarBefore: { ok: true, measures: { bugs: "4", coverage: "60.0", alert_status: "ERROR" } },
    sonarAfter: { ok: true, measures: { bugs: "0", coverage: "81.5", alert_status: "OK" } },
    cycles: {
      1: {
        branchesChecked: 3,
        mergedBranches: ["agent/ship"],
        excludedBranches: ["agent/<evil>"],
        finalTestCount: 9,
        featureManifests: { total: 2, passed: 2, failed: 0 },
        handoff: { tag: "v0.1.0-rc.1", files: ["/x/handoffs/agent-ship.md"] },
      },
    },
    fixes: [{ cycle: 1, branch: "agent/ship", kind: "TEST", diagnosis: "broken import", attempts: 1 }],
    quarantinedBranches: [{ cycle: 1, branch: "agent/<evil>", reason: "self broken" }],
    escalations: [
      {
        cycle: 1,
        branch: "agent/<evil>",
        classification: "OPPOSITE_PRODUCT_INTENT",
        reason: "<script>alert(1)</script>",
        summary: "needs a human",
        suggestedOptions: ["Keep", "Drop"],
      },
    ],
    recoveries: [{ resumedAt: "2026-01-01T01:00:00.000Z", fromCycle: 1, fromStep: "cycle-1:START" }],
    repeatedStepsAfterRestart: 0,
    branchMedia: frames,
  };
}

test("writeMorningReport writes Markdown, HTML and metrics.json with before/after sections", () => {
  const runsDir = tmp();
  const res = writeMorningReport({ runsDir, runId: "r1", state: sampleState(runsDir), knownSecrets: [] });

  const md = fs.readFileSync(res.mdPath, "utf8");
  assert.match(md, /\| bugs \| 4 \| 0 \|/);
  assert.match(md, /\| coverage \| 60.0 \| 81.5 \|/);
  assert.match(md, /Branches quarantined:\*\* 1/);
  assert.match(md, /Tests \(start -> end\):\*\* 5 -> 9/);
  assert.match(md, /Features verified:\*\* 2\/2/);
  assert.match(md, /pull\/7/);
  assert.match(md, /### Cycle 1 · agent\/<evil>/);
  assert.match(md, /agent-ship\.md/);
  assert.match(md, /\[SVG frame\]\(main-frame-02\.svg\)/);

  const html = fs.readFileSync(res.htmlPath, "utf8");
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.equal(html.match(/<img src="data:image\/svg\+xml;base64,/g).length, 2);
  assert.match(html, /<th>Before<\/th>/);

  const metrics = JSON.parse(fs.readFileSync(res.metricsPath, "utf8"));
  assert.equal(metrics.branchesMerged[0], "agent/ship");
  assert.equal(metrics.testCountEnd, 9);
  assert.equal(metrics.sonar.after.alert_status, "OK");
  assert.equal(metrics.crashRecoveries, 1);
});

test("writeMorningReport stays backwards-compatible and omits the gallery without branchMedia", () => {
  const runsDir = tmp();
  const state = { startedAt: new Date().toISOString(), cycles: {}, fixes: [] };
  const res = writeMorningReport({ runsDir, runId: "r2", state, lessons: [{ content: "lesson A" }] });
  assert.ok(fs.existsSync(res.mdPath) && fs.existsSync(res.htmlPath) && fs.existsSync(res.metricsPath));
  assert.match(res.markdown, /lesson A/);
  assert.doesNotMatch(res.markdown, /Branch Visual Comparison/);
});

test("writeEvidenceManifest writes sorted SHA-256 entries and skips its own file", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "b.txt"), "bravo");
  fs.writeFileSync(path.join(dir, "a.txt"), "alpha");
  fs.writeFileSync(path.join(dir, "other.txt"), "ignored");

  const first = writeEvidenceManifest(dir, { fileFilter: (f) => f !== "other.txt" });
  assert.equal(first.count, 2);
  assert.equal(first.entries[0].file, "a.txt");
  assert.equal(first.entries[0].sha256, sha256("alpha"));
  assert.equal(
    fs.readFileSync(first.manifestPath, "utf8"),
    `${sha256("alpha")}  a.txt\n${sha256("bravo")}  b.txt\n`
  );

  const second = writeEvidenceManifest(dir, { fileFilter: (f) => f !== "other.txt" });
  assert.equal(second.count, 2, "re-running never hashes SHA256SUMS.txt itself");
});

test("captureBranchVisuals returns [] when the repo has no scripts/playtest.js", () => {
  assert.deepEqual(captureBranchVisuals({ repoDir: tmp(), branches: ["main"], outDir: tmp() }), []);
});
