import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { JSDOM } from "jsdom";
import { createApi, getContext } from "../src/server/index.js";
import { normalizeUpdateMounts } from "../src/server/install/updates.services.js";
import { createTestSeq } from "./helpers/seq.js";
import { createApiClient, MapAdapter } from "../src/client/index.js";
import { createApiVue } from "../src/vue/index.js";

const fetch = (url, options = {}) => globalThis.fetch(url, {
  ...options, headers: { Authorization: `Basic ${Buffer.from("admin:1234").toString("base64")}`, ...options.headers },
});

async function fixture(t, updates, auth = { secret: "updates-test-secret", strategies: ["basic", "bearer"], logging: false }, options = {}) {
  const baseDir = await mkdtemp(path.join(os.tmpdir(), "api-kit-updates-"));
  for (const dir of ["android/nested", "electron", "private"]) await mkdir(path.join(baseDir, dir), { recursive: true });
  for (const [name, content] of Object.entries({ "android/app.apk": "ANDROID", "android/a&b'.apk": "APK", "android/.hidden.apk": "HIDDEN", "android/nested/version.apk": "NESTED", "electron/app.exe": "ELECTRON", "electron/latest.yml": "version: 1.2.3", "private/secret.txt": "SECRET" })) await writeFile(path.join(baseDir, name), content);
  const seq = createTestSeq({ logging: false });
  const api = await createApi({ seq, baseDir, basePath: "/api", updates, auth, ...options });
  if (api.auth) {
    await seq.authenticate();
    await seq.init();
    await seq.sync({ force: true });
    await api.auth.models.users.create({ id: "admin", password: "1234", name: "Admin", active: true });
  }
  const server = await new Promise(resolve => { const listener = api.app.listen(0, "127.0.0.1", () => resolve(listener)); });
  t.after(async () => {
    await api.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    assert.equal(path.dirname(path.resolve(baseDir)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(baseDir).startsWith("api-kit-updates-"));
    await rm(baseDir, { recursive: true, force: true });
  });
  return { baseDir, api, url: `http://127.0.0.1:${server.address().port}` };
}

const mounts = [
  { mountPath: "/actualizaciones/android", root: "./android", index: true },
  { mountPath: "/actualizaciones/electron", root: "./electron", index: false },
];

it("delegates scoped query tokens to IAM and redacts URLs without enabling query auth on uploads or other routes", async t => {
  const logs = [];
  const { url, baseDir, api } = await fixture(t, { enabled: true, mounts: [
    { ...mounts[0], tokenInQuery: true, upload: true, android: { apk: "app.apk", metadata: "metadata.json" } },
    mounts[1],
  ] }, undefined, {
    openapi: { auth: true, permission: false },
    logging: (_source, _level, ...args) => logs.push(JSON.parse(args.at(-1))),
  });
  await writeFile(path.join(baseDir, "android/metadata.json"), '{"elements":[{"versionCode":2}]}');
  const login = await globalThis.fetch(`${url}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "1234" }),
  });
  assert.equal(login.status, 200);
  const { data: session } = await login.json();
  const query = `?token=${encodeURIComponent(session.token)}`;
  const apkUrl = `${url}/actualizaciones/android/app.apk`;
  assert.equal((await globalThis.fetch(apkUrl)).status, 401);
  assert.equal(await (await globalThis.fetch(apkUrl + query)).text(), "ANDROID");
  assert.equal((await globalThis.fetch(apkUrl + query, { method: "HEAD" })).status, 200);
  const range = await globalThis.fetch(apkUrl + query, { headers: { Range: "bytes=0-2" } });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), "AND");
  assert.equal((await globalThis.fetch(`${url}/actualizaciones/android/metadata.json${query}`)).status, 200);
  assert.equal((await globalThis.fetch(`${url}/actualizaciones/electron/app.exe${query}`)).status, 401);
  assert.equal((await globalThis.fetch(`${url}/api/session${query}`)).status, 401);
  for (const method of ["GET", "HEAD", "POST"]) {
    assert.equal((await globalThis.fetch(`${url}/actualizaciones/android/upload${query}`, { method })).status, 401);
  }
  assert.equal((await globalThis.fetch(apkUrl + query, { headers: { Authorization: "Bearer invalid-header" } })).status, 401);
  assert.equal((await globalThis.fetch(`${apkUrl}?token=invalid-query`, { headers: { Authorization: `Bearer ${session.token}` } })).status, 200);
  assert.equal((await globalThis.fetch(`${apkUrl}${query}&token=${encodeURIComponent(session.token)}`)).status, 401);
  assert.equal((await globalThis.fetch(`${apkUrl}?%74oken=${encodeURIComponent(session.token)}`)).status, 200);
  const unsatisfiable = await globalThis.fetch(apkUrl + query, { headers: { Range: "bytes=100-200" } });
  assert.equal(unsatisfiable.status, 416);
  assert.ok(logs.some(entry => entry.type === "http.error" && entry.path.includes("token=[REDACTED]")));
  const doc = await (await fetch(`${url}/api/openapi.json`)).json();
  assert.deepEqual(doc.components.securitySchemes.queryToken, {
    type: "apiKey", in: "query", name: "token", description: "JWT de sesion. Solo GET/HEAD; Authorization tiene prioridad.",
  });
  assert.ok(doc.paths["/actualizaciones/android/app.apk"].get.security.some(item => item.queryToken));
  assert.ok(doc.paths["/actualizaciones/android/metadata.json"].get.security.some(item => item.queryToken));
  assert.equal(doc.paths["/actualizaciones/android/upload"].post.security.some(item => item.queryToken), false);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 2 * 60 * 60 * 1000 });
  try {
    assert.equal((await globalThis.fetch(apkUrl + query)).status, 401);
  } finally { t.mock.timers.reset(); }
  assert.equal((await globalThis.fetch(apkUrl + query)).status, 200);
  await api.auth.adapter.deactivateSession(session.id);
  assert.equal((await globalThis.fetch(apkUrl + query)).status, 401);
  const serialized = JSON.stringify(logs);
  for (const secret of [session.token, "invalid-query"]) assert.equal(serialized.includes(secret), false);
  assert.ok(logs.some(entry => entry.type === "request" && entry.path.includes("token=[REDACTED]")));
});

it("allows anonymous installer reads per mount while always authenticating uploads", async t => {
  for (const auth of [undefined, false]) {
    const { url, baseDir } = await fixture(t, { enabled: true, mounts: [
      { ...mounts[0], auth: false, upload: true, android: { apk: "app.apk", metadata: "metadata.json" } },
      { ...mounts[1], auth: true },
    ] }, auth, { openapi: { auth: true, permission: false } });
    await writeFile(path.join(baseDir, "android/metadata.json"), '{"elements":[{"versionCode":2}]}');
    for (const target of ["/", "/app.apk", "/metadata.json", "/assets/bootstrap.min.css", "/assets/viewer.css"]) {
      assert.equal((await globalThis.fetch(`${url}/actualizaciones/android${target}`)).status, 200);
    }
    const head = await globalThis.fetch(`${url}/actualizaciones/android/app.apk`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), "7");
    const range = await globalThis.fetch(`${url}/actualizaciones/android/app.apk`, { headers: { Range: "bytes=1-3" } });
    assert.equal(range.status, 206);
    assert.equal(await range.text(), "NDR");
    for (const target of ["/upload", "/upload/"]) {
      assert.equal((await globalThis.fetch(`${url}/actualizaciones/android${target}`)).status, 401);
      assert.equal((await globalThis.fetch(`${url}/actualizaciones/android${target}`, { method: "POST" })).status, 401);
    }
    assert.equal((await globalThis.fetch(`${url}/actualizaciones/electron/app.exe`)).status, 401);
    if (auth !== false) {
      assert.equal((await fetch(`${url}/actualizaciones/android/upload`)).status, 200);
      const form = new FormData();
      form.append("apk", new Blob(["APK"]), "new.apk");
      form.append("json", new Blob(['{}']), "new.json");
      assert.equal((await fetch(`${url}/actualizaciones/android/upload`, { method: "POST", body: form })).status, 200);
      const doc = await (await fetch(`${url}/api/openapi.json`)).json();
      assert.equal(doc.paths["/actualizaciones/android/app.apk"].get.security, undefined);
      assert.equal(doc.paths["/actualizaciones/android/metadata.json"].get.security, undefined);
      assert.equal(doc.paths["/actualizaciones/android/app.apk"].get.responses[401], undefined);
      assert.deepEqual(doc.paths["/actualizaciones/android/upload"].post.security, [{ bearerAuth: [] }, { basicAuth: [] }]);
    }
  }
});

it("respects proxy trust and logs forwarded and connection addresses separately", async t => {
  for (const trustProxy of [true, false]) {
    const events = [];
    const { url, api } = await fixture(t, { enabled: true, mounts }, undefined, {
      trustProxy, logging: (_source, _level, ...args) => { events.push(JSON.parse(args.at(-1))); },
    });
    api.router.get("/client-ip", (_req, res) => res.json({ ip: getContext().audit.clientIp }));
    const headers = { "X-Forwarded-For": "::ffff:192.168.200.25, 10.0.2.2" };
    const response = await fetch(`${url}/actualizaciones/android/app.apk`, { headers });
    await response.text();
    const entry = events.find(event => event.type === "updates.download" && event.event === "start");
    assert.equal(entry.remoteAddress, "127.0.0.1");
    assert.equal(entry.forwardedFor, headers["X-Forwarded-For"]);
    assert.equal(entry.ip, trustProxy ? "192.168.200.25" : "127.0.0.1");
    const context = await (await fetch(`${url}/client-ip`, { headers })).json();
    assert.equal(context.ip, entry.ip, "Context and audit must resolve the same client as logs");
    if (trustProxy) {
      const direct = await fetch(`${url}/actualizaciones/android/app.apk`);
      await direct.text();
      const last = events.filter(event => event.type === "updates.download" && event.event === "start").at(-1);
      assert.equal(last.forwardedFor, null);
      assert.equal(last.ip, "127.0.0.1", "Without X-Forwarded-For, the original IP cannot be inferred");
    }
  }
});

it("logs APK ranges, failures and interrupted transfers with transaction IDs and without credentials", { timeout: 10_000 }, async t => {
  const events = [];
  let interrupted;
  const interruption = new Promise(resolve => { interrupted = resolve; });
  const { url, baseDir } = await fixture(t, { enabled: true, mounts }, undefined, {
    logging: (_source, level, ...args) => {
      const event = JSON.parse(args.at(-1));
      if (event.type !== "updates.download") return;
      events.push({ level, ...event });
      if (event.event === "interrupted") interrupted(event);
    },
  });
  const response = await fetch(`${url}/actualizaciones/android/app.apk`, { headers: { Range: "bytes=0-2", "X-Transaction-Id": "range-test" } });
  assert.equal(await response.text(), "AND");
  const complete = events.find(entry => entry.txId === "range-test" && entry.event === "complete");
  assert.equal(complete.status, 206);
  assert.equal(complete.range, "bytes=0-2");
  assert.equal(complete.contentRange, "bytes 0-2/7");
  assert.equal(complete.contentLength, 3);
  assert.ok(complete.durationMs >= 0);
  assert.equal((await globalThis.fetch(`${url}/actualizaciones/android/app.apk`)).status, 401);
  assert.ok(events.some(entry => entry.event === "failed" && entry.status === 401));
  assert.equal((await fetch(`${url}/actualizaciones/android/missing.apk`)).status, 404);
  assert.ok(events.some(entry => entry.event === "failed" && entry.status === 404));
  await writeFile(path.join(baseDir, "android/large.apk"), new Uint8Array(16 * 1024 * 1024));
  await new Promise((resolve, reject) => {
    const req = http.get(`${url}/actualizaciones/android/large.apk`, { headers: {
      Authorization: `Basic ${Buffer.from("admin:1234").toString("base64")}`, "X-Transaction-Id": "interrupt-test",
    } }, res => { res.once("data", () => { res.destroy(); resolve(); }); });
    req.on("error", reject);
  });
  const aborted = await interruption;
  assert.equal(aborted.txId, "interrupt-test");
  assert.equal(events.filter(entry => entry.txId === "interrupt-test" && entry.event !== "start").length, 1);
  assert.equal(JSON.stringify(events).includes("Authorization"), false);
  assert.equal(JSON.stringify(events).includes(Buffer.from("admin:1234").toString("base64")), false);
});

it("requires authentication for indexes, files, HEAD and ranges, including when auth is not configured", async t => {
  const { url } = await fixture(t, { enabled: true, mounts });
  for (const [target, options] of [
    ["android/", {}], ["android/app.apk", {}], ["electron/latest.yml", {}],
    ["android/app.apk", { method: "HEAD" }], ["android/app.apk", { headers: { Range: "bytes=0-2" } }],
    ["android/app.apk", { headers: { Authorization: "Bearer invalid" } }],
    ["android/app.apk", { headers: { Authorization: `Basic ${Buffer.from("admin:wrong").toString("base64")}` } }],
  ]) assert.equal((await globalThis.fetch(`${url}/actualizaciones/${target}`, options)).status, 401);

  const login = await globalThis.fetch(`${url}/api/login`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "1234" }),
  });
  assert.equal(login.status, 200);
  const { data } = await login.json();
  const headers = { Authorization: `Bearer ${data.token}` };
  assert.equal((await globalThis.fetch(`${url}/actualizaciones/android/`, { headers })).status, 200);
  assert.equal((await globalThis.fetch(`${url}/actualizaciones/android/app.apk`, { headers })).status, 200);
  assert.equal((await globalThis.fetch(`${url}/api/logout`, { method: "POST", headers })).status, 200);
  assert.equal((await globalThis.fetch(`${url}/actualizaciones/android/app.apk`, { headers })).status, 401);

  const noAuth = await fixture(t, { enabled: true, mounts }, false);
  assert.equal((await fetch(`${noAuth.url}/actualizaciones/android/app.apk`)).status, 401);
  assert.equal((await fetch(`${noAuth.url}/actualizaciones/android/`)).status, 401);
});

it("does not expose updates unless enabled is explicitly true", async t => {
  for (const config of [undefined, false, { mounts }, { enabled: false, mounts }]) {
    const { url } = await fixture(t, config);
    assert.equal((await fetch(`${url}/actualizaciones/android/app.apk`)).status, 404);
    assert.equal((await fetch(`${url}/actualizaciones/android/`)).status, 404);
  }
});

it("serves independent Android/Electron files, metadata, HEAD and byte ranges at the configured paths", async t => {
  const { url } = await fixture(t, { enabled: true, mounts });
  const apk = await fetch(`${url}/actualizaciones/android/app.apk`);
  assert.equal(apk.status, 200);
  assert.equal(await apk.text(), "ANDROID");
  assert.equal(await (await fetch(`${url}/actualizaciones/electron/app.exe`)).text(), "ELECTRON");
  assert.equal(await (await fetch(`${url}/actualizaciones/electron/latest.yml`)).text(), "version: 1.2.3");
  assert.equal((await fetch(`${url}/actualizaciones/android/app.exe`)).status, 404);
  assert.equal((await fetch(`${url}/api/actualizaciones/android/app.apk`)).status, 404, "mountPath is independent of basePath");
  const head = await fetch(`${url}/actualizaciones/android/app.apk`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "7");
  assert.equal(await head.text(), "");
  const range = await fetch(`${url}/actualizaciones/android/app.apk`, { headers: { Range: "bytes=0-2" } });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), "AND");
  assert.equal((await fetch(`${url}/actualizaciones/android/app.apk`, { method: "POST" })).status, 405);
});

it("provides an optional escaped directory index and supports nested directories without SPA fallback", async t => {
  const { url } = await fixture(t, { enabled: true, mounts });
  const response = await fetch(`${url}/actualizaciones/android`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const dom = new JSDOM(await response.text());
  const links = [...dom.window.document.querySelectorAll("a")];
  assert.ok(links.some(link => link.textContent === "a&b'.apk" && link.getAttribute("href").includes("a%26b")));
  assert.ok(links.some(link => link.textContent === "nested/"));
  assert.equal(links.some(link => link.textContent === ".hidden.apk"), false);
  dom.window.close();
  assert.equal(await (await fetch(`${url}/actualizaciones/android/nested/version.apk`)).text(), "NESTED");
  assert.match(await (await fetch(`${url}/actualizaciones/android/nested/`)).text(), /version\.apk/);
  assert.equal((await fetch(`${url}/actualizaciones/electron/`)).status, 404);
  assert.equal((await fetch(`${url}/actualizaciones/android/missing-route`)).status, 404);
  assert.equal((await fetch(`${url}/actualizaciones/android/.hidden.apk`)).status, 404);
});

it("blocks traversal and symlinks pointing outside the mounted directory", async t => {
  const { baseDir, url } = await fixture(t, { enabled: true, mounts });
  for (const target of ["%2e%2e%2fprivate/secret.txt", "..%5cprivate%5csecret.txt", "%00", ".hidden.apk"]) {
    assert.equal((await fetch(`${url}/actualizaciones/android/${target}`)).status, 404);
  }
  await symlink(path.join(baseDir, "private"), path.join(baseDir, "android/escape"), "junction");
  assert.equal((await fetch(`${url}/actualizaciones/android/escape/secret.txt`)).status, 404);
  assert.doesNotMatch(await (await fetch(`${url}/actualizaciones/android/`)).text(), /escape/);
});

it("can serve a configured directory created after startup and defaults index to false", async t => {
  const { baseDir, url } = await fixture(t, { enabled: true, mounts: [{ mountPath: "/later", root: "./later" }] });
  assert.equal((await fetch(`${url}/later/update.apk`)).status, 404);
  await mkdir(path.join(baseDir, "later")); await writeFile(path.join(baseDir, "later/update.apk"), "READY");
  assert.equal(await (await fetch(`${url}/later/update.apk`)).text(), "READY");
  assert.equal((await fetch(`${url}/later/`)).status, 404);
});

it("validates update mounts and resolves relative roots against baseDir", () => {
  const base = path.resolve("tests");
  assert.equal(normalizeUpdateMounts({ enabled: true, mounts: [{ mountPath: "updates/", root: "files" }] }, base)[0].root, path.join(base, "files"));
  for (const config of [true, { enabled: "true" }, { enabled: true }, { enabled: true, mounts: [] },
    { enabled: true, mounts: [{ root: "files" }] }, { enabled: true, mounts: [{ mountPath: "/updates" }] },
    { enabled: true, mounts: [{ mountPath: "/updates/:file", root: "files" }] },
    { enabled: true, mounts: [mounts[0], mounts[0]] },
    { enabled: true, mounts: [{ mountPath: "/updates", root: "files", index: "true" }] },
    { enabled: true, mounts: [{ mountPath: "/updates", root: "files", upload: "true" }] },
    { enabled: true, mounts: [{ mountPath: "/updates", root: "files", auth: "false" }] },
    { enabled: true, mounts: [{ mountPath: "/updates", root: "files", tokenInQuery: "true" }] },
    { enabled: true, mounts: [{ mountPath: "/updates", root: "files", android: { metadata: "../metadata.json", apk: "app.apk" } }] },
  ]) assert.throws(() => normalizeUpdateMounts(config, base));
});

it("discovers authenticated Android endpoints in OpenAPI/schema and checks and downloads through client/Vue", async t => {
  const mountPath = "/installers/android";
  const { url } = await fixture(t, { enabled: true, mounts: [{ mountPath, root: "android", upload: true,
    android: { metadata: "release.json", apk: "release.apk" } }] }, undefined, {
    schema: { auth: true, permission: false }, openapi: { auth: true, permission: false },
  });
  const form = new FormData();
  form.append("apk", new Blob(["APK CONTENT"]), "release.apk");
  form.append("json", new Blob(['{"elements":[{"versionCode":20}]}']), "release.json");
  const uploaded = await fetch(`${url}${mountPath}/upload`, { method: "POST", body: form });
  assert.equal(uploaded.status, 200);
  assert.deepEqual(await uploaded.json(), { ok: true, data: { apk: "release.apk", json: "release.json" } });
  for (const content of ["JAVA APK", "JAVA UPDATED APK"]) {
    const legacy = new FormData();
    legacy.append("apk", new Blob([content]), "legacy-android.apk");
    legacy.append("json", new Blob(['{"elements":[{"versionCode":5}]}']), "legacy-metadata.json");
    const response = await fetch(`${url}${mountPath}/upload`, { method: "POST", body: legacy });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, data: { apk: "legacy-android.apk", json: "legacy-metadata.json" } });
    assert.equal(await (await fetch(`${url}${mountPath}/legacy-android.apk`)).text(), content);
    assert.equal((await (await fetch(`${url}${mountPath}/legacy-metadata.json`)).json()).elements[0].versionCode, 5);
    assert.equal(await (await fetch(`${url}${mountPath}/release.apk`)).text(), "APK CONTENT");
  }
  const invalid = new FormData();
  invalid.append("apk", new Blob(["WRONG"]), "other.exe");
  invalid.append("json", new Blob(['{}']), "release.json");
  assert.equal((await fetch(`${url}${mountPath}/upload`, { method: "POST", body: invalid })).status, 400);
  const doc = await (await fetch(`${url}/api/openapi.json`)).json();
  const metadata = doc.paths[`${mountPath}/release.json`].get;
  assert.equal(metadata.responses[200].content['application/json'].schema.type, "object");
  assert.deepEqual(metadata.security, [{ bearerAuth: [] }, { basicAuth: [] }]);
  const download = doc.paths[`${mountPath}/release.apk`].get;
  assert.equal(download.responses[200].content['application/vnd.android.package-archive'].schema.format, "binary");
  assert.ok(download.responses[401]);
  const upload = doc.paths[`${mountPath}/upload`].post;
  assert.deepEqual(upload.requestBody.content['multipart/form-data'].schema.required, ["apk", "json"]);
  assert.ok(upload.responses[413]);
  const schema = await (await fetch(`${url}/api/schema.json`)).json();
  assert.deepEqual(schema.updates, [{ mountPath, platform: "android", operations: {
    metadata: { method: "GET", path: `${mountPath}/release.json` },
    download: { method: "GET", path: `${mountPath}/release.apk` },
    upload: { method: "POST", path: `${mountPath}/upload` },
  } }]);
  assert.equal(schema.services.length, 0, "Updates are not synchronized as model data");
  const client = createApiClient({ url: `${url}/api`, adapter: new MapAdapter(), createAdapter: () => new MapAdapter(), changes: false, sse: false });
  t.after(() => client.destroy());
  await client.login({ username: "admin", password: "1234" });
  const api = createApiVue(client);
  t.after(() => api.dispose());
  await api.initialized;
  let progressCalls = 0;
  const progress = () => { progressCalls++; };
  const updater = {
    async stop() {},
    async getInstalledVersion() { return { version: { code: 10 } }; },
    async download(downloadUrl, options) {
      assert.equal(downloadUrl, `${url}${mountPath}/release.apk`);
      options.onDownloadProgress({ progress: 50 });
      assert.equal(options.authorization, `Bearer ${await client.token()}`);
      const response = await globalThis.fetch(downloadUrl, { headers: { Authorization: options.authorization } });
      assert.equal(response.status, 200);
      return response.text();
    },
  };
  assert.equal(await api.checkAndroidUpdate({ updater }), true);
  assert.equal(await api.downloadAndroidUpdate({ updater, downloadOptions: { onDownloadProgress: progress } }), "APK CONTENT");
  assert.equal(progressCalls, 1);
});

it("uploads an authenticated APK and metadata, replaces files and rejects invalid submissions", async t => {
  const { url, baseDir } = await fixture(t, { enabled: true, mounts: [
    { ...mounts[0], upload: true }, mounts[1],
  ] });
  const endpoint = `${url}/actualizaciones/android/upload`;
  const oversizedStatus = await new Promise((resolve, reject) => {
    const req = http.request(endpoint, { method: "POST", headers: {
      Authorization: `Basic ${Buffer.from("admin:1234").toString("base64")}`,
      "Content-Type": "multipart/form-data; boundary=test", "Content-Length": 100 * 1024 * 1024 + 1,
    } }, res => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject); req.end();
  });
  assert.equal(oversizedStatus, 413);
  const form = (apkName = "app-debug.apk", metadata = '{"elements":[{"versionCode":2}]}') => {
    const data = new FormData();
    data.append("apk", new Blob(["NEW APK"]), apkName);
    data.append("json", new Blob([metadata]), "output-metadata.json");
    return data;
  };
  assert.equal((await globalThis.fetch(endpoint)).status, 401);
  assert.equal((await globalThis.fetch(endpoint, { method: "POST", body: form() })).status, 401);
  assert.match(await (await fetch(`${url}/actualizaciones/android/`)).text(), /Subir APK y metadata/);
  const page = await fetch(endpoint);
  assert.equal(page.status, 200);
  const dom = new JSDOM(await page.text());
  assert.equal(dom.window.document.documentElement.dataset.bsTheme, "dark");
  assert.ok(dom.window.document.querySelector('.card .row .col-lg-5'));
  for (const asset of ['/assets/bootstrap.min.css', '/assets/viewer.css', '/assets/updates-upload.js']) {
    const assetUrl = `${url}/actualizaciones/android${asset}`;
    assert.equal((await globalThis.fetch(assetUrl)).status, 401);
    const response = await fetch(assetUrl);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), asset.endsWith('.js') ? /javascript/ : /css/);
    assert.ok((await response.text()).length > 0);
  }
  assert.equal(dom.window.document.querySelector('form').enctype, "multipart/form-data");
  assert.ok(dom.window.document.querySelector('input[name="apk"]'));
  assert.ok(dom.window.document.querySelector('input[name="json"]'));
  dom.window.close();
  for (let i = 0; i < 2; i++) {
    const result = await fetch(endpoint, { method: "POST", body: form() });
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { ok: true, data: { apk: "app-debug.apk", json: "output-metadata.json" } });
  }
  assert.equal(await (await fetch(`${url}/actualizaciones/android/app-debug.apk`)).text(), "NEW APK");
  const original = await (await fetch(`${url}/actualizaciones/android/output-metadata.json`)).text();
  for (const data of [form("bad.exe"), form(".hidden.apk"), form("app-debug.apk", "invalid"), form("app-debug.apk", "[]"), new FormData()]) {
    assert.equal((await fetch(endpoint, { method: "POST", body: data })).status, 400);
  }
  const duplicate = form(); duplicate.append("apk", new Blob(["OTHER"]), "other.apk");
  assert.equal((await fetch(endpoint, { method: "POST", body: duplicate })).status, 400);
  assert.equal((await fetch(endpoint, { method: "POST", body: "text" })).status, 415);
  assert.equal((await fetch(endpoint, { method: "POST", headers: { "Content-Type": "multipart/form-data; boundary=broken" }, body: "broken" })).status, 400);
  assert.equal((await fetch(`${url}/actualizaciones/electron/upload`, { method: "POST", body: form() })).status, 405);
  assert.equal(await (await fetch(`${url}/actualizaciones/android/output-metadata.json`)).text(), original);
  const { readdir } = await import("node:fs/promises");
  assert.equal((await readdir(path.join(baseDir, "android"))).some(name => name.startsWith(".upload-")), false);
});
