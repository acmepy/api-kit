import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createApiClient, BaseService, SchemaService, SessionService, version } from "../src/client/index.js";
import { createApiVue } from "../src/vue/index.js";

describe("client public API", () => {
  it("reports local diagnostics without disclosing session data and preserves error references", async () => {
    const adapters = adapterRegistry();
    const txId = "5208b08d-c3db-4325-b54a-38f4fe7e9a61";
    const client = createApiClient({ url: "http://server/api", adapter: adapters.root,
      createAdapter: adapters.createAdapter, appName: "pos-app", sse: false, changes: false,
      fetch: async url => new URL(url).pathname === "/api/ping"
        ? jsonResponse({ ok: true, data: { pong: true } })
        : new Response(JSON.stringify({ ok: false, code: "TEST_ERROR" }), {
          status: 500, headers: { "Content-Type": "application/json", "X-Transaction-Id": txId },
        }),
    });
    try {
      await client.sessionService().create({ id: "session", token: "private-token", user: { id: "private-user" } });
      const snapshot = await client.diagnostics();
      assert.equal(snapshot.application.name, "pos-app");
      assert.equal(snapshot.session.status, "local");
      assert.equal(snapshot.sync.pending, 0);
      assert.doesNotMatch(JSON.stringify(snapshot), /private-token|private-user/);
      await assert.rejects(client.request("/failure"), { txId, code: "TEST_ERROR" });
    } finally { client.destroy(); }
  });

  it("restores the server cursor after restart and keeps it on empty or failed changes", async () => {
    const adapters = adapterRegistry();
    await adapters.forService("schema").put("document", schemaDocument());
    await adapters.forService("schema").put("metadata", { id: "metadata", lastUpdateAt: new Date().toISOString() });
    const saved = "2026-11-24T14:47:12.668-03:00";
    const newer = "2026-11-24T14:51:00.020-03:00";
    const queries = [];
    let data = [];
    const create = () => createApiClient({ url: "http://server/api", adapter: adapters.root,
      createAdapter: adapters.createAdapter, changes: false, sse: false,
      serviceSyncDelay: false, pingInterval: 60_000,
      fetch: async url => {
        const parsed = new URL(url);
        if (parsed.pathname === "/api/changes") {
          queries.push(parsed.searchParams.get("since"));
          return jsonResponse({ ok: true, data, lastUpdateAt: newer });
        }
        return jsonResponse({ ok: true, data: [{ id: 1, nombre: "Ana" }], lastUpdateAt: saved });
      },
    });
    let client = create();
    try {
      await client.syncServices();
      await client.service("clientes").pull();
      assert.equal((await adapters.root.get("changes:metadata")).lastUpdateAt, saved);
      client.destroy();
      client = create();
      await client.syncServices();
      await client.changes();
      const expected = queries[0];
      const isoSince = expected.replace(/^(.*)_(\d{2})\.(\d{2})\.(\d{2})\.(\d{3})([+-]\d{2})(\d{2})$/, "$1T$2:$3:$4.$5$6:$7");
      assert.equal(Date.parse(isoSince), Date.parse(saved), "Restart uses the exact saved server instant");
      const restored = client.lastReceivedAt();
      assert.equal((await adapters.root.get("changes:metadata")).lastUpdateAt, saved);
      await client.changes();
      assert.equal(queries.at(-1), expected);
      assert.equal(client.lastReceivedAt(), restored);
      data = [{ service: "clientes", action: "update", new: { id: 1, nombre: "Editada" } }];
      const apply = client.service("clientes").applyData.bind(client.service("clientes"));
      client.service("clientes").applyData = async () => { throw new Error("storage failed"); };
      await assert.rejects(client.changes(), /storage failed/);
      assert.equal((await adapters.root.get("changes:metadata")).lastUpdateAt, saved);
      client.service("clientes").applyData = apply;
      await client.changes();
      assert.equal((await adapters.root.get("changes:metadata")).lastUpdateAt, newer);
      assert.equal((await client.service("clientes").get(1)).data.nombre, "Editada");
    } finally { client.destroy(); }
  });
  it("persists SSE server time after applying an event and ignores heartbeats", async () => {
    const adapters = adapterRegistry();
    await adapters.forService("schema").put("document", schemaDocument());
    await adapters.forService("schema").put("metadata", { id: "metadata", lastUpdateAt: new Date().toISOString() });
    let stream;
    const timestamp = "2026-11-24T14:47:12.668-03:00";
    const client = createApiClient({ url: "http://server/api", adapter: adapters.root,
      createAdapter: adapters.createAdapter, changes: false, serviceSyncDelay: false, pingInterval: 60_000,
      fetch: async url => {
        const path = new URL(url).pathname;
        if (path === "/api/login") return jsonResponse({ ok: true, data: { id: "session", token: "token" } });
        if (path === "/api/sse") return new Response(new ReadableStream({ start(controller) { stream = controller; } }));
        return jsonResponse({ ok: true, data: [] });
      },
    });
    try {
      const applied = new Promise(resolve => client.onChange(event => { if (event.type === "sse") resolve(); }));
      await client.login({ username: "admin", password: "1234" });
      stream.enqueue(new TextEncoder().encode(`event: audit\ndata: ${JSON.stringify({ service: "clientes", action: "create", new: { id: 1, nombre: "Ana" }, lastUpdateAt: timestamp })}\n\n`));
      await applied;
      assert.equal((await adapters.root.get("changes:metadata")).lastUpdateAt, timestamp);
      assert.equal((await client.service("clientes").get(1)).data.nombre, "Ana");
      const receivedAt = client.lastReceivedAt();
      const heartbeat = new Promise(resolve => client.onChange(event => { if (event.type === "online" && event.source === "sse") resolve(); }));
      stream.enqueue(new TextEncoder().encode(": heartbeat\n\n"));
      await heartbeat;
      assert.equal(client.lastReceivedAt(), receivedAt);
      assert.equal((await adapters.root.get("changes:metadata")).lastUpdateAt, timestamp);
    } finally { client.destroy(); }
  });
  it("stores cache timestamps with a local offset and reuses fresh cache metadata", async () => {
    const adapters = adapterRegistry();
    let requests = 0;
    const client = createApiClient({ url: "http://server/api", adapter: adapters.root,
      createAdapter: adapters.createAdapter, pingInterval: 60_000,
      fetch: async () => { requests++; return jsonResponse({ ok: true, data: { total: 1 } }); },
    });
    try {
      await client.markServiceCacheUpdated("clientes");
      await client.cachedRequest("dashboard", "/dashboard");
      for (const key of ["sync:clientes", "cache:dashboard"]) {
        const { lastUpdateAt } = await adapters.root.get(key);
        assert.match(lastUpdateAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/);
        assert.ok(Number.isFinite(Date.parse(lastUpdateAt)));
      }
      const before = requests;
      const cached = await client.cachedRequest("dashboard", "/dashboard");
      assert.equal(cached.cached, true);
      assert.equal(cached.refresh, undefined);
      assert.equal(requests, before);
    } finally { client.destroy(); }
  });
  it("sends changes dates in a readable local format with milliseconds and offset", async () => {
    const urls = [];
    const client = createApiClient({ url: "http://server/api", changes: false, sse: false,
      fetch: async url => { urls.push(String(url)); return jsonResponse({ ok: true, data: [] }); },
      pingInterval: 60_000,
    });
    try {
      const date = new Date(2026, 10, 24, 10, 35, 45, 455);
      const offset = -date.getTimezoneOffset();
      const zone = `${offset >= 0 ? "+" : "-"}${String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0")}${String(Math.abs(offset) % 60).padStart(2, "0")}`;
      for (const value of [date, date.toISOString(), `2026-11-24_10.35.45.455${zone}`]) {
        await client.changes(value);
        const url = urls.filter(url => new URL(url).pathname === "/api/changes").at(-1);
        assert.equal(new URL(url).searchParams.get("since"), `2026-11-24_10.35.45.455${zone}`);
        assert.equal(url.includes("%3A"), false);
      }
      await client.changes();
      assert.match(new URL(urls.filter(url => new URL(url).pathname === "/api/changes").at(-1)).searchParams.get("since"), /^\d{4}-\d{2}-\d{2}_\d{2}\.\d{2}\.\d{2}\.\d{3}[+-]\d{4}$/);
      const receivedAt = client.lastReceivedAt();
      assert.equal(receivedAt, null, "Empty responses must not advance the cursor");
      await client.changes();
      assert.equal(client.lastReceivedAt(), null);
    } finally { client.destroy(); }
  });
  it("sends consumer name and version as informational headers", async () => {
    const calls = [];
    const client = createApiClient({
      url: "http://server/api", appName: "ventas", appVersion: "2.3.0",
      fetch: async (url, options) => { calls.push({ url, options }); return jsonResponse({ ok: true }); },
      pingInterval: 60_000,
    });
    try {
      await client.request("/example");
      const call = calls.find(({ url }) => new URL(url).pathname === "/api/example");
      assert.equal(call.options.headers["X-App-Name"], "ventas");
      assert.equal(call.options.headers["X-Client-Version"], version);
      assert.equal(call.options.headers["X-App-Version"], "2.3.0");
    } finally { client.destroy(); }
  });
  it("builds urls from the configured base url and query params", () => {
    const client = createApiClient({
      url: "http://server/api",
      fetch: async () => jsonResponse({ ok: true }),
      pingInterval: 60_000,
    });

    const url = new URL(client.url("/clientes", { page: 2, empty: null }));

    assert.equal(url.origin, "http://server");
    assert.equal(url.pathname, "/api/clientes");
    assert.equal(url.searchParams.get("page"), "2");
    assert.equal(url.searchParams.has("empty"), false);
  });

  it("registers the session service lazily", async () => {
    const client = createApiClient({
      url: "http://server/api",
      fetch: async () => jsonResponse({ ok: true }),
      pingInterval: 60_000,
    });

    const service = client.sessionService();
    const session = await client.session();

    assert.ok(service instanceof SessionService);
    assert.deepEqual(session, {});
    assert.equal(client.service("session"), service);
    assert.equal(client.services().has("session"), true);
  });

  it("sends bearer token from the local session cache", async () => {
    const calls = [];
    const adapter = memoryAdapter([["session", { token: "local-token", user: { id: "admin" } }]]);
    const client = createApiClient({
      url: "http://server/api",
      adapter,
      createAdapter: ({ service }) => service === "session" ? adapter : memoryAdapter(),
      fetch: async (url, options = {}) => {
        calls.push({ url: String(url), authorization: options.headers?.Authorization });
        return jsonResponse({ ok: true, data: { pong: true } });
      },
      pingInterval: 60_000,
    });

    const response = await client.request("/clientes");
    const requestCall = calls.find((call) => new URL(call.url).pathname === "/api/clientes");

    assert.equal(response.ok, true);
    assert.equal(requestCall.url, "http://server/api/clientes");
    assert.equal(requestCall.authorization, "Bearer local-token");
  });

  for (const operation of ["create", "update", "remove", "pull then create"]) {
    it(`preserves offline work after losing the connection during ${operation}`, async () => {
      const adapters = adapterRegistry();
      const calls = [];
      let networkDown = false;
      const client = createApiClient({
        url: "http://server/api",
        adapter: adapters.root,
        createAdapter: adapters.createAdapter,
        changes: false,
        sse: false,
        serviceSyncDelay: false,
        pingInterval: 60_000,
        fetch: async (url, options) => {
          const path = new URL(String(url)).pathname;
          calls.push({ path, method: options.method });
          if (networkDown) throw new TypeError("Failed to fetch");
          if (path === "/api/login") return jsonResponse({ ok: true, data: { id: "session", token: "token", user: { id: "admin" } } });
          if (path === "/api/schema.json") {
            const document = schemaDocument();
            Object.assign(document.services[0].operations, {
              update: { path: "/api/clientes/{id}", method: "PUT" },
              remove: { path: "/api/clientes/{id}", method: "DELETE" },
            });
            return jsonResponse(document);
          }
          return jsonResponse({ ok: true, data: [] });
        },
      });
      try {
        await wait(5);
        await client.login({ username: "admin" });
        const service = client.service("clientes");
        await service.adapter.put(42, { id: 42, nombre: "Original" });
        assert.equal(client.connected(), true);
        networkDown = true;
        if (operation === "pull then create") {
          await assert.rejects(() => service.pull(), (error) => error.code === "NETWORK_ERROR");
          assert.equal(client.connected(), false);
        }
        const write = () => operation === "update" ? service.update(42, { nombre: "Editado" })
          : operation === "remove" ? service.remove(42)
          : service.create({ nombre: "Nuevo" });
        let result;
        if (operation === "pull then create") result = await write();
        else {
          await assert.rejects(write(), /Failed to fetch/);
          result = { ok: true, data: (await service.pending()).data[0] };
        }
        assert.equal(result.ok, true);
        assert.equal(result.data.pending, true);
        assert.equal(result.data.status, operation === "pull then create" ? "pending" : "error");
        assert.equal(result.data.operation, operation === "pull then create" ? "create" : operation);
        assert.deepEqual((await service.get(result.data.id)).data, result.data);
        assert.equal(client.connected(), false);
        assert.equal(await client.token(), "token");
        const writes = calls.filter((call) => call.path.startsWith("/api/clientes") && call.method !== "GET");
        assert.equal(writes.length, operation === "pull then create" ? 0 : 1);
        await service.create({ nombre: "Otro" });
        assert.equal((await service.pending()).data.length, 2);
      } finally {
        client.destroy();
      }
    });
  }

  for (const failure of [400, 401, 500, "forced direct", "abort"]) {
    it(`does not create pending records with pending:false for ${failure}`, async () => {
      const adapters = adapterRegistry();
      let fail = false;
      const client = createApiClient({
        url: "http://server/api",
        adapter: adapters.root,
        createAdapter: adapters.createAdapter,
        changes: false,
        sse: false,
        serviceSyncDelay: false,
        pingInterval: 60_000,
        fetch: async (url) => {
          const path = new URL(String(url)).pathname;
          if (path === "/api/login") return jsonResponse({ ok: true, data: { id: "session", token: "token" } });
          if (path === "/api/schema.json") return jsonResponse(schemaDocument());
          if (fail && path === "/api/clientes") {
            if (failure === "forced direct") throw new TypeError("Failed to fetch");
            if (failure === "abort") throw new DOMException("Cancelled", "AbortError");
            return jsonResponse({ ok: false }, failure);
          }
          return jsonResponse({ ok: true, data: [] });
        },
      });
      try {
        await wait(5);
        await client.login({ username: "admin" });
        const service = client.service("clientes");
        fail = true;
        await assert.rejects(() => service.create({ nombre: "Nuevo" }, { pending: false }));
        assert.deepEqual((await service.pending()).data, []);
        if (failure === "abort") assert.equal(client.connected(), true);
      } finally {
        client.destroy();
      }
    });
  }

  it("wraps network errors with an ok false response", async () => {
    const client = createApiClient({
      url: "http://server/api",
      fetch: async () => {
        throw new TypeError("Failed to fetch");
      },
      pingInterval: 60_000,
    });

    await assert.rejects(
      () => client.request("/clientes"),
      (error) => {
        assert.equal(error.name, "ApiClientError");
        assert.equal(error.status, 0);
        assert.equal(error.response.ok, false);
        assert.equal(error.response.message, "Failed to fetch");
        return true;
      },
    );
  });

  it("can disable automatic changes and SSE", async () => {
    const calls = [];
    const client = createApiClient({
      url: "http://server/api",
      changes: false,
      sse: false,
      pingInterval: 60_000,
      fetch: async (url) => {
        const pathname = new URL(String(url)).pathname;
        calls.push(pathname);
        if (pathname === "/api/login") return jsonResponse({ ok: true, data: { token: "token", user: { id: "admin" } } });
        if (pathname === "/api/schema.json") return jsonResponse({ schema: "1.0.0", services: [] });
        return jsonResponse({ ok: true, data: {} });
      },
    });

    await client.login({ username: "admin", password: "1234" });

    assert.equal(calls.includes("/api/changes"), false);
    assert.equal(calls.includes("/api/sse"), false);
    client.destroy();
  });

  it("syncServices uses the schema document without downloading other schemas", async () => {
    const calls = [];
    const adapters = adapterRegistry();
    const document = schemaDocument();
    const client = createApiClient({
      url: "http://server/api",
      adapter: adapters.root,
      createAdapter: adapters.createAdapter,
      fetch: async (url) => {
        const pathname = new URL(String(url)).pathname;
        calls.push(pathname);
        if (pathname === "/api/schema.json") return jsonResponse(document);
        if (pathname === "/api/clientes") return jsonResponse({ ok: true, data: [{ id: 1, nombre: "Ana" }] });
        return jsonResponse({ ok: true, data: { pong: true } });
      },
      pingInterval: 60_000,
    });

    await wait(5);
    calls.length = 0;
    await client.syncServices();

    assert.ok(client.service("clientes") instanceof BaseService);
    assert.ok(client.service("schema") instanceof SchemaService);
    assert.deepEqual(await adapters.forService("schema").get("clientes"), {
      id: "clientes",
      create: { type: "object", required: ["nombre"] },
    });
    assert.deepEqual(calls.filter((pathname) => pathname !== "/api/ping"), ["/api/schema.json"]);
    client.destroy();
  });

  it("logs schema synchronization decisions when logging is enabled", async () => {
    const messages = [];
    const client = createApiClient({
      url: "http://server/api",
      logging: { log(...args) { messages.push(args); } },
      changes: false,
      sse: false,
      serviceSyncDelay: 0,
      pingInterval: 60_000,
      fetch: async (url) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === "/api/schema.json") return jsonResponse(schemaDocument());
        if (pathname === "/api/clientes") return jsonResponse({ ok: true, data: [] });
        return jsonResponse({ ok: true, data: { pong: true } });
      },
    });

    await wait(5);
    await client.syncServices();

    assert.equal(messages.some((args) => args.includes("descargando")), true);
    assert.equal(messages.some((args) => args.includes("descargado")), true);
    assert.equal(messages.some((args) => args.includes("cache actualizado")), true);
    client.destroy();
  });

  it("syncServices uses the cached schema document when the download fails", async () => {
    const adapters = adapterRegistry();
    const cachedSchema = schemaDocument();
    await adapters.forService("schema").put("document", cachedSchema);
    const client = createApiClient({
      url: "http://server/api",
      adapter: adapters.root,
      createAdapter: adapters.createAdapter,
      fetch: async (url) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === "/api/schema.json") throw new Error("offline");
        return jsonResponse({ ok: true, data: { pong: true } });
      },
      pingInterval: 60_000,
    });

    await client.syncServices();

    assert.ok(client.service("clientes") instanceof BaseService);
    assert.deepEqual(await adapters.forService("schema").get("clientes"), {
      id: "clientes",
      create: { type: "object", required: ["nombre"] },
    });
  });

  it("uses a fresh cached schema document and records without network requests", async () => {
    const adapters = adapterRegistry();
    const schema = schemaDocument();
    const calls = [];
    await adapters.forService("schema").put("document", schema);
    await adapters.forService("schema").put("metadata", { id: "metadata", lastUpdateAt: new Date().toISOString() });
    await adapters.forService("schema").put("clientes", { id: "clientes", create: { type: "object" } });
    await adapters.forService("clientes").put(1, { id: 1, nombre: "Ana" });
    await adapters.root.put("sync:clientes", { id: "sync:clientes", lastUpdateAt: new Date().toISOString() });
    const client = createApiClient({
      url: "http://server/api",
      adapter: adapters.root,
      createAdapter: adapters.createAdapter,
      changes: false,
      sse: false,
      pingInterval: 60_000,
      fetch: async (url) => {
        calls.push(new URL(String(url)).pathname);
        return jsonResponse({ ok: true, data: { pong: true } });
      },
    });

    await client.syncServices();

    assert.ok(client.service("clientes") instanceof BaseService);
    assert.deepEqual(await client.service("clientes").list(), { ok: true, data: [{ id: 1, nombre: "Ana" }] });
    assert.equal(calls.includes("/api/schema.json"), false);
    assert.equal(calls.includes("/api/clientes"), false);
    client.destroy();
  });

  it("returns a fresh cached request without contacting the server", async () => {
    const adapters = adapterRegistry();
    const calls = [];
    await adapters.root.put("cache:portal.dash:admin", {
      id: "cache:portal.dash:admin",
      data: { nombre: "Ana" },
      lastUpdateAt: new Date().toISOString(),
    });
    const client = createApiClient({
      url: "http://server/api",
      adapter: adapters.root,
      createAdapter: adapters.createAdapter,
      fetch: async (url) => {
        calls.push(new URL(String(url)).pathname);
        return jsonResponse({ ok: true, data: { nombre: "Servidor" } });
      },
      pingInterval: 60_000,
    });

    const response = await client.cachedRequest("portal.dash:admin", "/portal/dash");

    assert.deepEqual(response.data, { nombre: "Ana" });
    assert.equal(response.cached, true);
    assert.equal(response.refresh, undefined);
    assert.equal(calls.includes("/api/portal/dash"), false);
    client.destroy();
  });

  for (const scenario of ["offline before scheduled downloads", "first download loses the connection"]) {
    it(`skips entity preloads when ${scenario}`, async (t) => {
      const adapters = adapterRegistry();
      const downloads = [];
      const loggedErrors = [];
      t.mock.method(console, "error", (...args) => loggedErrors.push(args));
      let networkDown = false;
      const client = createApiClient({
        url: "http://server/api",
        adapter: adapters.root,
        createAdapter: adapters.createAdapter,
        changes: false,
        sse: false,
        serviceSyncDelay: 30,
        pingInterval: 60_000,
        fetch: async (url) => {
          const path = new URL(String(url)).pathname;
          if (["/api/inventarios", "/api/bienes", "/api/sucursales", "/api/periodos"].includes(path)) downloads.push(path);
          if (networkDown) throw new TypeError("Failed to fetch");
          if (path === "/api/login") return jsonResponse({ ok: true, data: { id: "session", token: "token" } });
          if (path === "/api/schema.json") return jsonResponse({
            schema: "1.0.0",
            services: ["inventarios", "bienes", "sucursales", "periodos"].map((name) => ({
              name, operations: { list: { method: "GET", path: `/api/${name}` } },
            })),
          });
          return jsonResponse({ ok: true, data: [] });
        },
      });
      try {
        await wait(5);
        await client.login({ username: "admin" });
        networkDown = true;
        if (scenario === "offline before scheduled downloads") {
          await assert.rejects(() => client.request("/probe"), (error) => error.code === "NETWORK_ERROR");
        }
        await wait(70);
        assert.equal(client.connected(), false);
        assert.equal(downloads.length, scenario === "offline before scheduled downloads" ? 0 : 1);
        assert.equal(client.services().has("bienes"), true);

        const countBeforeSync = downloads.length;
        await client.syncServices(true);
        await wait(40);
        assert.equal(downloads.length, countBeforeSync);
        if (scenario === "first download loses the connection") {
          assert.equal(loggedErrors.length, 1);
          const [message, service, error] = loggedErrors[0];
          assert.equal(message, "api-client, service refresh");
          assert.equal(service, "inventarios");
          assert.equal(error.name, "ApiClientError");
          assert.equal(error.code, "NETWORK_ERROR");
          assert.equal(error.status, 0);
          assert.equal(error.message, "Failed to fetch");
        } else {
          assert.deepEqual(loggedErrors, []);
        }
      } finally {
        client.destroy();
      }
    });
  }

  it("refreshes an expired service cache in the background", async () => {
    const adapters = adapterRegistry();
    const schema = schemaDocument();
    let releasePull;
    const pullPending = new Promise((resolve) => { releasePull = resolve; });
    await adapters.forService("schema").put("document", schema);
    await adapters.forService("schema").put("metadata", { id: "metadata", lastUpdateAt: new Date().toISOString() });
    await adapters.forService("schema").put("clientes", { id: "clientes", create: { type: "object" } });
    await adapters.forService("clientes").put(1, { id: 1, nombre: "Ana" });
    await adapters.root.put("sync:clientes", { id: "sync:clientes", lastUpdateAt: "2020-01-01T00:00:00.000Z" });
    const client = createApiClient({
      url: "http://server/api",
      adapter: adapters.root,
      createAdapter: adapters.createAdapter,
      changes: false,
      sse: false,
      serviceSyncDelay: 0,
      pingInterval: 60_000,
      fetch: async (url) => {
        if (new URL(String(url)).pathname === "/api/clientes") {
          await pullPending;
          return jsonResponse({ ok: true, data: [{ id: 2, nombre: "Actualizado" }] });
        }
        return jsonResponse({ ok: true, data: { pong: true } });
      },
    });

    await client.syncServices();
    assert.deepEqual(await client.service("clientes").list(), { ok: true, data: [{ id: 1, nombre: "Ana" }] });

    releasePull();
    await wait(5);
    assert.deepEqual(await client.service("clientes").list(), { ok: true, data: [{ id: 1, nombre: "Ana" }, { id: 2, nombre: "Actualizado" }] });
    assert.equal(typeof (await adapters.root.get("sync:clientes")).lastUpdateAt, "string");
    client.destroy();
  });

  it("refreshes an expired cached request in the background", async () => {
    const adapters = adapterRegistry();
    await adapters.root.put("cache:portal.dash:admin", {
      id: "cache:portal.dash:admin",
      data: { nombre: "Ana" },
      lastUpdateAt: "2020-01-01T00:00:00.000Z",
    });
    const client = createApiClient({
      url: "http://server/api",
      adapter: adapters.root,
      createAdapter: adapters.createAdapter,
      fetch: async (url) => {
        assert.equal(new URL(String(url)).pathname, "/api/portal/dash");
        return jsonResponse({ ok: true, data: { nombre: "Actualizado" } });
      },
      pingInterval: 60_000,
    });

    const response = await client.cachedRequest("portal.dash:admin", "/portal/dash");
    const refreshed = await response.refresh;

    assert.deepEqual(response.data, { nombre: "Ana" });
    assert.deepEqual(refreshed.data, { nombre: "Actualizado" });
    assert.deepEqual((await adapters.root.get("cache:portal.dash:admin")).data, { nombre: "Actualizado" });
    client.destroy();
  });

  it("refreshes an expired cache in the background", async () => {
    const adapters = adapterRegistry();
    const schema = schemaDocument();
    const calls = [];
    let releaseSchema;
    const schemaPending = new Promise((resolve) => { releaseSchema = resolve; });
    await adapters.forService("schema").put("document", schema);
    await adapters.forService("schema").put("metadata", { id: "metadata", lastUpdateAt: "2020-01-01T00:00:00.000Z" });
    await adapters.forService("schema").put("clientes", { id: "clientes", create: { type: "object" } });
    await adapters.forService("clientes").put(1, { id: 1, nombre: "Ana" });
    const client = createApiClient({
      url: "http://server/api",
      adapter: adapters.root,
      createAdapter: adapters.createAdapter,
      changes: false,
      sse: false,
      pingInterval: 60_000,
      fetch: async (url) => {
        const pathname = new URL(String(url)).pathname;
        calls.push(pathname);
        if (pathname === "/api/schema.json") {
          await schemaPending;
          return jsonResponse(schema);
        }
        return jsonResponse({ ok: true, data: { pong: true } });
      },
    });

    await wait(5);
    calls.length = 0;
    await client.syncServices();

    assert.ok(client.service("clientes") instanceof BaseService);
    assert.deepEqual(await client.service("clientes").list(), { ok: true, data: [{ id: 1, nombre: "Ana" }] });
    assert.equal(calls.includes("/api/schema.json"), true);

    releaseSchema();
    await wait(5);
    assert.match((await adapters.forService("schema").get("metadata")).lastUpdateAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/);
    client.destroy();
  });

  it("reuses an in-flight syncServices call", async () => {
    const adapters = adapterRegistry();
    const schema = schemaDocument();
    const calls = [];
    let releaseSchema;
    const schemaStarted = new Promise((resolve) => {
      releaseSchema = resolve;
    });
    const client = createApiClient({
      url: "http://server/api",
      adapter: adapters.root,
      createAdapter: adapters.createAdapter,
      fetch: async (url) => {
        const pathname = new URL(String(url)).pathname;
        calls.push(pathname);
        if (pathname === "/api/schema.json") {
          await schemaStarted;
          return jsonResponse(schema);
        }
        if (pathname === "/api/clientes") return jsonResponse({ ok: true, data: [] });
        return jsonResponse({ ok: true, data: { pong: true } });
      },
      pingInterval: 60_000,
    });

    await wait(5);
    calls.length = 0;
    const first = client.syncServices();
    const second = client.syncServices();
    let secondFinished = false;
    second.then(() => { secondFinished = true; });
    await wait(1);
    assert.equal(secondFinished, false);
    releaseSchema();
    await Promise.all([first, second]);

    assert.equal(calls.filter((pathname) => pathname === "/api/schema.json").length, 1);
    assert.ok(client.service("clientes") instanceof BaseService);
  });

  it("reuses an in-flight changes request", async () => {
    const calls = [];
    let releaseChanges;
    const changesStarted = new Promise((resolve) => {
      releaseChanges = resolve;
    });
    const client = createApiClient({
      url: "http://server/api",
      changes: false,
      sse: false,
      pingInterval: 60_000,
      fetch: async (url) => {
        const pathname = new URL(String(url)).pathname;
        calls.push(pathname);
        if (pathname === "/api/changes") await changesStarted;
        return jsonResponse({ ok: true, data: [] });
      },
    });

    await wait(5);
    calls.length = 0;
    const first = client.changes("2026-01-01T00:00:00.000Z");
    const second = client.changes("2026-01-02T00:00:00.000Z");
    await wait(1);
    assert.equal(calls.filter((pathname) => pathname === "/api/changes").length, 1);

    releaseChanges();
    await Promise.all([first, second]);
    client.destroy();
  });

  it("does not overlap pings while the initial changes request is pending", async () => {
    const adapters = adapterRegistry();
    await adapters.forService("session").put("session", { token: "local-token", user: { id: "admin" } });
    let changesCalls = 0;
    const client = createApiClient({
      url: "http://server/api",
      adapter: adapters.root,
      createAdapter: adapters.createAdapter,
      sse: false,
      pingInterval: 10,
      fetch: async (url) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === "/api/schema.json") return jsonResponse({ schema: "1.0.0", services: [] });
        if (pathname === "/api/changes") {
          changesCalls += 1;
          await wait(50);
        }
        return jsonResponse({ ok: true, data: [] });
      },
    });

    await wait(35);
    assert.equal(changesCalls, 1);
    client.destroy();
  });

  it("opens one SSE connection when login and ping complete together", async () => {
    const adapters = adapterRegistry();
    await adapters.forService("session").put("session", { token: "local-token", user: { id: "admin" } });
    let releaseSchema;
    const schemaStarted = new Promise((resolve) => {
      releaseSchema = resolve;
    });
    let sseCalls = 0;
    const client = createApiClient({
      url: "http://server/api",
      adapter: adapters.root,
      createAdapter: adapters.createAdapter,
      pingInterval: 60_000,
      fetch: async (url) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === "/api/schema.json") {
          await schemaStarted;
          return jsonResponse({ schema: "1.0.0", services: [] });
        }
        if (pathname === "/api/login") return jsonResponse({ ok: true, data: { token: "new-token", user: { id: "admin" } } });
        if (pathname === "/api/sse") {
          sseCalls += 1;
          return new Promise(() => {});
        }
        return jsonResponse({ ok: true, data: [] });
      },
    });

    await wait(5);
    const login = client.login({ username: "admin", password: "1234" });
    releaseSchema();
    await login;
    await wait(5);
    assert.equal(sseCalls, 1);
    client.destroy();
  });

  for (const status of [200, 401, "NETWORK_ERROR"]) {
    it(`clears local data, closes SSE, cancels changes and restarts ping on logout ${status}`, async () => {
      const adapters = adapterRegistry();
      const events = [];
      let pingCalls = 0;
      let sseSignal;
      let changesSignal;
      let releaseChanges;
      let cancelled = false;
      const client = createApiClient({
        url: "http://server/api",
        adapter: adapters.root,
        createAdapter: adapters.createAdapter,
        changes: false,
        serviceSyncDelay: false,
        pingInterval: 60_000,
        fetch: async (url, options) => {
          const path = new URL(String(url)).pathname;
          if (path === "/api/ping") pingCalls++;
          if (path === "/api/login") return jsonResponse({ ok: true, data: { id: "session", token: "token" } });
          if (path === "/api/schema.json") return jsonResponse(schemaDocument());
          if (path === "/api/logout") {
            if (status === "NETWORK_ERROR") throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
            return jsonResponse({ ok: status === 200, message: "Logout" }, status);
          }
          if (path === "/api/changes") {
            changesSignal = options.signal;
            return new Promise((resolve) => { releaseChanges = resolve; });
          }
          if (path === "/api/sse") {
            sseSignal = options.signal;
            return new Response(new ReadableStream({ cancel() { cancelled = true; } }));
          }
          return jsonResponse({ ok: true, data: [] });
        },
      });
      client.onChange((event) => events.push(event));
      try {
        await wait(5);
        await client.login({ username: "admin" });
        await wait(5);
        await adapters.forService("clientes").put(1, { id: 1, pending: true, operation: "create" });
        await adapters.root.put("cache:test", { id: "cache:test", data: "cached" });
        const changes = client.changes();
        const changesRejected = assert.rejects(changes, (error) => error.name === "AbortError");
        await wait(5);
        const pingsBeforeLogout = pingCalls;

        const vue = status === "NETWORK_ERROR" ? createApiVue(client) : null;
        if (vue) await vue.initialized;
        const response = await (vue || client).logout();
        if (vue) {
          assert.deepEqual(vue.session.value, {});
          assert.equal(vue.error.value, null);
          vue.dispose();
        }
        assert.equal(response.ok, true);
        assert.equal(sseSignal.aborted, true);
        assert.equal(cancelled, true);
        assert.equal(changesSignal.aborted, true);
        assert.deepEqual(await adapters.root.getAll(), []);
        for (const name of ["session", "schema", "clientes", "pending"]) {
          assert.deepEqual(await adapters.forService(name).getAll(), []);
        }
        assert.equal(client.lastReceivedAt(), null);
        releaseChanges(jsonResponse({ ok: true, data: [{ tableName: "clientes", action: "create", new: { id: 9 } }] }));
        await changesRejected;
        await wait(5);
        assert.deepEqual(await adapters.forService("clientes").getAll(), []);
        assert.equal(events.some((event) => event.type === "changes"), false);
        assert.ok(pingCalls > pingsBeforeLogout);
        assert.equal(await client.token(), null);
      } finally {
        client.destroy();
      }
    });
  }

  for (const operation of ["service", "session", "cached request", "request", "changes"]) {
    it(`clears the rejected token and preserves local data on an authenticated ${operation} 401`, async () => {
      const adapters = adapterRegistry();
      const events = [];
      let rejectRequests = false;
      let sseSignal;
      const client = createApiClient({
        url: "http://server/api",
        adapter: adapters.root,
        createAdapter: adapters.createAdapter,
        changes: false,
        serviceSyncDelay: false,
        pingInterval: 60_000,
        fetch: async (url, options) => {
          const path = new URL(String(url)).pathname;
          if (path === "/api/login") return jsonResponse({ ok: true, data: { id: "session", token: "rejected-token" } });
          if (path === "/api/schema.json") return jsonResponse(schemaDocument());
          if (path === "/api/sse") {
            sseSignal = options.signal;
            return new Response(new ReadableStream());
          }
          if (rejectRequests && path !== "/api/ping") return jsonResponse({ ok: false, message: "Token invalido" }, 401);
          return jsonResponse({ ok: true, data: { pong: true } });
        },
      });
      client.onChange((event) => events.push(event));
      try {
        await wait(5);
        await client.login({ username: "admin" });
        await adapters.forService("clientes").put(1, { id: 1, pending: true, operation: "create" });
        await adapters.root.put("cache:test", { id: "cache:test", data: "cached" });
        rejectRequests = true;
        const operations = {
          service: () => client.service("clientes").pull(),
          session: () => client.sessionService().pull(),
          "cached request": () => client.cachedRequest("test", "/clientes", { force: true }),
          request: () => client.request("/inventarios"),
          changes: () => client.changes(),
        };

        await assert.rejects(operations[operation], (error) => error.status === 401);

        assert.equal(sseSignal.aborted, true);
        assert.equal(await client.token(), null);
        assert.deepEqual(await adapters.root.get("cache:test"), { id: "cache:test", data: "cached" });
        const expiredSession = (await adapters.forService("session").getAll())[0];
        assert.equal(expiredSession.token, null);
        assert.equal(expiredSession.authExpired, true);
        assert.ok((await adapters.forService("schema").getAll()).length > 0);
        assert.deepEqual((await client.service("clientes").pending()).data, [{ id: 1, pending: true, operation: "create" }]);
        assert.equal(client.lastReceivedAt(), null);
        assert.equal(events.filter((event) => event.source === "auth-expired").length, 1);
      } finally {
        client.destroy();
      }
    });
  }

  it("reconnects through Vue without synchronizing or losing offline data", async () => {
    const adapters = adapterRegistry();
    const calls = [];
    let loginCount = 0;
    let rejectRequests = false;
    const client = createApiClient({
      url: "http://server/api",
      adapter: adapters.root,
      createAdapter: adapters.createAdapter,
      serviceSyncDelay: false,
      pingInterval: 10,
      fetch: async (url, options) => {
        const path = new URL(String(url)).pathname;
        calls.push({ path, authorization: options.headers?.Authorization });
        if (path === "/api/login") {
          const credentials = JSON.parse(options.body);
          if (credentials.password === "wrong") return jsonResponse({ ok: false }, 401);
          return jsonResponse({ ok: true, data: { id: "session", token: `token-${++loginCount}`, user: { id: credentials.username } } });
        }
        if (path === "/api/schema.json") return jsonResponse(schemaDocument());
        if (path === "/api/sse") return new Response(new ReadableStream());
        if (rejectRequests && path !== "/api/ping") return jsonResponse({ ok: false }, 401);
        return jsonResponse({ ok: true, data: [] });
      },
    });
    const api = createApiVue(client);
    try {
      await api.initialized;
      await wait(5);
      await api.login({ username: "admin" });
      const service = client.service("clientes");
      const pending = { id: 101, nombre: "Trabajo offline", pending: true, operation: "create" };
      await service.adapter.put(pending.id, pending);
      await adapters.root.put("cache:test", { id: "cache:test", data: "cached" });
      const receivedAt = client.lastReceivedAt();
      rejectRequests = true;

      await assert.rejects(() => client.request("/bienes"), (error) => error.status === 401);
      await wait(25);
      assert.equal(client.connected(), false);
      assert.equal(api.session.value.token, undefined);
      assert.equal(client.lastReceivedAt(), receivedAt);
      assert.equal(client.service("clientes"), service);
      assert.deepEqual((await service.pending()).data, [pending]);
      const callsAfterExpiration = calls.length;
      await assert.rejects(() => client.request("/bienes"), (error) => error.status === 401);
      assert.equal(calls.length, callsAfterExpiration);

      await assert.rejects(() => api.login({ username: "admin", password: "wrong" }, { sync: false }), (error) => error.status === 401);
      await assert.rejects(() => api.login({ username: "other" }, { sync: false }), (error) => error.code === "SESSION_USER_MISMATCH");
      assert.deepEqual((await service.pending()).data, [pending]);
      assert.equal(await client.token(), null);

      const beforeReconnect = calls.length;
      await api.login({ username: "admin" }, { sync: false });
      await client.session();
      assert.equal(await client.token(), "token-3");
      await wait(25);
      assert.deepEqual(calls.slice(beforeReconnect).map((call) => call.path), ["/api/login"]);
      assert.equal(api.session.value.user.id, "admin");
      assert.equal(api.error.value, null);
      assert.equal(client.service("clientes"), service);
      assert.deepEqual((await service.pending()).data, [pending]);
      assert.deepEqual(await adapters.root.get("cache:test"), { id: "cache:test", data: "cached" });

      rejectRequests = false;
      await client.request("/bienes");
      assert.equal(calls.at(-1).authorization, "Bearer token-3");
    } finally {
      api.dispose();
      client.destroy();
    }
  });

  it("logs in with only a session without implicitly discovering services", async () => {
    const calls = [];
    const client = createApiClient({
      url: "http://server/api",
      pingInterval: 10,
      fetch: async (url) => {
        const path = new URL(String(url)).pathname;
        calls.push(path);
        if (path === "/api/schema.json") return jsonResponse(schemaDocument());
        return jsonResponse({ ok: true, data: { id: "session", token: "token", user: { id: "admin" } } });
      },
    });
    const api = createApiVue(client);
    try {
      await api.initialized;
      await wait(5);
      calls.length = 0;
      await api.login({ username: "admin" }, { sync: false });
      await client.session();
      assert.equal(await client.token(), "token");
      await wait(25);
      assert.deepEqual(calls, ["/api/login"]);
      assert.equal(client.services().has("schema"), false);
      await api.sync();
      assert.ok(calls.includes("/api/schema.json"));
      assert.equal(client.services().has("clientes"), true);
    } finally {
      api.dispose();
      client.destroy();
    }
  });

  it("preserves expired-session identity and data across client restarts", async () => {
    const adapters = adapterRegistry();
    await adapters.forService("session").put("session", { id: "session", token: null, authExpired: true, user: { id: "admin" } });
    const pending = { id: 1, pending: true, operation: "create" };
    await adapters.forService("clientes").put(1, pending);
    const client = createApiClient({
      url: "http://server/api",
      adapter: adapters.root,
      createAdapter: adapters.createAdapter,
      pingInterval: 10,
      fetch: async (url, options) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api/login") {
          const credentials = JSON.parse(options.body);
          return jsonResponse({ ok: true, data: { id: "session", token: "new-token", user: { id: credentials.username } } });
        }
        return jsonResponse({ ok: true, data: { pong: true } });
      },
    });
    try {
      await wait(25);
      assert.equal(client.connected(), false);
      assert.deepEqual(await client.session(), {});
      await assert.rejects(() => client.login({ username: "other" }, { sync: false }), (error) => error.code === "SESSION_USER_MISMATCH");
      assert.deepEqual(await adapters.forService("clientes").getAll(), [pending]);
      await client.login({ username: "admin" }, { sync: false });
      assert.equal(await client.token(), "new-token");
      assert.deepEqual(await adapters.forService("clientes").getAll(), [pending]);
    } finally {
      client.destroy();
    }
  });

  it("discards successful responses from before expiration without overwriting retained data", async () => {
    const adapters = adapterRegistry();
    let release;
    const client = createApiClient({
      url: "http://server/api",
      adapter: adapters.root,
      createAdapter: adapters.createAdapter,
      changes: false,
      sse: false,
      serviceSyncDelay: false,
      pingInterval: 60_000,
      fetch: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api/login") return jsonResponse({ ok: true, data: { id: "session", token: "token", user: { id: "admin" } } });
        if (path === "/api/schema.json") return jsonResponse(schemaDocument());
        if (path === "/api/clientes") return new Promise((resolve) => { release = resolve; });
        if (path === "/api/bienes") return jsonResponse({ ok: false }, 401);
        return jsonResponse({ ok: true, data: [] });
      },
    });
    try {
      await wait(5);
      await client.login({ username: "admin" });
      const service = client.service("clientes");
      const pending = { id: 1, pending: true, operation: "create", nombre: "Offline" };
      await service.adapter.put(1, pending);
      const pullRejected = assert.rejects(() => service.pull(), (error) => error.name === "AbortError");
      await wait(5);
      await assert.rejects(() => client.request("/bienes"), (error) => error.status === 401);
      release(jsonResponse({ ok: true, data: [{ id: 1, nombre: "Server" }] }));
      await pullRejected;
      assert.deepEqual((await service.pending()).data, [pending]);
    } finally {
      client.destroy();
    }
  });

  it("expires the session once for concurrent 401 responses and ignores old responses after a new login", async () => {
    const adapters = adapterRegistry();
    const events = [];
    const pending = [];
    let loginCount = 0;
    const client = createApiClient({
      url: "http://server/api",
      adapter: adapters.root,
      createAdapter: adapters.createAdapter,
      changes: false,
      sse: false,
      serviceSyncDelay: false,
      pingInterval: 60_000,
      fetch: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api/login") return jsonResponse({ ok: true, data: { id: "session", token: `token-${++loginCount}` } });
        if (path === "/api/schema.json") return jsonResponse(schemaDocument());
        if (["/api/bienes", "/api/inventarios", "/api/tardy"].includes(path)) {
          return new Promise((resolve) => pending.push(resolve));
        }
        return jsonResponse({ ok: true, data: { pong: true } });
      },
    });
    client.onChange((event) => events.push(event));
    try {
      await wait(5);
      await client.login({ username: "admin" });
      const requests = ["/bienes", "/inventarios", "/tardy"].map((path) =>
        assert.rejects(() => client.request(path), (error) => error.status === 401));
      await wait(5);
      assert.equal(pending.length, 3);
      pending[0](jsonResponse({ ok: false }, 401));
      pending[1](jsonResponse({ ok: false }, 401));
      await Promise.all(requests.slice(0, 2));
      assert.equal(await client.token(), null);
      assert.equal(events.filter((event) => event.source === "auth-expired").length, 1);

      await client.login({ username: "admin" });
      pending[2](jsonResponse({ ok: false }, 401));
      await requests[2];
      assert.equal(await client.token(), "token-2");
      assert.equal(events.filter((event) => event.source === "auth-expired").length, 1);
    } finally {
      client.destroy();
    }
  });

  it("expires the session when a background service refresh returns 401", async () => {
    const adapters = adapterRegistry();
    const events = [];
    const client = createApiClient({
      url: "http://server/api",
      adapter: adapters.root,
      createAdapter: adapters.createAdapter,
      changes: false,
      sse: false,
      serviceSyncDelay: 0,
      pingInterval: 60_000,
      fetch: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api/login") return jsonResponse({ ok: true, data: { id: "session", token: "rejected-token" } });
        if (path === "/api/schema.json") return jsonResponse(schemaDocument());
        if (path === "/api/clientes") return jsonResponse({ ok: false, message: "Token invalido" }, 401);
        return jsonResponse({ ok: true, data: { pong: true } });
      },
    });
    client.onChange((event) => events.push(event));
    try {
      await wait(5);
      await client.login({ username: "admin" });
      await wait(20);
      assert.equal(await client.token(), null);
      assert.equal(events.filter((event) => event.source === "auth-expired").length, 1);
    } finally {
      client.destroy();
    }
  });

  it("preserves the session for unauthenticated 401 requests and authenticated 403 requests", async () => {
    const adapters = adapterRegistry();
    const events = [];
    const client = createApiClient({
      url: "http://server/api",
      adapter: adapters.root,
      createAdapter: adapters.createAdapter,
      changes: false,
      sse: false,
      serviceSyncDelay: false,
      pingInterval: 60_000,
      fetch: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api/login") return jsonResponse({ ok: true, data: { id: "session", token: "valid-token" } });
        if (path === "/api/schema.json") return jsonResponse(schemaDocument());
        if (path === "/api/public") return jsonResponse({ ok: false }, 401);
        if (path === "/api/forbidden") return jsonResponse({ ok: false }, 403);
        return jsonResponse({ ok: true, data: { pong: true } });
      },
    });
    client.onChange((event) => events.push(event));
    try {
      await wait(5);
      await client.login({ username: "admin" });
      await assert.rejects(() => client.request("/public", { auth: false }), (error) => error.status === 401);
      await assert.rejects(() => client.request("/forbidden"), (error) => error.status === 403);
      assert.equal(await client.token(), "valid-token");
      assert.equal(events.some((event) => event.source === "auth-expired"), false);
    } finally {
      client.destroy();
    }
  });

  it("expires the session when SSE rejects the bearer token", async () => {
    const adapters = adapterRegistry();
    const events = [];
    const client = createApiClient({
      url: "http://server/api",
      adapter: adapters.root,
      createAdapter: adapters.createAdapter,
      changes: false,
      serviceSyncDelay: false,
      pingInterval: 60_000,
      fetch: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api/login") return jsonResponse({ ok: true, data: { id: "session", token: "rejected-token" } });
        if (path === "/api/schema.json") return jsonResponse(schemaDocument());
        if (path === "/api/sse") return jsonResponse({ ok: false }, 401);
        return jsonResponse({ ok: true, data: { pong: true } });
      },
    });
    client.onChange((event) => events.push(event));
    try {
      await wait(5);
      await client.login({ username: "admin" });
      await wait(5);
      assert.equal(await client.token(), null);
      assert.equal(events.filter((event) => event.source === "auth-expired").length, 1);
    } finally {
      client.destroy();
    }
  });

  it("expires the local session when schema document download returns unauthorized", async () => {
    const adapters = adapterRegistry();
    const events = [];
    const client = createApiClient({
      url: "http://server/api",
      adapter: adapters.root,
      createAdapter: adapters.createAdapter,
      fetch: async (url) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === "/api/schema.json") return jsonResponse({ ok: false, message: "Unauthorized" }, 401);
        return jsonResponse({ ok: true, data: { pong: true } });
      },
      pingInterval: 60_000,
    });
    client.onChange((event) => events.push(event));

    await wait(5);
    await assert.rejects(() => client.syncServices(), (error) => error.status === 401);

    assert.equal(events.some((event) => event.type === "offline" && event.source === "auth-expired"), true);
  });

  it("stops ping timers and clears listeners when destroy or disconnect is called", async () => {
    let pingCount = 0;
    const client = createApiClient({
      url: "http://server/api",
      fetch: async (url) => {
        if (String(url).includes("/ping")) pingCount++;
        return jsonResponse({ ok: true, data: { pong: true } });
      },
      pingInterval: 50,
    });

    let changeEmitted = false;
    client.onChange(() => {
      changeEmitted = true;
    });

    await wait(120);
    const initialPings = pingCount;
    assert.ok(initialPings >= 1, "Ping should have run at least once");

    client.destroy();

    const countAfterDestroy = pingCount;
    await wait(120);
    assert.equal(pingCount, countAfterDestroy, "No additional pings should occur after destroy()");

    client.disconnect();
  });
});

