import fs from "node:fs";
import http from "node:http";
import https from "node:https";

const MAX_REDIRECTS = 15;
const MAX_BODY_BYTES = 5 * 1024 * 1024;

export class CookieJar {
  constructor() {
    this.cookies = new Map();
  }

  key(host, name) {
    return `${host}|${name}`;
  }

  store(url, setCookieHeaders) {
    const host = new URL(url).hostname;
    for (const header of setCookieHeaders || []) {
      const [pair, ...attributes] = String(header).split(";");
      const index = pair.indexOf("=");
      if (index < 1) continue;
      const name = pair.slice(0, index).trim();
      const value = pair.slice(index + 1).trim();
      let domain = host;
      for (const attribute of attributes) {
        const [key, val] = attribute.trim().split("=", 2);
        if (key.toLowerCase() === "domain" && val) domain = val.replace(/^\./, "").toLowerCase();
      }
      this.cookies.set(this.key(domain, name), { name, value, domain });
    }
  }

  header(url) {
    const host = new URL(url).hostname.toLowerCase();
    const values = [];
    for (const cookie of this.cookies.values()) {
      if (host === cookie.domain || host.endsWith(`.${cookie.domain}`)) {
        values.push(`${cookie.name}=${cookie.value}`);
      }
    }
    return values.join("; ");
  }
}

function request(url, { method = "GET", headers = {}, body = null, ca, timeoutMs = 30000 } = {}) {
  const target = new URL(url);
  const transport = target.protocol === "https:" ? https : http;
  const options = {
    method,
    headers: { ...headers },
    timeout: timeoutMs,
  };
  if (target.protocol === "https:" && ca) options.ca = ca;
  return new Promise((resolve, reject) => {
    const req = transport.request(target, options, (res) => {
      const chunks = [];
      let size = 0;
      res.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          req.destroy(new Error("login response exceeded size limit"));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        resolve({
          status: res.statusCode || 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
          url: target.href,
        });
      });
    });
    req.on("timeout", () => req.destroy(new Error("login request timed out")));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function loginFormAction(html) {
  const forms = [...html.matchAll(/<form\b[^>]*>/gi)].map((match) => match[0]);
  const form = forms.find((tag) => /id=["']kc-form-login["']/i.test(tag)) || forms[0];
  if (!form) return "";
  const action = form.match(/\baction=["']([^"']+)["']/i);
  return action ? action[1].replace(/&amp;/g, "&") : "";
}

async function follow(url, { jar, method = "GET", body = null, headers = {}, ca, timeoutMs }) {
  let current = url;
  for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect += 1) {
    const cookie = jar.header(current);
    const response = await request(current, {
      method: redirect === 0 ? method : "GET",
      body: redirect === 0 ? body : null,
      headers: {
        "User-Agent": "saw-user-driver/1.0",
        Accept: "text/html,application/json;q=0.9,*/*;q=0.8",
        ...(cookie ? { Cookie: cookie } : {}),
        ...(redirect === 0 ? headers : {}),
      },
      ca,
      timeoutMs,
    });
    jar.store(current, response.headers["set-cookie"]);
    const location = response.headers.location;
    if (response.status >= 300 && response.status < 400 && location) {
      current = new URL(location, current).href;
      continue;
    }
    return response;
  }
  throw new Error("too many redirects during OIDC login");
}

/**
 * Complete the browser-facing OIDC flow and return the oauth2-proxy cookie.
 * No browser or Gateway protocol code is involved.
 */
export async function login({ route, username, password, caPath = "", timeoutMs = 30000 }) {
  const ca = caPath ? fs.readFileSync(caPath) : undefined;
  const jar = new CookieJar();
  const first = await follow(route, { jar, ca, timeoutMs });
  const routeHost = new URL(route).hostname;
  let response = first;

  const action = loginFormAction(first.body);
  if (new URL(first.url).hostname !== routeHost || action) {
    if (!action) {
      throw new Error(`Keycloak login form not found at ${first.url}`);
    }
    const form = new URLSearchParams({ username, password });
    response = await follow(action, {
      jar,
      method: "POST",
      body: form.toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      ca,
      timeoutMs,
    });
  }

  const cookie = jar.header(route);
  if (new URL(response.url).hostname !== routeHost || !cookie) {
    const invalid = /invalid username or password|account is disabled|temporarily disabled/i.test(response.body);
    throw new Error(invalid ? "Keycloak rejected the credentials" : `OIDC login did not reach ${routeHost}`);
  }
  return { cookie, finalUrl: response.url };
}

export { loginFormAction };
