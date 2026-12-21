# Branch Keeper

**Overnight multi-agent branch integration for parallel AI coding agents — orchestrated by [Omega](https://github.com/future-agi/omega), built and repaired with Tirion, and gated by SonarQube Cloud.**

[![SonarQube Quality Gate](https://sonarcloud.io/api/project_badges/measure?project=3112ik09_branch-keeper&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=3112ik09_branch-keeper)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![Node.js >= 22.18](https://img.shields.io/badge/Node.js-%3E%3D22.18-brightgreen.svg)](https://nodejs.org)

---

## The Problem
Teams now run multiple AI coding agents in parallel on separate branches (`agent/ship`, `agent/visuals`, `agent/waves`). Each branch passes its own tests in isolation — but merged together they clash with Git conflicts, silent semantic breaks, and broken interface contracts.

**Branch Keeper** runs unattended overnight: it discovers parallel branches, ranks merge order by file overlap, integrates sequentially onto `ready-for-morning` (never mutating `main` overnight), enforces `CONTRACTS.md` + `features/*.json` + headless playtests + secret scans + SonarQube, repairs clashes with Tirion (or quarantines unfixable branches with a Decision Card), syncs healthy branches back with per-agent `handoffs/*.md` notes, and delivers an honest Morning Report.

---

## Before vs. After (Official 6h 01m Overnight Shift)

![Before: 4 diverging branches -> After: integrated ready-for-morning](./docs/before-after-branches.svg)

---

## Live Proof & Artifacts (Official 6h 01m Unattended Run)
- **Live Target Game Repo:** [3112ik09/arcade-wave-defender](https://github.com/3112ik09/arcade-wave-defender) (2D Canvas Space Invaders built across `agent/ship`, `agent/visuals`, `agent/waves`)
- **Live Overnight PR:** [arcade-wave-defender #1 (`ready-for-morning -> main`)](https://github.com/3112ik09/arcade-wave-defender/pull/1) (`+881 / -38` lines, `4 -> 40` tests, `7/7` features verified)
- **Official Morning Report:** [Live Interactive Dashboard](https://3112ik09.github.io/branch-keeper/) · [Markdown](./runs/official-6hr-shift-MORNING-REPORT.md) · [JSON Metrics](./runs/official-6hr-shift-metrics.json)
- **Before vs. After Branch Visuals:** [Live Animated Comparison](https://3112ik09.github.io/branch-keeper/) · [4-to-1 Visual](./docs/before-after-branches.svg) *(or regenerate the 1080p MP4 comparison via `./scripts/render-gameplay-videos.sh`)*
- **Full Evidence & Honest Disclosure:** [docs/EVIDENCE.md](./docs/EVIDENCE.md) · [SHA-256 Checksums](./runs/official-6hr-shift-SHA256SUMS.txt)
- **Tirion Build Provenance Logs:** [evidence/tirion-crew/](./evidence/tirion-crew/)

### Official Run Highlights (2 Full 6-Hour Shifts — **12h 02m** Unattended Total)

**Run #1 (`official-6hr-shift` — Full Parallel Build & Conflict Resolution):**
- **Duration:** `361 min` (**6h 01m** unattended: `2026-12-19T16:41:57Z → 22:43:03Z`) · [Report](./runs/official-6hr-shift-MORNING-REPORT.md) · [SHA-256](./runs/official-6hr-shift-SHA256SUMS.txt)
- **Cycles & Tests:** `10 / 10` (`v0.1.0-rc.1` → `v0.10.0-rc.1`), `30` branches checked, tests **`4 → 40`** (+36 added, `0` deleted), `7/7` features verified
- **Conflicts Auto-Repaired (×2):** Cycle 1 `src/sim.js` *(disclosed planted clash)* + Cycle 9 `src/waves.js` *(100% organic live clash)* — 1 attempt each via Tirion
- **Organic Quarantine (×1):** Cycle 7 `agent/waves` caught by pre-flight check (`BRANCH_SELF_BROKEN`) → quarantined with Decision Card while healthy branches still merged
- **Pull-the-Plug Recoveries (×2):** Real `SIGKILL`s at Cycle 3 & Cycle 7 → resumed from atomic checkpoints with **`0` repeated steps**

**Run #2 (`official-6hr-shift-v2` — Live PR Upsert & 2nd Crash-Recovery Shift):**
- **Duration:** `361 min` (**6h 01m** unattended: `2026-12-20T15:02:11Z → 21:02:54Z`) · [Report](./runs/official-6hr-shift-v2-MORNING-REPORT.md) · [SHA-256](./runs/official-6hr-shift-v2-SHA256SUMS.txt)
- **Live GitHub PR Upsert & SonarCloud PR #1:** Auto-updated [arcade-wave-defender #1](https://github.com/3112ik09/arcade-wave-defender/pull/1) live on every green cycle (`10/10` cycles, `0` HTTP errors). SonarCloud Automatic Analysis scanned PR #1 live (`2026-12-20T19:03:32Z`) with Quality Gate **`OK`** (`0` bugs, `0` vulnerabilities, `0` code smells, `0.0%` duplication); note that `v2` logs recorded `NONE` because `src/sonarqube.js` originally queried `main` before `&pullRequest` support was added after Run #2.
- **Pull-the-Plug Recoveries (×2):** Real `SIGKILL`s at Cycle 3 & Cycle 7 → resumed with **`0` repeated steps** (`4/4` total live crash recoveries across both shifts)
- **Security & Quality:** `0` secret leaks across all 20 cycles; SonarQube Cloud Quality Gate **`OK`** on `3112ik09_branch-keeper` (23 modules, 37 tests, `0` open issues, `0.0%` duplication, A/A/A)

**Disclosed Capability Demo (`sonar-gate-demo` — Live SonarQube `ERROR → Tirion Fix → OK` Loop):**
- **Disclosed Planted Bug:** Intentionally added a `javascript:S1764` reliability bug (`value > maxSpeed || value > maxSpeed`) to `agent/ship` (`src/ship.js`) to test the live SonarQube-to-Tirion loop end-to-end on [arcade-wave-defender #1](https://github.com/3112ik09/arcade-wave-defender/pull/1) · [Report](./runs/sonar-gate-demo-MORNING-REPORT.md) · [Log](./runs/sonar-gate-demo.log) · [Metrics](./runs/sonar-gate-demo-metrics.json) · [SHA-256](./runs/sonar-gate-demo-SHA256SUMS.txt)
- **Live Result (`48s`):** SonarCloud PR #1 returned **`ERROR`** (`bugs: 1`) → `Tirion-SonarFixer` fetched the live SonarQube issue, fixed `src/ship.js`, passed `40/40` tests, pushed to `ready-for-morning`, and SonarCloud PR #1 flipped **`ERROR → OK`** (`bugs: 1 → 0`, `SONAR_GATE_REPAIRED` in 1 attempt)

---

## Try It in 10 Seconds (Zero API Keys Needed)

```bash
git clone https://github.com/3112ik09/branch-keeper.git
cd branch-keeper
npm install

# Run all 37 unit tests
npm test

# Run the keyless 2x SIGKILL crash-recovery drill (~5 seconds!)
npm run drill

# Verify SHA-256 checksums of both official 6-hour runs
(cd runs && shasum -a 256 -c official-6hr-shift-SHA256SUMS.txt && shasum -a 256 -c official-6hr-shift-v2-SHA256SUMS.txt)
```

---

## Plug-and-Play CLI (`npx branch-keeper`)

| Command | What It Does |
|---|---|
| `npx branch-keeper init [--repo <dir>]` | Scaffolds `branch-keeper.config.json`, `CONTRACTS.md`, `CODEOWNERS`, and `AGENT_BRANCH_RULE.md` in any repo. |
| `npx branch-keeper watch --repo <dir>` | Watches any Git repo with external agent branches and runs the full integration, verification, quarantine, handoff, and Morning Report pipeline. |
| `npx branch-keeper crew --repo <dir>` | Runs parallel config-driven Tirion builders from `backlog/<agent>.md` in isolated `git worktree` folders + continuous overnight integration. |
| `npx branch-keeper drill` | Zero-API-key 2× `SIGKILL` crash-recovery proof (verifies `0` repeated steps & unique `Branch-Keeper-Step` Git trailers). |
| `npx branch-keeper dashboard` | Launches the 2×2 live terminal monitor. |

---

## Architecture

- **Orchestration (`@future-agi/omega-core`, `omega-sdk`, `omega-memory`):** `ScoutAgent` (overlap-ranked merge order), `DetectiveAgent` (classifies `GIT_CONFLICT` / `SEMANTIC_BREAK` / `OPPOSITE_PRODUCT_INTENT` against `CONTRACTS.md`), `VerifierAgent`, and persistent cross-cycle `OMEGA-MEMORY.md` lessons.
- **Coding & Repair (`Tirion`):** Isolated `git worktree` builders + bounded Fixer for merge conflicts, `INTERFACE_DRIFT` (removed/renamed exports), and red SonarQube gates (`repairSonarGateWithTirion`), plus deterministic `package-lock.json` conflict healing (`healLockfileConflict`), immutable existing-test + `TEST_INTEGRITY_VIOLATION` guards (blocking `.skip`/`.only`/assertionless tests → Quarantine), `sandbox_escape` verification, secret-stripped worker environments, and `tirion secrets scan`.
- **Research-Inspired Sync-Back:** Per-agent `handoffs/<agent>.md` applies the oracle-message coordination pattern from *Passes Alone, Fails Together* ([arXiv:2609.25396](https://arxiv.org/abs/2609.25396)), where passing structured peer-change notes reduced cross-agent interface interference on constructed pairs.
- **Crash Safety:** Atomic temp-file+rename checkpoints (`src/checkpoint.js`), idempotent `Branch-Keeper-Step` Git commit trailers (`src/git-worktree.js`), and wall-clock `maxHours` anchored to `startedAt`.
- **Morning Handover:** Per-cycle SonarQube Cloud gatekeeper (PR-scoped via `&pullRequest=<n>` with 3 AM outage fallback `SONAR_UNAVAILABLE_DEFERRED`), single GitHub PR upsert (`src/github-pr.js`), release-candidate tags (`v0.<N>.0-rc.1`), quarantine-safe sync-back rebasing, per-agent `handoffs/<agent>.md`, animated before/after branch playtests, and `SHA256SUMS.txt`.

---

## AI Tools Used
- **Tirion** *(main build & runtime coding tool)*: Built core Branch Keeper modules (provenance logs in [evidence/tirion-crew/](./evidence/tirion-crew/)), powers parallel worktree builders (`agent/ship`, `agent/visuals`, `agent/waves`), runs the bounded conflict / `INTERFACE_DRIFT` / red-Sonar-gate Fixer, and executes `tirion secrets scan`.
- **Omega (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`)**: Orchestrates `ScoutAgent`, `DetectiveAgent`, and `VerifierAgent` with persistent cross-cycle `OMEGA-MEMORY.md` lessons.
- **Other AI Tools Used Besides Tirion**:
  - **Antigravity** (Google DeepMind agentic IDE): Used for architecture planning, code review, live verification, and test/documentation audits.
  - **Google Gemini** (`gemini-2.5-flash` / `gemini-2.5-pro`) & **Anthropic Claude** (`claude-sonnet-4-20250514`): Underlying LLM providers powering Tirion workers/fixers and Omega agents.

---

## License
MIT — see [LICENSE](./LICENSE).
