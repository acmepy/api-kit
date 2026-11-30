import { Op } from "seq";
import dayjs from "dayjs";
import { parseUrlDateTime } from "../../date-time.js";
import { clientIp, normalizeIp } from "../utils/client-ip.js";
import { verifyJwt } from "iam/express";
import { getContext } from "../context/request-context.js";
import { ValidationError } from "../errors/validation-error.js";
import { ok, lastUpdateAt } from "../http/response.js";
import { log } from "../logger/index.js";
import { joinPaths } from "../utils/paths.js";
import { defineResource } from "../config/config-resource.js";
import { tenantAttribute } from "../context/tenant-context.js";

export function createAuditResource(tenant = false) {
  return defineResource({
    modelName: "audit",
    //tableName: "audit",
    timestamps: true,
    ...(tenant && { tenant: { attribute: tenant.attribute } }),
    indexes: [
      { columns: ["createdAt"] },
    ],
    attributes: {
      ...(tenant && { [tenant.attribute]: { type: tenant.type, maxLength: tenant.maxLength, allowNull: false, create: false, update: false } }),
      id: { type: "integer", primaryKey: true, autoIncrement: true },
      txId: { type: "string", maxLength: 50, allowNull: false },
      clientIp: { type: "string", maxLength: 50, allowNull: false },
      userId: { type: "string", maxLength: 20 },
      tableName: { type: "string", maxLength: 50, allowNull: false },
      rowId: { type: "string", maxLength: 50, allowNull: false },
      action: { type: "string", maxLength: 20, allowNull: false },
      old: { type: "json" },
      new: { type: "json" },
    },
  });
}

export function normalizeAuditConfig(audit) {
  if (!audit) return false;
  const defaults = { changesPath: "/changes", ssePath: "/sse", heartbeatTimeout: 15000 };
  if (audit === true) return defaults;
  return { ...defaults, ...audit, heartbeatTimeout: normalizeAuditHeartbeatTimeout(audit.heartbeatTimeout, defaults.heartbeatTimeout) };
}

export function installAuditHooks(moduleConfigs, auditConfig, AuditModel) {
  if (!auditConfig) return;
  if (!AuditModel) return;

  const installedModels = new Set();
  for (const moduleConfig of moduleConfigs) {
    if (moduleConfig.audit === false || isAuditModule(moduleConfig)) continue;
    const resources = [moduleConfig.resource, ...(moduleConfig.detailResources || [])];
    for (const resource of resources) {
      if (!resource?.model || !resource.options || installedModels.has(resource.model)) continue;
      installedModels.add(resource.model);
      installResourceAuditHooks({ resource, moduleConfig, auditConfig, AuditModel });
    }
  }
}

