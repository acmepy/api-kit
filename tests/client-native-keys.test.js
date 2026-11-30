import { it } from "node:test";
import assert from "node:assert/strict";
import { BaseService } from "../src/client/services/base-service.js";
import { createAdapter } from "../src/client/adapters/index.js";
import { formatUrlDateTime } from "../src/date-time.js";

for (const type of ["memory", "localStorage", "indexedDB"]) {
  it(`${type} keeps native composite keys distinct through offline CRUD, push and SSE`, async () => {
    let online = false;
    const calls = [];
    const storage = new Map();
    const idbKeyval = {
      createStore: () => new Map(),
      values: async store => [...store.values()], get: async (key, store) => store.get(key),
      set: async (key, value, store) => { store.set(key, value); },
      setMany: async (entries, store) => { entries.forEach(([key, value]) => store.set(key, value)); },
      del: async (key, store) => { store.delete(key); }, clear: async store => { store.clear(); },
    };
    const service = new BaseService({
      name: "items", primaryKeyAttributes: ["lista", "articulo"], details: { extras: {} },
      client: { connected: () => online, request: async (path, options) => {
        calls.push({ path, ...options }); return { ok: true, data: options.body };
      } },
      operations: { create: { path: "/items", method: "POST" }, update: { path: "/items/{id}", method: "PUT" }, remove: { path: "/items/{id}", method: "DELETE" } },
      createAdapter: options => createAdapter({ ...options, type, idbKeyval,
        storage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
      }),
    });
    await service.save({ lista: "001", articulo: "A1", precio: 10, extras: [{ codigo: "01" }] });
    await service.save({ lista: "002", articulo: "A1", precio: 20 });
    assert.equal((await service.list()).data.length, 2);
    const key = { lista: "001", articulo: "A1" };
    assert.equal(service.keyOf(key), "001|A1");
    assert.equal((await service.get("001|A1")).data.lista, "001");
    assert.equal((await service.get(key)).data.id, undefined);
    online = true;
    await service.push(key);
    assert.equal(calls[0].body.lista, "001");
    assert.deepEqual(calls[0].body.extras, [{ codigo: "01" }]);
    online = false;
    const other = { lista: "002", articulo: "A1" };
    await service.save({ ...other, precio: 30 });
    online = true;
    await service.push(other);
    assert.equal(calls[1].path, "/items");
    assert.equal(calls[1].method, "POST");
    assert.deepEqual(calls[1].body, { ...other, precio: 30 });
    await service.save({ ...other, precio: 35 }, { pending: true });
    assert.equal(calls[2].path, "/items/002");
    assert.equal(calls[2].method, "PUT");
    assert.deepEqual(calls[2].query, other);
    await service.applyData({ action: "update", old: other, new: { precio: 40 } });
    assert.equal((await service.get(other)).data.precio, 40);
    online = false;
    await service.remove(other);
    online = true;
    await service.push(other);
    assert.equal(calls[3].method, "DELETE");
    assert.deepEqual(calls[3].query, other);
    await service.applyData({ action: "delete", old: other });
    assert.equal((await service.list()).data.length, 1);
    await service.applyData({ action: "delete", old: key });
    assert.deepEqual((await service.list()).data, []);
    online = false;
    await service.create({ ...other, precio: 50 });
    online = true;
    await service.remove(other);
    assert.deepEqual((await service.list()).data, []);
    assert.equal(calls.length, 4);
    await assert.rejects(() => service.create({ lista: "001|002", articulo: "A1" }), /no admite/);
    await assert.rejects(() => service.request("update", { params: { id: "001|A1" }, body: { precio: 99 } }), /componentes/);
    assert.equal(calls.length, 4, "A generated cache key is never sent as the server's primary key");
  });
}

it("composite cache keys follow attribute order and preserve zero and leading zeros", () => {
  const service = new BaseService({ client: {}, name: "cuotas",
    primaryKeyAttributes: ["tipComprobante", "serComprobante", "nroComprobante", "nroCuota"],
  });
  assert.equal(service.keyOf({ nroCuota: 1, nroComprobante: 15513, serComprobante: "R11-005", tipComprobante: "FCR" }), "FCR|R11-005|15513|1");
  assert.equal(service.keyOf({ tipComprobante: "FCR", serComprobante: "001", nroComprobante: 0, nroCuota: 0 }), "FCR|001|0|0");
  assert.equal(service.keyOf({ tipComprobante: "FCR" }), undefined);
  const single = new BaseService({ client: {}, name: "simple", primaryKeyAttributes: ["codigo"] });
  assert.equal(single.keyOf({ codigo: 0 }), 0);
  assert.equal(single.keyOf({ codigo: "001|A" }), "001|A");
});

it("formats date primary keys in URLs like changes without modifying bodies or cache keys", async () => {
  const calls = [];
  const service = new BaseService({ name: "inventarios", primaryKeyAttributes: ["fecInv", "codBien"],
    primaryKeyTypes: { fecInv: "DATE", codBien: "STRING" },
    operations: Object.fromEntries(["get", "update", "remove"].map(name => [name, { method: name === "get" ? "GET" : name === "update" ? "PUT" : "DELETE", path: "/inventarios/{id}" }])),
    client: { request: async (path, options) => { calls.push({ path, ...options }); return { ok: true }; } },
  });
  const key = { fecInv: "2026-06-30T03:00:00.123Z", codBien: "CM020028" };
  const body = { ...key, codSucursal: "03" };
  for (const name of ["get", "update", "remove"]) await service.request(name, { params: { id: key }, body });
  const formatted = formatUrlDateTime(key.fecInv);
  for (const call of calls) {
    assert.equal(call.path, `/inventarios/${encodeURIComponent(formatted)}`);
    assert.deepEqual(call.query, { fecInv: formatted, codBien: key.codBien });
    assert.equal(call.body, body);
  }
  assert.equal(service.keyOf(key), `${key.fecInv}|CM020028`);
  assert.equal(key.fecInv, "2026-06-30T03:00:00.123Z");
});
