import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { BaseService } from "../src/client/services/base-service.js";

describe("Client BaseService", () => {
  it("returns the pending record after two seconds and stores the late confirmation", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const records = [];
    let finish;
    const response = new Promise(resolve => { finish = resolve; });
    let complete;
    const completed = new Promise(resolve => { complete = resolve; });
    const service = new BaseService({
      name: "clientes", createAdapter: () => memoryAdapter(records),
      operations: { create: { path: "/clientes", method: "POST" } },
      client: { connected: () => true, request: () => response, beginSync: () => ({ update() {}, complete }) },
    });
    const record = { id: -1, name: "Ana", pending: true, operation: "create" };
    await service.adapter.add(record);
    const sending = service.pushOne(record);
    t.mock.timers.tick(2000);
    assert.deepEqual(await sending, { ok: true, data: record });
    assert.deepEqual(records, [record]);
    finish({ ok: true, data: { id: 42, name: "Ana" } });
    await completed;
    assert.deepEqual(records, [{ id: 42, name: "Ana" }]);
  });

  for (const operation of ["create", "update", "remove"]) {
    it(`keeps an online ${operation} in cache by default after HTTP 500`, async () => {
      const records = operation === "create" ? [] : [{ id: 42, name: "Ana" }];
      const service = new BaseService({
        name: "clientes", createAdapter: () => memoryAdapter(records),
        operations: { [operation]: { path: "/clientes", method: "POST" } },
        client: { connected: () => true, async request() {
          assert.equal(records[0].pending, true);
          throw Object.assign(new Error("Internal Server Error"), { status: 500 });
        } },
      });
      const save = () => operation === "create" ? service.save({ id: 42, name: "Ana" })
        : operation === "update" ? service.save({ id: 42, name: "Editada" }) : service.remove(42);
      await assert.rejects(save(), /Internal Server Error/);
      assert.equal(records[0].pending, true);
      assert.equal(records[0].operation, operation);
      assert.equal(records[0].status, "error");
    });
  }

  it("save creates new records with or without a key and updates cached records", async () => {
    const records = [];
    const calls = [];
    let online = false;
    const service = new BaseService({ name: "clientes", createAdapter: () => memoryAdapter(records),
      operations: { create: { path: "/clientes", method: "POST" }, update: { path: "/clientes/{id}", method: "PUT" } },
      client: { connected: () => online, async request(path, options) {
        calls.push({ path, ...options });
        return { ok: true, data: options.body };
      } },
    });
    const created = await service.save({ name: "Ana" });
    assert.equal(created.data.operation, "create");
    await service.save({ id: created.data.id, name: "Ana editada" });
    assert.equal(records[0].operation, "create");
    assert.equal(records[0].name, "Ana editada");
    assert.deepEqual(calls, []);
    online = true;
    await service.save({ id: created.data.id, name: "Ana confirmada" }, { pending: true });
    await service.save({ id: created.data.id, name: "Ana actualizada" }, { pending: false });
    await service.save({ id: "001", name: "Beto" }, { pending: false });
    assert.deepEqual(calls.map(call => [call.path, call.method]), [
      ["/clientes", "POST"], ["/clientes/-1", "PUT"], ["/clientes", "POST"],
    ]);
    assert.equal(records[0].name, "Ana actualizada");
    assert.deepEqual((await service.pending()).data, []);
  });

  it("saves an offline create successfully and sends the same pending record later", async () => {
    const records = [];
    const calls = [];
    let connected = false;
    const service = new BaseService({
      name: "clientes",
      client: {
        connected: () => connected,
        async request(path, options) {
          calls.push({ path, options });
          if (!connected) throw new Error("Network unavailable");
          return { ok: true, data: { id: 10, name: "Ana" } };
        },
      },
      operations: { create: { path: "/clientes", method: "POST" } },
      createAdapter: () => memoryAdapter(records),
    });

    const saved = await service.create({ name: "Ana" });
    assert.equal(saved.ok, true);
    assert.equal(saved.data.pending, true);
    assert.equal(saved.data.status, "pending");
    assert.equal(saved.data.message, "");
    assert.deepEqual(records, [saved.data]);
    assert.deepEqual(calls, []);

    connected = true;
    const pushed = await service.push(saved.data.id);
    assert.equal(pushed.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.body.id, saved.data.id);
    assert.deepEqual(records, [{ id: 10, name: "Ana" }]);
    await service.push();
    assert.equal(calls.length, 1);
  });

  for (const operation of ["update", "remove"]) {
    it(`saves an offline ${operation} without attempting a request`, async () => {
      const records = [{ id: 42, name: "Ana" }];
      let requests = 0;
      const service = new BaseService({
        name: "clientes",
        client: {
          connected: () => false,
          async request() {
            requests++;
            throw new Error("Network unavailable");
          },
        },
        createAdapter: () => memoryAdapter(records),
      });

      const result = operation === "update"
        ? await service.update(42, { name: "Ana editada" })
        : await service.remove(42);
      assert.equal(result.ok, true);
      assert.equal(result.data.operation, operation);
      assert.equal(result.data.pending, true);
      assert.equal(result.data.status, "pending");
      assert.deepEqual(records, [result.data]);
      assert.equal(requests, 0);
    });
  }

  it("applies partial audit SSE updates and deletes using rowId", async () => {
    const records = [{ id: 1, nombre: "Ana", activo: true }];
    const service = new BaseService({
      client: {},
      name: "clientes",
      createAdapter: () => memoryAdapter(records),
    });

    await service.applyData({ action: "bulk-update", rowId: "1", new: { activo: false } });
    assert.deepEqual(records, [{ id: 1, nombre: "Ana", activo: false }]);

    await service.applyData({ action: "bulk-delete", rowId: "1", old: { nombre: "Ana" }, new: {} });
    assert.deepEqual(records, []);
  });

  it("sends discovered operations through the public request helper", async () => {
    const calls = [];
    const service = new BaseService({
      client: {
        async request(path, options) {
          calls.push({ path, options });
          return { ok: true, data: { ruc: "123" } };
        },
      },
      name: "clientes",
      operations: {
        ruc: { path: "/clientes/ruc/{ruc}", method: "GET" },
      },
      createAdapter: () => memoryAdapter(),
    });

    const result = await service.request("ruc", { params: { ruc: "123" }, query: { exact: true } });

    assert.deepEqual(result, { ok: true, data: { ruc: "123" } });
    assert.deepEqual(calls, [
      {
        path: "/clientes/ruc/123",
        options: { method: "GET", query: { exact: true }, body: undefined },
      },
    ]);
  });

  it("pulls list pages and stores downloaded records locally", async () => {
    const records = [];
    const adapter = memoryAdapter(records);
    const calls = [];
    const received = [];
    const service = new BaseService({
      client: {
        async markDataReceived(value) {
          assert.equal(records.length, 2, "Save the cursor after all pages are stored");
          received.push(value);
        },
        async request(path, options) {
          calls.push({ path, options });
          if (options.query.page === 2) return { ok: true, data: [{ id: 2, name: "Beto" }], lastUpdateAt: "2026-11-24T15:00:00-03:00" };
          return { ok: true, data: [{ id: 1, name: "Ana" }], meta: { hasNextPage: true, page: 1 }, lastUpdateAt: "2026-11-24T14:00:00-03:00" };
        },
      },
      name: "clientes",
      operations: {
        list: { path: "/clientes", method: "GET" },
      },
      createAdapter: () => adapter,
    });

    const result = await service.pull();
    assert.deepEqual(received, ["2026-11-24T14:00:00-03:00"]);

    assert.deepEqual(result, {
      ok: true,
      data: [
        { id: 1, name: "Ana" },
        { id: 2, name: "Beto" },
      ],
    });
    assert.deepEqual(records, [
      { id: 1, name: "Ana" },
      { id: 2, name: "Beto" },
    ]);
    assert.deepEqual(calls.map((call) => call.options.query), [{}, { page: 2 }]);
  });

  it("stores and sends delete operations as pending when requested", async () => {
    const records = [{ id: 1, name: "Ana" }];
    const calls = [];
    const service = new BaseService({
      client: {
        connected: () => true,
        async request(path, options) {
          calls.push({ path, options });
          return { ok: true, data: { id: 1 } };
        },
      },
      name: "clientes",
      operations: {
        remove: { path: "/clientes/{id}", method: "DELETE" },
      },
      createAdapter: () => memoryAdapter(records),
    });

    const result = await service.remove(1, { pending: true });

    assert.equal(result.ok, true);
    assert.deepEqual(calls, [
      {
        path: "/clientes/1",
        options: { method: "DELETE", query: {}, body: undefined },
      },
    ]);
    assert.deepEqual(records, []);
    await service.push();
    assert.equal(calls.length, 1);
  });

  it("sends delete requests when removing while connected", async () => {
    const records = [{ id: 1, name: "Ana" }];
    const calls = [];
    const service = new BaseService({
      client: {
        connected() {
          return true;
        },
        async request(path, options) {
          calls.push({ path, options });
          return { ok: true, data: { id: 1 } };
        },
      },
      name: "clientes",
      operations: {
        remove: { path: "/clientes/{id}", method: "DELETE" },
      },
      createAdapter: () => memoryAdapter(records),
    });

    const result = await service.remove(1, { pending: false });

    assert.deepEqual(result, { ok: true, data: { id: 1 } });
    assert.deepEqual(calls, [
      {
        path: "/clientes/1",
        options: { method: "DELETE", query: {}, body: undefined },
      },
    ]);
    assert.deepEqual(records, []);
  });

  it("sends update requests directly when pending is false", async () => {
    const records = [{ id: 1, name: "Ana" }];
    const calls = [];
    const service = new BaseService({
      client: {
        async request(path, options) {
          calls.push({ path, options });
          return { ok: true, data: { id: 1, name: "Ana editada" } };
        },
      },
      name: "clientes",
      operations: {
        update: { path: "/clientes/{id}", method: "PUT" },
      },
      createAdapter: () => memoryAdapter(records),
    });

    const result = await service.update("1", { name: "Ana editada" }, { pending: false });

    assert.deepEqual(result, { ok: true, data: { id: 1, name: "Ana editada" } });
    assert.deepEqual(calls, [
      {
        path: "/clientes/1",
        options: { method: "PUT", query: {}, body: { name: "Ana editada" } },
      },
    ]);
    assert.deepEqual(records, [{ id: 1, name: "Ana editada" }]);
  });

  it("replaces temporary create records with the server response after sending", async () => {
    const records = [];
    const calls = [];
    const service = new BaseService({
      client: {
        connected: () => true,
        async request(path, options) {
          calls.push({ path, options });
          return { ok: true, data: { id: 10, name: "Ana" } };
        },
      },
      name: "clientes",
      operations: {
        create: { path: "/clientes", method: "POST" },
      },
      createAdapter: () => memoryAdapter(records),
    });

    const result = await service.create({ name: "Ana" }, { pending: true });

    assert.equal(result.ok, true);
    assert.deepEqual(calls, [
      {
        path: "/clientes",
        options: { method: "POST", query: {}, body: { id: -1, name: "Ana" } },
      },
    ]);
    assert.deepEqual(records, [{ id: 10, name: "Ana" }]);
  });

  for (const online of [false, true]) {
    it(`keeps an edited pending create as POST when online=${online}`, async () => {
      const records = [{ id: 1, name: "Ana", pending: true, operation: "create", status: "error", message: "Rejected", errors: { name: "Invalid" } }];
      const calls = [];
      let connected = online;
      let reject = true;
      const service = new BaseService({
        name: "clientes", createAdapter: () => memoryAdapter(records),
        operations: { create: { path: "/clientes", method: "POST" }, update: { path: "/clientes/{id}", method: "PUT" } },
        client: { connected: () => connected, async request(path, options) {
          calls.push({ path, ...options });
          if (reject) throw new Error("Rejected");
          return { ok: true, data: { id: 10, name: "ANA EDITADA", createdAt: "2026-10-22" } };
        } },
      });
      if (online) await assert.rejects(() => service.update(1, { name: "Ana editada" }), /Rejected/);
      else await service.update(1, { name: "Ana editada" });
      assert.equal(records[0].operation, "create");
      assert.equal(records[0].name, "Ana editada");
      assert.equal(calls.length, online ? 1 : 0);
      connected = true;
      reject = false;
      assert.equal((await service.push()).ok, true);
      assert.ok(calls.every(call => call.method === "POST" && call.path === "/clientes"));
      assert.equal(calls.at(-1).body.name, "Ana editada");
      assert.equal(Object.hasOwn(calls.at(-1).body, "pending"), false);
      assert.deepEqual(records, [{ id: 10, name: "ANA EDITADA", createdAt: "2026-10-22" }]);
      assert.deepEqual((await service.pending()).data, []);
    });

    it(`cancels a pending create locally when online=${online}`, async () => {
      const records = [{ id: 1, pending: true, operation: "create", status: "error" }];
      const service = new BaseService({ name: "clientes", createAdapter: () => memoryAdapter(records),
        client: { connected: () => online, request() { assert.fail("An unsent create must not issue DELETE"); } },
      });
      assert.equal((await service.remove(1)).ok, true);
      assert.deepEqual(records, []);
      assert.deepEqual((await service.push()).results, []);
    });
  }

  it("keeps a confirmed create when the server preserves its key", async () => {
    const records = [{ id: "001", name: "Ana", pending: true, operation: "create" }];
    const service = new BaseService({ name: "clientes", createAdapter: () => memoryAdapter(records),
      operations: { create: { path: "/clientes", method: "POST" } },
      client: { async request() { return { ok: true, data: { id: "001", name: "ANA" } }; } },
    });
    assert.equal((await service.push()).ok, true);
    assert.deepEqual(records, [{ id: "001", name: "ANA" }]);
    assert.deepEqual((await service.push()).results, []);
  });

  it("propagates validation errors from pending sends", async () => {
    const records = [];
    const service = new BaseService({
      client: {
        connected: () => true,
        async request() {
          const error = new Error("Validacion");
          error.errors = { ruc: "RUC no cumple con el formato esperado" };
          throw error;
        },
      },
      name: "clientes",
      operations: {
        create: { path: "/clientes", method: "POST" },
      },
      createAdapter: () => memoryAdapter(records),
    });

    await assert.rejects(
      () => service.create({ ruc: "bad", name: "Ana" }, { pending: true }),
      (error) => {
        assert.deepEqual(error.errors, { ruc: "RUC no cumple con el formato esperado" });
        return true;
      },
    );
    assert.deepEqual(records[0].errors, { ruc: "RUC no cumple con el formato esperado" });
  });

  it("throws an Error with details when a pending update cannot be sent", async () => {
    const records = [{ id: 1, name: "Ana" }];
    const service = new BaseService({
      client: {
        connected: () => true,
        async request() {
          const error = new Error("Validacion");
          error.errors = { name: "Nombre inválido" };
          throw error;
        },
      },
      name: "clientes",
      operations: { update: { path: "/clientes/{id}", method: "PUT" } },
      createAdapter: () => memoryAdapter(records),
    });

    await assert.rejects(
      () => service.update(1, { name: "" }, { pending: true }),
      (error) => error instanceof Error && error.message === "Validacion" && error.errors.name === "Nombre inválido",
    );
    assert.equal(records[0].status, "error");
  });

  it("validates records with yep json schemas", async () => {
    const service = new BaseService({
      client: schemaClient("clientes", {
        create: {
          type: "object",
          required: ["nombre"],
          properties: {
            nombre: { type: "string" },
            ruc: { type: "string", pattern: "^[0-9]+$" },
          },
        },
      }),
      name: "clientes",
      createAdapter: () => memoryAdapter(),
    });

    assert.deepEqual(await service.validate({ nombre: "Ana", ruc: "123" }, "create"), { nombre: "Ana", ruc: "123" });
    await assert.rejects(
      () => service.validate({ ruc: "abc" }, "create"),
      (error) => {
        assert.equal(error.errors.nombre, "Nombre es requerido");
        assert.equal(error.errors.ruc, "Ruc no cumple con el formato esperado");
        return true;
      },
    );
  });

  it("validates unique fields against the local service list", async () => {
    const service = new BaseService({
      client: schemaClient("clientes", {
        create: {
          type: "object",
          properties: { email: { type: "string", unique: true } },
        },
        update: {
          type: "object",
          properties: { email: { type: "string", unique: true } },
        },
      }),
      name: "clientes",
      createAdapter: () => memoryAdapter([{ id: 1, email: "ana@example.com" }]),
    });

    await assert.rejects(
      () => service.validate({ email: "ana@example.com" }, "create"),
      (error) => error.errors.email === "Ya existe un registro con este valor",
    );
    assert.deepEqual(await service.validate({ id: 1, email: "ana@example.com" }, "update"), { email: "ana@example.com" });
  });

  it("validates one field with validateAt", async () => {
    const service = new BaseService({
      client: schemaClient("clientes", {
        update: {
          type: "object",
          properties: {
            ruc: { type: "string", pattern: "^[0-9]+$" },
          },
        },
      }),
      name: "clientes",
      createAdapter: () => memoryAdapter(),
    });

    assert.equal(await service.validateAt("ruc", { ruc: "123" }, "update"), "123");
    await assert.rejects(
      () => service.validateAt("ruc", { ruc: "abc" }, "update"),
      (error) => {
        assert.deepEqual(error.errors, { ruc: "Ruc no cumple con el formato esperado" });
        return true;
      },
    );
  });

  it("loads validation schemas from the schema service cache", async () => {
    const service = new BaseService({
      client: schemaClient("clientes", {
      create: {
        type: "object",
        required: ["nombre"],
        properties: { nombre: { type: "string" } },
      },
      }),
      name: "clientes",
      createAdapter: () => memoryAdapter(),
    });

    await assert.rejects(
      () => service.validate({}, "create"),
      (error) => {
        assert.deepEqual(error.errors, { nombre: "Nombre es requerido" });
        return true;
      },
    );
  });
});

function memoryAdapter(records = []) {
  return {
    async getAll() {
      return records;
    },
    async get(id) {
      return records.find((record) => String(record.id) === String(id)) || null;
    },
    async add(value) {
      const values = Array.isArray(value) ? value : [value];
      for (const item of values) await this.put(item.id, item);
      return value;
    },
    async put(id, value) {
      const index = records.findIndex((record) => String(record.id) === String(id));
      if (index >= 0) records[index] = value;
      else records.push(value);
      return value;
    },
    async delete(id) {
      const index = records.findIndex((record) => String(record.id) === String(id));
      if (index >= 0) records.splice(index, 1);
    },
    async clear() {
      records.splice(0);
    },
  };
}

function schemaClient(serviceName, schemas) {
  return {
    service(name) {
      if (name !== "schema") throw new Error("missing service");
      return {
        async get(id) {
          return { ok: id === serviceName, data: id === serviceName ? { id, ...schemas } : null };
        },
      };
    },
  };
}