function installResourceAuditHooks({ resource, moduleConfig, auditConfig, AuditModel }) {
  const hooks = { ...(resource.options.hooks || {}) };
  const previousData = new WeakMap();

  const auditedConfig = { ...moduleConfig, resource };

  appendHook(hooks, "beforeUpdate", function beforeAuditUpdate(payload) {
    if (isModelInstance(payload)) previousData.set(payload, snapshot(payload));
  });
  appendHook(hooks, "beforeDestroy", function beforeAuditDestroy(payload) {
    if (isModelInstance(payload)) previousData.set(payload, snapshot(payload));
  });
  appendHook(hooks, "beforeUpsert", async function beforeAuditUpsert(values, options = {}) {
    const where = upsertWhereFor(this, auditedConfig, values, options);
    if (!where) return;
    const existing = await this.findOne({ where, ...(options.transaction && { transaction: options.transaction }) });
    if (existing) options.auditOld = snapshot(existing);
  });
  appendHook(hooks, "afterCreate", async function auditCreate(payload, options = {}) {
    await writeAudit(AuditModel, auditConfig, auditedConfig, "create", payload, {}, snapshot(payload), { transaction: options.transaction });
  });
  appendHook(hooks, "afterUpdate", async function auditUpdate(payload, options = {}) {
    if (Array.isArray(payload)) {
      for (const model of payload) await writeAudit(AuditModel, auditConfig, auditedConfig, "bulk-update", model, options.where || {}, snapshot(model), { transaction: options.transaction });
      return;
    }
    await writeAudit(AuditModel, auditConfig, auditedConfig, "update", payload, options.auditOld || previousData.get(payload) || {}, snapshot(payload), { transaction: options.transaction });
  });
  appendHook(hooks, "afterDestroy", async function auditDestroy(payload, options = {}) {
    if (isModelInstance(payload)) {
      await writeAudit(AuditModel, auditConfig, auditedConfig, "delete", payload, options.auditOld || previousData.get(payload) || snapshot(payload), {}, { transaction: options.transaction });
      return;
    }
    await writeAudit(AuditModel, auditConfig, auditedConfig, "bulk-delete", null, options.auditOld || options.where || {}, {}, { transaction: options.transaction });
  });
  appendHook(hooks, "afterUpsert", async function auditUpsert(result, options = {}) {
    const [model, created] = Array.isArray(result) ? result : [result, false];
    await writeAudit(AuditModel, auditConfig, auditedConfig, created ? "create" : "update", model, created ? {} : options.auditOld || {}, snapshot(model), { transaction: options.transaction });
  });
  appendHook(hooks, "afterBulkCreate", async function auditBulkCreate(models, options = {}) {
    for (const model of models || []) await writeAudit(AuditModel, auditConfig, auditedConfig, "bulk-create", model, {}, snapshot(model), { transaction: options.transaction });
  });

  resource.options.hooks = hooks;
}

export function installAuditChangesRoute({ mainRouter, routeRegistry, modules, models, config, authorize, authContext }) {
  installAuditRoute({ mainRouter, routeRegistry, modules, models, config, authorize, authContext }, {
    path: config.audit?.changesPath,
    operationId: "audit.changes",
    serviceMethod: "changes",
    summary: "Cambios desde una fecha",
    handler: ({ AuditModel, modules, authContext }) => async (req, res) => {
      const timestamp = lastUpdateAt();
      const since = parseSince(req.query?.since);
      const sinceField = auditSinceField(modules);
      const rows = await AuditModel.findAll({where: { [sinceField]: { [Op.gte]: since } }, order: [["id", "ASC"]],});
      const visible = [];
      for (const row of rows) {
        const change = auditChange(row, AuditModel);
        if (await canViewAuditChange(change, { req, modules, authContext })) visible.push(change);
      }
      res.json({ ...ok(visible), lastUpdateAt: timestamp });
    },
  });
}

