import assert from "node:assert/strict";
import test from "node:test";

import { GatewayUser } from "../src/gateway-user.mjs";
import { createDeviceIdentity, DeviceTokenStore } from "../src/device-identity.mjs";
import { FakeGatewayClient, fakeLogin } from "./helpers.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("connects and runs a turn through the injected client", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saw-gateway-user-"));
  const identity = createDeviceIdentity();
  const tokenStore = new DeviceTokenStore(path.join(directory, "tokens"));
  const user = new GatewayUser({
    route: "https://perf002-default-openclaw-ui.apps.example.com",
    cookie: "session=abc",
    identity,
    tokenStore,
    clientFactory: (options) => new FakeGatewayClient(options),
  });
  const connect = await user.connect(1000);
  assert.ok(connect.seconds >= 0);
  assert.equal(user.client.options.clientBuildId, "dev");
  const turn = await user.runTurn({
    sessionKey: "saw-test-perf002-0",
    message: "SAW_REPLAY=smoke:abc:0\nhello",
    timeoutMs: 1000,
  });
  assert.equal(turn.runId.startsWith("run-"), true);
  assert.equal(turn.toolEvents, 1);
  assert.ok(turn.firstEventSeconds !== null);
  assert.ok(turn.firstAssistantSeconds !== null);
  await user.close();
  assert.equal(user.connected, false);
  assert.equal(typeof fakeLogin, "function");
});
