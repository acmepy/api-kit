import path from "node:path";
import express from "express";
import { readFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import { validateConfig } from "./config/config-validator.js";
import { loadModuleBundle } from "./config/config-loader.js";
import { normalizeModules } from "./config/config-normalizer.js";
import { normalizeOpenApiConfig } from "./schema/openapi-builder.js";
import { normalizePostmanConfig } from "./schema/postman-builder.js";
import { normalizeSchemaDocumentConfig } from "./schema/schema-builder.js";
import { RouteRegistry } from "./schema/route-registry.js";
import { loadModels, loadModule } from "./loaders/index.js";
import { installFrontendInstallRoutes, normalizeInstallableApps } from "./install/install.services.js";
import { createAuditResource, installAuditChangesRoute, installAuditHooks, installAuditSseRoute, normalizeAuditConfig } from "./install/audit.services.js";
import { createAuthorizer, installAuthRoutes } from "./install/auth.services.js";
import { installHttpMiddleware } from "./install/http-middleware.services.js";
import { installOpenApiRoute, installPostmanRoute, installSchemaDocumentRoute } from "./install/schema.services.js";
import { installStaticFiles } from "./install/static-files.services.js";
import { installUpdateRoutes, normalizeUpdateMounts } from "./install/updates.services.js";
import { installPingRoute, installWelcomeRoute } from "./install/welcome.services.js";
import { expressContextMiddleware, serverTransactionContextMiddleware } from "./context/express-context.js";
import { createDiagnostics, normalizeDiagnostics } from "./diagnostics/index.js";
import { errorHandler } from "./http/error-handler.js";
import { requestLogger, setLogging } from "./logger/index.js";
import { normalizeAuthBackendConfig, normalizeGlobalAuth } from "./utils/normalize.js";
import { normalizeTenantConfig } from "./context/tenant-context.js";
import { configureResourceTenant } from "./config/config-resource.js";

export async function createApi(conf = {}) {
  const auditEvents = new EventEmitter();
  const config = {
    seq: conf.seq,
    baseDir: conf.baseDir || process.cwd(),
    basePath: conf.basePath || "",
    models: conf.models || {},
    modules: conf.modules || [],
    paths: {
      models: conf.paths?.models || "./models",
      services: conf.paths?.services || "./services",
      routers: conf.paths?.routers || "./routers",
      schemas: conf.paths?.schemas || "./schemas",
    },
    auth: conf.auth,
    tenant: normalizeTenantConfig(conf.tenant ?? conf.auth?.tenant),
    cors: conf.cors ?? false,
    helmet: conf.helmet ?? false,
    compression: conf.compression ?? false,
    rateLimit: conf.rateLimit ?? false,
    json: conf.json ?? true,
    text: conf.text ?? false,
    staticModules: [],
    updates: normalizeUpdateMounts(conf.updates, conf.baseDir || process.cwd()),
    trustProxy: conf.trustProxy ?? false,
    audit: normalizeAuditConfig(conf.audit),
    diagnostics: normalizeDiagnostics(conf.diagnostics, conf.auth),
    openapi: conf.openapi ?? null,
    // El manifiesto del cliente se configura de forma independiente de OpenAPI.
    schema: normalizeSchemaDocumentConfig(conf.schema),
    postman: conf.postman ?? null,
    logging: conf.logging ?? false,
    sse: conf.sse || { enabled: false },
  };
  setLogging(config.logging || false);
  if (config.tenant && config.schema) config.schema.auth ??= true;
  if (config.audit) config.audit.events = auditEvents;

  validateConfig(config);

  const resolvedPaths = {
    models: path.resolve(config.baseDir, config.paths.models),
    services: path.resolve(config.baseDir, config.paths.services),
    routers: path.resolve(config.baseDir, config.paths.routers),
    schemas: path.resolve(config.baseDir, config.paths.schemas),
  };

  const moduleBundle = await loadModuleBundle(config.modules, config.baseDir);
  for (const module of moduleBundle.modules) {
    for (const resource of [module.resource, ...(module.detailResources || [])]) configureResourceTenant(resource, config.tenant);
  }
  config.staticModules.push(...moduleBundle.staticModules);
  config.installableApps = normalizeInstallableApps(config.staticModules, config.baseDir);
  config.auth = normalizeGlobalAuth(config.auth);

  const rawModuleConfigs = moduleBundle.modules;
  const moduleConfigs = normalizeModules(rawModuleConfigs, { basePath: config.basePath, auth: config.auth });
  const authBackend = conf.auth ? normalizeAuthBackendConfig(config.auth) : null;
  if (authBackend) authBackend.tenant = Boolean(config.tenant);
  const auditResource = config.audit ? createAuditResource(config.tenant) : null;
  const diagnostics = createDiagnostics({ config, auditModel: auditResource?.model });
  let authContext = null;
  const authorize = createAuthorizer(() => authContext);

  installAuditHooks(moduleConfigs, config.audit, auditResource?.model);

  const explicitModels = { ...config.models };
  if (auditResource) explicitModels.audit = auditResource.model;
  for (const moduleConfig of moduleConfigs) {
    const resourceModel = moduleConfig.resource?.model;
    const modelName = resourceModel?.modelName || moduleConfig.resource?.options?.modelName || moduleConfig.resource?.model?.name;
    if (modelName && !explicitModels[modelName]) explicitModels[modelName] = resourceModel;
    for (const detailResource of moduleConfig.detailResources || []) {
      const detailModel = detailResource?.model;
      const detailModelName = detailModel?.modelName || detailResource?.options?.modelName || detailModel?.name;
      if (detailModelName && !explicitModels[detailModelName]) explicitModels[detailModelName] = detailModel;
    }
  }

  const modelsMap = await loadModels({seq: config.seq, explicitModels, modelsDir: resolvedPaths.models,moduleConfigs});
  for (const model of modelsMap.values()) {
    if (model.options?.tenant === true && config.tenant) model.options.tenant = { attribute: config.tenant.attribute };
  }
  registerSeqModels(config.seq, modelsMap.values());
  if (auditResource) auditResource.model.options.indexes[0].name = `idx_${auditResource.model.tableName}_created_at`;

  const routeRegistry = new RouteRegistry();
  const modules = new Map();
  const services = new Map();
  const models = new Map(modelsMap);
  const schemas = new Map();

  for (const moduleConfig of moduleConfigs) {
    const mod = await loadModule({moduleConfig, seq: config.seq, modelsMap, servicesMap: services, routeRegistry, paths: resolvedPaths, authorize});

    modules.set(moduleConfig.name, mod);
    services.set(moduleConfig.name, mod.service);
    schemas.set(moduleConfig.name, mod.schemas);
    if (mod.model) models.set(moduleConfig.name, mod.model);
  }

  const mainRouter = express.Router();
  const packageInfo = await loadPackageInfo(config.baseDir);
  const openapi = normalizeOpenApiConfig(config.openapi);
  const postman = normalizePostmanConfig(config.postman, openapi);

  if (config.trustProxy !== false && config.trustProxy !== undefined) {
    mainRouter.use((req, _res, next) => {
      req.app.set("trust proxy", config.trustProxy);
      next();
    });
  }
  mainRouter.use(diagnostics ? serverTransactionContextMiddleware : expressContextMiddleware);
  if (diagnostics) mainRouter.use(diagnostics.track);
  mainRouter.use(requestLogger);
  await installHttpMiddleware(mainRouter, config);

  installWelcomeRoute({ mainRouter, routeRegistry, config, packageInfo });
  installPingRoute({ mainRouter, routeRegistry, config });
  authContext = installAuthRoutes({ mainRouter, routeRegistry, config, auth: authBackend });
  diagnostics?.install({ mainRouter, routeRegistry, authorize, authContext, packageInfo });
  for (const mod of modules.values()) mainRouter.use(mod.mount());
  installAuditChangesRoute({ mainRouter, routeRegistry, modules, models, config, authorize, authContext });
  const auditSse = installAuditSseRoute({ mainRouter, routeRegistry, modules, models, config, authorize, authContext });
  installFrontendInstallRoutes({ mainRouter, routeRegistry, config, authorize });
  installSchemaDocumentRoute({ mainRouter, routeRegistry, modules, config, schema: config.schema, authorize });
  installOpenApiRoute({ mainRouter, routeRegistry, modules, packageInfo, config, openapi, authorize });
  installPostmanRoute({ mainRouter, routeRegistry, modules, packageInfo, config, postman, authorize });
  installUpdateRoutes(mainRouter, config.updates, authorize, routeRegistry, authContext?.strategies);
  installStaticFiles(mainRouter, config);

  const app = conf.app || express();
  app.use(mainRouter);
  app.use(errorHandler);

  return {app, router: mainRouter, errorHandler, modules, models, services, routes: routeRegistry, schemas, events: auditEvents, audit: auditSse || { sseClients: () => [] }, auth: authContext, close: async () => { await diagnostics?.close(); auditEvents.removeAllListeners(); },
  };
}

function registerSeqModels(seq, modelClasses) {
  if (!seq || typeof seq.registerModel !== "function") return;

  for (const modelClass of new Set(modelClasses)) {
    if (!modelClass) continue;
    if (!modelClass.seq && typeof modelClass.define === "function") modelClass.define(seq);
    const modelName = modelClass.modelName || modelClass.name;
    if (modelName && typeof seq.hasModel === "function" && seq.hasModel(modelName)) continue;
    if (modelClass.modelName) seq.registerModel(modelClass);
  }
}

async function loadPackageInfo(baseDir) {
  try {
    return JSON.parse(await readFile(path.resolve(baseDir, "package.json"), "utf8"));
  } catch {
    return {};
  }
}