export function installAuditSseRoute({ mainRouter, routeRegistry, modules, models, config, authorize, authContext }) {
  const clients = new Map();
  let nextClientId = 0;

  const diagnostics = {
    sseClients: () => [...clients.values()].map(sseClientInfo),
  };

  installAuditRoute({ mainRouter, routeRegistry, modules, models, config, authorize, authContext }, {
    path: config.audit?.ssePath,
    operationId: "audit.sse",
    serviceMethod: "sse",
    summary: "Cambios en vivo",
    handler: ({ config, modules, authContext, AuditModel }) => async (req, res) => {
      const [ip, session, userAgent] = [clientIp(req), req.session?.id || "no-session", req.headers["user-agent"] || ""];
      const expiresAt = await bearerTokenExpiresAt(req, authContext);
      const client = {id: ++nextClientId, req, res, sessionId: req.session?.id, tenantId: req.session?.tenantId, connectedAt: new Date().toISOString(), expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null, heartbeat: null, expirationTimer: null, closed: false};
      clients.set(client.id, client);

      const closeClient = (event = "session-closed") => {
        if (client.closed) return;
        client.closed = true;
        try {
          res.write(`event: ${event}\ndata: {}\n\n`);
        } catch (error) {
          log("error", "audit.sse", error);
        }
        res.end();
        cleanupSseClient(clients, client, config);
      };

      const validateClientSession = async (options = {}) => {
        if (!client.sessionId || !authContext?.adapter?.findSessionById) return true;
        const session = await findSessionById(authContext.adapter, client.sessionId, options);
        if (session && session.active !== false) {
          if (!config.tenant) return true;
          if (session.tenantId !== client.tenantId) { closeClient("tenant-changed"); return false; }
          const user = await authContext.adapter.findUserById(session.userId);
          const tenant = await authContext.adapter.findTenantById(client.tenantId);
          const allowed = await authContext.adapter.findTenantsByUserId(session.userId);
          if (user?.active !== false && user && tenant?.active !== false && tenant && allowed.some(item => item.id === client.tenantId)) return true;
        }
        closeClient("session-closed");
        return false;
      };

      client.sendChange = (change, options = {}) => {
        if (config.tenant && change[tenantAttribute(AuditModel)] !== client.tenantId) return;
        Promise.resolve(validateClientSession(options))
          .then((active) => active && canViewAuditChange(change, { req, modules, authContext }))
          .then((allowed) => {
            if (!allowed || client.closed) return;
            try {
              res.write(`event: audit\ndata: ${JSON.stringify({ ...change, lastUpdateAt: lastUpdateAt() })}\n\n`);
            } catch (error) {
              log("error", "audit.sse", error);
            }
          })
          .catch((error) => log("error", "audit.sse", error));
      };
      config.audit.events.on("change", client.sendChange);
      client.tenantChanged = ({ sessionId, tenantId }) => {
        if (sessionId === client.sessionId && tenantId !== client.tenantId) closeClient("tenant-changed");
      };
      config.audit.events.on("session-tenant-changed", client.tenantChanged);

      res.writeHead(200, {"Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive"});
      res.write(": connected\n\n");
      log("info", "audit.sse", { sessionId: session, ip, method: req.method, path: req.originalUrl,
        status: res.statusCode, durationMs: 0, contentLength: Number(res.getHeader("content-length") || 0), userAgent });

      client.heartbeat = setInterval(() => {
        if (expiresAt && Date.now() >= expiresAt) { closeClient("auth-expired"); return; }
        Promise.resolve(validateClientSession())
          .then((active) => {if (active && !client.closed) res.write(": heartbeat\n\n")})
          .catch((error) => log("error", "audit.sse", error));
      }, config.audit.heartbeatTimeout);
      client.heartbeat.unref?.();

      req.on("close", () => {cleanupSseClient(clients, client, config)});
    },
  });

  return diagnostics;
}

function sseClientInfo(client) {
  return {
    id: client.id,
    sessionId: client.sessionId || null,
    closed: Boolean(client.closed),
    connectedAt: client.connectedAt,
    expiresAt: client.expiresAt,
    hasHeartbeat: Boolean(client.heartbeat),
    hasExpirationTimer: Boolean(client.expirationTimer),
  };
}

function cleanupSseClient(clients, client, config) {
  clients.delete(client.id);
  if (client.heartbeat) {
    clearInterval(client.heartbeat);
    client.heartbeat = null;
  }
  if (client.sendChange) config.audit.events.off("change", client.sendChange);
  if (client.tenantChanged) config.audit.events.off("session-tenant-changed", client.tenantChanged);
}

async function bearerTokenExpiresAt(req, authContext) {
  if (!authContext?.secret) return null;
  const token = bearerToken(req);
  if (!token) return null;
  try {
    const payload = await verifyJwt(token, authContext.secret);
    const exp = Number(payload?.exp);
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : null;
  } catch {
    return null;
  }
}

function bearerToken(req) {
  const header = req.headers?.authorization || "";
  if (!header.startsWith("Bearer ")) return null;
  const token = header.slice("Bearer ".length).trim();
  return token || null;
}

function normalizeAuditHeartbeatTimeout(value, fallback) {
  if (value === undefined || value === null) return fallback;
  const timeout = Number(value);
  return Number.isFinite(timeout) && timeout > 0 ? timeout : fallback;
}

