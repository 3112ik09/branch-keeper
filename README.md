# Branch Keeper

**Night-shift multi-agent integration crew built with Tirion + SonarQube and orchestrated on Omega.**

When multiple AI coding agents (Claude + Gemini) work in parallel across separate `git worktree` branches, individual branches pass in isolation — yet break each other when combined (both via Git merge conflicts and silent semantic breakages).

**Branch Keeper** runs unattended overnight on **Omega** (`@future-agi/omega-*`):
1. **Scout Agent:** Discovers new commits across parallel agent branches and determines a safe integration order.
2. **Integrator & Detective Agent:** Merges branches one by one into `ready-for-morning` and runs tests after every step to catch both text conflicts and silent cross-branch regressions.
3. **Fixer Worker (`tirion --prompt`):** Repairs broken merges and safe SonarQube issues (up to 3 bounded attempts, never deleting or weakening tests).
4. **Quality Gate & Crash Recovery:** Checkpoints every step to disk (survives mid-run crashes without repeating finished steps), verifies SonarQube Cloud quality gate, updates a single PR to `main`, and generates the **Morning Report**.

## Quick Start

```bash
cp .env.example .env
npm test
```

## License

MIT
