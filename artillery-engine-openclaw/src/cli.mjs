#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

import { run } from "./runner.mjs";
import { summarize } from "./summary.mjs";

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function usage() {
  console.error("usage: cli.mjs run --config FILE | cli.mjs summarize --config FILE");
  process.exit(2);
}

const [command, ...args] = process.argv.slice(2);
if (!command) usage();
const configIndex = args.indexOf("--config");
if (configIndex < 0 || !args[configIndex + 1]) usage();
const config = readJson(args[configIndex + 1]);

if (command === "run") {
  const summary = await run(config);
  process.stdout.write(JSON.dumps(summary, null, 2) + "\n");
} else if (command === "summarize") {
  const rowsPath = path.join(config.output_dir, "saw-sessions.jsonl");
  const rows = fs.existsSync(rowsPath)
    ? fs.readFileSync(rowsPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : [];
  const statePath = path.join(config.output_dir, "driver-state.json");
  const state = fs.existsSync(statePath)
    ? JSON.parse(fs.readFileSync(statePath, "utf8"))
    : {};
  const startedAt = rows[0]?.started_at_utc || new Date().toISOString();
  const finishedAt = rows
    .map((row) => Date.parse(row.finished_at_utc || ""))
    .filter((value) => Number.isFinite(value))
    .reduce((max, value) => Math.max(max, value), Date.parse(startedAt));
  const startedSeconds = Math.max(0, (finishedAt - Date.parse(startedAt)) / 1000);
  const summary = summarize({
    runId: config.run_id,
    rows,
    users: config.users.length,
    repetitions: config.repetitions || 1,
    concurrency: config.concurrency || config.users.length,
    startedAt,
    startedSeconds,
    active: state.active || 0,
    peak: state.peak || 0,
  });
  fs.writeFileSync(
    path.join(config.output_dir, "saw-load.json"),
    JSON.stringify(summary, null, 2) + "\n",
  );
  process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
} else {
  usage();
}