export function isAuditTableName(name) {
  return String(name || "").toLowerCase() === "audit";
}

function installAuditRoute({ mainRouter, routeRegistry, modules, models, config, authorize, authContext }, { path, operationId, serviceMethod, summary, handler }) {
  if (!config.audit || !path) return;

  const AuditModel = findAuditModel(modules, models);
  if (!AuditModel) return;

  const fullPath = joinPaths(config.basePath, path);
  const auth = config.auth || { required: false, strategies: [] };
  const permission = auth.required ? operationId : null;
  routeRegistry.register({ module: "audit", operationId, method: "get", expressPath: fullPath, openApiPath: fullPath, serviceMethod, auth, permissions: permission ? [permission] : [], summary, description: "", tags: ["audit"], deprecated: false});

  const routeHandler = handler({ AuditModel, config, modules, routeRegistry, authContext });
  const handlers = [];
  if (authorize) handlers.push(authorize({ auth, permissions: permission ? [permission] : [] }));
  handlers.push((req, res, next) => { Promise.resolve(routeHandler(req, res, next)).catch(next);});
  mainRouter.get(fullPath, ...handlers);
}

function canViewAuditChange(change, { req, modules, authContext }) {
  const permissions = req.session?.permissions;
  if (!authContext || !Array.isArray(permissions)) return true;

  const mod = moduleForAuditChange(change, modules);
  if (!mod) return false;
  return permissions.includes(`${mod.config.name}.list`);
}

function moduleForAuditChange(change, modules) {
  const tableName = change?.tableName;
  if (!tableName) return null;

  for (const mod of modules.values()) {
    const models = [mod.model, ...(mod.config?.detailResources || []).map(resource => resource.model)];
    if (models.some(model => model?.tableName === tableName)) return mod;
  }

  return null;
}

function findAuditModel(modules, models) {
  for (const mod of modules.values()) {
    if (isAuditTableName(mod.config?.name) || isAuditTableName(mod.config?.resource?.options?.tableName)) return mod.model;
  }
  return models.get("audit") || null;
}

function parseSince(value) {
  if (!value) throw new ValidationError("Parametro since requerido", { errors: { since: "Requerido" } });
  const text = parseUrlDateTime(String(value));
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) throw new ValidationError("Parametro since invalido", { errors: { since: "Fecha invalida" } });
  return date;
}

function auditSinceField(modules) {
  const auditModule = [...modules.values()].find((mod) => isAuditModule(mod.config));
  return auditModule?.config?.resource?.options?.createdAt || "createdAt";
}

function appendHook(hooks, name, hook) {
  const existing = hooks[name];
  if (!existing) {
    hooks[name] = [hook];
  } else if (Array.isArray(existing)) {
    hooks[name] = [...existing, hook];
  } else {
    hooks[name] = [existing, hook];
  }
}

async function writeAudit(AuditModel, auditConfig, moduleConfig, action, model, oldData, newData, options = {}) {
  const tableName = tableNameFor(moduleConfig);
  if (!tableName || isAuditTableName(tableName)) return;

  const ctx = getContext() || {};
  const audit = ctx.audit || {};
  const auditRow = await AuditModel.create(
    {
      txId: ctx.txId || "",
      clientIp: normalizeIp(audit.clientIp || audit.ip || ""),
      userId: audit.userId || audit.usuarioId || null,
      tableName,
      rowId: rowId(model, moduleConfig) || rowIdFromWhere(oldData),
      action,
      old: jsonSafe(oldData || {}),
      new: jsonSafe(newData || {}),
    },
    { hooks: false, ...(options.transaction && { transaction: options.transaction }) },
  );
  if (options.emit !== false) {
    const change = auditChange(auditRow, AuditModel);
    const emit = () => auditConfig?.events?.emit("change", change);
    if (options.transaction) options.transaction.afterCommit(emit);
    else emit();
  }
}

