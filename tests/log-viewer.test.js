import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
import helmet from "helmet";
import { createLogViewer, parseLogLine } from "../src/log-viewer/index.js";
import { createLogReader } from "../src/log-viewer/reader.js";
import { requestLogger, setLogging } from "../src/server/logger/index.js";

const TX = "5208b08d-c3db-4325-b54a-38f4fe7e9a61";
const OTHER = "9bc1888d-f5e6-485f-9278-44d049eb756b";
const prefix = "[2026-10-20 11:38:52]";
const rows = [
  "Startup without a timestamp",
  `${prefix} [TRACE] [IAM] [auth] ${TX} Acceso autenticado {"userId":"R11"}`,
  `${prefix} [TRACE] [IAM] Permiso concedido {"txId":"${TX}","permission":"sifen.list"}`,
  `${prefix} [ERROR] [api] [http.error] [${TX}] Error <script>alert(1)</script>`,
  "  at readFile (node:fs:1:1)",
  "  at service (service.js:2:2)",
  `${prefix} [INFO] [api] [request] ${TX} ::1 GET /api/sifen 500`,
  `${prefix} [INFO] [api] [request] ${OTHER} ::1 GET /api/ping 200`,
];

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "api-log-viewer-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, "logs");
  await mkdir(directory);
  await writeFile(path.join(directory, "reparto.log"), rows.join("\r\n"));
  return { root, directory };
}

async function server(t, directory, options = {}) {
  const app = express();
  app.use(helmet());
  app.use("/admin/logs", createLogViewer({ directory, ...options }));
  const listener = await new Promise(resolve => { const listener = app.listen(0, "127.0.0.1", () => resolve(listener)); });
  t.after(() => new Promise(resolve => listener.close(resolve)));
  const base = `http://127.0.0.1:${listener.address().port}/admin/logs`;
  return { base, get: async (route) => {
    const response = await fetch(`${base}${route}`);
    return { status: response.status, headers: response.headers, body: await response.json() };
  } };
}

