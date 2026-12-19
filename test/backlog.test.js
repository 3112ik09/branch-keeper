import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadBacklogTasksForCycle, parseBacklogTasks } from "../src/backlog.js";

test("parseBacklogTasks extracts unchecked and checked checklist items", () => {
  const md = "# Backlog\n- [ ] Add shield bar\n- [x] Add dash\nPlain line\n";
  assert.deepEqual(parseBacklogTasks(md), ["Add shield bar", "Add dash"]);
});

test("loadBacklogTasksForCycle returns null without backlog/, [] on cycle 1, and agent tasks on cycle 2+", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bk-backlog-"));
  const agents = [
    { id: "ship", branch: "agent/ship", model: "anthropic:claude-sonnet-4-5" },
    { id: "visuals", branch: "agent/visuals", model: "google:gemini-3.5-flash-lite" },
  ];

  assert.equal(loadBacklogTasksForCycle(tmp, agents, 1), null);

  fs.mkdirSync(path.join(tmp, "backlog"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "backlog", "ship.md"), "- [ ] Task S1\n- [ ] Task S2\n");
  fs.writeFileSync(path.join(tmp, "backlog", "visuals.md"), "- [ ] Task V1\n");

  assert.deepEqual(loadBacklogTasksForCycle(tmp, agents, 1), []);
  const c2 = loadBacklogTasksForCycle(tmp, agents, 2);
  assert.equal(c2.length, 2);
  assert.equal(c2[0].provider, "anthropic");
  assert.match(c2[0].task, /Task S1/);
  assert.equal(c2[1].provider, "google");
  assert.match(c2[1].task, /Task V1/);

  const c3 = loadBacklogTasksForCycle(tmp, agents, 3);
  assert.equal(c3.length, 1);
  assert.match(c3[0].task, /Task S2/);

  fs.rmSync(tmp, { recursive: true, force: true });
});
