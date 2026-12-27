# Artillery OpenClaw user driver

Real-user Gateway WebSocket load for SAW. Uses the official
`@openclaw/gateway-client`; it does not implement the Gateway protocol.

## What one virtual user does

1. Completes the browser-facing Keycloak/OIDC redirect flow and keeps the
   oauth2-proxy cookie.
2. Opens one persistent WebSocket through the workspace UI route.
3. Presents a persistent Ed25519 device identity and stores the issued Gateway
   device token.
4. Sends replay-tagged turns with `agent` / `agent.wait` (or `chat.send` in a
   future UI-semantics mode).
5. Verifies `SAW_DONE_<run-key>_<turn>_OK` in the terminal result.
6. Records login, WebSocket connect, run accepted, first event, first assistant
   and final run timings.
7. Waits configurable think time and continues the same session.

The agent work is real: Gateway queueing, model calls, sandbox tools and session
writes. Browser rendering and UI asset downloads are not modeled.

## Local tests (no OpenClaw install)

The tests inject a fake Gateway client and a local OIDC test server. They do not
install or import the OpenClaw packages:

```bash
node --test test/*.test.mjs
```

## Load-generator installation

On the host that generates load (not the development laptop unless intended):

```bash
npm install --no-audit --no-fund
```

This installs the pinned OpenClaw client and Artillery. The driver itself never
writes credentials, cookies, device keys or Gateway tokens to its output
artifacts.

## Standalone run

```bash
node src/cli.mjs run --config /private/driver-config.json
node src/cli.mjs summarize --config /private/driver-config.json
```

The config contains paths to a private credentials file and identity directory.
It must not contain passwords, cookies or tokens.

## Artillery

`index.cjs` is the custom engine. A scenario supplies `openclaw.config`, the path
to the same private driver config:

```yaml
config:
  openclaw:
    config: /private/driver-config.json
  phases:
    - duration: 1
      arrivalCount: 10
  engines:
    openclaw: {}
scenarios:
  - name: saw-real-user-load
    engine: openclaw
    flow: []
```

One VU represents one connected user for the scenario duration; it is not one
VU per HTTP request. Set `NODE_PATH` to the directory containing
`artillery-engine-openclaw` so Artillery can resolve the engine.

## Output

- `saw-sessions.jsonl`: one row per user session, flushed as it completes.
- `saw-load.json`: aggregate latency, throughput, verification and user-path
  metrics.

No prompts, response text, cookies, passwords or device keys are written.
