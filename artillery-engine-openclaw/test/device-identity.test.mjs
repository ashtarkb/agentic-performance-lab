import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createDeviceIdentity,
  deviceIdForPublicKey,
  loadOrCreateDeviceIdentity,
  publicKeyRawBase64UrlFromPem,
  signDevicePayload,
} from "../src/device-identity.mjs";
import crypto from "node:crypto";

test("device identity is stable, signed and private", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saw-identity-"));
  const file = path.join(directory, "perf002.json");
  const first = loadOrCreateDeviceIdentity(file);
  const second = loadOrCreateDeviceIdentity(file);
  assert.deepEqual(second, first);
  assert.match(first.deviceId, /^[0-9a-f]{64}$/);
  assert.equal(deviceIdForPublicKey(first.publicKeyPem), first.deviceId);
  const raw = Buffer.from(publicKeyRawBase64UrlFromPem(first.publicKeyPem), "base64url");
  assert.equal(raw.length, 32);
  const payload = JSON.stringify({ hello: "world" });
  const signature = signDevicePayload(first.privateKeyPem, payload);
  assert.ok(
    crypto.verify(null, Buffer.from(payload), crypto.createPublicKey(first.publicKeyPem), Buffer.from(signature, "base64url")),
  );
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("tampered identity is replaced", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "saw-identity-"));
  const file = path.join(directory, "perf002.json");
  const first = createDeviceIdentity();
  fs.writeFileSync(file, JSON.stringify({ ...first, deviceId: "0".repeat(64) }));
  const loaded = loadOrCreateDeviceIdentity(file);
  assert.notEqual(loaded.deviceId, first.deviceId);
  assert.equal(deviceIdForPublicKey(loaded.publicKeyPem), loaded.deviceId);
});
