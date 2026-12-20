# Branch Keeper — Official 6-Hour Overnight Shift Evidence Pack

> Every metric below is pulled directly from our tamper-evident logs (`runs/official-6hr-shift*`) and verified by `runs/official-6hr-shift-SHA256SUMS.txt`.

---

## 1. Official Unattended Run Summary (`official-6hr-shift`)

| Field | Verified Value | Source Artifact |
|---|---|---|
| **Target Repository** | [3112ik09/arcade-wave-defender](https://github.com/3112ik09/arcade-wave-defender) | [PR #1 (`ready-for-morning -> main`)](https://github.com/3112ik09/arcade-wave-defender/pull/1) |
| **Started (UTC)** | `2026-12-19T16:41:57.712Z` | [official-6hr-shift-metrics.json](../runs/official-6hr-shift-metrics.json) |
| **Finished (UTC)** | `2026-12-19T22:43:03.840Z` | [official-6hr-shift-metrics.json](../runs/official-6hr-shift-metrics.json) |
| **Unattended Duration** | **`361 min` (6 hours 1 minute)** | [official-6hr-shift.log](../runs/official-6hr-shift.log) |
| **Cycles Completed** | **`10 / 10`** (`v0.1.0-rc.1` → `v0.10.0-rc.1`) | [official-6hr-shift-MORNING-REPORT.md](../runs/official-6hr-shift-MORNING-REPORT.md) |
| **Branches Checked** | **`30`** (3 parallel Claude + Gemini agents × 10 cycles) | [official-6hr-shift-metrics.json](../runs/official-6hr-shift-metrics.json) |
| **Tests (Start → End)** | **`4 → 40`** (+36 new tests added, `0` deleted) | [official-6hr-shift-metrics.json](../runs/official-6hr-shift-metrics.json) |
| **Feature Manifests Verified** | **`7 / 7`** (`features/{ship,visuals,waves}.json`) | [official-6hr-shift-MORNING-REPORT.md](../runs/official-6hr-shift-MORNING-REPORT.md) |
| **Integrated Diff (`main..ready-for-morning`)** | **`10 files changed, +881 / -38`** (`playtest score 50 → 140`) | [official-6hr-shift-MORNING-REPORT.md](../runs/official-6hr-shift-MORNING-REPORT.md) |
| **Cross-Branch Conflicts Fixed (Tirion)** | **`2`** (1 attempt each) | [official-6hr-shift.log](../runs/official-6hr-shift.log) |
| **Branches Quarantined (Decision Card)** | **`1`** (`Cycle 7 · agent/waves · BRANCH_SELF_BROKEN`) | [official-6hr-shift-MORNING-REPORT.md](../runs/official-6hr-shift-MORNING-REPORT.md) |
| **Live `SIGKILL` Crash Recoveries** | **`2`** (`Cycle 3` & `Cycle 7`, **`0` repeated steps**) | [official-6hr-shift.log](../runs/official-6hr-shift.log) |
| **Pre-Push Secret Scan (`tirion secrets scan`)** | **`PASSED (0 leaks)`** across all 10 cycles | [official-6hr-shift.log](../runs/official-6hr-shift.log) |
| **SonarQube Cloud (`3112ik09_branch-keeper`)** | **Quality Gate `OK`** (`0` open issues, `0.0%` dup, A/A/A) | [SonarQube Cloud](https://sonarcloud.io/project/overview?id=3112ik09_branch-keeper) |

---

## 2. Honest Disclosure: Planted vs. Organic Events

We separate intentional test scenarios from organic overnight events transparently:

1. **Planted on purpose (Cycle 1):**
   - `agent/ship` (`+5` twin-laser bonus) and `agent/waves` (`+10` diver bonus) both edited the enemy-defeat scoring block in `src/sim.js` so Cycle 1 would guarantee a real `GIT_CONFLICT`.
   - **Outcome:** Omega Scout ranked `agent/visuals` first (`0` overlap), caught `GIT_CONFLICT` on `agent/waves`, Omega Detective diagnosed it, and Tirion Fixer resolved it in **1 attempt**, preserving both bonuses (`7/7` features verified).
2. **100% Organic Live Overnight Events (NOT planted):**
   - **Cycle 7 (`agent/waves`, `BRANCH_SELF_BROKEN`):** During live backlog building, `agent/waves` committed code that failed its own `npm test`. Branch Keeper's pre-flight isolation check caught it *before* merging, quarantined it cleanly with a Decision Card, and still integrated `agent/visuals` and `agent/ship`.
   - **Cycle 9 (`agent/visuals`, `GIT_CONFLICT` on `src/waves.js`):** Parallel Tirion builders organically collided on `src/waves.js` at ~3:30 AM IST. Omega Detective diagnosed the collision and Tirion Fixer resolved it in **1 attempt** with all tests passing.
3. **2 Live Pull-the-Plug `SIGKILL` Chaos Tests:**
   - Fired by `scripts/run-overnight-shift.mjs` at `Cycle 3` (`18:02:10Z`, resumed from `TIRION_CALL_7`) and `Cycle 7` (`20:42:21Z`, resumed from `TIRION_CALL_22`) — both resumed cleanly with **`0` repeated steps**.
4. **Honest Operational Note (GitHub PR Scope):**
   - `git push ready-for-morning` succeeded on all 10 cycles (`GIT_PUSH: OK`), while `GITHUB_PR` returned HTTP 403 overnight because the fine-grained `GITHUB_TOKEN` had `Contents: Read & Write` without `Pull requests: Read & Write`. After the shift finished, [PR #1](https://github.com/3112ik09/arcade-wave-defender/pull/1) was opened from the exact overnight `ready-for-morning` branch via `gh pr create`.

---

## 3. Tirion Build Provenance (Built with Tirion)

Core Branch Keeper milestones were built directly via **Tirion** (`tirion --mode build`) with raw redacted session logs committed under `evidence/tirion-crew/`:

- [step2-cli-and-drill.log](../evidence/tirion-crew/step2-cli-and-drill.log) (`sess_b0698c8fe3900b73`) — CLI (`bin/branch-keeper.js`), N-agent config, `Branch-Keeper-Step` trailers, 2× `SIGKILL` `npm run drill`
- [step3-guardrails.log](../evidence/tirion-crew/step3-guardrails.log) (`sess_313a403156017ea3`) — `CONTRACTS.md`, `features/*.json`, pre-flight quarantine, anti-cheating & `sandbox_escape` guards
- [step4-sonar-pr-handoffs.log](../evidence/tirion-crew/step4-sonar-pr-handoffs.log) (`sess_b6a123333383bde7`) — Per-cycle SonarQube gatekeeper + 3 AM outage fallback, single PR upsert, quarantine-safe handoffs
- [step6-reporter-and-evidence.log](../evidence/tirion-crew/step6-reporter-and-evidence.log) (`sess_cd9a924235f63c4e`) — Morning Report (Markdown + HTML + `metrics.json`), before/after branch visuals, `SHA256SUMS.txt`

---

## 4. Verify Yourself in 10 Seconds (Zero API Keys Required)

```bash
# 1. Run all 30 unit tests
npm test

# 2. Run the keyless 2x SIGKILL crash-recovery drill (~5s)
npm run drill

# 3. Verify tamper-evident SHA-256 checksums of the official 6-hour run
(cd runs && shasum -a 256 -c official-6hr-shift-SHA256SUMS.txt)
```
