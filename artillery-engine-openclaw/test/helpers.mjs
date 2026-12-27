export class FakeGatewayClient {
  constructor(options) {
    this.options = options;
    this.stopped = false;
  }

  start() {
    queueMicrotask(() => this.options.onHelloOk?.({ protocol: 4 }));
  }

  async request(method, params) {
    if (method === "agent") {
      const match = /SAW_REPLAY=[\w.-]+:([0-9a-f]{32}):(\d+)/.exec(params.message);
      const key = match?.[1] || "0".repeat(32);
      const runId = `run-${Math.random().toString(16).slice(2)}`;
      queueMicrotask(() => {
        this.options.onEvent?.({
          event: "agent",
          payload: { runId, stream: "assistant", data: { phase: "start" } },
        });
        this.options.onEvent?.({
          event: "agent",
          payload: { runId, stream: "tool", data: { phase: "end" } },
        });
      });
      this.lastKey = key;
      return { runId, acceptedAt: new Date().toISOString() };
    }
    if (method === "agent.wait") {
      return {
        status: "ok",
        terminalReply: { text: `SAW_DONE_${this.lastKey}_0_OK` },
      };
    }
    throw new Error(`unexpected method ${method}`);
  }

  async stopAndWait() {
    this.stopped = true;
  }

  stop() {
    this.stopped = true;
  }
}

export const fakeLogin = async () => ({ cookie: "session=test", finalUrl: "https://saw.test/" });
