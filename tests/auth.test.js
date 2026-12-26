import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import { createIamAdapter, createTestSeq } from "./helpers/seq.js";
import { createApi } from "../src/server/index.js";
import { createAuthContext, clientSessionMetadata } from "../src/server/install/auth.services.js";
import { normalizeAuthBackendConfig } from "../src/server/utils/normalize.js";

const modules = [
  {
    modelName: "Cliente",
    tableName: "clientes",
    attributes: {
      id: { type: "integer", primaryKey: true, autoIncrement: true },
      nombre: { type: "string", allowNull: false },
      activo: { type: "boolean", defaultValue: true },
    },
  },
];

describe("auth", () => {
  it("limits diagnostics to authorized transactions and returns only log metadata", async t => {
    const directory = await mkdtemp(path.join(tmpdir(), "api-diagnostics-"));
    const storage = { directory: path.join(directory, "journal") };
    t.after(() => rm(directory, { recursive: true, force: true }));
    const seq = createTestSeq({ logging: false });
    const api = await createApi({ seq, basePath: "/api", modules, audit: true,
      auth: { secret: "test-secret" },
      diagnostics: { audit: true, storage, logs: { directory }, checks: {
        printer: { permission: "pos.printer", check: async () => ({ status: "healthy" }) },
        cash: { permission: "pos.cash", check: async () => ({ status: "healthy" }) },
      } },
    });
    await seq.authenticate();
    await seq.init();
    await seq.sync({ force: true });
    await seedIam(api.auth.models, [
      "clientes.list", "clientes.create", "clientes.get", "diagnostics.summary.read", "diagnostics.system.read",
      "diagnostics.database.read", "diagnostics.session.read", "diagnostics.transactions.read",
      "diagnostics.logs.read", "diagnostics.audit.read", "diagnostics.checks.read", "pos.printer",
    ]);
    const models = api.auth.models;
    const role = await models.roles.findOne({ where: { role: "admin" } });
    await models.users.create({ id: "other", password: "1234", name: "Other", email: "other@example.com", active: true });
    await models.usersRoles.create({ userId: "other", roleId: role.get("id"), active: true });
    const server = await listen(api.app);
    t.after(async () => { await api.close(); await close(server); });
    const login = async username => (await request(server, "POST", "/api/login", { body: { username, password: "1234" } })).body.data.token;
    const token = await login("admin");
    const otherToken = await login("other");
    const originalId = "5208b08d-c3db-4325-b54a-38f4fe7e9a61";
    const created = await request(server, "POST", "/api/clientes", {
      token, body: { nombre: "Cliente privado" }, headers: { "X-Transaction-Id": originalId },
    });
    assert.ok(created.status < 300, created.raw);
    const txId = created.headers["x-transaction-id"];
    assert.match(txId, /^[0-9a-f-]{36}$/);
    assert.notEqual(txId, originalId);
    for (const name of ["current.log", "previous.log"]) {
      await writeFile(path.join(directory, name), `[2026-10-20 11:38:52] [INFO] [API] [request] ${txId} text with secrets\n`);
    }
    const base = `/api/diagnostics/tx/${txId}`;
    assert.equal((await request(server, "GET", base)).status, 401);
    assert.equal((await request(server, "GET", base, { token: otherToken })).status, 404);
    const logs = await request(server, "GET", `${base}/logs`, { token });
    assert.equal(logs.status, 200, logs.raw);
    assert.equal(logs.body.data.entries.length, 2);
    assert.doesNotMatch(logs.raw, /secrets/);
    const snapshot = await request(server, "POST", "/api/diagnostics/snapshot", {
      token, body: { txId, include: ["transaction", "session", "audit", "system", "logs"] },
    });
    assert.equal(snapshot.status, 200, snapshot.raw);
    assert.equal(snapshot.body.data.stored, true);
    assert.equal(api.models.has("DiagnosticRequest"), false);
    assert.equal(snapshot.body.data.transaction.txId, txId);
    assert.equal(snapshot.body.data.session.userId, "admin");
    assert.equal(snapshot.body.data.system.database.status, "healthy");
    assert.equal(snapshot.body.data.audit.entries[0].action, "create");
    assert.doesNotMatch(snapshot.raw, /Cliente privado|"token"/);
    const checks = await request(server, "GET", "/api/diagnostics/checks", { token });
    assert.deepEqual(checks.body.data.map(check => check.name), ["printer"]);
    assert.equal((await request(server, "GET", "/api/diagnostics/checks/printer", { token })).body.data.status, "healthy");
    assert.equal((await request(server, "GET", "/api/diagnostics/checks/cash", { token })).status, 404);

    const failure = await request(server, "GET", "/api/clientes/9999", { token });
    assert.equal(failure.status, 404);
    const failedId = failure.headers["x-transaction-id"];
    await api.close();
    await Promise.all(["current.log", "previous.log"].map(name => rm(path.join(directory, name))));

    const restarted = await createApi({
      seq, basePath: "/api", auth: { secret: "test-secret", adapter: api.auth.adapter }, diagnostics: { storage },
    });
    const freshServer = await listen(restarted.app);
    t.after(async () => { await restarted.close(); await close(freshServer); });
    const recovered = await request(freshServer, "GET", `${base}/snapshot`, { token });
    assert.equal(recovered.status, 200, recovered.raw);
    assert.deepEqual(recovered.body.data, snapshot.body.data);
    assert.equal((await request(freshServer, "GET", `${base}/snapshot`, { token: otherToken })).status, 404);
    const storedError = await request(freshServer, "GET", `/api/diagnostics/tx/${failedId}`, { token });
    assert.equal(storedError.body.data.request.status, 404);
    const errors = await request(freshServer, "GET", "/api/diagnostics/errors", { token });
    assert.deepEqual(errors.body.data.map(error => error.txId), [failedId]);
  });

  it("persists consumer metadata at login and refreshes it on authenticated requests", async () => {
    const seq = createTestSeq({ logging: false });
    const api = await createApi({ seq, basePath: "/api", modules,
      auth: { required: true, secret: "test-secret", logging: false } });
    await seq.authenticate();
    await seq.init();
    await seq.sync({ force: true });
    await seedIam(api.auth.models, ["clientes.list"]);
    const server = await listen(api.app);
    try {
      const login = await request(server, "POST", "/api/login", {
        headers: { "X-App-Name": "ventas", "X-Client-Version": "1.4.1", "X-App-Version": "2.3.0" },
        body: { username: "admin", password: "1234", options: { empresa: 1 } },
      });
      assert.equal(login.status, 200);
      assert.deepEqual(login.body.data.options, { empresa: 1, client: { appName: "ventas", version: "1.4.1", appVersion: "2.3.0" } });
      const updated = await request(server, "GET", "/api/clientes", {
        token: login.body.data.token, headers: { "X-App-Version": "2.4.0" },
      });
      assert.equal(updated.status, 200);
      const session = await request(server, "GET", "/api/session", { token: login.body.data.token });
      assert.deepEqual(session.body.data.options, { empresa: 1, client: { appName: "ventas", version: "1.4.1", appVersion: "2.4.0" } });
    } finally {
      await api.close();
      await close(server);
    }
  });
  it("updates informational client metadata only when changed and preserves session options", async () => {
    const writes = [];
    const middleware = clientSessionMetadata({
      async updateSession(id, values) {
        writes.push({ id, ...values });
        return { id, ...values };
      },
    });
    const req = { headers: { "x-app-name": "ventas", "x-client-version": "2.3.0" },
      session: { id: "session", options: { empresa: 1, client: { other: true } } } };
    let nextCalls = 0;
    const next = () => { nextCalls++; };
    await middleware(req, {}, next);
    assert.deepEqual(req.session.options, { empresa: 1, client: { other: true, appName: "ventas", version: "2.3.0" } });
    await middleware(req, {}, next);
    assert.equal(writes.length, 1);
    req.headers = { "x-client-version": "2.4.0" };
    await middleware(req, {}, next);
    assert.equal(writes.length, 2);
    assert.equal(req.session.options.client.appName, "ventas");
    assert.equal(req.session.options.client.version, "2.4.0");
    await middleware({ headers: {}, session: req.session }, {}, next);
    await middleware({ headers: req.headers }, {}, next);
    assert.equal(writes.length, 2);
    assert.equal(nextCalls, 5);
  });

  it("does not reject requests when informational metadata cannot be saved", async () => {
    const req = { headers: { "x-client-version": "1" }, session: { id: "session", options: {} } };
    let continued = false;
    await clientSessionMetadata({ async updateSession() { throw new Error("unavailable"); } })(req, {}, () => { continued = true; });
    assert.equal(continued, true);
    assert.deepEqual(req.session.options, {});
  });
  it("does not provide a development secret when auth is enabled", () => {
    assert.throws(
      () => normalizeAuthBackendConfig({ required: true, secret: "" }),
      /IAM_SECRET debe estar definido/,
    );
  });

  it("does not expose schema.json when only OpenAPI is enabled", async () => {
    const api = await createApi({
      seq: createTestSeq({ logging: false }),
      basePath: "/api",
      openapi: true,
      modules,
    });
    const server = await listen(api.app);

    try {
      const response = await request(server, "GET", "/api/schema.json");
      assert.equal(response.status, 404);
    } finally {
      await api.close();
      await close(server);
    }
  });

  it("passes global logging to iam", async () => {
    const events = [];
    const logger = { error(...args) { events.push(args); } };
    const auth = createAuthContext(
      { logging: logger },
      { adapter: {}, secret: "test-secret" },
    );
    const req = { method: "POST", path: "/login", body: {} };
    const res = { status() { return this; }, json() {} };

    await auth.middleware(req, res, () => {});

    assert.equal(auth.logging, logger);
    assert.ok(events.some(([prefix, txId, payload]) => (
      prefix === "[IAM]" && txId === "" && payload.type === "auth-operation" && payload.operation === "auth"
      && payload.message === "Error de inicio de sesión" && payload.status === 401
    )));
  });

  it("passes the request context to IAM logs without mixing concurrent transaction IDs", async () => {
    const seq = createTestSeq({ logging: false });
    const events = [];
    const capture = (prefix, txId, payload) => {
      if (prefix === "[IAM]") events.push({ ...payload, txId });
    };
    const logger = { info: capture, trace: capture, warn: capture, error: capture };
    const api = await createApi({
      seq, basePath: "/api", modules, logging: logger,
      auth: { required: true, secret: "test-secret" },
    });
    await seq.authenticate();
    await seq.sync({ force: true });
    await seedIam(api.auth.models, ["clientes.list"]);
    const server = await listen(api.app);
    try {
      const login = await request(server, "POST", "/api/login", {
        headers: { "x-transaction-id": "tx-login" },
        body: { username: "admin", password: "1234" },
      });
      assert.equal(login.status, 200);
      assert.equal(events.find(event => event.message === "Sesión iniciada").txId, "tx-login");
      events.length = 0;
      const token = login.body.data.token;
      const responses = await Promise.all([
        request(server, "GET", "/api/clientes", { token, headers: { "x-transaction-id": "tx-allowed" } }),
        request(server, "PUT", "/api/clientes/1", { token, headers: { "x-transaction-id": "tx-denied" }, body: { activo: false } }),
        request(server, "GET", "/api/clientes", { token: "invalid", headers: { "x-transaction-id": "tx-invalid" } }),
      ]);
      assert.deepEqual(responses.map(response => response.status), [200, 403, 401]);
      assert.equal(events.find(event => event.permission === "clientes.list").txId, "tx-allowed");
      assert.equal(events.find(event => event.permission === "clientes.update").txId, "tx-denied");
      assert.equal(events.find(event => event.status === 401).txId, "tx-invalid");
      assert.ok(events.every(event => ["tx-allowed", "tx-denied", "tx-invalid"].includes(event.txId)));

      events.length = 0;
      assert.equal((await request(server, "GET", "/api/clientes", { token })).status, 200);
      assert.ok(events.length >= 2);
      assert.match(events[0].txId, /^[0-9a-f-]{36}$/i);
      assert.ok(events.every(event => event.txId === events[0].txId));
      assert.equal(Object.hasOwn(logger, "getContext"), false);
    } finally {
      await api.close();
      await close(server);
    }
  });

  it("logs in, authorizes bearer/basic requests, checks permissions, and logs out", async () => {
    const seq = createTestSeq({ logging: false });
    const api = await createApi({
      seq,
      basePath: "/api",
      auth: { required: true, secret: "test-secret", tokenExpiresIn: "5m" },
      openapi: { auth: true },
      schema: { auth: true },
      postman: { auth: true },
      modules,
    });

    assert.equal(api.auth.adapter.seq, seq);

    await seq.authenticate();
    await seq.init();
    await seq.sync({ force: true });
    await seedIam(api.auth.models, ["clientes.list", "clientes.create", "schema.list"]);

    const app = express();
    app.use(express.json());
    app.use(api.router);
    app.use(api.errorHandler);

    const server = await listen(app);

    try {
      const denied = await request(server, "GET", "/api/clientes");
      assert.equal(denied.status, 401);
      assert.equal(denied.body.ok, false);
      assert.equal(denied.headers["www-authenticate"], 'Basic realm="IAM"');

      const login = await request(server, "POST", "/api/login", {
        body: { username: "admin", password: "1234" },
      });
      assert.equal(login.status, 200);
      assert.equal(login.body.ok, true);
      assert.equal(login.body.data.user.id, "admin");
      assert.equal(typeof login.body.data.token, "string");
      assert.equal(typeof login.body.data.id, "string");
      assert.equal(login.body.data.expiresIn, 300);

      const session = await request(server, "GET", "/api/session", {
        token: login.body.data.token,
      });
      assert.equal(session.status, 200);
      assert.equal(session.body.data.user.id, "admin");

      const created = await request(server, "POST", "/api/clientes", {
        token: login.body.data.token,
        body: { nombre: "Ana" },
      });
      assert.equal(created.status, 200);
      assert.equal(created.body.data.nombre, "Ana");

      const listed = await request(server, "GET", "/api/clientes", {
        basic: ["admin", "1234"],
      });
      assert.equal(listed.status, 200);
      assert.equal(listed.body.data.length, 1);

      const schema = await request(server, "GET", "/api/clientes/schema", {
        basic: ["admin", "1234"],
      });
      assert.equal(schema.status, 200);

      const forbidden = await request(server, "PUT", `/api/clientes/${created.body.data.id}`, {
        token: login.body.data.token,
        body: { activo: false },
      });
      assert.equal(forbidden.status, 403);
      assert.equal(forbidden.body.ok, false);

      const logout = await request(server, "POST", "/api/logout", {
        token: login.body.data.token,
      });
      assert.equal(logout.status, 200);
      assert.deepEqual(logout.body.data, {});

      const afterLogout = await request(server, "GET", "/api/clientes", {
        token: login.body.data.token,
      });
      assert.equal(afterLogout.status, 401);

      const deniedOpenapi = await request(server, "GET", "/api/openapi.json");
      assert.equal(deniedOpenapi.status, 401);

      const openapi = await request(server, "GET", "/api/openapi.json", { basic: ["admin", "1234"] });
      assert.equal(openapi.status, 200);
      assert.equal(openapi.body.components.securitySchemes.bearerAuth.scheme, "bearer");
      assert.equal(openapi.body.components.securitySchemes.basicAuth.scheme, "basic");
      assert.deepEqual(openapi.body.paths["/api/clientes"].get.security, [{ bearerAuth: [] }, { basicAuth: [] }]);
      assert.deepEqual(openapi.body.paths["/api/clientes"].get["x-permissions"], ["clientes.list"]);
      assert.ok(openapi.body.paths["/api/clientes"].post);
      assert.ok(openapi.body.paths["/api/clientes/schema"].get);
      assert.equal(openapi.body.paths["/api/clientes/{id}"], undefined);
      assert.ok(openapi.body.components.schemas.clientes_create);
      assert.equal(openapi.body.components.schemas.clientes_update, undefined);
      assert.deepEqual(openapi.body.paths["/api/openapi.json"].get.security, [{ bearerAuth: [] }, { basicAuth: [] }]);
      assert.deepEqual(openapi.body.paths["/api/openapi.json"].get["x-permissions"], ["schema.list"]);
      assert.equal(openapi.body.paths["/api/login"].post.security, undefined);
      assert.equal(openapi.body.paths["/api/login"].post.requestBody.content["application/json"].schema.properties.password.format, "password");
      assert.deepEqual(openapi.body.paths["/api/session"].get.security, [{ bearerAuth: [] }, { basicAuth: [] }]);

      const schemaDocument = await request(server, "GET", "/api/schema.json", { basic: ["admin", "1234"] });
      assert.equal(schemaDocument.status, 200);
      assert.deepEqual(schemaDocument.body.services.map((service) => service.name), ["clientes"]);
      assert.deepEqual(Object.keys(schemaDocument.body.services[0].operations).sort(), ["create", "importPage", "list", "schema"]);
      assert.deepEqual(Object.keys(schemaDocument.body.services[0].schemas), ["create"]);

      const deniedPostman = await request(server, "GET", "/api/postman.json");
      assert.equal(deniedPostman.status, 401);

      const postman = await request(server, "GET", "/api/postman.json", { basic: ["admin", "1234"] });
      assert.equal(postman.status, 200);
      const root = postman.body.item.find((item) => item.name === "api");
      const sessionFolder = root.item.find((item) => item.name === "session");
      assert.deepEqual(sessionFolder.item.map((item) => item.name), ["Login", "Session", "Logout", "updateUserOptions", "updateSessionOptions"]);
      const loginRequest = sessionFolder.item.find((item) => item.name === "Login");
      assert.deepEqual(JSON.parse(loginRequest.request.body.raw), { username: "admin", password: "1234" });
      assert.deepEqual(loginRequest.event[0].script.exec, [
        "const response = pm.response.json();",
        "pm.collectionVariables.set(\"bearerToken\", response.data.token);",
        "",
      ]);
      const logoutRequest = sessionFolder.item.find((item) => item.name === "Logout");
      assert.deepEqual(logoutRequest.event[0].script.exec, [
        "pm.collectionVariables.set(\"bearerToken\", null);",
        "",
      ]);
    } finally {
      await api.close();
      await close(server);
    }
  });

  it("delegates bearer-only auth challenges to iam", async () => {
    const seq = createTestSeq({ logging: false });
    const api = await createApi({
      seq,
      basePath: "/api",
      auth: { adapter: createIamAdapter(seq), required: true, strategies: ["bearer"], secret: "test-secret" },
      modules,
    });

    await seq.authenticate();
    await seq.init();
    await seq.sync({ force: true });

    const app = express();
    app.use(express.json());
    app.use(api.router);
    app.use(api.errorHandler);

    const server = await listen(app);

    try {
      const denied = await request(server, "GET", "/api/clientes");

      assert.equal(denied.status, 401);
      assert.equal(denied.headers["www-authenticate"], 'Basic realm="IAM"');
    } finally {
      await api.close();
      await close(server);
    }
  });
});

async function seedIam(models, permissions) {
  const user = await models.users.create({ id: "admin", password: "1234", name: "Admin", email: "admin@example.com", active: true });
  const role = await models.roles.create({ role: "admin", active: true });
  await models.usersRoles.create({ userId: user.get("id"), roleId: role.get("id"), active: true });

  for (const permissionName of permissions) {
    const permission = await models.permissions.create({ permission: permissionName, active: true });
    await models.rolesPermissions.create({ roleId: role.get("id"), permissionId: permission.get("id"), active: true });
  }
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, () => resolve(server));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function request(server, method, path, options = {}) {
  const { port } = server.address();
  const headers = { Accept: "application/json", ...options.headers };
  let body = null;

  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.basic) headers.Authorization = `Basic ${Buffer.from(options.basic.join(":")).toString("base64")}`;
  if (options.body) {
    body = JSON.stringify(options.body);
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = Buffer.byteLength(body);
  }

  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "localhost", port, path, method, headers }, (res) => {
      let raw = "";
      res.on("data", (chunk) => (raw += chunk));
      res.on("end", () => {
        let parsed = null;
        try {
          parsed = JSON.parse(raw);
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body: parsed, raw });
      });
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}
