#!/usr/bin/env node
import { parseCliArgs } from "./cli-args.js";
import { runCrew } from "./crew-runner.js";

await runCrew(parseCliArgs(process.argv.slice(2)).opts);
