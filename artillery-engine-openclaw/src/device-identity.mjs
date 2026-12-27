import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const IDENTITY_VERSION = 1;

function rawPublicKey(publicKeyPem) {
  const der = crypto.createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
  return Buffer.from(der).subarray(-32);
}

export function publicKeyRawBase64UrlFromPem(publicKeyPem) {
  return rawPublicKey(publicKeyPem).toString("base64url");
}

export function deviceIdForPublicKey(publicKeyPem) {
  return crypto.createHash("sha256").update(rawPublicKey(publicKeyPem)).digest("hex");
}

export function signDevicePayload(privateKeyPem, payload) {
  return crypto.sign(null, Buffer.from(String(payload), "utf8"), privateKeyPem).toString("base64url");
}

export function createDeviceIdentity() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" });
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" });
  return {
    deviceId: deviceIdForPublicKey(publicKeyPem),
    publicKeyPem,
    privateKeyPem,
  };
}

function validIdentity(value) {
  if (!value || typeof value !== "object") return false;
  const { deviceId, publicKeyPem, privateKeyPem } = value;
  if (typeof deviceId !== "string" || typeof publicKeyPem !== "string" || typeof privateKeyPem !== "string") {
    return false;
  }
  try {
    if (deviceIdForPublicKey(publicKeyPem) !== deviceId) return false;
    const probe = Buffer.from("openclaw-device-identity-self-check", "utf8");
    const signature = crypto.sign(null, probe, crypto.createPrivateKey(privateKeyPem));
    return crypto.verify(null, probe, crypto.createPublicKey(publicKeyPem), signature);
  } catch {
    return false;
  }
}

/** Load a stable per-user identity, or create it with owner-only permissions. */
export function loadOrCreateDeviceIdentity(filePath) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    const existing = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (validIdentity(existing)) {
      return {
        deviceId: existing.deviceId,
        publicKeyPem: existing.publicKeyPem,
        privateKeyPem: existing.privateKeyPem,
      };
    }
  } catch {
    // Missing or malformed: create a fresh identity below.
  }
  const identity = createDeviceIdentity();
  const stored = { version: IDENTITY_VERSION, ...identity, createdAtMs: Date.now() };
  fs.writeFileSync(filePath, JSON.stringify(stored, null, 2) + "\n", { mode: 0o600 });
  return identity;
}

/** Simple private JSON token store used by GatewayClient hostDeps. */
export class DeviceTokenStore {
  constructor(directory) {
    this.directory = directory;
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  }

  file(deviceId, role) {
    const safe = `${deviceId}-${role}`.replace(/[^a-zA-Z0-9_.-]/g, "_");
    return path.join(this.directory, `${safe}.json`);
  }

  load({ deviceId, role }) {
    try {
      return JSON.parse(fs.readFileSync(this.file(deviceId, role), "utf8"));
    } catch {
      return null;
    }
  }

  store({ deviceId, role, token, scopes }) {
    const file = this.file(deviceId, role);
    fs.writeFileSync(file, JSON.stringify({ token, scopes }, null, 2) + "\n", { mode: 0o600 });
  }

  clear({ deviceId, role }) {
    try {
      fs.rmSync(this.file(deviceId, role), { force: true });
    } catch {
      // Already absent.
    }
  }
}
