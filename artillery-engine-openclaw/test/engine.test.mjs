import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const Engine = require("../index.cjs");
const here = path.dirname(fileURLToPath(import.meta.url));

test("Artillery engine runs one virtual user and emits metrics", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saw-engine-"));
  const corpus = path.join(directory, "replay.json");
  fs.writeFileSync(
    corpus,
    JSON.stringify({
      sessions: [
        {
          session_id: "smoke",
          workload: "research_deep_search",
          user_prompt: "hello",
          turns: [{ tool_calls: [] }],
        },
      ],
    }),
  );
  const credentials = path.join(directory, "credentials.json");
  fs.writeFileSync(credentials, JSON.stringify({ perf002: "secret" }), { mode: 0o600 });
  const config = {
    run_id: "engine-test",
    corpus,
    credentials_file: credentials,
    output_dir: path.join(directory, "out"),
    identity_dir: path.join(directory, "identity"),
    users: [{ name: "perf002", namespace: "saw-perf002", route: "https://saw.test" }],
    workload: "mixed",
    concurrency: 1,
    repetitions: 1,
    seed: 42,
    think_time_seconds: 0,
    session_timeout_seconds: 5,
    login_timeout_seconds: 1,
    connect_timeout_seconds: 1,
    hooks_module: path.join(here, "hooks.mjs"),
  };
  const configPath = path.join(directory, "config.json");
  fs.writeFileSync(configPath, JSON.stringify(config));
  const constructorMetrics = [];
  const scenarioMetrics = [];
  const engine = new Engine(
    { config: { openclaw: { config: configPath } } },
    { emit: (...args) => constructorMetrics.push(args) },
    {},
  );
  await new Promise((resolve, reject) => {
    engine
      .createScenario({}, { emit: (...args) => scenarioMetrics.push(args) })(
        {},
        (error) => (error ? reject(error) : resolve()),
      );
  });
  const rows = fs
    .readFileSync(path.join(config.output_dir, "saw-sessions.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "completed");
  assert.equal(constructorMetrics.length, 0);
  assert.ok(scenarioMetrics.some(([event]) => event === "started"));
  assert.ok(
    scenarioMetrics.some(
      ([type, name]) => type === "counter" && name === "openclaw.sessions.completed",
    ),
  );
  assert.ok(
    scenarioMetrics.some(
      ([type, name]) => type === "histogram" && name === "openclaw.run.seconds",
    ),
  );
});
