import crypto from "node:crypto";
import { performance } from "node:perf_hooks";

import { publicKeyRawBase64UrlFromPem, signDevicePayload } from "./device-identity.mjs";

// Kept as literals so local unit tests can inject a fake client without
// installing the OpenClaw packages. Real runs load the official constants.
const DEFAULT_CLIENT_NAME = "openclaw-control-ui";
const DEFAULT_MODE = "ui";
const PROTOCOL_VERSION = 4;
const GATEWAY_CLIENT_CAPS = {
  SESSION_SCOPED_EVENTS: "session-scoped-events",
  SESSION_SCOPED_STREAM_DELTAS: "session-scoped-stream-deltas",
  TOOL_EVENTS: "tool-events",
  USAGE_REFRESHING: "usage-refreshing",
};

const DEFAULT_SCOPES = [
  "operator.read",
  "operator.write",
  "operator.approvals",
  "operator.questions",
];

const DEFAULT_CAPS = [
  GATEWAY_CLIENT_CAPS.TOOL_EVENTS,
  GATEWAY_CLIENT_CAPS.SESSION_SCOPED_EVENTS,
  GATEWAY_CLIENT_CAPS.SESSION_SCOPED_STREAM_DELTAS,
  GATEWAY_CLIENT_CAPS.USAGE_REFRESHING,
];

function wsUrl(route) {
  const url = new URL(route);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}

export class GatewayUser {
  constructor({
    route,
    cookie,
    identity,
    tokenStore,
    clientName = DEFAULT_CLIENT_NAME,
    clientBuildId = "dev",
    mode = DEFAULT_MODE,
    scopes = DEFAULT_SCOPES,
    caps = DEFAULT_CAPS,
    logger = () => {},
    clientFactory = null,
  }) {
    this.route = route;
    this.cookie = cookie;
    this.identity = identity;
    this.tokenStore = tokenStore;
    this.clientName = clientName;
    this.clientBuildId = clientBuildId;
    this.mode = mode;
    this.scopes = scopes;
    this.caps = caps;
    this.logger = logger;
    this.clientFactory = clientFactory;
    this.client = null;
    this.activeRuns = new Map();
    this.pendingEvents = [];
    this.connected = false;
    this.reconnects = 0;
    this.sequenceGaps = 0;
  }

  hostDeps() {
    return {
      loadOrCreateDeviceIdentity: () => this.identity,
      signDevicePayload,
      publicKeyRawBase64UrlFromPem,
      loadDeviceAuthToken: ({ deviceId, role }) => this.tokenStore.load({ deviceId, role }),
      storeDeviceAuthToken: (record) => this.tokenStore.store(record),
      clearDeviceAuthToken: (record) => this.tokenStore.clear(record),
      logDebug: (message) => this.logger("debug", message),
      logError: (message) => this.logger("error", message),
    };
  }

