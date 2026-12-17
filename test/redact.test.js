import test from "node:test";
import assert from "node:assert/strict";
import { redactSecrets } from "../src/security/redact.js";

test("redacts explicit known secret values", () => {
  const fakeSecret = "super-secret-custom-token-987654";
  const output = redactSecrets(`Auth header used ${fakeSecret} on retry`, [fakeSecret]);
  assert.equal(output, "Auth header used [REDACTED] on retry");
});

test("redacts common provider token patterns and git URL credentials", () => {
  const sample = [
    "key1=AIzaSyD1234567890abcdefghijklmnopqrstuv",
    "key2=sk-ant-api03-abcdef1234567890",
    "gh=github_pat_11ABCDEF0123456789_xyz",
    "sonar=sqp_0123456789abcdef0123456789abcdef01234567",
    "remote=https://x-access-token:ghp_1234567890abcdefghij12345@github.com/org/repo.git",
  ].join(" ");

  const scrubbed = redactSecrets(sample);
  assert.ok(!scrubbed.includes("AIzaSyD"));
  assert.ok(!scrubbed.includes("sk-ant-"));
  assert.ok(!scrubbed.includes("github_pat_"));
  assert.ok(!scrubbed.includes("sqp_"));
  assert.ok(!scrubbed.includes("ghp_"));
  assert.ok(scrubbed.includes("https://[REDACTED]@github.com/org/repo.git"));
});
