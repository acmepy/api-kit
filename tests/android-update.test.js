import { it } from "node:test";
import assert from "node:assert/strict";
import { createApiClient, MapAdapter } from "../src/client/index.js";
import { createApiVue } from "../src/vue/index.js";

async function setup(t) {
  const calls = [];
  let metadata = { elements: [{ versionCode: 11 }] };
  let status = 200;
  let failure;
  let updates = [{ mountPath: '/installers/android', platform: 'android', operations: {
    metadata: { method: 'GET', path: '/installers/android/output-metadata.json' },
    download: { method: 'GET', path: '/installers/android/app-debug.apk' },
  } }];
  const client = createApiClient({ url: "http://server/api", adapter: new MapAdapter(),
    createAdapter: () => new MapAdapter(), changes: false, sse: false,
    fetch: async (url, options) => {
      if (new URL(url).pathname === "/api/ping") return Response.json({ ok: true });
      if (new URL(url).pathname === "/api/schema.json") return Response.json({ services: [], updates });
      calls.push({ url, options });
      if (failure) throw failure;
      return Response.json(metadata, { status });
    },
  });
  t.after(() => client.destroy());
  await client.sessionService().create({ id: "session", token: "test-token" });
  return { client, calls, setUpdates: value => { updates = value; }, setMetadata: value => { metadata = value; }, setStatus: value => { status = value; }, setFailure: value => { failure = value; } };
}

it("compares Android version codes using authenticated metadata outside the API base path", async t => {
  const { client, calls, setMetadata } = await setup(t);
  const updater = { code: 10, async getInstalledVersion() { return { version: { code: this.code } }; } };
  const options = { updater };
  assert.equal(await client.checkAndroidUpdate(options), true);
  assert.equal(calls[0].url, "http://server/installers/android/output-metadata.json");
  assert.equal(calls[0].options.headers.Authorization, "Bearer test-token");
  assert.equal(calls[0].options.cache, "no-store");
  for (const versionCode of [10, 9]) {
    setMetadata({ elements: [{ versionCode }] });
    assert.equal(await client.checkAndroidUpdate(options), false);
  }
  setMetadata({ elements: [{ versionCode: 100 }] });
  assert.equal(await client.checkAndroidUpdate(options), true);
});

it("rejects invalid metadata, installed codes and missing plugins instead of reporting no update", async t => {
  const { client, calls, setMetadata, setUpdates } = await setup(t);
  const options = { updater: { async getInstalledVersion() { return { version: { code: 10 } }; } } };
  for (const metadata of [{}, { elements: [] }, { elements: [{ versionCode: "11" }] }, { elements: [{ versionCode: -1 }] }, { elements: [{ versionCode: 1.5 }] }]) {
    setMetadata(metadata);
    await assert.rejects(client.checkAndroidUpdate(options), /versionCode/);
  }
  await assert.rejects(client.checkAndroidUpdate({ ...options, updater: {} }), /getInstalledVersion/);
  await assert.rejects(client.checkAndroidUpdate({ ...options, updater: { async getInstalledVersion() { return {}; } } }), /instalada/);
  const count = calls.length;
  setUpdates([{ mountPath: '/installers/android', platform: 'android', operations: { metadata: { path: 'https://other-server/metadata.json' } } }]);
  await client.syncServices(true);
  await assert.rejects(client.checkAndroidUpdate(options), /mismo servidor/);
  assert.equal(calls.length, count);
});

it("propagates plugin, network and authentication errors through client and Vue", async t => {
  const { client, setFailure, setStatus } = await setup(t);
  const options = { updater: { async getInstalledVersion() { return { version: { code: 10 } }; } } };
  const api = createApiVue(client);
  t.after(() => api.dispose());
  await api.initialized;
  assert.equal(await api.checkAndroidUpdate(options), true);
  const pluginError = new Error("Plugin unavailable");
  await assert.rejects(api.checkAndroidUpdate({ ...options, updater: { async getInstalledVersion() { throw pluginError; } } }), error => error === pluginError);
  assert.equal(api.error.value, pluginError);
  setFailure(new TypeError("Failed to fetch"));
  await assert.rejects(api.checkAndroidUpdate(options), error => error.code === "NETWORK_ERROR");
  setFailure(null); setStatus(401);
  await assert.rejects(api.checkAndroidUpdate(options), error => error.status === 401);
  assert.equal(await client.token(), null);
});

