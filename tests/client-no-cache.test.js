import { it } from "node:test";
import assert from "node:assert/strict";
import { createApp, effectScope } from "vue";
import { createApi, defineResource } from "../src/server/index.js";
import { createApiClient, BaseService, MapAdapter } from "../src/client/index.js";
import { createApiVue, useApiService } from "../src/vue/index.js";
import { createTestSeq } from "./helpers/seq.js";

it("publishes cache:false and performs direct CRUD without preloads, stored records or offline pending work", async t => {
  const seq = createTestSeq({ logging: false });
  const api = await createApi({ seq, basePath: "/api", schema: true, modules: [
    { name: "items", modelName: "NoCacheItem", cache: false, timestamps: false, maxSize: 1,
      attributes: { id: { type: "integer", primaryKey: true, autoIncrement: true }, description: { type: "string", allowNull: false } },
      details: [{ name: "lines", modelName: "NoCacheLine", foreignKey: "itemId", timestamps: false,
        attributes: { id: { type: "integer", primaryKey: true, autoIncrement: true }, itemId: { type: "integer", allowNull: false }, description: { type: "string", allowNull: false } } }] },
    { name: "defaults", resource: defineResource({ modelName: "CachedItem", timestamps: false,
      attributes: { id: { type: "integer", primaryKey: true } } }) },
    { name: "explicit", resource: defineResource({ modelName: "ExplicitNoCache", cache: false, timestamps: false,
      attributes: { id: { type: "integer", primaryKey: true } } }) },
  ] });
  await seq.authenticate(); await seq.init(); await seq.sync({ force: true });
  const server = await new Promise(resolve => { const listener = api.app.listen(0, "127.0.0.1", () => resolve(listener)); });
  t.after(async () => { await api.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const url = `http://127.0.0.1:${server.address().port}/api`;
  const document = await (await fetch(`${url}/schema.json`)).json();
  assert.equal(document.services.find(service => service.name === "items").cache, false);
  assert.equal(document.services.find(service => service.name === "defaults").cache, true);
  assert.equal(document.services.find(service => service.name === "explicit").cache, false);
  const adapters = new Map();
  const requests = [];
  let offline = false;
  const client = createApiClient({ url, adapter: new MapAdapter(), changes: false, sse: false, serviceSyncDelay: 0,
    createAdapter: options => {
      if (!adapters.has(options.service)) adapters.set(options.service, new MapAdapter(new Map(), options.keyOf));
      return adapters.get(options.service);
    }, fetch: (target, options) => {
      requests.push({ path: new URL(target).pathname, method: options.method });
      if (offline) throw new TypeError("Failed to fetch");
      return fetch(target, options);
    },
  });
  t.after(() => client.destroy());
  for (let attempt = 0; !client.connected() && attempt < 20; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(client.connected(), true);
  await client.syncServices();
  await client.syncServices(true);
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(requests.filter(request => request.path.startsWith("/api/items")).length, 0);
  assert.equal(adapters.has("items"), false, "No persistent adapter is created for this model");
  const service = client.service("items");
  assert.equal(service.cache, false);
  const first = (await service.create({ description: "First" })).data;
  const second = (await service.save({ description: "Second" })).data;
  assert.equal((await service.list({ page: 2 })).data[0].id, second.id);
  assert.equal((await service.get(first.id)).data.description, "First");
  await service.save({ ...first, description: "Changed" });
  assert.equal((await service.pullOne(first.id)).data.description, "Changed");
  assert.equal((await service.pull({ page: 2 })).data[0].id, second.id);
  const detail = (await service.createDetail(first.id, "lines", { description: "Detail" })).data;
  assert.equal((await service.updateDetail(first.id, "lines", detail.id, { description: "Updated detail" })).data.description, "Updated detail");
  await service.removeDetail(first.id, "lines", detail.id);
  await service.applyData({ action: "create", new: { id: 90, description: "SSE" } });
  await service.applyData({ action: "update", old: first, new: { description: "Changes" } });
  await service.remove(first.id);
  assert.deepEqual(await service.adapter.getAll(), []);
  assert.deepEqual((await service.pending()).data, []);
  assert.deepEqual((await client.service("pending").list()).data, []);
  assert.equal(await client.adapter.get("sync:items"), null);
  offline = true;
  for (const execute of [() => service.list(), () => service.get(second.id), () => service.create({ description: "Offline" }),
    () => service.update(second.id, { description: "Offline" }), () => service.remove(second.id)]) {
    await assert.rejects(execute(), error => error.code === "NETWORK_ERROR");
  }
  assert.deepEqual(await service.adapter.getAll(), []);
  assert.deepEqual((await service.push()).results, []);
  assert.deepEqual((await service.pending()).data, []);
});

it("keeps uncached Vue results reactive and preserves server query parameters without event fetch loops", async () => {
  const listeners = new Set();
  const queries = [];
  let releaseInitial;
  const initial = new Promise(resolve => { releaseInitial = resolve; });
  const client = {
    session: async () => ({}), service: () => service, services: () => new Map([["items", service]]),
    onChange: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    notifyChange: event => { for (const listener of listeners) listener({ type: "cache", ...event }); },
    request: async (_path, options) => {
      if (options.method === "GET") {
        queries.push(options.query);
        if (queries.length === 1) return initial;
        return { ok: true, data: [{ id: options.query.page || 1 }] };
      }
      return { ok: true, data: { id: 1 } };
    },
  };
  const service = new BaseService({ client, name: "items", cache: false, schemas: { create: { type: "object", properties: { description: { type: "string" } } } }, operations: {
    list: { path: "/items", method: "GET" }, create: { path: "/items", method: "POST" },
  } });
  const api = createApiVue(client);
  const app = createApp({ render: () => null });
  app.use(api);
  const scope = effectScope();
  try {
    const resource = scope.run(() => app.runWithContext(() => useApiService("items")));
    await resource.list({ page: 2, description: "Filter" });
    releaseInitial({ ok: true, data: [{ id: 1 }] });
    await Promise.resolve(); await Promise.resolve();
    assert.deepEqual(resource.records.value, [{ id: 2 }]);
    const before = queries.length;
    for (const listener of listeners) listener({ type: "online", source: "ping" });
    assert.equal(queries.length, before);
    await resource.create({ description: "New" });
    assert.equal(queries.length, before + 1, "One refresh after writing, with no cache-event loop");
    assert.deepEqual(queries.at(-1), { page: 2, description: "Filter" });
    await resource.pull({ page: 3 });
    assert.deepEqual(resource.records.value, [{ id: 3 }]);
    assert.deepEqual(await service.adapter.getAll(), []);
  } finally { scope.stop(); api.dispose(); }
});