  async connect(timeoutMs = 30000) {
    const started = performance.now();
    let resolveHello;
    let rejectHello;
    const hello = new Promise((resolve, reject) => {
      resolveHello = resolve;
      rejectHello = reject;
    });
    let createClient = this.clientFactory;
    if (!createClient) {
      const { GatewayClient } = await import("@openclaw/gateway-client");
      createClient = (options) => new GatewayClient(options);
    }
    this.client = createClient({
      url: wsUrl(this.route),
      origin: this.route,
      edgeAuthHeaders: { Cookie: this.cookie },
      deviceIdentity: this.identity,
      hostDeps: this.hostDeps(),
      clientName: this.clientName,
      clientBuildId: this.clientBuildId,
      clientDisplayName: "SAW load driver",
      clientVersion: "0.1.0",
      mode: this.mode,
      role: "operator",
      scopes: this.scopes,
      caps: this.caps,
      minProtocol: PROTOCOL_VERSION,
      maxProtocol: PROTOCOL_VERSION,
      onHelloOk: (payload) => {
        this.connected = true;
        resolveHello(payload);
      },
      onConnectError: (error) => rejectHello(error),
      onClose: () => {
        if (this.connected) this.reconnects += 1;
        this.connected = false;
      },
      onGap: () => {
        this.sequenceGaps += 1;
      },
      onEvent: (event) => this.recordEvent(event),
    });
    this.client.start();
    let timer;
    try {
      await Promise.race([
        hello,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("Gateway connect timed out")), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    return { seconds: (performance.now() - started) / 1000 };
  }

  recordEvent(event) {
    if (event?.event !== "agent") return;
    const payload = event.payload || {};
    const run = this.activeRuns.get(payload.runId);
    if (!run) {
      this.pendingEvents.push(event);
      if (this.pendingEvents.length > 1000) this.pendingEvents.shift();
      return;
    }
    this.applyEvent(run, payload);
  }

  applyEvent(run, payload) {
    const elapsed = (performance.now() - run.started) / 1000;
    if (run.firstEventSeconds === null) run.firstEventSeconds = elapsed;
    if (payload.stream === "tool") {
      run.toolEvents += 1;
      if (run.firstToolSeconds === null) run.firstToolSeconds = elapsed;
    }
    if (payload.stream === "assistant") {
      run.assistantEvents += 1;
      if (run.firstAssistantSeconds === null) run.firstAssistantSeconds = elapsed;
    }
    run.events.push({
      stream: payload.stream,
      phase: payload.data?.phase,
      seconds: elapsed,
    });
  }

  async runTurn({ sessionKey, message, agentId = "main", timeoutMs = 900000 }) {
    if (!this.client || !this.connected) throw new Error("Gateway is not connected");
    const started = performance.now();
    const run = {
      started,
      firstEventSeconds: null,
      firstToolSeconds: null,
      firstAssistantSeconds: null,
      toolEvents: 0,
      assistantEvents: 0,
      events: [],
    };
    const accepted = await this.client.request("agent", {
      message,
      agentId,
      sessionKey,
      idempotencyKey: crypto.randomUUID(),
    });
    const runId = accepted?.runId;
    if (!runId) throw new Error("agent RPC returned no runId");
    this.activeRuns.set(runId, run);
    const pending = this.pendingEvents.filter((event) => event.payload?.runId === runId);
    this.pendingEvents = this.pendingEvents.filter((event) => event.payload?.runId !== runId);
    for (const event of pending) this.applyEvent(run, event.payload);
    const acceptedSeconds = (performance.now() - started) / 1000;
    let result;
    try {
      while (true) {
        const remaining = timeoutMs - (performance.now() - started);
        if (remaining <= 0) throw new Error("agent run timed out");
        const waitMs = Math.max(1, Math.floor(Math.min(30000, remaining)));
        result = await this.client.request(
          "agent.wait",
          { runId, timeoutMs: waitMs },
          { timeoutMs: waitMs + 5000 },
        );
        if (result?.status === "pending" || result?.status === "timeout") continue;
        break;
      }
    } finally {
      this.activeRuns.delete(runId);
    }
    const seconds = (performance.now() - started) / 1000;
    if (result?.status !== "ok") {
      const detail = result?.error || result?.stopReason || result?.status || "unknown";
      throw new Error(`agent run failed: ${detail}`);
    }
    return {
      runId,
      result,
      acceptedSeconds,
      seconds,
      firstEventSeconds: run.firstEventSeconds,
      firstToolSeconds: run.firstToolSeconds,
      firstAssistantSeconds: run.firstAssistantSeconds,
      toolEvents: run.toolEvents,
      assistantEvents: run.assistantEvents,
      events: run.events,
    };
  }

  async close() {
    if (!this.client) return;
    await this.client.stopAndWait({ timeoutMs: 5000 }).catch(() => this.client.stop());
    this.client = null;
    this.connected = false;
  }
}

export { DEFAULT_SCOPES, DEFAULT_CAPS, wsUrl };
