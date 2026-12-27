import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { run } from "../src/runner.mjs";
import { FakeGatewayClient, fakeLogin } from "./helpers.mjs";

function fixture(directory) {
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
  return {
    run_id: "test-run",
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
    clientFactory: (options) => new FakeGatewayClient(options),
    loginFn: fakeLogin,
  };
}

test("runs a full session and writes public artifacts without secrets", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saw-runner-"));
  const config = fixture(directory);
  const summary = await run(config);
  assert.equal(summary.status, "completed");
  assert.equal(summary.completed, 1);
  assert.equal(summary.verified_calls, 1);
  assert.equal(summary.verified_tools, 0);
  assert.ok(summary.latency_p95_seconds >= 0);
  assert.ok(summary.user_path_seconds.login.p95 >= 0);
  const sessions = fs.readFileSync(path.join(config.output_dir, "saw-sessions.jsonl"), "utf8");
  assert.match(sessions, /"status":"completed"/);
  assert.doesNotMatch(sessions, /secret|session=test/);
  const load = JSON.parse(fs.readFileSync(path.join(config.output_dir, "saw-load.json"), "utf8"));
  assert.equal(load.completed_sessions, 1);
});

test("records authentication failures", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saw-runner-"));
  const config = fixture(directory);
  config.loginFn = async () => {
    throw new Error("Keycloak rejected the credentials");
  };
  const summary = await run(config);
  assert.equal(summary.status, "failed");
  assert.equal(summary.auth_failures, 1);
  const row = JSON.parse(
    fs.readFileSync(path.join(config.output_dir, "saw-sessions.jsonl"), "utf8").trim(),
  );
  assert.equal(row.error_type, "AuthError");
});
