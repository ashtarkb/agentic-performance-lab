const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

class OpenClawEngine {
  constructor(script, events, helpers) {
    this.script = script;
    this.events = events;
    this.helpers = helpers;
    const settings = script.config?.openclaw || {};
    if (!settings.config) throw new Error("openclaw.config path is required");
    this.config = JSON.parse(fs.readFileSync(settings.config, "utf8"));
    if (!this.config.users?.length) throw new Error("openclaw config has no users");
    this.credentials = JSON.parse(fs.readFileSync(this.config.credentials_file, "utf8"));
    this.nextUser = 0;
    this.active = { current: 0, peak: 0 };
    this.rowsPath = path.join(this.config.output_dir, "saw-sessions.jsonl");
    this.statePath = path.join(this.config.output_dir, "driver-state.json");
    fs.mkdirSync(this.config.output_dir, { recursive: true });
    fs.writeFileSync(this.rowsPath, "", { mode: 0o600 });
    fs.writeFileSync(
      this.statePath,
      JSON.stringify({ active: 0, peak: 0, completed: 0, failed: 0 }),
      { mode: 0o600 },
    );
    return this;
  }

  emit(events, type, name, value) {
    if (typeof value !== "number" || !Number.isFinite(value)) return;
    events.emit(type, name, value);
  }

  writeRow(row, events = this.events) {
    fs.appendFileSync(this.rowsPath, JSON.stringify(row) + "\n", { mode: 0o600 });
    const state = {
      active: this.active.current,
      peak: this.active.peak,
      completed: 0,
      failed: 0,
    };
    try {
      Object.assign(state, JSON.parse(fs.readFileSync(this.statePath, "utf8")));
    } catch {
      // First row.
    }
    state.active = this.active.current;
    state.peak = this.active.peak;
    if (row.status === "completed") {
      state.completed += 1;
      this.emit(events, "counter", "openclaw.sessions.completed", 1);
    } else {
      state.failed += 1;
      this.emit(events, "counter", "openclaw.sessions.failed", 1);
    }
    fs.writeFileSync(this.statePath, JSON.stringify(state), { mode: 0o600 });
    this.emit(events, "histogram", "openclaw.session.seconds", row.seconds);
    this.emit(events, "histogram", "openclaw.login.seconds", row.login_seconds);
    this.emit(events, "histogram", "openclaw.ws_connect.seconds", row.ws_connect_seconds);
    for (const turn of row.turns || []) {
      this.emit(events, "histogram", "openclaw.run.accepted_seconds", turn.accepted_seconds);
      this.emit(events, "histogram", "openclaw.run.first_event_seconds", turn.first_event_seconds);
      this.emit(events, "histogram", "openclaw.run.first_assistant_seconds", turn.first_assistant_seconds);
      this.emit(events, "histogram", "openclaw.run.seconds", turn.seconds);
      this.emit(events, "counter", "openclaw.tool.events", turn.tool_events || 0);
    }
  }

  createScenario(_scenarioSpec, scenarioEvents) {
    const engine = this;
    // Artillery passes its per-run scenario emitter here. It tracks
    // pending VUs and aggregates custom metrics; the constructor emitter
    // is only a fallback for direct users of this class.
    const events = scenarioEvents || engine.events;
    return async function scenario(context, callback) {
      events.emit("started");
      const index = engine.nextUser;
      engine.nextUser += 1;
      if (index >= engine.config.users.length) {
        callback(new Error("more Artillery VUs than configured users"));
        return;
      }
      const user = engine.config.users[index];
      let contextState = null;
      try {
        const { loadSessions, shuffled, mulberry32 } = await import("./src/replay.mjs");
        const { DeviceTokenStore } = await import("./src/device-identity.mjs");
        const { userContext, runSession } = await import("./src/runner.mjs");
        const sessions = shuffled(
          loadSessions(engine.config.corpus, engine.config.workload),
          engine.config.seed ?? 42,
        );
        let runtimeConfig = engine.config;
        if (engine.config.hooks_module) {
          const hooks = await import(pathToFileURL(engine.config.hooks_module).href);
          runtimeConfig = {
            ...engine.config,
            loginFn: hooks.login,
            clientFactory: hooks.clientFactory,
          };
        }
        const tokenStore = new DeviceTokenStore(
          path.join(engine.config.identity_dir, "tokens"),
        );
        contextState = await userContext(
          user,
          runtimeConfig,
          engine.credentials,
          tokenStore,
        );
        const repetitions = engine.config.repetitions || 1;
        const random = mulberry32((engine.config.seed ?? 42) + index);
        for (let repetition = 0; repetition < repetitions; repetition += 1) {
          const session = sessions[(repetition * engine.config.users.length + index) % sessions.length];
          const result = await runSession({
            user,
            session,
            repetition,
            config: runtimeConfig,
            credentials: engine.credentials,
            tokenStore,
            context: contextState,
            active: engine.active,
            random,
          });
          contextState = result.context;
          engine.writeRow(result.row, events);
        }
        callback(null, context);
      } catch (error) {
        const row = {
          vm: user.name,
          namespace: user.namespace,
          run_key: "",
          session_id: "",
          workload: engine.config.workload || "mixed",
          started_at_utc: new Date().toISOString(),
          finished_at_utc: new Date().toISOString(),
          seconds: 0,
          expected_calls: 0,
          verified_calls: 0,
          verified_tools: 0,
          client_seconds: [],
          turns: [],
          status: "failed",
          error_type: /login|Keycloak|OIDC/i.test(error.message)
            ? "AuthError"
            : error.name || "Error",
          error_message: String(error.message || error)
            .replace(
              /(cookie|authorization|password|token|secret|api[_-]?key)=?[^\s;,"']*/gi,
              "$1=[redacted]",
            )
            .slice(0, 500),
        };
        engine.writeRow(row, events);
        callback(error, context);
      } finally {
        await contextState?.gateway?.close();
      }
    };
  }
}

module.exports = OpenClawEngine;
