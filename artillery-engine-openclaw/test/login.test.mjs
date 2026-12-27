import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { login, loginFormAction } from "../src/login.mjs";

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function base(server) {
  return `http://127.0.0.1:${server.address().port}`;
}

function body(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString()));
  });
}

test("parses Keycloak form action", () => {
  const html = '<form id="kc-form-login" action="https://kc.example/auth?a=1&amp;b=2" method="post"></form>';
  assert.equal(loginFormAction(html), "https://kc.example/auth?a=1&b=2");
});

test("completes redirect login and returns the proxy cookie", async () => {
  let root;
  const server = await listen(async (req, res) => {
    const url = new URL(req.url, root);
    if (url.pathname === "/keycloak/login") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(`<form id="kc-form-login" action="${root}/keycloak/auth" method="post"></form>`);
      return;
    }
    if (url.pathname === "/keycloak/auth") {
      const params = new URLSearchParams(await body(req));
      if (params.get("username") !== "perf002" || params.get("password") !== "secret") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("Invalid username or password");
        return;
      }
      res.writeHead(302, { Location: `${root}/callback`, "Set-Cookie": "kc=1; Path=/" });
      res.end();
      return;
    }
    if (url.pathname === "/callback") {
      res.writeHead(302, {
        Location: `${root}/`,
        "Set-Cookie": ["session=abc; Path=/; HttpOnly", "other=1; Path=/"],
      });
      res.end();
      return;
    }
    if (url.pathname === "/") {
      if (!String(req.headers.cookie || "").includes("session=abc")) {
        res.writeHead(302, { Location: `${root}/keycloak/login` });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<html>OpenClaw Control UI</html>");
      return;
    }
    res.writeHead(404);
    res.end();
  });
  root = base(server);
  try {
    const result = await login({ route: `${root}/`, username: "perf002", password: "secret" });
    assert.match(result.cookie, /session=abc/);
    assert.equal(result.finalUrl, `${root}/`);
    await assert.rejects(
      login({ route: `${root}/`, username: "perf002", password: "wrong" }),
      /rejected|did not reach/,
    );
  } finally {
    server.close();
  }
});