function schemaDocument() {
  return {
    schema: "1.0.0",
    services: [
      {
        name: "clientes",
        operations: {
          list: { method: "GET", path: "/api/clientes", permissions: ["clientes.list"] },
          create: { method: "POST", path: "/api/clientes", permissions: ["clientes.create"] },
        },
        schemas: {
          create: { type: "object", required: ["nombre"] },
        },
      },
    ],
  };
}

function adapterRegistry() {
  const adapters = new Map();
  const root = memoryAdapter();

  return {
    root,
    createAdapter({ service }) {
      if (!adapters.has(service)) adapters.set(service, memoryAdapter());
      return adapters.get(service);
    },
    forService(service) {
      if (!adapters.has(service)) adapters.set(service, memoryAdapter());
      return adapters.get(service);
    },
  };
}

function memoryAdapter(entries = []) {
  const map = new Map(entries);
  return {
    async getAll() {
      return [...map.values()];
    },
    async get(key) {
      return map.get(key) ?? null;
    },
    async add(value) {
      const values = Array.isArray(value) ? value : [value];
      for (const item of values) await this.put(item.id, item);
      return value;
    },
    async put(key, value) {
      map.set(key, value);
      return value;
    },
    async delete(key) {
      map.delete(key);
    },
    async clear() {
      map.clear();
    },
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
