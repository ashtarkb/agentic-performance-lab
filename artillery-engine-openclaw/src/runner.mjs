import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";

import { loadOrCreateDeviceIdentity, DeviceTokenStore } from "./device-identity.mjs";
import { GatewayUser } from "./gateway-user.mjs";
import { login } from "./login.mjs";
import {
  containsMarker,
  events,
  loadSessions,
  markerFor,
  mulberry32,
  promptFor,
  shuffled,
  verifiedCounts,
} from "./replay.mjs";
import { summarize } from "./summary.mjs";

function utcNow() {
  return new Date().toISOString();
}

function safeErrorMessage(error) {
  let text = String(error?.message || error || "");
  text = text.replace(
    /(cookie|authorization|password|token|secret|api[_-]?key)=?[^\s;,"']*/gi,
    "$1=[redacted]",
  );
  return text.slice(0, 500);
}

function thinkSeconds(value, random = Math.random) {
  if (Array.isArray(value)) {
    const [low, high] = value;
    return low + random() * (high - low);
  }
  return typeof value === "number" ? value : 0;
}

async function userContext(user, config, credentials, tokenStore) {
  const identity = loadOrCreateDeviceIdentity(
    path.join(config.identity_dir, `${user.name}.json`),
  );
  const loginStarted = performance.now();
  const loginFn = config.loginFn || login;
  const { cookie } = await loginFn({
    route: user.route,
    username: user.name,
    password: credentials[user.name],
    caPath: config.ca_path || "",
    timeoutMs: (config.login_timeout_seconds || 30) * 1000,
  });
  const loginSeconds = (performance.now() - loginStarted) / 1000;
  const gateway = new GatewayUser({
    route: user.route,
    cookie,
    identity,
    tokenStore,
    clientName: config.client_name,
    mode: config.client_mode,
    scopes: config.scopes,
    caps: config.caps,
    logger: config.logger,
    clientFactory: config.clientFactory,
  });
  try {
    const connect = await gateway.connect((config.connect_timeout_seconds || 30) * 1000);
    return { identity, gateway, loginSeconds, wsConnectSeconds: connect.seconds };
  } catch (error) {
    await gateway.close();
    throw error;
  }
}

async function runSession({ user, session, repetition, config, credentials, tokenStore, context, active, random = Math.random }) {
  const key = crypto.randomBytes(16).toString("hex");
  const startedAt = utcNow();
  const started = performance.now();
  const row = {
    vm: user.name,
    namespace: user.namespace,
    run_key: key,
    session_id: session.session_id,
    workload: session.workload,
    repetition,
    started_at_utc: startedAt,
    expected_calls: session.turns.length,
    verified_calls: 0,
    verified_tools: 0,
    client_seconds: [],
    turns: [],
    status: "failed",
  };
  let gateway = context?.gateway;
  let ownsContext = false;
  try {
    if (!context) {
      const created = await userContext(user, config, credentials, tokenStore);
      context = created;
      gateway = created.gateway;
      ownsContext = true;
    }
    row.login_seconds = context.loginSeconds;
    row.ws_connect_seconds = context.wsConnectSeconds;
    for (const { event, end } of events(session)) {
      const prompt = promptFor(session.session_id, key, event.turn_index, event.content);
      const turnStarted = performance.now();
      active.current += 1;
      active.peak = Math.max(active.peak, active.current);
      let result;
      try {
        result = await gateway.runTurn({
          sessionKey: `saw-${config.run_id}-${user.name}-${repetition}`,
          message: prompt,
          timeoutMs: (config.session_timeout_seconds || 900) * 1000,
        });
      } finally {
        active.current -= 1;
      }
      if (!containsMarker(result.result, markerFor(key, end))) {
        throw new Error("missing completion receipt");
      }
      const counts = verifiedCounts(session, event.turn_index, end);
      row.client_seconds.push(result.seconds);
      row.verified_calls += counts.calls;
      row.verified_tools += counts.tools;
      row.turns.push({
        turn_index: event.turn_index,
        seconds: result.seconds,
        accepted_seconds: result.acceptedSeconds,
        first_event_seconds: result.firstEventSeconds,
        first_assistant_seconds: result.firstAssistantSeconds,
        first_tool_seconds: result.firstToolSeconds,
        tool_events: result.toolEvents,
        assistant_events: result.assistantEvents,
        wall_seconds: (performance.now() - turnStarted) / 1000,
      });
      const pause = thinkSeconds(config.think_time_seconds, random);
      if (pause > 0) await sleep(pause * 1000);
    }
    row.status = "completed";
  } catch (error) {
    row.error_type = error.name === "AbortError" ? "TimeoutError" : error.name || "Error";
    if (error.message === "missing completion receipt") row.error_type = "ValueError";
    if (error.message === "agent run timed out") row.error_type = "TimeoutError";
    if (/login|Keycloak|OIDC/i.test(error.message)) row.error_type = "AuthError";
    row.error_message = safeErrorMessage(error);
    if (error.code) row.error_code = String(error.code).slice(0, 100);
  } finally {
    row.reconnects = gateway?.reconnects || 0;
    row.sequence_gaps = gateway?.sequenceGaps || 0;
    if (ownsContext) await gateway?.close();
  }
  row.seconds = (performance.now() - started) / 1000;
  row.finished_at_utc = utcNow();
  return { row, context };
}

function readCredentials(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export async function run(config) {
  const startedAt = utcNow();
  const started = performance.now();
  const sessions = shuffled(loadSessions(config.corpus, config.workload), config.seed ?? 42);
  if (!sessions.length) throw new Error("no replay sessions match the workload");
  if (!config.users?.length) throw new Error("no users supplied");
  const credentials = readCredentials(config.credentials_file);
  fs.mkdirSync(config.output_dir, { recursive: true });
  fs.mkdirSync(config.identity_dir, { recursive: true, mode: 0o700 });
  const tokenStore = new DeviceTokenStore(path.join(config.identity_dir, "tokens"));
  const rows = [];
  const active = { current: 0, peak: 0 };
  const stream = fs.createWriteStream(path.join(config.output_dir, "saw-sessions.jsonl"), {
    flags: "w",
    mode: 0o600,
  });
  const repetitions = config.repetitions || 1;
  const concurrency = Math.max(1, Math.min(config.concurrency || config.users.length, config.users.length));
  let nextUser = 0;

  async function worker() {
    while (true) {
      const index = nextUser;
      nextUser += 1;
      if (index >= config.users.length) return;
      const user = config.users[index];
      const random = mulberry32((config.seed ?? 42) + index);
      let context = null;
      try {
        context = await userContext(user, config, credentials, tokenStore);
        for (let repetition = 0; repetition < repetitions; repetition += 1) {
          const session = sessions[(repetition * config.users.length + index) % sessions.length];
          const result = await runSession({
            user,
            session,
            repetition,
            config,
            credentials,
            tokenStore,
            context,
            active,
            random,
          });
          context = result.context;
          rows.push(result.row);
          stream.write(JSON.stringify(result.row) + "\n");
        }
      } catch (error) {
        const row = {
          vm: user.name,
          namespace: user.namespace,
          run_key: "",
          session_id: "",
          workload: config.workload || "mixed",
          started_at_utc: startedAt,
          finished_at_utc: utcNow(),
          seconds: 0,
          expected_calls: 0,
          verified_calls: 0,
          verified_tools: 0,
          client_seconds: [],
          turns: [],
          status: "failed",
          error_type: /login|Keycloak|OIDC/i.test(error.message) ? "AuthError" : error.name || "Error",
          error_message: safeErrorMessage(error),
        };
        rows.push(row);
        stream.write(JSON.stringify(row) + "\n");
      } finally {
        await context?.gateway?.close();
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  } finally {
    await new Promise((resolve, reject) => {
      stream.end(resolve);
      stream.on("error", reject);
    });
  }
  const summary = summarize({
    runId: config.run_id,
    rows,
    users: config.users.length,
    repetitions,
    concurrency,
    startedAt,
    startedSeconds: (performance.now() - started) / 1000,
    active: active.current,
    peak: active.peak,
  });
  fs.writeFileSync(
    path.join(config.output_dir, "saw-load.json"),
    JSON.stringify(summary, null, 2) + "\n",
    { mode: 0o600 },
  );
  return summary;
}

export { runSession, userContext, thinkSeconds };
