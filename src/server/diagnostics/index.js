import { performance } from "node:perf_hooks";
import { version } from "../../version.js";
import { ConfigError } from "../errors/config-error.js";
import { ForbiddenError } from "../errors/forbidden-error.js";
import { NotFoundError } from "../errors/not-found-error.js";
import { ValidationError } from "../errors/validation-error.js";
import { ok } from "../http/response.js";
import { log } from "../logger/index.js";
import { joinPaths } from "../utils/paths.js";
import { createTransactionDiagnostics, diagnosticCode, sessionInfo } from "./transactions.js";

const statuses = new Set(["healthy", "degraded", "unhealthy", "unknown"]);
const namespace = "diagnostics";
const sectionPermissions = new Map([
  ["system", "system"], ["database", "database"], ["session", "session"],
  ["transaction", "transactions"], ["logs", "logs"], ["audit", "audit"],
]);

function positiveInteger(value, fallback, max, name) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > max) throw new ConfigError(`${name} debe estar entre 1 y ${max}`);
  return value;
}

export function normalizeDiagnostics(options, auth) {
  if (!options || options.enabled === false) return null;
  if (options !== true && (typeof options !== "object" || Array.isArray(options))) throw new ConfigError("diagnostics requiere una configuración");
  if (!auth) throw new ConfigError("diagnostics requiere autenticación IAM");
  const logs = options.logs;
  const storage = options.storage ?? {};
  if (typeof storage !== "object" || Array.isArray(storage) ||
      (storage.directory !== undefined && (typeof storage.directory !== "string" || !storage.directory.trim()))) {
    throw new ConfigError("diagnostics.storage requiere un directorio válido");
  }
  if (logs && (typeof logs.directory !== "string" || !logs.directory.trim())) throw new ConfigError("diagnostics.logs requiere directory");
  const checks = new Map(Object.entries(options.checks || {}));
  for (const [name, check] of checks) {
    if (!/^[a-z][a-z0-9_-]{0,63}$/i.test(name) || typeof check?.check !== "function" ||
        typeof check.permission !== "string" || !check.permission.trim()) {
      throw new ConfigError(`Diagnóstico personalizado inválido: ${name}`);
    }
  }
  return {
    system: options.system !== false,
    session: options.session !== false,
    database: options.database !== false,
    audit: options.audit === true,
    timeoutMs: positiveInteger(options.timeoutMs, 1500, 30000, "diagnostics.timeoutMs"),
    maxTransactions: positiveInteger(options.maxTransactions, 2000, 50000, "diagnostics.maxTransactions"),
    storage: {
      directory: storage.directory ?? "./log/diagnostics",
      maxBytes: positiveInteger(storage.maxBytes, 4 * 1024 * 1024, 16 * 1024 * 1024, "diagnostics.storage.maxBytes"),
      maxFiles: positiveInteger(storage.maxFiles, 8, 64, "diagnostics.storage.maxFiles"),
    },
    logs: logs && {
      directory: logs.directory,
      maxFiles: positiveInteger(logs.maxFiles, 8, 50, "diagnostics.logs.maxFiles"),
      maxBytes: positiveInteger(logs.maxBytes, 8 * 1024 * 1024, 64 * 1024 * 1024, "diagnostics.logs.maxBytes"),
      maxEntries: positiveInteger(logs.maxEntries, 100, 500, "diagnostics.logs.maxEntries"),
    },
    checks,
  };
}

function timedProbe(check, timeoutMs) {
  let pending;
  return context => {
    if (pending) return Promise.resolve({ status: "unknown", code: "CHECK_BUSY", durationMs: null });
    const signal = AbortSignal.timeout(timeoutMs);
    const started = performance.now();
    let onTimeout;
    pending = Promise.resolve().then(() => check({ ...context, signal })).finally(() => { pending = null; });
    const timeout = new Promise(resolve => {
      onTimeout = () => resolve({ status: "unknown", code: "CHECK_TIMEOUT" });
      signal.addEventListener("abort", onTimeout, { once: true });
    });
    return Promise.race([pending, timeout]).then(result => ({
      status: statuses.has(result?.status) ? result.status : "unknown",
      code: diagnosticCode(result?.code),
    }), () => ({ status: "unhealthy", code: "CHECK_FAILED" })).then(result => ({
      ...result, durationMs: Math.round(performance.now() - started),
    })).finally(() => signal.removeEventListener("abort", onTimeout));
  };
}