async function findSessionById(adapter, sessionId, options = {}) {
  if (options.transaction && adapter?.models?.sessions?.findByPk) {
    const session = await adapter.models.sessions.findByPk(sessionId, { transaction: options.transaction });
    if (!session) return null;
    if (typeof session.get === "function") return session.get();
    if (typeof session.toJSON === "function") return session.toJSON();
    return session;
  }
  return adapter.findSessionById(sessionId);
}

function isModelInstance(value) {
  return value && typeof value === "object" && typeof value.toJSON === "function";
}

function snapshot(model) {
  if (!model || typeof model.toJSON !== "function") return {};
  return jsonSafe(model.toJSON());
}

function rowId(model, moduleConfig) {
  if (!model || (typeof model.get !== "function" && typeof model.getDataValue !== "function")) return "";
  const pk = primaryKeyFor(moduleConfig);
  const value = typeof model.get === "function" ? model.get(pk) : model.getDataValue(pk);
  if (value !== undefined && value !== null) return auditKeyValue(value);
  return "";
}

function primaryKeyFor(moduleConfig) {
  const definitions = moduleConfig?.resource?.definition || {};
  return Object.entries(definitions).find(([, definition]) => definition?.primaryKey)?.[0] || "id";
}

function upsertWhereFor(ModelClass, moduleConfig, values = {}, options = {}) {
  if (options.where && typeof options.where === "object" && !Array.isArray(options.where)) return options.where;

  const conflictFields = Array.isArray(options.conflictFields) ? options.conflictFields : [];
  if (conflictFields.length > 0 && conflictFields.every((field) => values[field] !== undefined && values[field] !== null)) {
    return Object.fromEntries(conflictFields.map((field) => [field, values[field]]));
  }

  const pk = ModelClass?.primaryKeyAttribute || primaryKeyFor(moduleConfig);
  if (pk && values[pk] !== undefined && values[pk] !== null) return { [pk]: values[pk] };

  const uniqueFields = uniqueFieldSets(moduleConfig, ModelClass);
  const fields = uniqueFields.find((fieldSet) => fieldSet.every((field) => values[field] !== undefined && values[field] !== null));
  return fields ? Object.fromEntries(fields.map((field) => [field, values[field]])) : null;
}

function uniqueFieldSets(moduleConfig, ModelClass) {
  const definitions = moduleConfig?.resource?.definition || ModelClass?.resourceDefinition?.attributes || ModelClass?.rawAttributes || {};
  const singleFieldSets = Object.entries(definitions)
    .filter(([, definition]) => definition?.unique === true)
    .map(([field]) => [field]);
  const schemaFieldSets = (ModelClass?._schema?.uniqueConstraints || [])
    .map((unique) => unique.columns || unique.fields || [])
    .filter((fields) => fields.length > 0);
  return [...singleFieldSets, ...schemaFieldSets];
}

function rowIdFromWhere(where = {}) {
  if (where.id !== undefined && where.id !== null) return auditKeyValue(where.id);
  return Object.values(where).filter((value) => value !== undefined && value !== null).map(auditKeyValue).join("_");
}

function auditKeyValue(value) {
  return value instanceof Date ? dayjs(value).format("YYYY-MM-DDTHH:mm:ssZ") : String(value);
}

function tableNameFor(moduleConfig) {
  return moduleConfig?.resource?.model?.tableName || "";
}

function isAuditModule(moduleConfig) {
  return [moduleConfig?.name, moduleConfig?.resource?.options?.tableName, moduleConfig?.resource?.options?.modelName].some(isAuditTableName);
}

function auditChange(row, AuditModel) {
  const change = row.toJSON();
  for (const field of [AuditModel.options?.createdAt || "createdAt", AuditModel.options?.updatedAt || "updatedAt"]) {
    if (change[field] != null) change[field] = dayjs(change[field]).format("YYYY-MM-DDTHH:mm:ss.SSSZ");
  }
  return change;
}

function jsonSafe(value) {
  if (!value || typeof value !== "object") return {};
  return JSON.parse(JSON.stringify(value));
}

