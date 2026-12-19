const VALUE_FLAGS = {
  "--cycles": ["maxCycles", Number],
  "--interval-minutes": ["syncEveryMinutes", Number],
  "--run-id": ["runId", String],
  "--target-repo": ["targetRepoPath", String],
  "--repo": ["targetRepoPath", String],
  "--simulate-crash-at": ["simulateCrashAt", String],
};

const BOOLEAN_FLAGS = {
  "--reset-demo": "resetDemo",
  "--push-remote": "pushRemote",
  "--force": "force",
};

/**
 * Parses Branch Keeper CLI flags into config-style options (plus bare positionals).
 * Unknown flags and value flags missing their value are ignored.
 * @param {string[]} argv
 * @returns {{ opts: Record<string, any>, positionals: string[] }}
 */
export function parseCliArgs(argv) {
  const opts = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (BOOLEAN_FLAGS[arg]) {
      opts[BOOLEAN_FLAGS[arg]] = true;
    } else if (VALUE_FLAGS[arg] && argv[i + 1] !== undefined) {
      const [key, convert] = VALUE_FLAGS[arg];
      opts[key] = convert(argv[++i]);
    } else if (!arg.startsWith("-")) {
      positionals.push(arg);
    }
  }
  return { opts, positionals };
}