export function createDiagnostics({ config, auditModel }) {
  const options = config.diagnostics;
  if (!options) return null;
  const mountPath = joinPaths(config.basePath, "/diagnostics");
  const transactions = createTransactionDiagnostics({
    ...options, tenant: config.tenant, baseDir: config.baseDir, auditModel, mountPath,
  });
  return {
    track: transactions.track,
    close: transactions.close,
    install({ mainRouter, routeRegistry, authContext, authorize, packageInfo }) {
      const auth = { required: true, strategies: authContext.strategies };
      const permission = key => `${namespace}.${key}.read`;
      const can = (req, key) => authContext.rbac.can(req.session.user.id, permission(key));
      const readAny = req => authContext.rbac.can(req.session.user.id, "diagnostics.transactions.readAny");
      const packageVersions = () => ({ application: packageInfo.version ?? null, apiKit: version, node: process.versions.node });
      const database = timedProbe(async () => {
        if (typeof config.seq.authenticate !== "function") return { status: "unknown" };
        const result = await config.seq.authenticate();
        return { status: result === false ? "unhealthy" : "healthy" };
      }, options.timeoutMs);
      const system = async req => {
        const db = options.database && await can(req, "database") ? await database() : null;
        return {
          status: db?.status ?? "healthy",
          application: packageInfo.name ?? null,
          versions: packageVersions(),
          uptimeSeconds: Math.floor(process.uptime()),
          ...(db && { database: db }),
        };
      };
      const probes = new Map([...options.checks].map(([name, check]) => [name, timedProbe(check.check, options.timeoutMs)]));
      const availableChecks = async req => {
        const items = [];
        for (const [name, check] of options.checks) {
          if (await authContext.rbac.can(req.session.user.id, check.permission)) items.push({ name, description: check.description ?? null });
        }
        return items;
      };
      const find = async (req, txId = req.params.txId, options) => transactions.find(txId, req.session, await readAny(req), options);
      function route(method, path, name, key, handler) {
        const expressPath = joinPaths(mountPath, path);
        const permissions = [permission(key)];
        routeRegistry.register({ module: namespace, operationId: `${namespace}.${name}`, method, expressPath,
          openApiPath: expressPath.replace(/:(\w+)/g, "{$1}"), serviceMethod: name, auth, permissions,
          summary: name, description: "", tags: [namespace], deprecated: false });
        mainRouter[method](expressPath, authorize({ auth, permissions }), async (req, res) => {
          const data = await handler(req);
          log("info", "diagnostics.read", { operation: name, userId: req.session.user.id, tenantId: req.session.tenantId,
            targetTxId: req.params.txId || (name === "snapshot" ? req.body?.txId : undefined) });
          res.set("Cache-Control", "no-store").json(ok(data));
        });
      }
      const get = (path, name, key, handler) => route("get", path, name, key, handler);
      if (options.system) get("/system", "system", "system", system);
      if (options.database) get("/database", "database", "database", () => database());
      if (options.session) get("/session", "session", "session", req => sessionInfo(req.session));
      get("/version", "version", "system", packageVersions);
      get("/permissions", "permissions", "permissions", async req => {
        const targetPermission = diagnosticCode(req.query.permission);
        if (!targetPermission) throw new ValidationError("Se requiere un permiso válido");
        return { permission: targetPermission, allowed: await authContext.rbac.can(req.session.user.id, targetPermission) };
      });
      get("/tx/:txId", "transaction", "transactions", async req => (await find(req)).data);
      get("/errors", "errors", "transactions", async req => transactions.errors(req.session, await readAny(req)));
      if (options.logs) get("/tx/:txId/logs", "logs", "logs", async req => {
        if (!await can(req, "transactions")) throw new ForbiddenError();
        const { data: { txId } } = await find(req);
        return transactions.readLogs(txId);
      });
      if (options.audit && auditModel) get("/tx/:txId/audit", "audit", "audit", async req => {
        if (!await can(req, "transactions")) throw new ForbiddenError();
        const { data: { txId } } = await find(req);
        return transactions.readAudit(txId, req.session);
      });
      get("/checks", "checks", "checks", availableChecks);
      get("/services", "services", "checks", availableChecks);
      get("/checks/:name", "check", "checks", async req => {
        const check = options.checks.get(req.params.name);
        if (!check || !await authContext.rbac.can(req.session.user.id, check.permission)) throw new NotFoundError("Diagnóstico");
        return probes.get(req.params.name)({ userId: req.session.user.id, tenantId: req.session.tenantId ?? null });
      });
      const sections = new Map([
        ...(options.system ? [["system", system]] : []),
        ...(options.database ? [["database", () => database()]] : []),
        ...(options.session ? [["session", (req, record) => record?.session ?? sessionInfo(req.session)]] : []),
        ["transaction", (_req, record) => record.data],
        ...(options.logs ? [["logs", (_req, record) => transactions.readLogs(record.data.txId)]] : []),
        ...(options.audit && auditModel ? [["audit", (req, record) => transactions.readAudit(record.data.txId, req.session)]] : []),
      ]);
      get("", "summary", "summary", async req => {
        const available = [];
        for (const name of sections.keys()) if (await can(req, sectionPermissions.get(name))) available.push(name);
        return { available };
      });
      get("/tx/:txId/snapshot", "savedSnapshot", "summary", async req => {
        if (!await can(req, "transactions")) throw new ForbiddenError();
        const record = await find(req, req.params.txId, { persisted: true });
        if (!record.snapshot) throw new NotFoundError("Snapshot");
        const { timestamp } = record.snapshot;
        const allowed = { txId: record.data.txId, timestamp, stored: true };
        for (const [name, key] of sectionPermissions) {
          if (!Object.hasOwn(record.snapshot, name) || !await can(req, key)) continue;
          allowed[name] = record.snapshot[name];
        }
        if (allowed.system?.database && !await can(req, "database")) {
          allowed.system = { ...allowed.system, status: "unknown" };
          delete allowed.system.database;
        }
        return allowed;
      });
      route("post", "/snapshot", "snapshot", "summary", async req => {
        const { txId, include } = req.body || {};
        if (!Array.isArray(include) || !include.length || include.length > sections.size ||
            !include.every(name => sections.has(name))) throw new ValidationError("Se requieren secciones de diagnóstico disponibles");
        const requiresTx = include.some(name => ["transaction", "logs", "audit"].includes(name));
        if ((requiresTx || txId !== undefined) && typeof txId !== "string") throw new ValidationError("Se requiere txId");
        let record;
        if (txId !== undefined) {
          if (!await can(req, "transactions")) throw new ForbiddenError();
          record = await find(req, txId);
        }
        const result = { timestamp: new Date().toISOString(), ...(record && { txId: record.data.txId }) };
        for (const name of new Set(include)) {
          if (!await can(req, sectionPermissions.get(name))) throw new ForbiddenError();
          result[name] = await sections.get(name)(req, record);
        }
        if (record) result.stored = await transactions.saveSnapshot(record, result);
        return result;
      });
    },
  };
}