it("selects an Android mount explicitly and rejects missing or ambiguous configurations", async t => {
  const { client, setUpdates, calls } = await setup(t);
  const updater = { async getInstalledVersion() { return { version: { code: 10 } }; } };
  setUpdates([]);
  await assert.rejects(client.checkAndroidUpdate({ updater }), /No hay/);
  setUpdates(["/android/one", "/android/two"].map(mountPath => ({ mountPath, platform: "android", operations: {
    metadata: { method: "GET", path: `${mountPath}/metadata.json` }, download: { method: "GET", path: `${mountPath}/app.apk` },
  } })));
  await client.syncServices(true);
  await assert.rejects(client.checkAndroidUpdate({ updater }), /varios/);
  assert.equal(await client.checkAndroidUpdate({ updater, mountPath: "/android/two" }), true);
  assert.equal(calls.at(-1).url, "http://server/android/two/metadata.json");
  await assert.rejects(client.checkAndroidUpdate({ updater, mountPath: "/android/missing" }), /No hay/);
});

it("uses the current token for native downloads and propagates native download errors", async t => {
  const { client } = await setup(t);
  const api = createApiVue(client);
  t.after(() => api.dispose());
  await api.initialized;
  let calls = 0;
  const error = new Error("Native download failed");
  const updater = { async stop() {}, async download(url, options) {
    calls++;
    assert.equal(url, "http://server/installers/android/app-debug.apk");
    assert.equal(options.authorization, "Bearer renewed-token");
    throw error;
  } };
  await client.sessionService().create({ id: "session", token: "renewed-token" });
  await assert.rejects(api.downloadAndroidUpdate({ updater, downloadOptions: { authorization: "wrong" } }), cause => cause === error);
  assert.equal(api.error.value, error);
  assert.equal(calls, 1);
  await client.sessionService().create(null);
  await assert.rejects(api.downloadAndroidUpdate({ updater }), cause => cause.status === 401);
  assert.equal(calls, 1);
});

for (const stopResult of ["ok", "reject", "hang"]) {
  it(`times out native downloads after two minutes and calls stop even if stop can ${stopResult}`, async t => {
    const { client } = await setup(t);
    await client.syncServices();
    const api = createApiVue(client);
    t.after(() => api.dispose());
    await api.initialized;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let started;
    const ready = new Promise(resolve => { started = resolve; });
    let stopCalls = 0;
    let rejectDownload;
    const updater = {
      download() { started(); return new Promise((_, reject) => { rejectDownload = reject; }); },
      stop() {
        stopCalls++;
        if (stopResult === "reject") throw new Error("Stop failed");
        if (stopResult === "hang") return new Promise(() => {});
        return Promise.resolve();
      },
    };
    let settled = false;
    const download = api.downloadAndroidUpdate({ updater });
    const rejected = assert.rejects(download, error => error.code === "DOWNLOAD_TIMEOUT").then(() => { settled = true; });
    await ready;
    t.mock.timers.tick(119_999);
    await Promise.resolve();
    assert.equal(stopCalls, 0);
    assert.equal(settled, false);
    t.mock.timers.tick(1);
    await rejected;
    assert.equal(stopCalls, 1);
    assert.equal(api.error.value.code, "DOWNLOAD_TIMEOUT");
    rejectDownload(new Error("Late native cancellation"));
    await Promise.resolve();
  });
}

for (const outcome of ["success", "failure"]) {
  it(`clears the Android timeout after download ${outcome}`, async t => {
    const { client } = await setup(t);
    await client.syncServices();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let stopCalls = 0;
    const updater = {
      async stop() { stopCalls++; },
      async download() { if (outcome === "failure") throw new Error("Download failed"); return "APK"; },
    };
    if (outcome === "success") assert.equal(await client.downloadAndroidUpdate({ updater }), "APK");
    else await assert.rejects(client.downloadAndroidUpdate({ updater }), /Download failed/);
    t.mock.timers.tick(120_000);
    await Promise.resolve();
    assert.equal(stopCalls, 0);
  });
}
