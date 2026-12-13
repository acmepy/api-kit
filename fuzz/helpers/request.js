import http from "node:http";

export const DEFAULT_TIMEOUT = 2000;

export function createRequest(server, { timeout = DEFAULT_TIMEOUT, hostname = "127.0.0.1" } = {}) {
  const port = server.address().port;

  return function request(method, path, options = {}) {
    const headers = { Accept: "application/json", ...options.headers };
    let body = null;

    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    if (options.basic) headers.Authorization = `Basic ${Buffer.from(options.basic.join(":")).toString("base64")}`;
    if (options.body !== undefined) {
      body = JSON.stringify(options.body);
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(body);
    }

    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname, port, path, method, headers,
        signal: AbortSignal.timeout(timeout),
      }, (response) => {
        let raw = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => { raw += chunk; });
        response.on("error", reject);
        response.on("end", () => {
          let parsed = null;
          try { parsed = JSON.parse(raw); } catch {}
          resolve({ status: response.statusCode, headers: response.headers, body: parsed, raw });
        });
      });
      req.on("error", reject);
      req.end(body === null ? undefined : body);
    });
  };
}

export function queryString(query = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    params.append(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

export function encodeSegment(value) {
  return encodeURIComponent(String(value));
}

export function listen(app, hostname = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, hostname, () => resolve(server));
    server.on("error", reject);
  });
}

export function close(server) {
  return new Promise((resolve) => server.close(resolve));
}