describe("log viewer", () => {
  it("labels viewer traffic and hides its INFO and TRACE while preserving warnings", async t => {
    const { directory } = await fixture(t);
    const events = [];
    setLogging((prefix, level, payload) => events.push(`${new Date().toISOString()} ${prefix} ${level} ${payload}`));
    const app = express();
    app.use(requestLogger);
    app.use("/logs", createLogViewer({ directory }));
    const listener = await new Promise(resolve => { const handle = app.listen(0, "127.0.0.1", () => resolve(handle)); });
    t.after(() => { setLogging(false); return new Promise(resolve => listener.close(resolve)); });
    const res = await fetch(`http://127.0.0.1:${listener.address().port}/logs/api/files`);
    await res.text();
    assert.match(events[0], /\[LOG\] info/);
    await writeFile(path.join(directory, "viewer.log"), [
      `${prefix} [INFO] [activo-api] [LOG] hidden`,
      `${prefix} [TRACE] [LOG] hidden again`,
      `${prefix} [WARN] [activo-api] [LOG] visible`,
      `${prefix} [INFO] [activo-api] [API] ordinary request`,
    ].join("\n"));
    const result = await createLogReader({ directory }).entries("viewer.log");
    assert.equal(result.total, 2);
    assert.deepEqual(result.entries.map(entry => entry.message), ["ordinary request", "visible"]);
  });
  it("retains SQL timings in damaged JSON and multiline log entries", async t => {
    const damaged = `${prefix} [TRACE] [SEQ] ${TX} {"type":"sql","sql":"SELECT "id" FROM "recibos"","params":[1],"sqlDurationMs":2.4}`;
    assert.equal(parseLogLine(damaged).durationMs, 2.4);
    const tiny = damaged.replace('"sqlDurationMs":2.4', '"sqlDurationMs":2.4e-7');
    assert.equal(parseLogLine(tiny).durationMs, 2.4e-7);
    const unrelated = `${prefix} [TRACE] [SEQ] {"params":[{"sqlDurationMs":999}],"type":"sql"}`;
    assert.equal(parseLogLine(unrelated).durationMs, null, "Parameters are not operation metadata");
    const multiline = `${prefix} [TRACE] [SEQ] ${TX} {\n  "type":"sql",\n  "sql":"SELECT 1",\n  "sqlDurationMs":0\n}`;
    const { directory } = await fixture(t);
    await writeFile(path.join(directory, "sql.log"), [damaged, multiline].join("\n"));
    const result = await createLogReader({ directory }).entries("sql.log");
    assert.deepEqual(result.entries.map(entry => entry.durationMs), [0, 2.4]);
    assert.deepEqual(result.entries.map(entry => entry.txId), [TX, TX]);
  });
  it("extracts HTTP, SQL and model durations, preserves zero and leaves missing durations empty", async t => {
    const lines = [
      `${prefix} [INFO] [API] ${TX} {"type":"request","durationMs":2.4}`,
      `${prefix} [TRACE] [SEQ] ${TX} {"type":"sql","sql":"SELECT ...","params":[1],"sqlDurationMs":0}`,
      `${prefix} [TRACE] [SEQ] ${TX} Recibos.create {"type":"model-operation","operationDurationMs":5.0831}`,
      `${prefix} [INFO] [api] [request] ${TX} ::1 POST /api/recibos 200 12.45 100 api-test`,
      `${prefix} [ERROR] [API] ${TX} {"type":"http.error","error":{"message":"Failed"}}`,
      `${prefix} [TRACE] [SEQ] ${TX} SELECT '{}' [1] {"type":"sql","sqlDurationMs":1.2}`,
    ];
    assert.deepEqual(lines.map(line => parseLogLine(line).durationMs), [2.4, 0, 5.0831, 12.45, null, 1.2]);
    for (const durationMs of [-1, "2.4", null]) {
      assert.equal(parseLogLine(`${prefix} [INFO] [API] ${JSON.stringify({ type: "request", durationMs })}`).durationMs, null);
    }
    const { directory } = await fixture(t);
    await writeFile(path.join(directory, "durations.log"), lines.join("\n"));
    const result = await createLogReader({ directory }).entries("durations.log");
    assert.deepEqual(result.entries.map(entry => entry.durationMs), [1.2, null, 12.45, 5.0831, 0, 2.4]);
  });
  it("filters structured API logs by type and custom transaction ID alongside legacy entries", async t => {
    const { directory } = await fixture(t);
    await writeFile(path.join(directory, "structured.log"), [
      `${prefix} [INFO] [API] custom-tx {"type":"request","txId":"custom-tx","method":"POST","path":"/api/recibos","status":400}`,
      `${prefix} [WARN] [API] custom-tx {"type":"http.error","txId":"custom-tx","error":{"errors":{"RecibosDet":{"codMoneda":"Requerido"}}}}`,
      `${prefix} [INFO] [api] [request] ${OTHER} GET /api/ping 200`,
    ].join("\n"));
    const result = await createLogReader({ directory }).entries("structured.log", { txId: "custom-tx", source: "API" });
    assert.equal(result.entries.length, 2);
    assert.deepEqual(result.entries.map(entry => entry.scope), ["http.error", "request"]);
    assert.ok(result.entries.every(entry => entry.txId === "custom-tx"));
    assert.equal(JSON.parse(result.entries[0].message).error.errors.RecibosDet.codMoneda, "Requerido");
  });
  it("serves compact metric cards and persistent desktop controls", async t => {
    const { directory } = await fixture(t);
    const { base } = await server(t, directory);
    const html = await (await fetch(`${base}/view?file=reparto.log`)).text();
    assert.match(html, />TIEMPO<\/th>/);
    assert.equal((html.match(/class="card h-100 log-metric"/g) || []).length, 4);
    assert.match(html, /col-xl-3 log-transactions/);
    assert.doesNotMatch(html, /vh-100/);
    const css = await (await fetch(`${base}/assets/viewer.css`)).text();
    assert.match(css, /html\s*\{\s*font-size:\s*14px/);
    assert.match(css, /#filters\s*\{[^}]*position:\s*sticky/);
    assert.match(css, /\.log-transactions\s*\{[^}]*position:\s*sticky/);
    assert.match(css, /#tx-list\s*\{[^}]*max-height:/);
    const js = await (await fetch(`${base}/assets/viewer.js`)).text();
    assert.match(js, /card card-body log-metric btn/);
  });

  it("parses bare, bracketed and JSON transaction IDs without guessing absent IDs", () => {
    const parsed = rows.filter(row => row.startsWith("[")).map(parseLogLine);
    assert.deepEqual(parsed.map(entry => entry.txId), [TX, TX, TX, TX, OTHER]);
    assert.equal(parsed[0].source, "IAM");
    assert.equal(parsed[0].scope, "auth");
    assert.equal(parsed[2].scope, "http.error");
    assert.equal(parseLogLine(`${prefix} [INFO] [app] Ready`).txId, null);
    assert.equal(parseLogLine(`${prefix} [INFO] [api] Some unrelated UUID ${TX}`).txId, null);
    assert.equal(parseLogLine(`${prefix} [TRACE] [IAM] Granted {"txId":"custom-123"}`).txId, "custom-123");
    assert.equal(parseLogLine(`\u001b[31m${prefix} [ERROR] [api] Error\u001b[0m`).level, "ERROR");
    assert.equal(parseLogLine("  at service.js:1"), null);
  });

  it("groups stack traces and combines level, source and exact txId filters", async t => {
    const { directory } = await fixture(t);
    const reader = createLogReader({ directory });
    const result = await reader.entries("reparto.log", { txId: TX });
    assert.equal(result.total, 6);
    assert.equal(result.matched, 4);
    assert.equal(result.entries.length, 4);
    assert.deepEqual(result.facets.sources, ["IAM", "Sin origen", "api"]);
    const error = await reader.entries("reparto.log", { txId: TX, level: "error", source: "api" });
    assert.equal(error.matched, 1);
    assert.equal(error.entries[0].line, 4);
    assert.equal(error.entries[0].endLine, 6);
    assert.match(error.entries[0].raw, /at service/);
    assert.equal((await reader.entries("reparto.log", { txId: TX.slice(0, 8) })).matched, 0);
    assert.equal((await reader.entries("reparto.log", { txId: ".*" })).matched, 0);
  });

  it("pages filtered results without duplicates or dropped records and supports empty files", async t => {
    const { directory } = await fixture(t);
    const reader = createLogReader({ directory });
    const first = await reader.entries("reparto.log", { txId: TX, limit: 2 });
    const second = await reader.entries("reparto.log", { txId: TX, limit: 2, before: first.nextCursor });
    assert.deepEqual([...first.entries, ...second.entries].map(entry => entry.line), [7, 4, 3, 2]);
    assert.equal(second.nextCursor, null);
    assert.equal(second.matched, 4);
    await writeFile(path.join(directory, "empty.log"), "");
    assert.deepEqual((await reader.entries("empty.log")).entries, []);
    await writeFile(path.join(directory, "ignore.txt"), "private");
    assert.deepEqual((await reader.files()).map(file => file.name).sort(), ["empty.log", "reparto.log"]);
  });

  it("summarizes the full file and groups transactions independently of filters and pagination", async t => {
    const { directory } = await fixture(t);
    const reader = createLogReader({ directory });
    const full = await reader.entries("reparto.log");
    assert.deepEqual(full.summary, { byLevel: { UNKNOWN: 1, TRACE: 2, ERROR: 1, INFO: 2 }, transactions: 2, withoutTxId: 1 });
    assert.deepEqual(full.transactions.map(({ txId, count, errorCount, firstLine, lastLine }) => ({ txId, count, errorCount, firstLine, lastLine })), [
      { txId: OTHER, count: 1, errorCount: 0, firstLine: 8, lastLine: 8 },
      { txId: TX, count: 4, errorCount: 1, firstLine: 2, lastLine: 7 },
    ]);
    const filtered = await reader.entries("reparto.log", { level: "ERROR", source: "api", txId: TX, before: 8, limit: 1 });
    assert.equal(filtered.matched, 1);
    assert.deepEqual(filtered.summary, full.summary);
    assert.deepEqual(filtered.transactions, full.transactions);
    await writeFile(path.join(directory, "empty.log"), "");
    const empty = await reader.entries("empty.log");
    assert.deepEqual(empty.summary, { byLevel: {}, transactions: 0, withoutTxId: 0 });
    assert.deepEqual(empty.transactions, []);
  });

  it("combines differently cased UUIDs in one transaction and orders by last appearance", async t => {
    const { directory } = await fixture(t);
    await writeFile(path.join(directory, "reparto.log"), [...rows, `${prefix} [INFO] [api] [request] ${TX.toUpperCase()} GET /test 200`].join("\n"));
    const result = await createLogReader({ directory }).entries("reparto.log", { txId: TX });
    assert.equal(result.transactions.length, 2);
    assert.equal(result.transactions[0].txId, TX);
    assert.equal(result.transactions[0].count, 5);
    assert.equal(result.matched, 5);
    assert.equal(result.summary.byLevel.INFO, 3);
  });

  it("accepts a custom line parser", async t => {
    const { directory } = await fixture(t);
    await writeFile(path.join(directory, "custom.log"), "INFO | custom-tx | Ready");
    const reader = createLogReader({ directory, parseLine(line) {
      const match = /^(\w+) \| ([^|]+) \| (.*)$/.exec(line);
      return match ? { timestamp: null, level: match[1], source: "custom", scope: null, txId: match[2], message: match[3] } : null;
    } });
    assert.equal((await reader.entries("custom.log", { txId: "custom-tx" })).matched, 1);
  });

  it("serves pages, assets and filtered JSON under a nested mount with Helmet", async t => {
    const { directory } = await fixture(t);
    const { base, get } = await server(t, directory, { pageSize: 2 });
    for (const route of ["/", "/view?file=reparto.log"]) {
      const response = await fetch(`${base}${route}`);
      assert.equal(response.status, 200);
      const html = await response.text();
      assert.match(html, /src="\/admin\/logs\/assets\/viewer.js"/);
      assert.match(html, /href="\/admin\/logs\/assets\/viewer.css"/);
      assert.match(html, /href="\/admin\/logs\/assets\/bootstrap.min.css"/);
      assert.match(html, /data-bs-theme="dark"/);
      assert.match(html, /btn btn-outline-secondary/);
      assert.doesNotMatch(html, /\{\{base\}\}|https?:\/\//);
      if (route.startsWith("/view")) {
        assert.match(html, /class="form-select"/);
        assert.match(html, /class="table table-hover/);
      }
      assert.doesNotMatch(html, /<script>/);
    }
    for (const route of ["/assets/viewer.js", "/assets/viewer.css"]) assert.equal((await fetch(`${base}${route}`)).status, 200);
    const bootstrap = await fetch(`${base}/assets/bootstrap.min.css`);
    assert.equal(bootstrap.status, 200);
    assert.match(bootstrap.headers.get("content-type"), /text\/css/);
    assert.match(await bootstrap.text(), /Bootstrap\s+v5\.3\.8/);
    const files = await get("/api/files");
    assert.equal(files.body.files[0].name, "reparto.log");
    assert.equal(files.headers.get("cache-control"), "no-store");
    const result = await get(`/api/entries?file=reparto.log&txId=${TX}&level=ERROR&source=api`);
    assert.equal(result.status, 200);
    assert.equal(result.body.matched, 1);
    assert.equal(result.body.entries[0].txId, TX);
    assert.equal(result.body.summary.byLevel.INFO, 2);
    assert.equal(result.body.transactions.length, 2);
    const textMatch = await get(`/api/entries?file=reparto.log&level=ERROR&text=SERVICE.JS%3A2%3A2`);
    assert.equal(textMatch.status, 200);
    assert.equal(textMatch.body.matched, 1);
    assert.equal(textMatch.body.entries[0].line, 4);
    assert.deepEqual(textMatch.body.summary, result.body.summary);
    const headerMatch = await get(`/api/entries?file=reparto.log&text=%5BREQUEST%5D&limit=1`);
    assert.equal(headerMatch.body.matched, 2);
    assert.equal(headerMatch.body.entries.length, 1);
    const js = await (await fetch(`${base}/assets/viewer.js`)).text();
    assert.doesNotThrow(() => new Function(js));
    assert.doesNotMatch(js, /innerHTML/);
  });

  it("rejects traversal, invalid filters and files outside the directory", async t => {
    const { root, directory } = await fixture(t);
    await writeFile(path.join(root, "outside.log"), "outside");
    // A junction on Windows does not require symlink privileges.
    await symlink(root, path.join(directory, "outside.log"), process.platform === "win32" ? "junction" : "dir");
    const { get } = await server(t, directory);
    for (const file of ["../outside.log", "..\\outside.log", "C:\\outside.log", "reparto.log/other", "other.txt"]) {
      assert.equal((await get(`/api/entries?${new URLSearchParams({ file })}`)).status, 400);
    }
    assert.equal((await get("/api/entries?file=outside.log")).status, 403);
    assert.equal((await get("/api/entries?file=missing.log")).status, 404);
    for (const query of ["limit=0", "limit=501", "limit=2x", "before=0", "before=no", "level=A&level=B"]) {
      assert.equal((await get(`/api/entries?file=reparto.log&${query}`)).status, 400);
    }
    assert.equal((await get("/api/files")).body.files.length, 1);
  });

  it("can be protected by the host middleware, including assets and API routes", async t => {
    const { directory } = await fixture(t);
    const app = express();
    app.use("/logs", (_req, res) => res.sendStatus(403), createLogViewer({ directory }));
    const listener = await new Promise(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    t.after(() => new Promise(resolve => listener.close(resolve)));
    for (const route of ["/", "/view", "/api/files", "/api/entries?file=reparto.log", "/assets/viewer.js", "/assets/bootstrap.min.css"]) {
      assert.equal((await fetch(`http://127.0.0.1:${listener.address().port}/logs${route}`)).status, 403);
    }
  });
});
