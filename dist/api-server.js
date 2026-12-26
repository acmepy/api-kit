import path from 'node:path';
import express from 'express';
import { access, mkdir, mkdtemp, writeFile, rename, unlink, rmdir, realpath, readdir, open, stat, appendFile, readFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import yep from 'yep';
import { Model, DataTypes, Op } from 'seq';
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto, { randomUUID } from 'node:crypto';
import dayjs from 'dayjs';
import fs, { readFileSync } from 'node:fs';
import os from 'node:os';
import AdmZip from 'adm-zip';
import { isIP } from 'node:net';
import { verifyJwt, auth, can } from 'iam/express';
import { RBAC } from 'iam';
import { SeqAdapter } from 'iam/adapters';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';

class AppError extends Error {
  constructor(message, { status = 500, code = "INTERNAL_ERROR", errors = null, cause = null } = {}) {
    super(message, { cause });
    this.name = this.constructor.name;
    this.status = status;
    this.code = code;
    this.errors = errors;
    this.isOperational = true;
  }

  toJSON() {
    return { ok: false, code: this.code, message: this.message, ...(this.errors && { errors: this.errors })};
  }
}

class ConfigError extends AppError {
  constructor(message, { errors = null, cause = null } = {}) {
    super(message, { status: 500, code: "CONFIG_ERROR", errors, cause });
  }
}

function validateConfig(config) {
  const errors = {};
  if (!config.seq)  errors.seq = "seq instance is required";
  if (!config.baseDir) errors.baseDir = "baseDir is required";
  if (config.tenant && (!config.auth || config.auth.required === false)) errors.tenant = "tenant requiere autenticacion";
  if (Object.keys(errors).length > 0) throw new ConfigError("Configuración inválida", { errors });
  return true;
}

async function importModule(filePath) {
  const absolute = path.resolve(filePath);
  const url = pathToFileURL(absolute).href;
  const mod = await import(url);
  return mod.default || mod;
}

async function importModuleNamespace(filePath) {
  const absolute = path.resolve(filePath);
  const url = pathToFileURL(absolute).href;
  return import(url);
}

async function fileExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

const storage = new AsyncLocalStorage();

// Framework adapters build this shape; the storage itself knows nothing about HTTP.
function createRequestContext({ txId, clientIp, baseUrl, userId } = {}) {
  return {
    txId: txId || crypto.randomUUID(),
    audit: { clientIp: clientIp || "", userId: userId || null },
    baseUrl,
  };
}

// Returns the callback result so callers no longer need to wrap it in a Promise.
function runWithContext(context, callback) {
  return storage.run(context, callback);
}

function getContext() {
  return storage.getStore() || null;
}

// Used after authentication to add the user, session and tenant to the active context.
function updateContext(update) {
  const context = storage.getStore();
  if (!context) return null;
  return Object.assign(context, typeof update === "function" ? update(context) : update);
}

function normalizeTenantConfig(tenant) {
  if (tenant === undefined || tenant === false) return false;
  if (tenant === true) return { attribute: "tenantId", type: "integer" };
  if (!tenant || typeof tenant !== "object" || Array.isArray(tenant) || typeof tenant.attribute !== "string" || !tenant.attribute.trim()) {
    throw new ConfigError("tenant requiere un attribute valido");
  }
  return { type: "integer", ...tenant };
}

function tenantAttribute(model) {
  return model?.options?.tenant?.attribute;
}

function tenantValues(model, values) {
  const attribute = tenantAttribute(model);
  if (!attribute) return values;
  const tenantId = getContext()?.tenantId;
  if (tenantId === undefined || tenantId === null) {
    throw new AppError("Falta el tenant de la sesion autenticada", { status: 403, code: "TENANT_CONTEXT_MISSING" });
  }
  if (Object.hasOwn(values || {}, attribute) && values[attribute] !== tenantId) {
    throw new AppError("El tenant enviado no corresponde a la sesion", { status: 403, code: "TENANT_MISMATCH" });
  }
  return { ...values, [attribute]: tenantId };
}

const validationContext = Symbol("api-kit nested schema validation");
const configuredModels = new WeakSet();
const validationTransactions = new AsyncLocalStorage();

async function validateResourceSchema(schema, values, transaction, model, nested = false) {
  try {
    return await validationTransactions.run(transaction, () => schema.validate(tenantValues(model, values)));
  } catch (error) {
    if (error.code === "VALIDATION_ERROR" && model?.modelName) {
      error.details = { ...error.details, model: model.modelName };
      if (nested && error.errors) error.errors = { [model.modelName]: error.errors };
    }
    throw error;
  }
}

function schemaValidationTransaction() {
  return validationTransactions.getStore();
}

async function validateNestedCreate(values, options) {
  const context = options[validationContext];
  if (!context) return;
  if (this === context.root && !context.rootVisited) {
    context.rootVisited = true;
    return;
  }
  const validated = await validateResourceSchema(this.resourceSchemas.create, values, options.transaction, this, true);
  for (const key of Object.keys(values)) {
    if (!Object.hasOwn(validated, key) && !context.foreignKeys.get(this)?.has(key) && key !== tenantAttribute(this)) delete values[key];
  }
  Object.assign(values, validated);
}

function nestedSchemaValidationOptions(root, includes, foreignKeys = new Map()) {
  for (const include of includes) {
    const target = include.model;
    if (!foreignKeys.has(target)) foreignKeys.set(target, new Set());
    for (const key of [include.foreignKey].flat()) foreignKeys.get(target).add(key);
    if (target.resourceSchemas?.create && !configuredModels.has(target)) {
      target.addHook("beforeCreate", validateNestedCreate);
      configuredModels.add(target);
    }
    if (include.include) nestedSchemaValidationOptions(root, include.include, foreignKeys);
  }
  return { [validationContext]: { root, rootVisited: false, foreignKeys } };
}

const MODEL_OPTION_KEYS = new Set([ "modelName", "tableName", "timestamps", "createdAt", "updatedAt", "alias", "hooks", "indexes", "tenant"]);
const ATTRIBUTE_OPTION_KEYS = new Set(["type", "primaryKey", "autoIncrement", "allowNull", "defaultValue", "unique", "field", "references", "get", "set"]);
const DECLARATIVE_RULE_KEYS = new Set(["title", "required", "nullable", "default", "defaultValue", "oneOf", "notOneOf", "in", "pattern", "regexp", "matches", "email", "positive", "min", "max", "maxLength", "between"]);
const ATTRIBUTE_METADATA_KEYS = new Set([...ATTRIBUTE_OPTION_KEYS, ...DECLARATIVE_RULE_KEYS, "schema", "create", "update", "precision", "scale", "itemType", "items", "of", "returnType", "fields"]);
const STRING_TYPE_NORMALIZERS = {
  integer: () => DataTypes.INTEGER,
  int: () => DataTypes.INTEGER,
  string: (definition) => DataTypes.STRING(definition.maxLength),
  decimal: (definition) => DataTypes.DECIMAL(definition.precision, definition.scale),
  number: (definition) => DataTypes.NUMBER(definition.precision, definition.scale),
  boolean: () => DataTypes.BOOLEAN,
  bool: () => DataTypes.BOOLEAN,
  date: () => DataTypes.DATE,
  object: () => DataTypes.OBJECT,
  json: () => DataTypes.JSON,
  array: (definition) => DataTypes.ARRAY(normalizeNestedDataType(definition.itemType ?? definition.items ?? definition.of)),
  virtual: (definition) => DataTypes.VIRTUAL(normalizeNestedDataType(definition.returnType), definition.fields),
};

function defineResource(definition = {}) {
  if (definition.cache !== undefined && typeof definition.cache !== "boolean") throw new ConfigError("cache debe ser booleano");
  const { attributes = {}, schemas = {}, model: CustomModel = null } = definition;
  const modelOptions = pickModelOptions(definition);
  const normalizedAttributes = normalizeAttributes(attributes);
  const modelAttributes = buildModelAttributes(normalizedAttributes);
  const ResourceModel = CustomModel || class extends Model {
    static define(seq) {return this.init(modelAttributes, { ...modelOptions, seq })}
  };
  if (!CustomModel) ResourceModel.init(modelAttributes, modelOptions);
  const generatedSchemas = buildSchemas(normalizedAttributes, schemas, definition, ResourceModel);

  ResourceModel.attributes = modelAttributes;
  ResourceModel.resourceSchemas = generatedSchemas;
  ResourceModel.resourceDefinition = definition;

  return { model: ResourceModel, schemas: generatedSchemas, attributes: modelAttributes, definition: normalizedAttributes, options: modelOptions};
}

function configureResourceTenant(resource, tenant) {
  const protection = resource?.options?.tenant ?? resource?.model?.options?.tenant;
  if (!protection) return;
  if (!tenant) throw new ConfigError("Un recurso con tenant requiere habilitar tenant en createApi");
  const options = protection === true ? { attribute: tenant.attribute } : protection;
  if (!Object.hasOwn(resource.model.rawAttributes, options.attribute)) throw new ConfigError(`Falta el atributo de tenant "${options.attribute}"`);
  resource.options.tenant = options;
  resource.model.options.tenant = options;
  Object.assign(resource.schemas, buildSchemas(resource.definition, resource.model.resourceDefinition.schemas || {}, resource.model.resourceDefinition, resource.model));
}

function pickModelOptions(definition) {
  const options = {};
  for (const key of MODEL_OPTION_KEYS)  if (definition[key] !== undefined) options[key] = definition[key];
  return options;
}

function normalizeAttributes(attributes) {
  const normalized = {};
  for (const [name, definition] of Object.entries(attributes)) normalized[name] = { ...definition, type: normalizeDataType(definition, name)};
  return normalized;
}

function normalizeDataType(definition, name) {
  if (isSeqDataTypeFactory(definition.type)) return definition.type._defaultType();
  if (isSeqDataType(definition.type)) return definition.type;
  if (typeof definition.type !== "string") throw new Error(`Attribute "${name}" type must be a string or seq DataType`);

  const type = normalizeTypeName(definition.type);
  const normalize = STRING_TYPE_NORMALIZERS[type];
  if (normalize) return normalize(definition);
  throw new Error(`Attribute "${name}" type "${definition.type}" is not supported`);
}

function normalizeNestedDataType(type) {
  if (type === undefined || type === null) return undefined;
  if (isSeqDataTypeFactory(type)) return type._defaultType();
  if (isSeqDataType(type)) return type;
  if (typeof type === "string") {
    const normalize = STRING_TYPE_NORMALIZERS[normalizeTypeName(type)];
    if (normalize) return normalize({ type });
  }
  return type;
}

function normalizeTypeName(type) {
  return type.trim().toLowerCase();
}

function isSeqDataTypeFactory(type) {
  return typeof type === "function" && typeof type._defaultType === "function";
}

function isSeqDataType(type) {
  return type && typeof type === "object" && typeof type.key === "string" && typeof type.validate === "function";
}

function buildModelAttributes(attributes) {
  const modelAttributes = {};
  for (const [name, definition] of Object.entries(attributes)) {
    const attribute = {};
    for (const key of ATTRIBUTE_OPTION_KEYS)  if (definition[key] !== undefined) attribute[key] = definition[key];
    modelAttributes[name] = attribute;
  }
  return modelAttributes;
}

function buildSchemas(attributes, explicitSchemas, definition = {}, model) {
  const generated = {
    create: explicitSchemas.create || yep.object(buildShape(attributes, "create", model)),
    update: explicitSchemas.update || yep.object(buildShape(attributes, "update", model)),
    ...explicitSchemas,
  };
  applyObjectRules(generated.create, definition, "create");
  applyObjectRules(generated.update, definition, "update");
  return generated;
}

function buildShape(attributes, operation, model) {
  const shape = {};
  for (const [name, definition] of Object.entries(attributes)) {
    if (name === tenantAttribute(model)) continue;
    if (!shouldIncludeInSchema(definition, operation)) continue;
    const schema = resolveValidation(definition, operation, model, primaryKeyName(attributes));
    if (schema) shape[name] = schema;
  }
  return shape;
}

function shouldIncludeInSchema(definition, operation) {
  if (isVirtualDataType(definition.type)) return false;
  if (definition.schema === false) return false;
  if (operation === "create" && definition.create === false) return false;
  if (operation === "update" && definition.update === false) return false;
  if (operation === "create" && definition.primaryKey && definition.autoIncrement) return false;
  if (operation === "update" && definition.primaryKey && definition.update !== true) return false;
  return true;
}

function isVirtualDataType(type) {
  return type?.key === "VIRTUAL" || type?.constructor?.name === "VirtualType";
}

function resolveValidation(definition, operation, model, primaryKey) {
  const schema = applyDeclarativeRules(inferValidation(definition), definition);
  if (!schema || typeof schema.validate !== "function") return null;
  if (operation === "create" && definition.allowNull === false && typeof schema.required === "function") schema.required();
  if (definition.allowNull === true && typeof schema.nullable === "function") schema.nullable();
  if (operation === "create" && definition.defaultValue !== undefined && typeof schema.default === "function") schema.default(definition.defaultValue);
  if (definition.unique === true && typeof schema.unique === "function") schema.unique(uniqueValidator(model, primaryKey));
  return schema;
}

function primaryKeyName(attributes) {
  return Object.entries(attributes).find(([, definition]) => definition.primaryKey)?.[0] || "id";
}

function uniqueValidator(model, primaryKey) {
  return async (value, field, data = {}) => {
    const transaction = schemaValidationTransaction();
    const existing = await model.findOne({ where: { [field]: value }, ...(transaction && { transaction }) });
    if (!existing) return null;
    const keys = model.primaryKeyAttributes;
    if (keys?.length > 1) {
      const current = data.__uniqueId ?? data;
      if (current && typeof current === "object" && keys.every(key =>
        current[key] !== undefined && String(typeof existing.get === "function" ? existing.get(key) : existing[key]) === String(current[key]))) return null;
      return new Error("Ya existe un registro con este valor");
    }
    const existingId = typeof existing.get === "function" ? existing.get(primaryKey) : existing[primaryKey];
    const currentId = data.__uniqueId ?? data[primaryKey];
    if (currentId !== undefined && String(existingId) === String(currentId)) return null;
    return new Error("Ya existe un registro con este valor");
  };
}

function applyDeclarativeRules(schema, definition) {
  if (!schema) return schema;
  applySchemaRule(schema, "title", definition.title);
  if (definition.required === true) applySchemaRule(schema, "required", true);
  if (definition.nullable === true) applySchemaRule(schema, "nullable", true);
  applySchemaRule(schema, "default", definition.default);
  applySchemaRule(schema, "oneOf", definition.oneOf);
  applySchemaRule(schema, "notOneOf", definition.notOneOf);
  applySchemaRule(schema, "in", definition.in);
  applySchemaRule(schema, "pattern", normalizePattern(definition.pattern));
  applySchemaRule(schema, "regexp", normalizePattern(definition.regexp));
  applySchemaRule(schema, "matches", normalizePattern(definition.matches));
  if (definition.email === true) applySchemaRule(schema, "email", true);
  if (definition.positive === true) applySchemaRule(schema, "positive", true);
  applySchemaRule(schema, "min", definition.min);
  applySchemaRule(schema, "max", definition.max);
  applySchemaRule(schema, "max", definition.maxLength);
  applySchemaRule(schema, "between", normalizeBetweenArgs(definition.between));
  applyCustomSchemaRules(schema, definition);
  return schema;
}

function applyObjectRules(schema, definition, operation) {
  if (!schema || typeof schema.requiredOneOf !== "function") return;
  const value = operation === "create" ? definition.requiredOneOfCreate ?? definition.requiredOneOf : definition.requiredOneOfUpdate ?? definition.requiredOneOf;
  applySchemaRule(schema, "requiredOneOf", value);
}

function applyCustomSchemaRules(schema, definition) {
  for (const [key, value] of Object.entries(definition)) {
    if (ATTRIBUTE_METADATA_KEYS.has(key)) continue;
    applySchemaRule(schema, key, value);
  }
}

function applySchemaRule(schema, method, value) {
  if (value === undefined || value === false || typeof schema[method] !== "function") return;
  if (value === true) {
    schema[method]();
    return;
  }
  if (Array.isArray(value)) {
    if (method === "between") schema[method](...value);
    else schema[method](value);
    return;
  }
  if (value && typeof value === "object" && Array.isArray(value.args)) {
    schema[method](...value.args);
    return;
  }
  schema[method](value);
}

function normalizeBetweenArgs(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") return [value.min, value.max];
  return value;
}

function normalizePattern(value) {
  return typeof value === "string" ? new RegExp(value) : value;
}

function inferValidation(definition) {
  const typeName = definition.type?.key || definition.type?.constructor?.name || "";
  const normalized = typeName.toLowerCase();
  if (normalized.includes("string")) return yep.string();
  if (normalized.includes("integer")) return yep.integer();
  if (normalized.includes("decimal") || normalized.includes("number")) return yep.number();
  if (normalized.includes("boolean")) return yep.boolean();
  if (normalized.includes("date")) return yep.date();
  if (normalized.includes("array")) return yep.array();
  if (normalized.includes("object") || normalized.includes("json")) return yep.objectType();
  return null;
}

function camelCase(str) {
  return str.replace(/[-_\s]+(.)?/g, (_, c) => (c ? c.toUpperCase() : "")).replace(/^(.)/, (_, c) => c.toLowerCase());
}

function pascalCase(str) {
  const cc = camelCase(str);
  return cc.charAt(0).toUpperCase() + cc.slice(1);
}

async function loadModuleBundle(input, baseDir) {
  const bundle = { modules: [], staticModules: [] };
  if (!input) return bundle;
  const items = Array.isArray(input) ? input : [input];
  for (const item of items) {
    if (typeof item === "object" && !Array.isArray(item)) {
      appendBundleItem(bundle, item);
      continue;
    }
    if (typeof item === "string") {
      const resolved = path.resolve(baseDir, item);
      if (await fileExists(resolved)) {
        const mod = await loadModuleFile(resolved);
        appendBundleItem(bundle, mod);
      }
    }
  }
  return bundle;
}

async function loadModuleFile(resolved) {
  const mod = await importModuleNamespace(resolved);
  const hasBundleExports = mod.modules !== undefined || isModuleBundle(mod.default);
  if (!hasBundleExports) return mod.default || mod;

  const defaults = mod.default && typeof mod.default === "object" && !Array.isArray(mod.default) ? mod.default : {};
  return {
    ...defaults,
    modules: mod.modules ?? defaults.modules ?? (isModuleBundle(defaults) ? [] : mod.default),
  };
}

function appendBundleItem(bundle, item) {
  if (isModuleBundle(item)) {
    const modules = Array.isArray(item.modules) ? item.modules : [item.modules].filter(Boolean);
    appendModuleEntries(bundle, modules);
    return;
  }

  const modules = Array.isArray(item) ? item : [item];
  appendModuleEntries(bundle, modules);
}

function isModuleBundle(input) {
  return input && typeof input === "object" && !Array.isArray(input) && Array.isArray(input.modules);
}

function appendModuleEntries(bundle, entries) {
  for (const entry of entries) {
    if (isStaticModule(entry)) {
      bundle.staticModules.push(entry);
      continue;
    }

    bundle.modules.push(normalizeModuleInput(entry));
  }
}

function isStaticModule(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  if (input.attributes || input.resource || input.modelName) return false;
  return Boolean(input.mountPath && (input.path || input.root || input.dir || input.directory || input.appName));
}

function normalizeModuleInput(input) {
  if (!isResourceDefinition(input)) return input;
  const { name, basePath, description, tags, endpoints, schema, auth, audit, cache, filterWhitelist, defaultOrder, maxSize, details, ...definition } = input;
  const resource = defineResource(definition);
  const moduleName = name || definition.tableName || definition.modelName?.toLowerCase();
  if (!Array.isArray(details)) return { name: moduleName, basePath, description, tags, endpoints, schema, auth, audit, cache, filterWhitelist, defaultOrder, maxSize, details, resource};

  const detailResources = normalizeDetailResources({ parentDefinition: definition, parentResource: resource, details });
  return {
    name: moduleName,
    basePath,
    description,
    tags,
    endpoints,
    schema,
    auth,
    audit,
    cache,
    filterWhitelist,
    defaultOrder,
    maxSize,
    details: Object.fromEntries(detailResources.map((detail) => [detail.name, detail.config])),
    detailResources: detailResources.map((detail) => detail.resource),
    resource,
  };
}

function isResourceDefinition(input) {
  return input && typeof input === "object" && !input.resource && input.attributes && input.modelName;
}

function normalizeDetailResources({ parentDefinition, parentResource, details }) {
  return details.map((detailDefinition) => {
    const { name, detailName, as, association, foreignKey, removeMissing, ...definition } = detailDefinition;
    const resource = defineResource(definition);
    const detail = name || detailName || as || association || detailNameFromDefinition(parentDefinition, definition);
    const fk = foreignKey || foreignKeyFromDefinition(parentDefinition, definition);
    const parentAlias = camelCase(parentDefinition.modelName || parentDefinition.tableName || "parent");

    parentResource.model.hasMany(resource.model, { as: detail, foreignKey: fk });
    resource.model.belongsTo(parentResource.model, { as: parentAlias, foreignKey: fk });

    return {
      name: detail,
      resource,
      config: { association: detail, ...(removeMissing !== undefined && { removeMissing }) },
    };
  });
}

function detailNameFromDefinition(parentDefinition, detailDefinition) {
  const tableName = detailDefinition.tableName;
  if (tableName) {
    const parentTable = parentDefinition.tableName || "";
    const singularParentTable = parentTable.endsWith("s") ? parentTable.slice(0, -1) : parentTable;
    if (singularParentTable && tableName.startsWith(`${singularParentTable}_`)) return tableName.slice(singularParentTable.length + 1);
    return tableName;
  }

  const modelName = detailDefinition.modelName || "details";
  const parentModelName = parentDefinition.modelName || "";
  if (parentModelName && modelName.startsWith(parentModelName)) {
    const suffix = modelName.slice(parentModelName.length);
    if (suffix) return camelCase(suffix);
  }
  return camelCase(modelName);
}

function foreignKeyFromDefinition(parentDefinition, detailDefinition) {
  const parentKey = `${camelCase(parentDefinition.modelName || parentDefinition.tableName || "parent")}Id`;
  if (detailDefinition.attributes?.[parentKey]) return parentKey;

  const idFields = Object.keys(detailDefinition.attributes || {}).filter((field) => field.endsWith("Id"));
  return idFields[0] || parentKey;
}

function joinPaths(...parts) {
  const clean = parts.filter((part) => part !== undefined && part !== null && part !== "").map((part) => String(part).trim()).filter(Boolean);
  if (clean.length === 0) return "/";
  const path = clean.map((part) => part.replace(/^\/+|\/+$/g, "")).filter(Boolean).join("/");
  return `/${path}`;
}

function normalizeMountPath(value) {
  if (!value) return null;
  const clean = String(value).trim();
  if (!clean) return null;
  return clean.startsWith("/") ? clean.replace(/\/+$/g, "") || "/" : `/${clean.replace(/\/+$/g, "")}`;
}

function normalizeMiddlewareOptions(value) {
  if (!value) return false;
  if (value === true) return true;
  return value;
}

function normalizeTextOptions(value) {
  if (!value) return false;
  const defaults = { type: "text/plain", limit: "10mb" };
  if (value === true) return defaults;
  return { ...defaults, ...value };
}

function normalizeStrategies(strategies = []) {
  return strategies.map((strategy) => (strategy === "jwt" ? "bearer" : strategy));
}

function toIamStrategies(strategies = []) {
  return normalizeStrategies(strategies).map((strategy) => (strategy === "bearer" ? "jwt" : strategy));
}

function normalizeGlobalAuth(auth) {
  return { ...normalizeAuth(auth), ...(auth === true && { tokenExpiresIn: "1h" }) };
}

function normalizeAuth(auth) {
  if (!auth) return { required: false, strategies: [] };
  if (auth === true) return { required: true, strategies: ["bearer", "basic"] };
  const strategies = auth.strategies || auth.strategy || ["bearer", "basic"];
  return { ...auth, required: auth.required ?? true, strategies: Array.isArray(strategies) ? strategies : [strategies] };
}

function normalizeAuthBackendConfig(auth) {
  if (!auth) return null;
  const secret = auth.secret ?? process.env.IAM_SECRET;
  if (!secret) throw new Error("IAM_SECRET debe estar definido cuando se habilita auth");
  return { loginPath: "/login", sessionPath: "/session", logoutPath: "/logout", tokenExpiresIn: "1h", adapter: auth.adapter, models: auth.models, ...auth, secret };
}

function normalizeJsonSchema(schema) {
  if (!schema || typeof schema !== "object") return schema;

  const normalized = Array.isArray(schema) ? schema.map((item) => normalizeJsonSchema(item)) : { ...schema };

  if (Array.isArray(normalized.type) && normalized.type.includes("null")) {
    const types = normalized.type.filter((type) => type !== "null");
    normalized.type = types.length === 1 ? types[0] : types;
    normalized.nullable = true;
  }

  if (normalized.properties) {
    normalized.properties = Object.fromEntries(
      Object.entries(normalized.properties).map(([key, value]) => [key, normalizeJsonSchema(value)]),
    );
  }

  if (normalized.items) normalized.items = normalizeJsonSchema(normalized.items);
  if (normalized.oneOf) normalized.oneOf = normalized.oneOf.map((item) => normalizeJsonSchema(item));
  if (normalized.anyOf) normalized.anyOf = normalized.anyOf.map((item) => normalizeJsonSchema(item));
  if (normalized.allOf) normalized.allOf = normalized.allOf.map((item) => normalizeJsonSchema(item));

  return normalized;
}

const ENDPOINT_DEFAULTS = {
  list: { enabled: true, method: "get", path: "/", summary: "Listar" },
  schema: { enabled: true, method: "get", path: "/schema", summary: "Schema" },
  export: { enabled: true, method: "get", path: "/export", summary: "Exportar" },
  import: { enabled: true, method: "post", path: "/import", summary: "Importar" },
  importTemplate: { enabled: true, method: "get", path: "/import/template", summary: "Plantilla de importacion" },
  importPage: { enabled: true, method: "get", path: "/import", summary: "Importador", auth: false, permission: null },
  get: { enabled: true, method: "get", path: "/:id", summary: "Obtener por ID" },
  create: { enabled: true, method: "post", path: "/", summary: "Crear" },
  update: { enabled: true, method: "put", path: "/:id", summary: "Actualizar" },
  remove: { enabled: true, method: "delete", path: "/:id", summary: "Eliminar" },
  createDetail: { enabled: false, method: "post", path: "/:id/:detail", summary: "Crear detalle" },
  updateDetail: { enabled: false, method: "put", path: "/:id/:detail/:detailId", summary: "Actualizar detalle" },
  removeDetail: { enabled: false, method: "delete", path: "/:id/:detail/:detailId", summary: "Eliminar detalle" },
};

const MODULE_DEFAULTS = { auth: { required: false, strategies: [] }, tags: [], description: "" };

function normalizeModule(config, options = {}) {
  const name = config.name;
  if (!name) throw new Error("Module config requires 'name'");
  if (config.cache !== undefined && typeof config.cache !== "boolean") throw new TypeError("cache debe ser booleano");

  const moduleBasePath = config.basePath || `/${name}`;
  const auth = normalizeAuth(config.auth === undefined ? options.auth : config.auth);
  const normalized = { ...MODULE_DEFAULTS, ...config, auth, name, basePath: joinPaths(options.basePath, moduleBasePath), endpoints: {}};

  for (const [op, defaults] of Object.entries(ENDPOINT_DEFAULTS)) {
    const userEndpoint = config.endpoints?.[op];
    const disabledByModuleOption = op === "schema" && config.schema === false;
    const enabledByDetails = isDetailEndpoint(op) && hasDetails(config);
    if (isDetailEndpoint(op) && userEndpoint === undefined && !enabledByDetails) continue;
    if (disabledByModuleOption || userEndpoint === false || userEndpoint?.enabled === false) {
      normalized.endpoints[op] = normalizeEndpoint({ ...defaults, ...userEndpoint, enabled: false }, normalized, op);
    } else if (userEndpoint !== undefined || enabledByDetails) {
      normalized.endpoints[op] = normalizeEndpoint({ ...defaults, ...(typeof userEndpoint === "object" ? userEndpoint : {}), enabled: true }, normalized, op);
    } else {
      normalized.endpoints[op] = normalizeEndpoint({ ...defaults }, normalized, op);
    }
  }

  if (config.endpoints) {
    for (const [key, value] of Object.entries(config.endpoints)) {
      if (!(key in normalized.endpoints)) normalized.endpoints[key] = normalizeEndpoint({ method: "get", path: `/${key}`, enabled: true, ...(typeof value === "object" ? value : {})}, normalized, key);
    }
  }
  return normalized;
}

function normalizeModules(configs, options = {}) {
  return configs.map((config) => normalizeModule(config, options));
}

function normalizeEndpoint(endpoint, moduleConfig, operation) {
  const auth = normalizeAuth(endpoint.auth === undefined ? moduleConfig.auth : endpoint.auth);
  const permissionOperation = operation === "schema" ? "list" : operation === "importTemplate" ? "import" : operation;
  const permission = endpoint.permission === undefined && auth.required ? `${moduleConfig.name}.${permissionOperation}` : endpoint.permission;
  return { ...endpoint, auth, permission };
}

function isDetailEndpoint(operation) {
  return operation === "createDetail" || operation === "updateDetail" || operation === "removeDetail";
}

function hasDetails(config) {
  return config.details && typeof config.details === "object" && Object.keys(config.details).length > 0;
}

function normalizeDocumentConfig(config, defaults = {}) {
  if (!config) return null;
  return { ...defaults, ...(config === true ? {} : config) };
}

function routesForSession(routes, session) {
  if (session === undefined) return routes;
  const permissions = new Set(session?.permissions || []);

  return routes.filter((route) => {
    if (!route.auth?.required) return true;
    if (!session) return false;
    return (route.permissions || []).every((permission) => permissions.has(permission));
  });
}

function routeRequestSchemaName(route) {
  if (route.serviceMethod === "create") return "create";
  if (route.serviceMethod === "update") return "update";
  return null;
}

function jsonSchemaForRoute(modules, route, schemaName = route.serviceMethod) {
  if (schemaName === "import") schemaName = "create";
  const schema = modules.get(route.module)?.schemas?.[schemaName];
  if (!schema || typeof schema.toJsonSchema !== "function") return null;
  return normalizeJsonSchema(schema.toJsonSchema());
}

function normalizeOpenApiConfig(openapi) {
  return normalizeDocumentConfig(openapi, { permission: "schema.list" });
}

function buildOpenApiDocument({ routes, modules, packageInfo = {}, config = {}, session } = {}) {
  const paths = {};
  const visibleRoutes = routesForSession(routes.getAll(), session);
  const schemas = schemaComponentsForRoutes(modules, visibleRoutes);
  const securitySchemes = securitySchemesFor(visibleRoutes);

  for (const route of visibleRoutes) {
    const path = route.openApiPath;
    if (!paths[path]) paths[path] = {};
    paths[path][route.method.toLowerCase()] = operationFor(route, modules);
  }

  return {
    openapi: "3.0.3",
    info: {
      title: config.title || packageInfo.name || "API",
      version: config.version || packageInfo.version || "1.0.0",
      ...(config.description || packageInfo.description ? { description: config.description || packageInfo.description } : {}),
    },
    servers: normalizeServers(config.servers || config.server),
    paths,
    components: Object.fromEntries(
      Object.entries({
        schemas,
        ...(Object.keys(securitySchemes).length > 0 ? { securitySchemes } : {}),
      }).filter(([, value]) => value && Object.keys(value).length > 0),
    ),
  };
}

function schemaComponentsForRoutes(modules, routes) {
  const schemas = {};
  const requiredSchemas = new Map();

  for (const route of routes) {
    const schemaName = routeRequestSchemaName(route);
    if (!schemaName) continue;
    if (!requiredSchemas.has(route.module)) requiredSchemas.set(route.module, new Set());
    requiredSchemas.get(route.module).add(schemaName);
  }

  for (const [moduleName, schemaNames] of requiredSchemas) {
    const mod = modules.get(moduleName);
    if (!mod) continue;
    for (const schemaName of schemaNames) {
      const jsonSchema = jsonSchemaForRoute(modules, { module: moduleName }, schemaName);
      if (jsonSchema) schemas[componentName(moduleName, schemaName)] = enrichJsonSchema(jsonSchema, mod, schemaName);
    }
  }

  return schemas;
}

function normalizeServers(servers) {
  if (!servers) return [{ url: "http://localhost:3000" }];
  if (typeof servers === "string") return [{ url: servers }];
  if (Array.isArray(servers)) return servers.map((server) => (typeof server === "string" ? { url: server } : server));
  return [servers];
}

function operationFor(route, modules) {
  const mod = modules.get(route.module);
  const operation = {
    operationId: openApiOperationId(route),
    summary: route.summary || undefined,
    description: route.description || undefined,
    tags: [openApiTag(route)],
    parameters: parametersFor(route),
    responses: responsesFor(route),
    security: securityFor(route),
    ...(route.permissions?.length ? { "x-permissions": route.permissions } : {}),
  };

  operation.requestBody = requestBodyFor(route, mod);

  return Object.fromEntries(Object.entries(operation).filter(([, value]) => value !== undefined));
}

function openApiOperationId(route) {
  return sanitizeOperationId(route.operationId || `${route.module}.${route.serviceMethod}`);
}

function sanitizeOperationId(operationId) {
  return String(operationId).replace(/[^a-zA-Z0-9_-]+/g, "_");
}

function openApiTag(route) {
  return String(route.module);
}

function securitySchemesFor(routes) {
  const strategies = new Set(routes.flatMap((route) => route.auth?.required ? normalizeStrategies(route.auth.strategies) : []));
  const schemes = {};
  if (strategies.has("bearer")) schemes.bearerAuth = {type: "http", scheme: "bearer", bearerFormat: "JWT"};
  if (strategies.has("basic")) schemes.basicAuth = {type: "http", scheme: "basic"};
  if (routes.some(route => route.auth?.required && route.auth.tokenInQuery && normalizeStrategies(route.auth.strategies).includes("bearer"))) {
    schemes.queryToken = { type: "apiKey", in: "query", name: "token", description: "JWT de sesion. Solo GET/HEAD; Authorization tiene prioridad." };
  }
  return schemes;
}

function securityFor(route) {
  if (!route.auth?.required) return undefined;
  const strategies = normalizeStrategies(route.auth.strategies);
  const security = [];
  if (strategies.includes("bearer")) security.push({ bearerAuth: [] });
  if (strategies.includes("basic")) security.push({ basicAuth: [] });
  if (strategies.includes("bearer") && route.auth.tokenInQuery) security.push({ queryToken: [] });
  return security.length > 0 ? security : undefined;
}

function parametersFor(route) {
  const parameters = [];
  const matches = route.openApiPath.matchAll(/\{([^}]+)\}/g);

  for (const match of matches) parameters.push({name: match[1], in: "path", required: true, schema: { type: "string" }});

  if (route.serviceMethod === "list" || route.serviceMethod === "export") {
    parameters.push(
      { name: "page", in: "query", required: false, schema: { type: "integer", minimum: 1, default: 1 } },
      { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, default: 20 } },
    );
  }

  if (route.serviceMethod === "export") parameters.push({ name: "type", in: "query", required: false, schema: { type: "string", default: "json" }, description: "json, csv o pdf; el servicio puede agregar formatos" });
  if (["import", "importTemplate"].includes(route.serviceMethod)) parameters.push({ name: "type", in: "query", schema: { type: "string", enum: ["json", "csv"], default: "json" } });
  if (route.serviceMethod === "import") parameters.push(
    { name: "atomic", in: "query", schema: { type: "boolean", default: true } },
    { name: "preview", in: "query", schema: { type: "boolean", default: false } },
    { name: "duplicates", in: "query", schema: { type: "string", enum: ["error", "skip"], default: "error" } },
  );

  if (route.serviceMethod === "changes") parameters.push({name: "since", in: "query", required: true, schema: { type: "string", format: "date-time" }});

  return parameters;
}

function responsesFor(route) {
  const authResponses = route.auth?.required ? {
    401: { description: "Authentication required" },
    403: { description: "Forbidden" },
  } : {};
  if (route.responses) return { ...route.responses, ...authResponses };

  if (["export", "importTemplate"].includes(route.serviceMethod)) return {
    200: { description: "Archivo exportado", headers: { "Content-Disposition": { schema: { type: "string" } } }, content: {
      "application/json": { schema: { type: "array", items: { type: "object" } } },
      "text/csv": { schema: { type: "string", format: "binary" } },
      ...(route.serviceMethod === "export" && { "application/pdf": { schema: { type: "string", format: "binary" } } }),
    } },
    400: { description: "Formato o filtros invalidos" }, ...authResponses,
  };

  if (route.serviceMethod === "importPage") return { 200: { description: "Importador HTML", content: { "text/html": { schema: { type: "string" } } } } };

  if (route.serviceMethod === "import") return {
    200: { description: "Resumen de importacion o vista previa", content: { "application/json": { schema: { type: "object", properties: {
      ok: { type: "boolean" }, data: { type: "object", properties: {
        total: { type: "integer" }, created: { type: "integer" }, valid: { type: "integer" }, skipped: { type: "integer" }, failed: { type: "integer" },
        rolledBack: { type: "boolean" }, preview: { type: "boolean" },
        errors: { type: "array", items: { type: "object", properties: { row: { type: "integer", minimum: 1 }, errors: { type: "object" } } } },
      } },
    } } } } },
    400: { description: "Archivo u opciones invalidas" }, ...authResponses,
  };

  if (route.serviceMethod === "sse") {
    return {
      200: {description: "Event stream",content: {"text/event-stream": {schema: { type: "string" }}}}, 
      ...authResponses,
    };
  }

  if (route.serviceMethod === "list" || route.serviceMethod === "changes") {
    return {
      200: {description: "OK", content: {"application/json": {schema: {type: "object", properties: { ok: { type: "boolean" }, data: { type: "array", items: { type: "object" } }, pagination: { type: "object" }}}}}},
      ...authResponses,
    };
  }

  if (route.serviceMethod === "installList") {
    return {
      200: {description: "HTML installer", content: {"text/html": {schema: { type: "string" }}}},
      ...authResponses,
    };
  }

  if (route.serviceMethod === "installScript") {
    return {
      200: {description: "Installer script", content: {"application/javascript": {schema: { type: "string" }}}},
      ...authResponses,
    };
  }

  if (route.serviceMethod === "install") {
    return {
      200: {description: "OK", content: {"application/json": {schema: {type: "object", properties: { ok: { type: "boolean" }, data: { type: "object" }}}}}},
      ...authResponses,
      404: { description: "Not found" },
      500: { description: "Install failed" },
    };
  }

  return {
    200: {description: "OK", content: {"application/json": {schema: {type: "object", properties: { ok: { type: "boolean" }, data: { type: "object" }}}}}},
    400: { description: "Validation error" },
    ...authResponses,
    404: { description: "Not found" },
  };
}

function requestBodyFor(route, mod) {
  if (route.requestBody) return route.requestBody;
  if (route.serviceMethod === "import") return { required: true, content: {
    "application/json": { schema: { oneOf: [
      { type: "array", items: { type: "object" } },
      { type: "object", required: ["data"], properties: { data: { oneOf: [{ type: "string" }, { type: "array", items: { type: "object" } }] }, mapping: { type: "object", additionalProperties: { type: "string" } } } },
    ] } },
    "text/csv": { schema: { type: "string" } },
  } };
  if (route.operationId === "auth.login") {
    return {
      required: true,
      content: {"application/json": {schema: {type: "object",required: ["username", "password"], properties: {username: { type: "string" }, password: { type: "string", format: "password" }}}}
      },
    };
  }

  if (route.operationId === "install.run") {
    return {
      required: false,
      content: {"application/json": {schema: {type: "object", properties: { token: { type: "string" } }}}},
    };
  }

  const bodySchemaName = routeRequestSchemaName(route);
  if (!bodySchemaName || !mod?.schemas?.[bodySchemaName]) return undefined;
  return {required: bodySchemaName === "create", content: {"application/json": {schema: { $ref: `#/components/schemas/${componentName(route.module, bodySchemaName)}`}}}};
}

function enrichJsonSchema(schema, mod, operation) {
  if (!schema?.properties) return schema;
  const enriched = { ...schema, properties: { ...schema.properties } };
  const definitions = mod.config?.resource?.definition || mod.model?.resourceDefinition?.attributes || mod.model?.attributes || {};

  for (const [field, property] of Object.entries(enriched.properties)) {
    const definition = definitions[field];
    if (!definition) continue;
    if (operation === "create" && definition.create === false) continue;
    if (operation === "update" && definition.update === false) continue;
    enriched.properties[field] = enrichPropertySchema(property, definition);
  }

  return enriched;
}

function enrichPropertySchema(property, definition) {
  const enriched = { ...property };
  const type = definition.type;
  const typeName = type?.key || type?.constructor?.name || definition.type || "";
  const normalized = String(typeName).toLowerCase();
  const options = type?.options || {};

  if (normalized.includes("string")) {
    const maxLength = options.length ?? definition.maxLength;
    if (maxLength !== undefined) enriched.maxLength = maxLength;
  }

  if (normalized.includes("decimal") || normalized.includes("number")) {
    const precision = options.precision ?? definition.precision;
    const scale = options.scale ?? definition.scale;
    if (precision !== undefined) enriched.precision = precision;
    if (scale !== undefined) enriched.scale = scale;
  }

  return enriched;
}

function componentName(moduleName, schemaName) {
  return `${sanitizeComponentName(moduleName)}_${sanitizeComponentName(schemaName)}`;
}

function sanitizeComponentName(value) {
  return String(value).replace(/[^a-zA-Z0-9_-]/g, "_");
}

const POSTMAN_SCHEMA = "https://schema.getpostman.com/json/collection/v2.1.0/collection.json";
const OPERATION_ORDER = new Map([
  ["login", 10], ["session", 20], ["logout", 30],
  ["list", 10], ["schema", 20], ["get", 30], ["create", 40], ["update", 50], ["remove", 60],
  ["createDetail", 70], ["updateDetail", 80], ["removeDetail", 90],
]);

function normalizePostmanConfig(postman, openapi) {
  if (postman) return normalizeDocumentConfig(postman, { permission: "schema.list" });
  if (!openapi?.postman) return null;
  return {...openapi,path: openapi.postmanPath || "/postman.json"};
}

function buildPostmanCollection({ routes, modules = new Map(), packageInfo = {}, config = {} }) {
  const root = { name: basePathName(config.basePath), item: [] };
  const folders = new Map();
  const itemOrders = new WeakMap();

  for (const route of routes.getAll()) {
    if (route.serviceMethod === "postman") continue;
    if (isRootPostmanItem(route)) {
      root.item.push(postmanItemFor(route, modules));
      continue;
    }

    const folderName = postmanFolderName(route);
    if (!folders.has(folderName)) {
      const folder = { name: folderName, item: [] };
      folders.set(folderName, folder);
      root.item.push(folder);
    }
    const item = postmanItemFor(route, modules);
    itemOrders.set(item, OPERATION_ORDER.get(route.serviceMethod) ?? 100);
    folders.get(folderName).item.push(item);
  }

  for (const folder of folders.values()) {
    folder.item.sort((left, right) => itemOrders.get(left) - itemOrders.get(right));
  }

  return {
    info: {
      name: config.title || packageInfo.name || "API",
      description: collectionDescription(config, packageInfo),
      schema: POSTMAN_SCHEMA,
    },
    item: [root],
    event: emptyEvents(),
    variable: postmanVariables(config),
  };
}

function isRootPostmanItem(route) {
  return route.module === "system";
}

function collectionDescription(config, packageInfo) {
  const description = config.description || packageInfo.description || "";
  const loginHelp = "Use el request Login para obtener el token.";
  return [description, loginHelp].filter(Boolean).join("\n\n");
}

function postmanFolderName(route) {
  if (route.module === "auth") return "session";
  if (route.module === "openapi") return route.openApiPath.split("/").filter(Boolean).pop() || route.module;
  return String(route.module);
}

function postmanItemFor(route, modules) {
  const request = {
    method: route.method.toUpperCase(),
    header: requestHeaders(route),
    url: postmanUrl(route),
  };

  if (route.auth?.required) request.auth = bearerAuth();
  const body = requestBody(route, modules);
  if (body) request.body = body;

  const item = {
    name: route.summary || route.operationId,
    request,
    response: responseExamples(route, request),
  };

  const events = itemEvents(route);
  if (events.length > 0) item.event = events;

  return item;
}

function requestHeaders(route) {
  const headers = [{ key: "Accept", value: acceptHeader(route) }];
  if (["post", "put", "patch"].includes(route.method.toLowerCase())) headers.unshift({ key: "Content-Type", value: "application/json" });
  return headers;
}

function acceptHeader(route) {
  if (route.serviceMethod === "sse") return "text/event-stream";
  if (route.serviceMethod === "installScript") return "application/javascript";
  if (route.serviceMethod === "installList" || route.serviceMethod === "importPage") return "text/html";
  return "application/json";
}

function requestBody(route, modules) {
  const example = requestBodyExample(route, modules);
  if (!example) return null;
  return { mode: "raw", raw: JSON.stringify(example, null, 2), options: { raw: { headerFamily: "json", language: "json" } } };
}

function requestBodyExample(route, modules) {
  if (route.serviceMethod === "import") return [];
  if (route.operationId === "auth.login") return { username: "admin", password: "1234" };
  if (route.operationId === "install.run") return { token: "" };
  if (!["create", "update"].includes(route.serviceMethod)) return null;

  const jsonSchema = jsonSchemaForRoute(modules, route);
  return jsonSchema ? exampleFromJsonSchema(jsonSchema) : {};
}

function itemEvents(route) {
  if (route.operationId === "auth.logout") {
    return [
      {
        listen: "test",
        script: {
          exec: [
            "pm.collectionVariables.set(\"bearerToken\", null);",
            "",
          ],
          type: "text/javascript",
          packages: {},
          requests: {},
        },
      },
    ];
  }

  if (route.operationId !== "auth.login") return [];
  return [
    {
      listen: "test",
      script: {
        exec: [
          "const response = pm.response.json();",
          "pm.collectionVariables.set(\"bearerToken\", response.data.token);",
          "",
        ],
        type: "text/javascript",
        packages: {},
        requests: {},
      },
    },
  ];
}

function postmanUrl(route) {
  const path = route.openApiPath.replace(/\{([^}]+)\}/g, ":$1");
  const query = queryParams(route);
  const queryString = query.length ? `?${query.map((item) => `${item.key}=${encodeURIComponent(item.value)}`).join("&")}` : "";
  const variable = [...path.matchAll(/:([^/]+)/g)].map((match) => ({ key: match[1], value: "string" }));
  return {
    raw: `{{baseUrl}}${path}${queryString}`,
    host: ["{{baseUrl}}"],
    path: path.replace(/^\/+/, "").split("/").filter(Boolean),
    ...(query.length ? { query } : {}),
    ...(variable.length ? { variable } : {}),
  };
}

function queryParams(route) {
  if (route.serviceMethod === "import") return [{ key: "type", value: "json" }, { key: "preview", value: "true" }, { key: "atomic", value: "true" }, { key: "duplicates", value: "error" }];
  if (route.serviceMethod === "importTemplate") return [{ key: "type", value: "json" }];
  if (route.serviceMethod === "export") return [{ key: "type", value: "json" }, { key: "page", value: "1" }];
  if (route.serviceMethod === "list") return [{ key: "page", value: "1" }, { key: "limit", value: "20" }];
  if (route.serviceMethod === "changes") return [{ key: "since", value: new Date(0).toISOString() }];
  return [];
}

function bearerAuth() {
  return { type: "bearer", bearer: [{ key: "token", value: "{{bearerToken}}", type: "string" }] };
}

function responseExamples(route, request) {
  return responseStatuses(route).map(({ name, code, body }) => ({
    name,
    originalRequest: request,
    status: name,
    code,
    _postman_previewlanguage: body ? "json" : "text",
    header: body ? [{ key: "Content-Type", value: acceptHeader(route) }] : [],
    cookie: [],
    body: body || "",
  }));
}

function responseStatuses(route) {
  const statuses = [{ name: "OK", code: 200, body: responseBody(route) }];
  if (route.serviceMethod !== "list" && route.serviceMethod !== "changes" && route.serviceMethod !== "sse") statuses.push({ name: "Validation error", code: 400 });
  if (route.auth?.required) {
    statuses.push({ name: "Authentication required", code: 401 });
    statuses.push({ name: "Forbidden", code: 403 });
  }
  if (!["list", "changes", "sse"].includes(route.serviceMethod)) statuses.push({ name: "Not found", code: 404 });
  return statuses;
}

function responseBody(route) {
  if (route.serviceMethod === "sse") return "string";
  if (route.serviceMethod === "list" || route.serviceMethod === "changes") return JSON.stringify({ ok: true, data: [], pagination: {} }, null, 2);
  return JSON.stringify({ ok: true, data: {} }, null, 2);
}

function exampleFromJsonSchema(schema) {
  if (!schema || typeof schema !== "object") return {};
  if (schema.default !== undefined) return schema.default;
  if (schema.example !== undefined) return schema.example;

  if (schema.type === "object" || schema.properties) {
    const result = {};
    for (const [name, property] of Object.entries(schema.properties || {})) result[name] = exampleFromJsonSchema(property);
    return result;
  }

  if (schema.type === "array") return [exampleFromJsonSchema(schema.items || { type: "string" })];
  if (schema.type === "integer") return 1;
  if (schema.type === "number") return 1;
  if (schema.type === "boolean") return true;
  if (schema.format === "email") return "user@example.com";
  if (schema.format === "date-time") return new Date(0).toISOString();
  if (schema.format === "date") return "1970-01-01";
  if (schema.type === "string") return "string";
  return null;
}

function postmanVariables(config) {
  return [
    { key: "baseUrl", value: firstServerUrl(config.servers || config.server) || "http://localhost:3000" },
    { key: "bearerToken", secret: true },
  ];
}

function firstServerUrl(servers) {
  if (!servers) return null;
  if (typeof servers === "string") return servers;
  if (Array.isArray(servers)) {
    const first = servers[0];
    return typeof first === "string" ? first : first?.url;
  }
  return servers.url;
}

function basePathName(basePath) {
  return String(basePath || "").split("/").filter(Boolean)[0] || "api";
}

function emptyEvents() {
  return [
    { listen: "prerequest", script: { type: "text/javascript", packages: {}, requests: {}, exec: [""] } },
    { listen: "test", script: { type: "text/javascript", packages: {}, requests: {}, exec: [""] } },
  ];
}

function normalizeSchemaDocumentConfig(schema) {
  return normalizeDocumentConfig(schema, { permission: "schema.list" });
}

function buildSchemaDocument({ routes, modules, session } = {}) {
  const services = new Map();
  const updates = new Map();

  for (const route of routesForSession(routes.getAll(), session)) {
    if (route.updateMount) {
      const { mountPath, android } = route.updateMount;
      if (!updates.has(mountPath)) updates.set(mountPath, { mountPath, ...(android && { platform: "android" }), operations: {} });
      updates.get(mountPath).operations[route.serviceMethod] = { method: route.method.toUpperCase(), path: route.openApiPath };
    }
    const module = modules.get(route.module);
    if (!module) continue;

    if (!services.has(route.module)) services.set(route.module, {
      name: route.module,
      cache: (module.config.cache ?? module.model?.resourceDefinition?.cache) !== false,
      tableName: module.model?.tableName,
      primaryKeyAttributes: module.model?.primaryKeyAttributes || ["id"],
      primaryKeyTypes: Object.fromEntries((module.model?.primaryKeyAttributes || []).map(field => [field, module.model.rawAttributes[field].type.key])),
      ...(module.model?.options.tenant && { tenant: module.model.options.tenant }),
      details: Object.fromEntries((module.model?.getAssociationIncludes?.() || [])
        .filter(({ as }) => Object.hasOwn(module.config?.details || {}, as))
        .map(({ as, model, foreignKey }) => [as, { foreignKey, primaryKeyAttributes: model.primaryKeyAttributes, ...(model.options.tenant && { tenant: model.options.tenant }) }])),
      operations: {},
      schemas: {},
    });

    const service = services.get(route.module);
    service.operations[route.serviceMethod] = {
      method: route.method.toUpperCase(),
      path: route.openApiPath,
      permissions: route.permissions || [],
    };

    const jsonSchema = jsonSchemaForRoute(modules, route);
    if (jsonSchema) service.schemas[route.serviceMethod] = jsonSchema;
  }

  for (const service of services.values()) {
    for (const include of modules.get(service.name).model?.getAssociationIncludes?.() || []) {
      const detail = service.details[include.as];
      if (!detail) continue;
      detail.schemas = {};
      for (const operation of ["create", "update"]) {
        const permitted = service.operations[operation] || service.operations[`${operation}Detail`] || (operation === "create" && service.operations.update);
        const schema = include.model.resourceSchemas?.[operation];
        if (permitted && typeof schema?.toJsonSchema === "function") detail.schemas[operation] = normalizeJsonSchema(schema.toJsonSchema());
      }
    }
  }
  return { schema: "1.0.0", services: [...services.values()], ...(updates.size && { updates: [...updates.values()] }) };
}

class RouteRegistry {
  #routes = new Map();

  register(descriptor) {
    const expressPath = descriptor.expressPath.replace(/\/+$/, "") || "/";
    const openApiPath = descriptor.openApiPath?.replace(/\/+$/, "") || "/";
    const key = `${descriptor.method}:${expressPath}`;
    if (this.#routes.has(key)) throw new Error(`Duplicate route: ${descriptor.method.toUpperCase()} ${expressPath}`);
    this.#routes.set(key, { ...descriptor, expressPath, openApiPath });
  }

  getAll() {
    return [...this.#routes.values()];
  }

  findBy(filter) {
    return this.#routes.values().filter((d) => {
      for (const [k, v] of Object.entries(filter))  if (d[k] !== v) return false;
      return true;
    });
  }

  has(method, expressPath) {
    return this.#routes.has(`${method}:${expressPath}`);
  }

  clear() {
    this.#routes.clear();
  }

  get size() {
    return this.#routes.size;
  }
}

async function loadModels({ seq, explicitModels = {}, modelsDir, moduleConfigs }) {
  const loaded = new Map();
  for (const [name, modelClass] of Object.entries(explicitModels))  loaded.set(name, modelClass);
  if (modelsDir && await fileExists(modelsDir)) {
    const { readdir } = await import('node:fs/promises');
    const files = await readdir(modelsDir);

    for (const file of files) {
      if (!file.endsWith(".model.js")) continue;

      const modelName = file.replace(".model.js", "");
      const pascal = pascalCase(modelName);

      if (loaded.has(pascal) || loaded.has(modelName)) continue;

      const filePath = path.join(modelsDir, file);
      const exported = await importModule(filePath);

      const modelClass = exported;
      if (modelClass) loaded.set(pascal, modelClass);
    }
  }

  return loaded;
}

function getModelForModule(moduleConfig, modelsMap) {
  const modelName = moduleConfig.model;
  if (!modelName) return null;
  if (modelsMap.has(modelName)) return modelsMap.get(modelName);
  const pascal = pascalCase(modelName);
  if (modelsMap.has(pascal)) return modelsMap.get(pascal);
  return null;
}

class BaseModel extends Model {
  static define(_seq) {
    throw new Error(`${this.name} must implement static define(seq)`);
  }

  getContext() {
    return getContext();
  }

  toJSON() {
    const data = this.get();
    const result = {};
    for (const [key, value] of Object.entries(data)) {
      if (typeof value !== "function" && typeof value !== "symbol") {
        result[key] = value;
      }
    }
    return result;
  }
}

class BaseModule {
  #config;
  #model;
  #service;
  #router;
  #schemas;

  constructor({ config, model, service, router, schemas = {} }) {
    this.#config = config;
    this.#model = model;
    this.#service = service;
    this.#router = router;
    this.#schemas = schemas;
  }

  get name() {
    return this.#config.name;
  }

  get basePath() {
    return this.#config.basePath;
  }

  get config() {
    return this.#config;
  }

  get model() {
    return this.#model;
  }

  get service() {
    return this.#service;
  }

  get router() {
    return this.#router;
  }

  get schemas() {
    return this.#schemas;
  }

  mount() {
    const router = express.Router();
    router.use(this.#config.basePath, this.#router.router);
    return router;
  }
}

function ok(data, meta = null) {
  const response = { ok: true, data };
  if (meta) response.meta = meta;
  return response;
}

function list(data, pagination) {
  return { ok: true, data, pagination };
}
function lastUpdateAt() {
  return dayjs().format("YYYY-MM-DDTHH:mm:ss.SSSZ");
}

const assets$2 = new URL("./assets/", import.meta.url);
const page = readFileSync(new URL("import-page.html", assets$2), "utf8");
const importStylesheet = readFileSync(new URL("import-page.css", assets$2), "utf8");
const escape$2 = value => String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

function renderImportPage(config) {
  return page.replaceAll("{{title}}", () => escape$2(config.description || config.name))
    .replaceAll("{{importUrl}}", () => escape$2(config.basePath + config.endpoints.import.path))
    .replaceAll("{{templateUrl}}", () => escape$2(config.basePath + config.endpoints.importTemplate.path));
}

function importBrowser() {
  const $ = id => document.getElementById(id);
  const endpoint = document.body.dataset.importUrl;
  let busy = false;
  let revision = 0;
  let approvedRevision = -1;
  let columns = [];
  const invalidate = () => { revision++; approvedRevision = -1; $("confirm").disabled = true; };
  for (const id of ["file", "token", "atomic", "duplicates"]) $(id).addEventListener("change", invalidate);
  $("file").addEventListener("change", () => { $("mapping").replaceChildren(); });
  const headers = () => ({ "Content-Type": "application/json", ...($("token").value.trim() && { Authorization: `Bearer ${$("token").value.trim()}` }) });
  const cell = (row, tag, text) => { const node = document.createElement(tag); node.textContent = text; row.append(node); return node; };
  const mapping = () => Object.fromEntries([...$("mapping").querySelectorAll("select")].map(select => [select.dataset.source, select.value]));
  const showMapping = (sources, previous) => {
    $("mapping").replaceChildren();
    for (const source of sources) {
      const label = document.createElement("label"); label.textContent = source;
      const select = document.createElement("select"); select.dataset.source = source;
      select.add(new Option("Ignorar columna", ""));
      for (const column of columns) select.add(new Option(`${column.title}${column.required ? " *" : ""} (${column.name})`, column.name));
      select.value = previous[source] ?? (columns.some(column => column.name === source) ? source : "");
      select.addEventListener("change", invalidate);
      label.append(select); $("mapping").append(label);
    }
  };
  async function submit(preview) {
    if (busy || (!preview && approvedRevision !== revision)) return;
    const file = $("file").files[0];
    if (!file) { $("message").textContent = "Selecciona un archivo JSON o CSV."; return; }
    busy = true; $("preview").disabled = true; $("confirm").disabled = true;
    const currentRevision = revision;
    try {
      const previous = mapping();
      const query = new URLSearchParams({ type: file.name.toLowerCase().endsWith(".csv") ? "csv" : "json", preview: String(preview), atomic: String($("atomic").checked), duplicates: $("duplicates").value });
      const response = await fetch(`${endpoint}?${query}`, { method: "POST", headers: headers(), body: JSON.stringify({ data: await file.text(), mapping: previous }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message || "No se pudo procesar el archivo");
      const data = result.data;
      $("results").hidden = false;
      $("summary").textContent = `Total: ${data.total} · Válidos: ${data.valid} · Creados: ${data.created} · Omitidos: ${data.skipped} · Errores: ${data.failed}${data.rolledBack ? " · Importación revertida" : ""}`;
      $("table-head").replaceChildren(); $("table-body").replaceChildren();
      if (preview) {
        columns = data.columns;
        showMapping(data.headers, previous);
        const header = document.createElement("tr");
        for (const title of ["Registro", "Estado", ...columns.map(column => column.title), "Errores"]) cell(header, "th", title);
        $("table-head").append(header);
        for (const row of data.rows) {
          const tr = document.createElement("tr");
          cell(tr, "td", row.row); cell(tr, "td", row.status).className = row.status;
          for (const column of columns) {
            const value = row.data?.[column.name];
            cell(tr, "td", value == null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value));
          }
          cell(tr, "td", Object.entries(row.errors || {}).map(([field, error]) => `${field}: ${typeof error === "object" ? JSON.stringify(error) : error}`).join("\n")).className = "error";
          $("table-body").append(tr);
        }
        approvedRevision = currentRevision;
        $("confirm").disabled = revision !== currentRevision || data.valid === 0 || ($("atomic").checked && data.failed > 0);
      } else {
        approvedRevision = -1;
        for (const error of data.errors) {
          const tr = document.createElement("tr"); cell(tr, "td", error.row); cell(tr, "td", JSON.stringify(error.errors)); $("table-body").append(tr);
        }
      }
      $("message").textContent = preview ? "Vista previa: no se guardaron registros." : data.rolledBack ? "No se guardaron registros: la importación se revirtió." : "Importación finalizada.";
    } catch (error) { approvedRevision = -1; $("message").textContent = error.message; }
    finally { busy = false; $("preview").disabled = false; }
  }
  $("preview").addEventListener("click", () => submit(true));
  $("confirm").addEventListener("click", () => submit(false));
  for (const button of document.querySelectorAll("[data-template]")) button.addEventListener("click", async () => {
    try {
      const type = button.dataset.template;
      const response = await fetch(`${document.body.dataset.templateUrl}?type=${type}`, { headers: headers() });
      if (!response.ok) throw new Error((await response.json()).message || "No se pudo descargar la plantilla");
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a"); link.href = url; link.download = `plantilla.${type}`; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) { $("message").textContent = error.message; }
  });
}

class BaseRouter {
  #service;
  #config;
  #routeRegistry;
  #expressRouter;

  constructor({ service, config, routeRegistry, authorize }) {
    this.#service = service;
    this.#config = config;
    this.#routeRegistry = routeRegistry;
    this.authorize = authorize;
    this.#expressRouter = express.Router();
  }

  get service() {
    return this.#service;
  }

  get config() {
    return this.#config;
  }

  get router() {
    return this.#expressRouter;
  }

  build() {
    const endpoints = Object.entries(this.#config.endpoints || {}).sort(([, left], [, right]) => endpointSpecificity(right) - endpointSpecificity(left));
    for (const [op, endpoint] of endpoints) {
      if (!endpoint.enabled) {
        if (op === "schema") this.disabledRoute(endpoint.method || "get", endpoint.path || "/schema", "SCHEMA_DISABLED", "Schema disabled");
        continue;
      }
      const method = endpoint.method || "get";
      const path = endpoint.path || "/";
      const serviceMethod = op;
      this.route(method, path, {service: serviceMethod,permission: endpoint.permission, auth: endpoint.auth, summary: endpoint.summary, description: endpoint.description, tags: endpoint.tags || this.#config.tags});
    }

    this.registerCustomRoutes();
  }

  registerCustomRoutes() {}

  disabledRoute(method, path, code, message) {
    this.#expressRouter[method](path, async (_req, _res, next) => {
      next(new AppError(message, { status: 404, code }));
    });
  }

  route(method, path, options = {}) {
    const { service: serviceMethod, permission, auth, summary, description, tags } = options;

    const expressPath = path;
    const openApiPath = path.replace(/:([^/]+)/g, "{$1}");

    const descriptor = {
      module: this.#config.name,
      operationId: `${this.#config.name}.${serviceMethod}`,
      method,
      expressPath: `${this.#config.basePath}${expressPath}`,
      openApiPath: `${this.#config.basePath}${openApiPath}`,
      serviceMethod,
      auth: auth || this.#config.auth,
      permissions: permission ? [permission] : [],
      summary: summary || "",
      description: description || "",
      tags: tags || [],
      deprecated: false,
    };

    this.#routeRegistry.register(descriptor);

    const handlers = [];
    if (this.authorize) handlers.push(this.authorize({ auth: auth || this.#config.auth, permissions: permission ? [permission] : [] }));
    if (serviceMethod === "import") handlers.push(express.text({ type: ["text/csv", "application/csv"], limit: "1mb" }));

    handlers.push(async (req, res, next) => {
      try {
        const {params, query, body} = req;
        const args = { params, query, body};

        if (serviceMethod === "importPage") {
          res.set("Cache-Control", "no-store");
          if (query.asset === "script") return res.type("js").send(`(${importBrowser.toString()})();`);
          if (query.asset === "style") return res.type("css").send(importStylesheet);
          return res.type("html").send(renderImportPage(this.#config));
        }

        const timestamp = serviceMethod === "list" ? lastUpdateAt() : null;
        const result = await this.#service[serviceMethod](args);
        if (serviceMethod === "import") return res.json(result);
        if (serviceMethod === "export" || serviceMethod === "importTemplate") {
          res.append("Access-Control-Expose-Headers", "Content-Disposition");
          return res.attachment(result.filename).type(result.contentType).send(result.body);
        }
        const response = result.pagination ? list(result.data, result.pagination) : ok(result.data);
        if (timestamp) response.lastUpdateAt = timestamp;
        return res.json(response);
      } catch (err) {
        next(err);
      }
    });

    this.#expressRouter[method](expressPath, ...handlers);
  }
}

function endpointSpecificity(endpoint = {}) {
  return String(endpoint.path || "/")
    .split("/")
    .filter(Boolean)
    .reduce((score, segment) => score + (segment.startsWith(":") ? 1 : 10), 0);
}

class NotFoundError extends AppError {
  constructor(resource = "Recurso", { cause = null } = {}) {
    super(`${resource} no encontrado`, { status: 404, code: "NOT_FOUND", cause });
  }
}

class ValidationError extends AppError {
  constructor(message = "Datos inválidos", { errors = null, cause = null } = {}) {
    super(message, { status: 400, code: "VALIDATION_ERROR", errors, cause });
  }
}

/** Default pdfmake document definition. Returns a fresh, editable template. */
function createExportPdfTemplate({ title = "Exportación", columns = [], data = [] } = {}) {
  const numeric = column => ["INTEGER", "NUMBER", "DECIMAL"].includes(column.type)
    || (!column.type && data.some(row => typeof row[column.name] === "number"));
  const weights = columns.map(column => Number(column.maxLength) > 0 ? Number(column.maxLength)
    : Number(column.precision) > 0 ? Number(column.precision)
      : column.type === "BOOLEAN" ? 6 : Math.max((column.title || column.name).length, 12));
  const totalWeight = weights.reduce((total, weight) => total + weight, 0);
  const formats = columns.map(column => {
    const scale = column.type === "INTEGER" ? 0 : column.scale ?? (column.type === "DECIMAL" ? 2 : undefined);
    return new Intl.NumberFormat("es-PY", scale === undefined ? {} : { minimumFractionDigits: scale, maximumFractionDigits: scale });
  });
  return {
    pageSize: "A4",
    pageOrientation: columns.length > 5 ? "landscape" : "portrait",
    pageMargins: [36, 60, 36, 48],
    defaultStyle: { font: "Roboto", fontSize: 9 },
    styles: {
      heading: { fontSize: 14, bold: true, color: "#243447" },
      tableHeader: { bold: true, color: "#243447", fillColor: "#eef2f6" },
    },
    header: () => ({ text: title, style: "heading", margin: [36, 22, 36, 0] }),
    footer: (page, pages) => ({ text: `${page} / ${pages}`, alignment: "right", fontSize: 8, color: "#666666", margin: [36, 16, 36, 0] }),
    content: columns.length ? [{
      layout: "lightHorizontalLines",
      table: {
        headerRows: 1,
        widths: weights.map(weight => `${weight / totalWeight * 100}%`),
        body: [
          columns.map(column => ({ text: column.title || column.name, style: "tableHeader", alignment: numeric(column) ? "right" : "left" })),
          ...data.map(record => columns.map((column, index) => {
            const value = record[column.name];
            if (typeof value === "boolean") return booleanSymbol(value);
            if (numeric(column)) return { text: value == null || value === "" ? "" : formats[index].format(value), alignment: "right" };
            return exportValue(value);
          })),
        ],
      },
    }] : [{ text: "Sin columnas para exportar" }],
  };
}

function booleanSymbol(value) {
  // Roboto lacks these glyphs. Native pdfmake paths preserve their appearance on every host.
  return { margin: [0, 1, 0, 0], canvas: value
    ? [{ type: "polyline", points: [{ x: 1, y: 5 }, { x: 4, y: 8 }, { x: 11, y: 1 }], lineWidth: 1.8 }]
    : [{ type: "line", x1: 2, y1: 1, x2: 10, y2: 9, lineWidth: 1.8 }, { type: "line", x1: 2, y1: 9, x2: 10, y2: 1, lineWidth: 1.8 }] };
}

function exportValue(value) {
  if (value == null) return "";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function parseCsv(input) {
  if (typeof input !== "string") throw new ValidationError("CSV requiere texto");
  const text = input.replace(/^\uFEFF/, "");
  const rows = [];
  let row = [], value = "", quoted = false, closed = false;
  const field = () => { row.push(value); value = ""; closed = false; };
  const record = () => { const present = row.length > 0 || value !== "" || closed; field(); if (present) rows.push(row); row = []; };
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { value += '"'; i++; }
      else if (char === '"') { quoted = false; closed = true; }
      else value += char;
    } else if (char === ",") field();
    else if (char === "\n" || char === "\r") { record(); if (char === "\r" && text[i + 1] === "\n") i++; }
    else if (char === '"' && value === "" && !closed) quoted = true;
    else if (closed || char === '"') throw new ValidationError("CSV invalido: comillas inesperadas");
    else value += char;
  }
  if (quoted) throw new ValidationError("CSV invalido: comillas sin cerrar");
  if (value !== "" || row.length || closed) record();
  const headers = rows.shift()?.map(header => header.trim()) || [];
  if (headers.some(header => !header) || new Set(headers).size !== headers.length) throw new ValidationError("CSV requiere encabezados no vacios y sin duplicados");
  return rows.map((cells, index) => {
    if (cells.length !== headers.length) throw new ValidationError(`CSV: cantidad de columnas incorrecta en el registro ${index + 1}`);
    return Object.fromEntries(headers.map((header, i) => [header, cells[i]]));
  });
}

function encodeCsv(rows, columns) {
  const cell = value => `"${String(value ?? "").replaceAll('"', '""')}"`;
  return `\uFEFF${[columns.map(cell), ...rows.map(row => columns.map(name => cell(typeof row[name] === "object" && row[name] !== null ? JSON.stringify(row[name]) : row[name])))].map(row => row.join(",")).join("\r\n")}\r\n`;
}

function flag(value, fallback) {
  if (value === undefined) return fallback;
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  throw new ValidationError("Las opciones atomic y preview deben ser true o false");
}

function uniqueSets(model) {
  const schema = model.seq.adapter.schemas.get(model.tableName);
  const sets = [];
  if (!model.autoIncrementAttribute && model.primaryKeyAttributes.length) sets.push(model.primaryKeyAttributes);
  for (const [name, definition] of Object.entries(model.rawAttributes)) if (definition.unique) sets.push([name]);
  for (const unique of [...(schema?.uniqueConstraints || []), ...(schema?.indexes || []).filter(index => index.unique)]) {
    sets.push(unique.columns.map(column => schema.columnToAttr[column] || column));
  }
  return [...new Map(sets.map(fields => [JSON.stringify(fields), fields])).values()];
}

function duplicateError(error) {
  return error.details?.constraint?.type === "unique" || error.details?.constraint?.type === "primaryKey"
    || ["SEQ_VALIDATION_DUPLICATE_PK", "SEQ_VALIDATION_UNIQUE"].includes(error.code)
    || error.details?.sqliteCode === "SQLITE_CONSTRAINT_PRIMARYKEY";
}

async function importRows(service, rows, args = {}) {
  if (!Array.isArray(rows)) throw new ValidationError("El JSON debe contener un array de registros");
  const maximum = service.config.maxSize || 100;
  if (rows.length > maximum) throw new ValidationError(`La importacion admite como maximo ${maximum} registros`);
  const atomic = flag(args.query?.atomic, true);
  const preview = flag(args.query?.preview, false);
  const seq = service.seq || service.model.seq;
  const duplicates = args.query?.duplicates || "error";
  if (!["error", "skip"].includes(duplicates)) throw new ValidationError("duplicates debe ser error o skip");
  const columns = service.importColumns();
  const names = new Set(columns.map(column => column.name));
  const normalizer = yep.fromJsonSchema({ type: "object", properties: Object.fromEntries(columns.map(column => [column.name, {
    type: column.schema.type, nullable: true,
    ...(Object.hasOwn(column.schema, "default") && { default: column.schema.default }),
  }])) });
  const mapping = args.body?.mapping;
  if (mapping != null && (typeof mapping !== "object" || Array.isArray(mapping))) throw new ValidationError("mapping debe ser un objeto");
  const targets = Object.values(mapping || {}).filter(Boolean);
  if (targets.some(name => !names.has(name)) || new Set(targets).size !== targets.length) throw new ValidationError("mapping contiene atributos invalidos o repetidos");
  tenantValues(service.model, {}); // A missing session tenant is a request error, not a row error.
  const sets = uniqueSets(service.model);
  const seen = new Set();
  const comparable = (field, value) => value != null && value !== "" && (typeof value !== "object" || value instanceof Date)
    && (!["INTEGER", "NUMBER", "DECIMAL"].includes(service.model.rawAttributes[field].type.key) || Number.isFinite(Number(value)));
  const summary = { total: rows.length, created: 0, valid: 0, skipped: 0, failed: 0, rolledBack: false, preview, errors: [] };
  if (preview) {
    summary.columns = columns;
    summary.headers = [...new Set(rows.flatMap(row => row && typeof row === "object" && !Array.isArray(row) ? Object.keys(row) : []))];
    summary.rows = [];
  }
  const duplicate = async (values, transaction) => {
    for (const fields of sets) {
      if (!fields.every(field => comparable(field, values[field]))) continue;
      const key = JSON.stringify([fields, fields.map(field => {
        const value = values[field];
        return ["INTEGER", "NUMBER", "DECIMAL"].includes(service.model.rawAttributes[field].type.key) ? Number(value) : value;
      })]);
      if (seen.has(key) || await service.model.findOne({ where: Object.fromEntries(fields.map(field => [field, values[field]])), ...(transaction && { transaction }) })) return fields;
    }
    return null;
  };
  const remember = values => {
    for (const fields of sets) if (fields.every(field => values[field] != null && values[field] !== "")) {
      seen.add(JSON.stringify([fields, fields.map(field => ["INTEGER", "NUMBER", "DECIMAL"].includes(service.model.rawAttributes[field].type.key) ? Number(values[field]) : values[field])]));
    }
  };
  const prepare = record => Object.fromEntries(Object.entries(record || {}).map(([key, value]) => [mapping && Object.hasOwn(mapping, key) ? mapping[key] : key, value]).filter(([key]) => names.has(key)));
  const process = async (record, transaction) => {
    if (!record || typeof record !== "object" || Array.isArray(record)) throw new ValidationError("El registro debe ser un objeto");
    const input = prepare(record);
    // Empty CSV cells use defaults or required rules instead of coercing to zero/false.
    if (args.query?.type === "csv") for (const key of Object.keys(input)) if (input[key] === "") delete input[key];
    if (args.query?.type === "csv") for (const column of columns) {
      if (["JSON", "OBJECT", "ARRAY"].includes(column.type) && typeof input[column.name] === "string") {
        try { input[column.name] = JSON.parse(input[column.name]); }
        catch { throw new ValidationError("JSON invalido en una celda CSV", { errors: { [column.name]: "JSON invalido" } }); }
      }
    }
    const values = tenantValues(service.model, await normalizer.validate(input));
    const fields = await duplicate(values, transaction);
    if (fields) {
      if (duplicates === "skip") return { status: "skipped", data: input };
      throw new ValidationError("Registro duplicado", { errors: Object.fromEntries(fields.map(field => [field, "Ya existe un registro con este valor"])) });
    }
    const validated = await validateResourceSchema(service.schemas.create, values, transaction, service.model);
    for (const column of columns) if (column.required && (validated[column.name] == null || validated[column.name] === "")) {
      throw new ValidationError("Campo requerido", { errors: { [column.name]: `${column.title} es requerido` } });
    }
    if (!preview) {
      try { await service.create({ body: validated, transaction }); }
      catch (error) { if (duplicates === "skip" && duplicateError(error)) return { status: "skipped", data: validated }; throw error; }
    }
    return { status: preview ? "valid" : "created", data: validated };
  };
  const collect = async transaction => {
    for (let index = 0; index < rows.length; index++) {
      try {
        const result = !preview && !atomic
          ? await seq.transaction(tx => process(rows[index], tx))
          : await process(rows[index], transaction);
        if (result.status === "skipped") summary.skipped++;
        else { remember(tenantValues(service.model, result.data)); summary.valid++; if (!preview) summary.created++; }
        if (preview) summary.rows.push({ row: index + 1, ...result });
      } catch (error) {
        if (![400, 409].includes(error.status) && error.code !== "VALIDATION_ERROR") throw error;
        const errors = error.errors || { _error: error.message };
        summary.failed++;
        summary.errors.push({ row: index + 1, errors });
        if (preview) summary.rows.push({ row: index + 1, status: "error", data: prepare(rows[index]), errors });
      }
    }
  };
  if (preview || !atomic) await collect();
  else {
    const rollback = new Error("Importacion revertida");
    try {
      await seq.transaction(async transaction => {
        await collect(transaction);
        if (summary.failed) throw rollback;
      });
    } catch (error) {
      if (error !== rollback || error.rollbackError) throw error;
      summary.created = 0;
      summary.rolledBack = true;
    }
  }
  return { ok: summary.failed === 0, data: summary };
}

function parseUrlDateTime(value) {
  return typeof value === "string" ? value.replace(/^(\d{4}-\d{2}-\d{2})_(\d{2})\.(\d{2})\.(\d{2})\.(\d{3})([+-]\d{2})(\d{2})$/, "$1T$2:$3:$4.$5$6:$7") : value;
}

const FILTER_OPERATORS = { eq: Op.eq, equal: Op.eq, igual: Op.eq, gt: Op.gt, greater: Op.gt, mayor: Op.gt, gte: Op.gte, greaterOrEqual: Op.gte, mayorIgual: Op.gte, lt: Op.lt, less: Op.lt, menor: Op.lt, lte: Op.lte, lessOrEqual: Op.lte, menorIgual: Op.lte, like: Op.like, notLike: Op.notLike, in: Op.in, incluido: Op.in, between: Op.between };
const FILTER_OPERATOR_NAMES = new Map(Object.entries(FILTER_OPERATORS).map(([name, op]) => [op, name]));
const RANGE_OPERATORS = new Set([Op.gt, Op.gte, Op.lt, Op.lte, Op.between]);
const TYPES_COMPARABLES = ["integer", "decimal", "number", "date", "string"];
const isComparable = (type) => TYPES_COMPARABLES.includes(type);

class BaseService {
  #model;
  #schemas;
  #config;
  #seq;
  #models;
  #services;

  constructor({ model, schemas = {}, config = {}, seq = null, models = null, services = null }) {
    this.#model = model;
    this.#schemas = schemas;
    this.#config = config;
    this.#seq = seq;
    this.#models = models;
    this.#services = services;
  }

  get model() {
    return this.#model;
  }

  get schemas() {
    return this.#schemas;
  }

  get config() {
    return this.#config;
  }

  get seq() {
    return this.#seq;
  }

  get models() {
    return this.#models;
  }

  get services() {
    return this.#services;
  }

  async list({ params, query, body, where: extraWhere, transaction = null } = {}) {
    await this.#checkTenantQuery(this.#model, query);
    const context = getContext();
    const page = Math.max(1, parseInt(query?.page, 10) || 1);
    const maxSize = this.#config.maxSize || 100;
    const limit = Math.min(maxSize, Math.max(1, parseInt(query?.limit, 10) || maxSize));
    const offset = (page - 1) * limit;
    const queryWhere = await this.#buildWhere(query);
    const where = extraWhere ? { [Op.and]: [queryWhere, extraWhere] } : queryWhere;
    const include = this.#model.getAssociationIncludes();
    const { count, rows } = await this.#model.findAndCountAll({ where, limit, offset, order: this.#config.defaultOrder || [], include: include.length ? include : undefined, distinct: Boolean(include.length), plain: true, ...(transaction && { transaction }) });
    const pages = Math.ceil(count / limit);
    return { data: rows, pagination: this.#buildPagination({ page, limit, offset, total: count, pages, baseUrl: context?.baseUrl }) };
  }

  async get({ params, query, body, transaction = null } = {}) {
    await this.#checkTenantQuery(this.#model, query);
    const key = await this.#primaryKey(params, query);
    const instance = await this.#model.findByPk(key, { plain: true, ...(transaction && { transaction }) });
    if (!instance) throw new NotFoundError(this.#model.modelName)
    return { data: instance };
  }

  async export(args = {}) {
    const type = String(args.query?.type || "json").toLowerCase();
    const methods = { json: "exportJson", csv: "exportCsv", pdf: "exportPdf" };
    if (!Object.hasOwn(methods, type)) throw new ValidationError(`Formato de exportacion "${type}" no soportado`, { errors: { type: "Use json, csv o pdf" } });
    return this[methods[type]](args);
  }

  async import(args = {}) {
    const type = String(args.query?.type || "json").toLowerCase();
    if (type === "json") return this.importJson(args);
    if (type === "csv") return this.importCsv(args);
    throw new ValidationError("Formato de importacion no soportado: use json o csv");
  }

  async importJson(args = {}) {
    let data = Array.isArray(args.body) ? args.body : args.body?.data ?? args.body;
    if (typeof data === "string") {
      try { data = JSON.parse(data.replace(/^\uFEFF/, "")); }
      catch { throw new ValidationError("JSON invalido"); }
    }
    return this.importRows(data, { ...args, query: { ...args.query, type: "json" } });
  }

  async importCsv(args = {}) {
    return this.importRows(parseCsv(typeof args.body === "string" ? args.body : args.body?.data), { ...args, query: { ...args.query, type: "csv" } });
  }

  async importRows(rows, args = {}) {
    return importRows(this, rows, args);
  }

  importColumns() {
    const schema = this.#schemas.create.toJsonSchema();
    const definitions = this.#config.resource?.definition || this.#model.resourceDefinition?.attributes || {};
    return Object.entries(this.#model.rawAttributes)
      .filter(([name, definition]) => !definition.autoIncrement && name !== tenantAttribute(this.#model) && definition.type.key !== "VIRTUAL" && Object.hasOwn(schema.properties || {}, name))
      .map(([name, definition]) => ({ name, title: definitions[name]?.title || schema.properties[name]?.title || name,
        type: definition.type.key, required: (schema.required || []).includes(name) || definition.primaryKey === true, schema: schema.properties[name] }));
  }

  importExamples() {
    const columns = this.importColumns();
    const required = columns.filter(column => column.required);
    return [1, 2].map(index => Object.fromEntries((required.length ? required : columns).map(column => {
      const schema = column.schema;
      let value = schema.default !== undefined && typeof schema.default !== "function" ? schema.default : schema.oneOf?.[(index - 1) % schema.oneOf.length];
      if (value === undefined) {
        if (column.type === "BOOLEAN") value = index === 1;
        else if (["INTEGER", "NUMBER", "DECIMAL"].includes(column.type)) value = Math.min(Math.max(index, schema.min ?? -Infinity), schema.max ?? Infinity);
        else if (column.type === "DATE") value = "2026-01-01T12:00:00-03:00";
        else if (["JSON", "OBJECT"].includes(column.type)) value = {};
        else if (column.type === "ARRAY") value = [];
        else {
          const candidates = schema.format === "email" ? [`ejemplo${index}@example.com`] : [`Ejemplo ${index}`, `A${index}`, String(index).padStart(3, "0")];
          const pattern = typeof schema.pattern === "string" ? new RegExp(schema.pattern) : null;
          value = candidates.map(text => text.padEnd(schema.minLength || 0, "x").slice(0, schema.maxLength || undefined))
            .find(text => !pattern || pattern.test(text)) ?? candidates[0];
        }
      }
      return [column.name, value];
    })));
  }

  async importTemplate({ query } = {}) {
    const type = String(query?.type || "json").toLowerCase();
    if (!["json", "csv"].includes(type)) throw new ValidationError("La plantilla admite json o csv");
    const examples = await this.importExamples();
    const names = Object.keys(examples[0] || {});
    return { filename: `${this.#config.name || this.#model.modelName}-import.${type}`,
      contentType: type === "csv" ? "text/csv; charset=utf-8" : "application/json; charset=utf-8",
      body: type === "csv" ? encodeCsv(examples, names) : JSON.stringify(examples, null, 2) };
  }

  async exportData(args = {}) {
    const query = { ...args.query };
    delete query.type;
    return (await this.list({ ...args, query })).data;
  }

  exportColumns() {
    const definitions = this.#config.resource?.definition || this.#model.resourceDefinition?.attributes || {};
    return Object.entries(this.#model.rawAttributes).map(([name, { type }]) => ({
      name, title: definitions[name]?.title || name, type: type.key,
      maxLength: definitions[name]?.maxLength ?? type.options?.length,
      precision: type.options?.precision, scale: type.options?.scale,
    }));
  }

  async exportJson(args = {}) {
    const data = await this.exportData(args);
    return { body: JSON.stringify(data, null, 2), contentType: "application/json; charset=utf-8", filename: `${this.#config.name || this.#model.modelName}.json` };
  }

  async exportCsv(args = {}) {
    const data = await this.exportData(args);
    const columns = this.exportColumns();
    const cell = value => {
      let text = exportValue(value);
      if (typeof value === "string" && /^[\s]*[=+@-]/.test(text)) text = `'${text}`;
      return `"${text.replaceAll('"', '""')}"`;
    };
    const body = [columns.map(column => cell(column.title)), ...data.map(row => columns.map(column => cell(row[column.name])))].map(row => row.join(",")).join("\r\n");
    return { body: `\uFEFF${body}\r\n`, contentType: "text/csv; charset=utf-8", filename: `${this.#config.name || this.#model.modelName}.csv` };
  }

  exportPdfTemplate(data) {
    return createExportPdfTemplate({ title: this.#config.description || this.#config.name || this.#model.modelName, columns: this.exportColumns(), data });
  }

  async exportPdf(args = {}) {
    const data = await this.exportData(args);
    const [{ default: pdfmake }, { default: fonts }] = await Promise.all([import('pdfmake'), import('pdfmake/fonts/Roboto.js')]);
    pdfmake.addFonts(fonts);
    const body = await pdfmake.createPdf(await this.exportPdfTemplate(data)).getBuffer();
    return { body, contentType: "application/pdf", filename: `${this.#config.name || this.#model.modelName}.pdf` };
  }

  async schema() {
    return {
      data: Object.fromEntries(Object.entries(this.#schemas).map(([name, schema]) => 
        [name, this.#toJsonSchema(schema, name)]
    ))};
  }

  async create({ params, query, body, transaction = null } = {}) {
    await this.#checkTenantQuery(this.#model, query);
    const { masterBody, detailBody, include, hasDetails } = this.#masterDetailsContext(body);
    const data = await validateResourceSchema(this.#schemas.create, masterBody, transaction, this.#model);
    const payload = hasDetails ? { ...detailBody, ...data } : data;
    const instance = await this.#model.create(payload, { ...(hasDetails && { include, ...nestedSchemaValidationOptions(this.#model, include) }), ...(transaction && { transaction }) });
    return { data: instance.toJSON() };
  }

  async update({ params, query, body, transaction = null } = {}) {
    await this.#checkTenantQuery(this.#model, query);
    const { masterBody, detailBody, include, hasDetails } = this.#masterDetailsContext(body);
    const pk = this.#model.primaryKeyAttribute;
    const key = await this.#primaryKey(params, query);
    const composite = typeof key === "object" && key !== null;
    const where = composite ? key : { [pk]: key };
    if (composite) {
      for (const [field, value] of Object.entries(key)) {
        if (masterBody?.[field] === undefined) continue;
        const supplied = await this.#castFilterValue(field, masterBody[field], this.#model.rawAttributes[field]);
        if (supplied instanceof Date && value instanceof Date ? supplied.getTime() !== value.getTime() : supplied !== value) {
          throw new ValidationError(`No se puede modificar la clave primaria "${field}"`);
        }
      }
    }
    const data = await validateResourceSchema(this.#schemas.update, { ...masterBody, __uniqueId: key }, transaction, this.#model);
    const payload = hasDetails ? { ...detailBody, ...data, ...where } : data;
    await this.#model.update(payload, { where, ...(hasDetails && { include, ...nestedSchemaValidationOptions(this.#model, include) }), ...(transaction && { transaction }) });
    const instance = await this.#model.findByPk(composite ? key : data[pk] ?? key, { plain: true, ...(hasDetails && { include }), ...(transaction && { transaction }) });
    if (!instance) throw new NotFoundError(this.#model.modelName);
    return { data: instance };
  }

  async remove({ params, query, body, transaction = null } = {}) {
    await this.#checkTenantQuery(this.#model, query);
    const key = await this.#primaryKey(params, query);
    const instance = await this.#model.findByPk(key, { ...(transaction && { transaction }) });
    if (!instance) throw new NotFoundError(this.#model.modelName)
    await instance.destroy({ ...(transaction && { transaction }) });
    return { data: instance.toJSON() };
  }

  async createDetail({ params, query, body, transaction = null } = {}) {
    const { model: target, foreignKey } = await this.#detailAssociation(params, query, transaction);
    await this.#checkTenantQuery(target, query);
    if (typeof foreignKey !== "string") throw new ValidationError("La ruta de detalle requiere una clave foranea simple");
    const parentId = await this.#castFilterValue(foreignKey, params.id, target.rawAttributes[foreignKey]);
    const data = await validateResourceSchema(target.resourceSchemas.create, { ...body, [foreignKey]: parentId }, transaction, target);
    const instance = await target.create({ ...data, [foreignKey]: parentId }, { ...(transaction && { transaction }) });
    return { data: instance.toJSON() }
  }

  async updateDetail({ params, query, body, transaction = null } = {}) {
    const { model: target, foreignKey } = await this.#detailAssociation(params, query, transaction);
    await this.#checkTenantQuery(target, query);
    const data = await validateResourceSchema(target.resourceSchemas.update, body, transaction, target);
    const name = params.detail;
    const where = await this.#detailWhere(target, foreignKey, params, body);
    await target.update(data, { where, ...(transaction && { transaction }) });
    const instance = await target.findOne({ where, plain: true, ...(transaction && { transaction }) });
    if (!instance) throw new NotFoundError(name);
    return { data: instance }
  }

  async removeDetail({ params, query, body, transaction = null } = {}) {
    const { model: target, foreignKey } = await this.#detailAssociation(params, query, transaction);
    await this.#checkTenantQuery(target, query);
    const name = params.detail;
    const where = await this.#detailWhere(target, foreignKey, params, body);
    const instance = await target.findOne({ where, ...(transaction && { transaction }) });
    if (!instance) throw new NotFoundError(name);
    const data = instance.toJSON();
    const removed = await target.destroy({ where, auditOld: data, ...(transaction && { transaction }) });
    if (!removed) throw new NotFoundError(name);
    return { data }
  }

  async #primaryKey(params = {}, query = {}) {
    const keys = this.#model.primaryKeyAttributes || [this.#model.primaryKeyAttribute];
    if (keys.length <= 1) return this.#castFilterValue(keys[0], params.id, this.#model.rawAttributes[keys[0]]);
    const supplied = params.id && typeof params.id === "object" && !Array.isArray(params.id)
      ? params.id : { ...query, [keys[0]]: params.id };
    const key = {};
    for (const field of keys) {
      const value = supplied[field];
      if (value === undefined || value === null || value === "" || typeof value === "object") {
        throw new ValidationError(`Falta o no es valida la clave primaria "${field}"`);
      }
      key[field] = await this.#castFilterValue(field, value, this.#model.rawAttributes[field]);
    }
    return key;
  }

  async #checkTenantQuery(model, query) {
    const attribute = tenantAttribute(model);
    const values = attribute && query?.[attribute] !== undefined
      ? { [attribute]: await this.#castFilterValue(attribute, query[attribute], model.rawAttributes[attribute]) } : {};
    tenantValues(model, values);
  }

  async #detailParent(params, query, transaction) {
    if (!tenantAttribute(this.#model)) return;
    const key = await this.#primaryKey(params, query);
    const parent = await this.#model.findByPk(key, { ...(transaction && { transaction }) });
    if (!parent) throw new NotFoundError(this.#model.modelName);
  }

  async #detailAssociation(params, query, transaction) {
    await this.#detailParent(params, query, transaction);
    const association = this.#model.getAssociationIncludes().find((item) => item.as == params.detail);
    if (!association) throw new NotFoundError(String(params.detail ?? "detalle"));
    return association;
  }

  async #detailWhere(target, foreignKey, params, body) {
    if (typeof foreignKey !== "string") throw new ValidationError("La ruta de detalle requiere una clave foranea simple");
    const keys = target.primaryKeyAttributes.filter((key) => key !== foreignKey);
    if (keys.length !== 1) throw new ValidationError("La ruta de detalle requiere un unico componente de clave ademas de la clave del maestro");
    const primaryKey = keys[0];
    const id = params.detailId ?? body?.[primaryKey];
    if (id === undefined || id === null) throw new ValidationError(`Falta la clave del detalle "${primaryKey}"`);
    return {
      [primaryKey]: await this.#castFilterValue(primaryKey, id, target.rawAttributes[primaryKey]),
      [foreignKey]: await this.#castFilterValue(foreignKey, params.id, target.rawAttributes[foreignKey]),
    };
  }

  #masterDetailsContext(body = {}) {
    const detailsConfig = this.#detailsConfig();
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(detailsConfig).length === 0) {
      return { masterBody: body, include: [], hasDetails: false };
    }

    const detailNames = Object.keys(detailsConfig).filter((key) => key in body);
    if (detailNames.length === 0) return { masterBody: body, include: [], hasDetails: false };

    const masterBody = { ...body };
    for (const key of detailNames) delete masterBody[key];
    const include = this.#model.getAssociationIncludes();

    const detailBody = Object.fromEntries(detailNames.map((key) => [key, body[key]]));
    return { masterBody, detailBody, include, hasDetails: true };
  }

  #detailsConfig() {
    if (!this.#config.details || typeof this.#config.details !== "object" || Array.isArray(this.#config.details)) return {};
    return this.#config.details;
  }

  #toJsonSchema(schema, operation) {
    if (!schema) return {};
    if (typeof schema.toJsonSchema !== "function") return {};
    return schema.toJsonSchema()
  }

  #buildPagination({ page, limit, offset, total, pages, baseUrl }) {
    const pagination = { page, limit, offset, total, pages };
    if (!baseUrl) return pagination;

    pagination.links = {
      self: this.#paginationLink(baseUrl, page, limit),
      next: page < pages ? this.#paginationLink(baseUrl, page + 1, limit) : false,
      prev: page > 1 ? this.#paginationLink(baseUrl, page - 1, limit) : false,
    };

    return pagination;
  }

  #paginationLink(baseUrl, page, limit) {
    const url = new URL(baseUrl);
    url.searchParams.set("page", String(page));
    url.searchParams.set("limit", String(limit));
    return url.toString();
  }

  async #buildWhere(query) {
    if (!query) return {};
    const where = {};
    const andFilters = [];
    const whitelist = this.#config.filterWhitelist || [];
    const definitions = this.#model.attributes;
    for (const [key, value] of Object.entries(query)) {
      if (["page", "limit"].includes(key)) continue;
      const [, attribute, operator = 'eq'] = key.match(/^([a-zA-Z0-9_]+)\[([a-zA-Z0-9_]+)\]$/) || ['', key];
      if (!FILTER_OPERATORS[operator]) throw new ValidationError(`Operador de filtro "${operator}" no está soportado`);
      if (whitelist.length > 0 && !whitelist.includes(attribute)) continue;
      const definition = definitions[attribute];
      if (!definition && Object.keys(definitions).length > 0) throw new ValidationError(`Filtro "${attribute}" no está permitido`);
      const filterOperator = FILTER_OPERATORS[operator];
      const parsedValue = await this.#parseFilterValue(attribute, filterOperator, value, definition);
      if (filterOperator === Op.eq) {
        where[attribute] = parsedValue;
        continue;
      }
      andFilters.push({ [attribute]: { [filterOperator]: parsedValue } });
    }

    if (andFilters.length > 0) where[Op.and] = andFilters;
    return where;
  }

  async #parseFilterValue(field, operator, value, definition) {
    if ([Op.in, Op.between].includes(operator)) {
      const values = this.#splitFilterValues(value);
      if (values.length === 0) throw new ValidationError(`Filtro "${field}" in requiere al menos un valor`);
      if (operator === Op.between && values.length !== 2) throw new ValidationError(`Filtro "${field}" between requiere dos valores`);
      let parsedValues = [];
      for (const item of values) parsedValues.push(await this.#castFilterValue(field, item, definition));
      this.#assertRangeOperator(field, operator, definition);
      return parsedValues;
    }
    this.#assertRangeOperator(field, operator, definition);
    return await this.#castFilterValue(field, value, definition);
  }

  #splitFilterValues(value) {
    if (Array.isArray(value)) return value;
    if (typeof value === "string") return value.split(",").map((item) => item.trim());
    return [value];
  }

  #assertRangeOperator(field, operator, definition) {
    if (!isComparable(this.#filterType(definition)) && RANGE_OPERATORS.has(operator)) throw new ValidationError(`Filtro "${field}" no soporta operador "${FILTER_OPERATOR_NAMES.get(operator)}"`);
  }

  async #castFilterValue(field, value, definition) {
    const type = this.#filterType(definition);
    if (type === "date") value = parseUrlDateTime(value);
    const schema = yep.fromJsonSchema({ type: 'object', properties: { [field]: { type } } });
    return await schema.validateAt(field, { [field]: value });
  }

  #filterType(definition) {
    return (definition?.type?.key || definition?.type).toLowerCase();
  }
}

async function loadService({ moduleName, model, schemas, config, servicesDir, seq, models, services }) {
  if (servicesDir) {
    const filePath = path.join(servicesDir, `${camelCase(moduleName)}.js`);
    if (await fileExists(filePath)) {
      const ServiceClass = await importModule(filePath);
      if (typeof ServiceClass === "function") return new ServiceClass({ model, schemas, config, seq, models, services });
    }
  }

  return new BaseService({ model, schemas, config, seq, models, services });
}

async function loadRouter({ moduleName, service, config, routeRegistry, routersDir, authorize }) {
  if (routersDir) {
    const filePath = path.join(routersDir, `${camelCase(moduleName)}.js`);
    if (await fileExists(filePath)) {
      const RouterClass = await importModule(filePath);
      if (typeof RouterClass === "function") {
        const router = new RouterClass({ service, config, routeRegistry, authorize });
        router.build();
        return router;
      }
    }
  }

  const router = new BaseRouter({ service, config, routeRegistry, authorize });
  router.build();
  return router;
}

async function loadSchemas({ moduleName, schemasDir, explicitSchemas = {} }) {
  const schemas = explicitSchemas;

  if (!schemasDir || !await fileExists(schemasDir)) {
    return schemas;
  }

  const filePath = path.join(schemasDir, `${camelCase(moduleName)}.schema.js`);
  if (await fileExists(filePath)) {
    const exported = await importModule(filePath);
    if (typeof exported === "object") {
      for (const [key, value] of Object.entries(exported)) {
        if (value && typeof value.validate === "function") schemas[key] = value;
      }
    }
  }

  return schemas;
}

async function loadModule({moduleConfig, seq, modelsMap, servicesMap, routeRegistry, paths, authorize }) {
  const model = moduleConfig.resource?.model || getModelForModule(moduleConfig, modelsMap);
  const explicitSchemas = moduleConfig.resource?.schemas || moduleConfig.schemas;
  const schemas = await loadSchemas({ moduleName: moduleConfig.name, schemasDir: paths?.schemas, explicitSchemas});
  const service = await loadService({ moduleName: moduleConfig.name, model, schemas, config: moduleConfig, servicesDir: paths?.services, seq, models: modelsMap, services: servicesMap });
  const router = await loadRouter({ moduleName: moduleConfig.name, service, config: moduleConfig, routeRegistry, routersDir: paths?.routers, authorize });
  return new BaseModule({ config: moduleConfig, model, service, router, schemas });
}

function normalizeInstallableApps(staticModules, baseDir) {
  return staticModules
    .filter((staticModule) => staticModule?.repo)
    .map((staticModule) => normalizeInstallableApp(staticModule, baseDir));
}

function installFrontendInstallRoutes({ mainRouter, routeRegistry, config, authorize }) {
  const apps = config.installableApps || [];
  if (apps.length === 0) return;

  const auth = config.auth || { required: false, strategies: [] };
  const permissions = ["install"];
  const handlers = [];
  if (authorize) handlers.push(authorize({ auth, permissions }));

  routeRegistry.register({ module: "install", operationId: "install.list", method: "get", expressPath: "/install", openApiPath: "/install", serviceMethod: "installList", auth, permissions, summary: "Instalador de frontends", description: "", tags: ["install"], deprecated: false });
  routeRegistry.register({ module: "install", operationId: "install.script", method: "get", expressPath: "/install/app.js", openApiPath: "/install/app.js", serviceMethod: "installScript", auth, permissions, summary: "Script del instalador", description: "", tags: ["install"], deprecated: false });
  routeRegistry.register({ module: "install", operationId: "install.run", method: "post", expressPath: "/install/:app", openApiPath: "/install/{app}", serviceMethod: "install", auth, permissions, summary: "Instalar frontend", description: "", tags: ["install"], deprecated: false });

  mainRouter.get("/install", ...handlers, (_req, res) => {res.type("html").send(renderInstallHtml(apps));});
  mainRouter.get("/install/app.js", ...handlers, (_req, res) => {res.type("application/javascript").send(renderInstallScript());});

  mainRouter.post("/install/:app", ...handlers, async (req, res) => {
    const app = apps.find((item) => item.app === req.params.app);
    if (!app) return res.status(404).json({ ok: false, code: "NOT_FOUND", message: "Frontend no encontrado" });
    const data = await installApp(app, { token: req.body?.token });
    res.json(ok(data));
  });
}

async function installApp(app, { token, fetch: fetchImpl = globalThis.fetch } = {}) {
  const tokenValue = stringValue(token) || tokenForProvider(app.provider);
  const tag = app.version === "latest" ? await getLatestTag({ app, token: tokenValue, fetch: fetchImpl }) : app.version;
  const installedTag = readInstalledTag(app.target);

  if (installedTag === tag) return installResult(app, tag, "skipped");

  const archive = await downloadArchive({ app, tag, token: tokenValue, fetch: fetchImpl });
  await extractAndReplace({ app, archive, tag });
  return installResult(app, tag, "updated");
}

function renderInstallHtml(apps) {
  const rows = apps.map((app) => {
    return `<tr data-app="${escapeHtml(app.app)}">
      <td>${escapeHtml(app.app)}</td>
      <td>${escapeHtml(app.mountPath)}</td>
      <td>${escapeHtml(app.repo)}</td>
      <td>${escapeHtml(app.version)}</td>
      <td data-field="status"></td>
      <td data-field="tag"></td>
      <td data-field="error"></td>
      <td><button type="button" data-install="${escapeHtml(app.app)}">Actualizar</button></td>
    </tr>`;
  }).join("\n");

  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>api install</title>
    <style>
      body { font-family: system-ui, sans-serif; margin: 2rem; color: #1f2937; }
      table { border-collapse: collapse; width: 100%; }
      th, td { border-bottom: 1px solid #d1d5db; padding: .6rem; text-align: left; }
      button { cursor: pointer; padding: .4rem .7rem; }
      .failed { color: #b91c1c; }
      .updated { color: #047857; }
      .skipped { color: #4b5563; }
    </style>
  </head>
  <body>
    <h1>Instalar frontends</h1>
    <table>
      <thead>
        <tr><th>App</th><th>Path</th><th>Repo</th><th>Version</th><th>Status</th><th>Tag</th><th>Error</th><th></th></tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
    <script src="/install/app.js"></script>
  </body>
</html>`;
}

function renderInstallScript() {
  return `document.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-install]");
  if (!button) return;
  const app = button.dataset.install;
  const row = document.querySelector('[data-app="' + CSS.escape(app) + '"]');
  const set = (field, value) => row.querySelector('[data-field="' + field + '"]').textContent = value || "";
  button.disabled = true;
  row.className = "";
  set("status", "updating");
  set("tag", "");
  set("error", "");
  try {
    const url = new URL("/install/" + encodeURIComponent(app), window.location.protocol + "//" + window.location.host);
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: "{}"
    });
    const payload = await response.json().catch(() => null);
    const data = payload && payload.data ? payload.data : {};
    if (!response.ok || !payload || payload.ok === false) throw new Error((payload && payload.message) || data.error || "Error");
    row.className = data.status || "";
    set("status", data.status);
    set("tag", data.tag);
    set("error", data.error);
  } catch (error) {
    row.className = "failed";
    set("status", "failed");
    set("error", error.message);
  } finally {
    button.disabled = false;
  }
});
`;
}

function normalizeInstallableApp(staticModule, baseDir) {
  const repo = parseRepo(staticModule.repo);

  const mountPath = normalizeMountPath(staticModule.mountPath || staticModule.pathPrefix || (staticModule.appName ? `/${staticModule.appName}` : null));
  if (!mountPath) throw new ValidationError("Static module instalable requiere mountPath", { errors: { mountPath: "Requerido" } });

  const publicRoot = path.resolve(baseDir, "public");
  const rootInput = staticModule.root || staticModule.dir || staticModule.directory || staticModule.path || (staticModule.appName ? `./public/${staticModule.appName}` : null);
  if (!rootInput) throw new ValidationError("Static module instalable requiere root", { errors: { root: "Requerido" } });

  const target = path.resolve(baseDir, rootInput);
  assertInsidePublic(target, publicRoot);

  return {
    app: appIdForMountPath(mountPath),
    mountPath,
    repo: repo.id,
    provider: repo.provider,
    repository: repo.repository,
    version: stringValue(staticModule.version) || "latest",
    dist: stringValue(staticModule.dist) || "www",
    target,
    targetLabel: relativePath(baseDir, target),
    publicRoot,
  };
}

async function getLatestTag({ app, token, fetch }) {
  assertGithubApp(app);
  const res = await githubFetch(`https://api.github.com/repos/${app.repository}/tags?per_page=1`, token, fetch);
  const tags = await res.json();
  if (!tags.length) throw new AppError("El repositorio no tiene tags.", { status: 404, code: "TAG_NOT_FOUND" });
  return tags[0].name;
}

async function downloadArchive({ app, tag, token, fetch }) {
  assertGithubApp(app);
  const res = await githubFetch(`https://api.github.com/repos/${app.repository}/zipball/${encodeURIComponent(tag)}`, token, fetch);
  return Buffer.from(await res.arrayBuffer());
}

async function githubFetch(url, token, fetch) {
  if (typeof fetch !== "function") throw new AppError("fetch no esta disponible", { status: 500, code: "FETCH_NOT_AVAILABLE" });
  const headers = { "User-Agent": "api", Accept: "application/vnd.github+json" };
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(url, { headers, redirect: "follow" });
  if (!res.ok) throw new AppError(`GitHub respondio ${res.status}: ${url}`, { status: 502, code: "GITHUB_ERROR" });
  return res;
}

function readInstalledTag(target) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(target, "package.json"), "utf8"));
    return pkg.apiKitInstall?.tag || null;
  } catch {
    return null;
  }
}

async function extractAndReplace({ app, archive, tag }) {
  const extractDir = path.join(os.tmpdir(), `api-${app.app}-${tag}-${Date.now()}`);
  const staging = path.join(app.publicRoot, `.install-${app.app}-${Date.now()}`);

  try {
    removeDir(extractDir);
    removeDir(staging);
    fs.mkdirSync(extractDir, { recursive: true });
    new AdmZip(archive).extractAllTo(extractDir, true);

    const rootFolder = firstDirectory(extractDir);
    if (!rootFolder) throw new AppError("El archivo descargado no contiene archivos", { status: 422, code: "EMPTY_ARCHIVE" });

    const repoRoot = path.join(extractDir, rootFolder);
    const distSrc = path.resolve(repoRoot, app.dist);
    assertInside(distSrc, repoRoot, "dist debe estar dentro del proyecto descargado");
    if (!fs.existsSync(distSrc)) throw new ValidationError(`No existe la carpeta ${app.dist} en el proyecto descargado.`);

    await copyDir(distSrc, staging);
    writePackageJson({ repoRoot, staging, app, tag });
    replaceTarget({ source: staging, target: app.target, publicRoot: app.publicRoot });
  } finally {
    removeDir(extractDir);
    removeDir(staging);
  }
}

function writePackageJson({ repoRoot, staging, app, tag }) {
  let pkg = {};
  const pkgSrc = path.join(repoRoot, "package.json");
  if (fs.existsSync(pkgSrc)) pkg = JSON.parse(fs.readFileSync(pkgSrc, "utf8"));
  pkg.apiKitInstall = { repo: app.repo, tag, dist: app.dist, installedAt: new Date().toISOString() };
  fs.writeFileSync(path.join(staging, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
}

function replaceTarget({ source, target, publicRoot }) {
  assertInsidePublic(target, publicRoot);
  const backup = `${target}.backup-${Date.now()}`;

  try {
    removeDir(backup);
    if (fs.existsSync(target)) fs.renameSync(target, backup);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(source, target);
    removeDir(backup);
  } catch (error) {
    if (fs.existsSync(target)) removeDir(target);
    if (fs.existsSync(backup)) fs.renameSync(backup, target);
    throw error;
  }
}

async function copyDir(src, dest) {
  await fs.promises.cp(src, dest, { recursive: true });
}

function firstDirectory(dir) {
  return fs.readdirSync(dir).find((entry) => fs.statSync(path.join(dir, entry)).isDirectory());
}

function removeDir(dir) {
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
}

function installResult(app, tag, status) {
  return { mountPath: app.mountPath, app: app.app, repo: app.repo, tag, target: app.targetLabel, status };
}

function appIdForMountPath(mountPath) {
  return mountPath.replace(/^\/+|\/+$/g, "").replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "root";
}

function parseRepo(repo) {
  const value = stringValue(repo);
  const match = value.match(/^([a-z][a-z0-9+.-]*):([^:\s]+\/[^/\s]+)$/i);
  if (!match) {
    throw new ValidationError("Repo debe tener formato provider:owner/repo", { errors: { repo: "Formato invalido" } });
  }
  const provider = match[1].toLowerCase();
  const repository = match[2];
  if (provider !== "github") throw new ValidationError(`Proveedor de repo "${provider}" no soportado`, { errors: { repo: "Proveedor no soportado" } });
  return { id: `${provider}:${repository}`, provider, repository };
}

function assertGithubApp(app) {
  if (app.provider !== "github") throw new ValidationError(`Proveedor de repo "${app.provider}" no soportado`, { errors: { repo: "Proveedor no soportado" } });
}

function tokenForProvider(provider) {
  if (provider === "github") return process.env.GITHUB_TOKEN;
  return "";
}

function assertInsidePublic(target, publicRoot) {
  assertInside(target, publicRoot, "Target debe estar dentro de public");
}

function assertInside(target, root, message) {
  const relative = path.relative(root, target);
  const normalized = relative.replace(/\\/g, "/");
  if (!path.isAbsolute(relative) && !normalized.startsWith("../") && normalized !== "..") return;
  throw new ValidationError(message);
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

function relativePath(from, to) {
  return path.relative(from, to).replace(/\\/g, "/");
}

function stringValue(value) {
  if (typeof value !== "string") return "";
  return value.trim();
}

function normalizeIp(ip = "") {
  const mapped = /^::ffff:(.+)$/i.exec(ip);
  return mapped && isIP(mapped[1]) === 4 ? mapped[1] : ip;
}

function clientIp(req) {
  return normalizeIp(req.ip || req.socket?.remoteAddress || "");
}

function redactUrlTokens(value) {
  return value.replace(/([?&])([^=&#\s]+)=([^&#\s"']*)/g, (match, separator, key) => {
    try {
      return /^(?:token|access_token)(?:\[.*\])?$/i.test(decodeURIComponent(key.replace(/\+/g, " ")))
        ? `${separator}${key}=[REDACTED]` : match;
    } catch { return match; }
  });
}

let _logging = false;
const requestStarts = new WeakMap();
const loggedErrors = new WeakSet();

function requestDuration(req) {
  const start = requestStarts.get(req);
  return start === undefined ? undefined : Number((Number(process.hrtime.bigint() - start) / 1e6).toFixed(2));
}

function setLogging(logging) {
  _logging = logging;
}

function log(level, path, ...args) {
  return writeLog("[API]", level, path, args);
}

function writeLog(prefix, level, path, args) {
  if (!_logging) return;
  const data = args.length === 1 && args[0] instanceof Error ? { error: args[0] }
    : args.length === 1 && args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) ? args[0]
      : args.length ? { data: args } : {};
  const txId = data.txId || getContext()?.txId;
  const seen = new WeakSet();
  const payload = JSON.stringify({ type: path, ...data, ...(txId && { txId }) }, (_key, value) => {
    if (typeof value === "string") return redactUrlTokens(value);
    if (typeof value === "bigint") return String(value);
    if (value && typeof value === "object") {
      if (seen.has(value)) return "[Circular]";
      seen.add(value);
    }
    if (value instanceof Error) return { name: value.name, message: value.message, code: value.code,
      errors: value.errors, details: value.details, stack: value.stack };
    return value;
  });
  const output = [...(txId ? [txId] : []), payload];
  if (_logging === true) return console[level]?.(prefix, ...output);
  if (typeof _logging === "function") return _logging(prefix, level, ...output);
  if (typeof _logging === "object" && typeof _logging[level] === "function") return _logging[level](prefix, ...output);
}

function logHttp(req, level, path, data) {
  const prefix = req[Symbol.for("api-kit.log-viewer.request")] ? "[LOG]" : "[API]";
  return writeLog(prefix, level, path, [data]);
}

function requestLogger(req, res, next) {
  requestStarts.set(req, process.hrtime.bigint());
  const userAgent = req.headers["user-agent"] || "";
  const txId = getContext()?.txId || req.headers["x-transaction-id"] || "";

  res.on("finish", () => {
    if (res.statusCode === 404 && !loggedErrors.has(req)) {
      const error = new NotFoundError("Ruta o recurso");
      errorLogger(error, req, { txId, status: 404, code: error.code });
    }
    const ip = clientIp(req);
    logHttp(req, "info", "request", { txId, ip, method: req.method, path: req.originalUrl,
      status: res.statusCode, durationMs: requestDuration(req),
      contentLength: Number(res.getHeader("content-length") || 0), userAgent });
  });

  next();
}

function errorLogger(err, req, { txId, status, code, errors }) {
  loggedErrors.add(req);
  logHttp(req, status >= 500 ? "error" : "warn", "http.error", {
    txId, status, ip: clientIp(req), method: req.method, path: req.originalUrl || req.url, durationMs: requestDuration(req),
    error: { name: err.name || err.constructor?.name || "Error", message: err.message, code,
      errors, ...(err.details && { details: err.details }), ...(status >= 500 && err.stack && { stack: err.stack }) },
  });
}

function createAuditResource(tenant = false) {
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

function normalizeAuditConfig(audit) {
  if (!audit) return false;
  const defaults = { changesPath: "/changes", ssePath: "/sse", heartbeatTimeout: 15000 };
  if (audit === true) return defaults;
  return { ...defaults, ...audit, heartbeatTimeout: normalizeAuditHeartbeatTimeout(audit.heartbeatTimeout, defaults.heartbeatTimeout) };
}

function installAuditHooks(moduleConfigs, auditConfig, AuditModel) {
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

function installAuditChangesRoute({ mainRouter, routeRegistry, modules, models, config, authorize, authContext }) {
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

function installAuditSseRoute({ mainRouter, routeRegistry, modules, models, config, authorize, authContext }) {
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
          .then((active) => {if (active && !client.closed) res.write(": heartbeat\n\n");})
          .catch((error) => log("error", "audit.sse", error));
      }, config.audit.heartbeatTimeout);
      client.heartbeat.unref?.();

      req.on("close", () => {cleanupSseClient(clients, client, config);});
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

function isAuditTableName(name) {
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
  if (values[pk] !== undefined && values[pk] !== null) return { [pk]: values[pk] };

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

function clientMetadata(req) {
  const client = {};
  for (const [header, key] of [["x-app-name", "appName"], ["x-client-version", "version"], ["x-app-version", "appVersion"]]) {
    const value = req.headers?.[header];
    if (typeof value === "string" && value.trim()) client[key] = value.trim();
  }
  return client;
}

function clientSessionMetadata(adapter) {
  return async (req, _res, next) => {
    const client = clientMetadata(req);
    const session = req.session;
    if (!session?.id || !Object.keys(client).length) return next();
    const previous = session.options?.client || {};
    if (Object.entries(client).every(([key, value]) => previous[key] === value)) return next();
    try {
      const options = { ...session.options, client: { ...previous, ...client } };
      const updated = await adapter.updateSession(session.id, { options });
      if (updated) session.options = updated.options;
    } catch (error) {
      log("error", "auth.client-metadata", error);
    }
    return next();
  };
}

function installAuthRoutes({ mainRouter, routeRegistry, config, auth }) {
  if (!auth) return null;
  const authContext = createAuthContext(config, auth);

  const loginPath = joinPaths(config.basePath, authContext.loginPath);
  const sessionPath = joinPaths(config.basePath, authContext.sessionPath);
  const logoutPath = joinPaths(config.basePath, authContext.logoutPath);

  routeRegistry.register({module: "auth", operationId: "auth.login", method: "post", expressPath: loginPath, openApiPath: loginPath, serviceMethod: "login", auth: { required: false, strategies: [] }, permissions: [], summary: "Login", description: "", tags: ["auth"], deprecated: false});
  routeRegistry.register({module: "auth", operationId: "auth.session", method: "get", expressPath: sessionPath, openApiPath: sessionPath, serviceMethod: "session", auth: { required: true, strategies: authContext.strategies }, permissions: [], summary: "Session", description: "", tags: ["auth"], deprecated: false});
  routeRegistry.register({module: "auth", operationId: "auth.logout", method: "post", expressPath: logoutPath, openApiPath: logoutPath, serviceMethod: "logout", auth: { required: true, strategies: authContext.strategies }, permissions: [], summary: "Logout", description: "", tags: ["auth"], deprecated: false});

  const basePath = normalizeMountPath(config.basePath) || "/";
  const authRouter = express.Router();
  authRouter.post(authContext.loginPath, (req, _res, next) => {
    const client = clientMetadata(req);
    if (req.body && Object.keys(client).length) {
      req.body = { ...req.body, options: { ...req.body.options, client: { ...req.body.options?.client, ...client } } };
    }
    next();
  }, authContext.middleware);
  authRouter.get(authContext.sessionPath, authContext.middleware);
  authRouter.post(authContext.logoutPath, authContext.middleware);
  for (const [method, path, operation] of [
    ["patch", "/me/options", "updateUserOptions"], ["patch", "/session/options", "updateSessionOptions"],
    ...(config.tenant ? [["get", "/me/tenants", "getTenants"], ["patch", "/me/tenant", "setUserTenant"], ["patch", "/session/tenant", "setSessionTenant"]] : []),
  ]) {
    const fullPath = joinPaths(config.basePath, path);
    routeRegistry.register({ module: "auth", operationId: `auth.${operation}`, method, expressPath: fullPath, openApiPath: fullPath,
      serviceMethod: operation, auth: { required: true, strategies: authContext.strategies }, permissions: [], summary: operation, description: "", tags: ["auth"], deprecated: false });
    authRouter[method](path, (req, res, next) => {
      if (operation === "setSessionTenant") res.on("finish", () => {
        if (res.statusCode < 400 && req.session) config.audit?.events?.emit("session-tenant-changed", { sessionId: req.session.id, tenantId: req.session.tenantId });
      });
      return authContext.middleware(req, res, next);
    });
  }
  mainRouter.use(basePath, authRouter);
  return authContext;
}

function createAuthContext(config, authBackend) {
  const adapter = authBackend.adapter || new SeqAdapter({ seq: config.seq, models: authBackend.models, tenant: Boolean(config.tenant) });
  const rbac = new RBAC({ adapter });
  const logging = authBackend.logging ?? config.logging;
  const authConfig = { ...authBackend, logging };
  const middleware = auth(iamAuthOptions(authConfig, adapter));
  const tokenInQueryMiddleware = auth({ ...iamAuthOptions(authConfig, adapter), tokenInQuery: true });
  return { ...authConfig, adapter, rbac, middleware, tokenInQueryMiddleware, models: adapter.models || authBackend.models || null, seq: config.seq};
}

function createAuthorizer(resolveAuthContext) {
  return ({ auth = { required: false }, permissions = [] } = {}) => {
    if (!auth?.required) return (_req, _res, next) => next();
    return (req, res, next) => {
      const authContext = typeof resolveAuthContext === "function" ? resolveAuthContext() : resolveAuthContext;
      if (!authContext) return res.status(401).json({ ok: false, code: "UNAUTHORIZED", message: "No autorizado" });

      return composeMiddlewares([
        auth.tokenInQuery === true ? authContext.tokenInQueryMiddleware : authContext.middleware,
        clientSessionMetadata(authContext.adapter),
        syncAuthContext,
        ...(permissions || []).filter(Boolean).map((permission) => can(permission)),
        syncAuthContext,
      ])(req, res, next);
    };
  };
}

function setAuthContext(session) {
  return updateContext((context) => ({
    user: session.user,
    session,
    audit: { ...(context.audit || {}), userId: session.user?.id || null },
  }));
}

function syncAuthContext(req, _res, next) {
  if (req.session) {
    req.user = req.session.user;
    setAuthContext(req.session);
  }
  next();
}

function composeMiddlewares(middlewares) {
  return (req, res, next) => {
    let index = 0;
    const run = (error) => {
      if (error) return next(error);
      const middleware = middlewares[index++];
      if (!middleware) return next();
      try {
        return Promise.resolve(middleware(req, res, run)).catch(next);
      } catch (err) {
        return next(err);
      }
    };
    return run();
  };
}

function iamAuthOptions(auth, adapter) {
  return {
    adapter,
    tenant: Boolean(auth.tenant),
    getContext,
    logging: auth.logging,
    jwt: {
      secret: auth.secret,
      expiresIn: auth.tokenExpiresIn,
    },
    strategies: toIamStrategies(auth.strategies || ["bearer", "basic"]),
    createSession: auth.createSession,
  };
}

async function installHttpMiddleware(router, config) {
  const corsOptions = normalizeMiddlewareOptions(config.cors);
  if (corsOptions) {
    const { default: cors } = await import('cors');
    router.use(cors(corsOptions === true ? undefined : corsOptions));
  }

  const helmetOptions = normalizeMiddlewareOptions(config.helmet);
  if (helmetOptions) {
    const { default: helmet } = await import('helmet');
    router.use(helmet(helmetOptions === true ? undefined : helmetOptions));
  }

  const compressionOptions = normalizeMiddlewareOptions(config.compression);
  if (compressionOptions) {
    const { default: compression } = await import('compression');
    router.use(compression(compressionOptions === true ? undefined : compressionOptions));
  }

  const rateLimitOptions = normalizeMiddlewareOptions(config.rateLimit);
  if (rateLimitOptions) {
    const { rateLimit } = await import('express-rate-limit');
    router.use(rateLimit(rateLimitOptions === true ? undefined : rateLimitOptions));
  }

  const jsonOptions = normalizeMiddlewareOptions(config.json);
  if (jsonOptions) router.use(express.json(jsonOptions === true ? undefined : jsonOptions));

  const textOptions = normalizeTextOptions(config.text);
  if (textOptions) router.use(express.text(textOptions));
}

function installOpenApiRoute({ mainRouter, routeRegistry, modules, packageInfo, config, openapi, authorize }) {
  if (!openapi) return;
  const fullPath = joinPaths(config.basePath, openapi.path || "/openapi.json");
  const auth = normalizeAuth(openapi.auth);
  const permissions = openapi.permission ? [openapi.permission] : [];
  routeRegistry.register({ module: "openapi", operationId: "openapi.get", method: "get", expressPath: fullPath, openApiPath: fullPath, serviceMethod: "openapi", auth, permissions, summary: "OpenAPI document", description: "", tags: ["openapi"], deprecated: false});
  const handlers = [];
  if (authorize) handlers.push(authorize({ auth, permissions }));
  handlers.push((req, res) => {res.json(buildOpenApiDocument({ routes: routeRegistry, modules, packageInfo, config: openapi, session: req.session || null }));});
  mainRouter.get(fullPath, ...handlers);
}

function installSchemaDocumentRoute({ mainRouter, routeRegistry, modules, config, schema, authorize }) {
  if (!schema) return;
  const fullPath = joinPaths(config.basePath, schema.path || "/schema.json");
  const auth = normalizeAuth(schema.auth);
  const permissions = schema.permission ? [schema.permission] : [];
  routeRegistry.register({ module: "schema", operationId: "schema.get", method: "get", expressPath: fullPath, openApiPath: fullPath, serviceMethod: "schemaDocument", auth, permissions, summary: "Client schema document", description: "", tags: ["schema"], deprecated: false});
  const handlers = [];
  if (authorize) handlers.push(authorize({ auth, permissions }));
  handlers.push((req, res) => { res.json(buildSchemaDocument({ routes: routeRegistry, modules, session: req.session || null })); });
  mainRouter.get(fullPath, ...handlers);
}

function installPostmanRoute({ mainRouter, routeRegistry, modules, packageInfo, config, postman, authorize }) {
  if (!postman) return;
  const fullPath = joinPaths(config.basePath, postman.path || "/postman.json");
  const auth = normalizeAuth(postman.auth);
  const permissions = postman.permission ? [postman.permission] : [];
  routeRegistry.register({ module: "openapi", operationId: "postman.get", method: "get", expressPath: fullPath, openApiPath: fullPath, serviceMethod: "postman", auth, permissions, summary: "Postman collection", description: "", tags: ["postman"], deprecated: false});
  const handlers = [];
  if (authorize) handlers.push(authorize({ auth, permissions }));
  handlers.push((_req, res) => {res.json(buildPostmanCollection({ routes: routeRegistry, modules, packageInfo, config: { ...postman, basePath: config.basePath } }));});
  mainRouter.get(fullPath, ...handlers);
}

function installStaticFiles(router, config) {
  for (const staticConfig of config.staticModules) {
    const normalized = normalizeStaticFileConfig(staticConfig, config.baseDir);
    if (!normalized) continue;

    router.use(normalized.mountPath, express.static(normalized.root, normalized.options));
    if (!normalized.spa) continue;

    router.get(new RegExp(`^${escapeRegExp(normalized.mountPath)}(?:/.*)?$`), (req, res, next) => {
      if (/\.[^/]+$/.test(req.path)) return next();
      res.sendFile(path.join(normalized.root, normalized.index));
    });
  }
}

function normalizeStaticFileConfig(config, baseDir) {
  if (!config) return null;
  const value = typeof config === "string" ? { appName: config } : config;
  const mountPath = normalizeMountPath(value.mountPath || value.pathPrefix || (value.appName ? `/${value.appName}` : null));
  const rootInput = value.root || value.dir || value.directory || value.path || (value.appName ? `./public/${value.appName}` : null);
  if (!mountPath || !rootInput) return null;
  return {mountPath, root: path.resolve(baseDir, rootInput), spa: value.spa ?? true, index: value.index || "index.html", options: { redirect: false, ...value.options }};
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function uploadUpdate(req, res, mount) {
  const fail = (status, message) => res.status(status).json({ ok: false, message });
  if (!/^multipart\/form-data\s*;/i.test(req.headers["content-type"] || "")) return fail(415, "Se requiere multipart/form-data");
  const limit = 100 * 1024 * 1024;
  if (Number(req.headers["content-length"]) > limit) return fail(413, "La subida supera 100 MiB");
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return fail(413, "La subida supera 100 MiB");
    chunks.push(chunk);
  }
  let form;
  try {
    form = await new Request("http://localhost/upload", { method: "POST", headers: { "Content-Type": req.headers["content-type"] }, body: Buffer.concat(chunks) }).formData();
  } catch { return fail(400, "Formulario multipart inválido"); }
  const apk = form.get("apk");
  const json = form.get("json");
  if ([...form.keys()].length !== 2 || !apk || !json || typeof apk === "string" || typeof json === "string") return fail(400, "Se requiere un APK y un JSON, en los campos apk y json");
  for (const [file, extension] of [[apk, ".apk"], [json, ".json"]]) {
    if (!file.size || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(file.name) || path.extname(file.name).toLowerCase() !== extension) return fail(400, "Nombre o extensión de archivo inválido");
  }
  try {
    const metadata = JSON.parse(await json.text());
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return fail(400, "La metadata debe ser un objeto JSON");
  } catch { return fail(400, "Metadata JSON inválida"); }
  const files = [[apk, apk.name], [json, json.name]];
  await mkdir(mount.root, { recursive: true });
  const staging = await mkdtemp(path.join(mount.root, ".upload-"));
  try {
    for (const [file, name] of files) await writeFile(path.join(staging, name), Buffer.from(await file.arrayBuffer()));
    // Publicar la metadata al final, después de completar la escritura del APK.
    for (const [, name] of files) await rename(path.join(staging, name), path.join(mount.root, name));
  } finally {
    for (const [, name] of files) await unlink(path.join(staging, name)).catch(error => { if (error.code !== "ENOENT") throw error; });
    await rmdir(staging);
  }
  return res.json({ ok: true, data: { apk: files[0][1], json: files[1][1] } });
}

const assets$1 = new URL("./assets/", import.meta.url);
const uploadPage = readFileSync(new URL("updates-upload.html", assets$1), "utf8");
const uploadScript = readFileSync(new URL("updates-upload.js", assets$1), "utf8");
const indexPage = readFileSync(new URL("updates-index.html", assets$1), "utf8");

const escape$1 = value => String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

function renderUpdateUpload(base) {
  return uploadPage.replaceAll("{{base}}", () => escape$1(base));
}

function renderUpdateIndex(files, uploadLink, base) {
  return indexPage.replaceAll("{{base}}", () => escape$1(base)).replace("{{uploadLink}}", () => uploadLink).replace("{{files}}", () => files);
}

const escape = value => String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

const assets = new URL("./assets/", import.meta.url);
const pages = {
  files: readFileSync(new URL("log-index.html", assets), "utf8"),
  view: readFileSync(new URL("log-view.html", assets), "utf8"),
};

function renderPage(base, page) {
  return pages[page].replaceAll("{{base}}", () => escape(base));
}

const stylesheet = readFileSync(new URL("viewer.css", assets), "utf8");
const bootstrapStylesheet = readFileSync(new URL("bootstrap.min.css", assets), "utf8");

function normalizeUpdateMounts(updates, baseDir) {
  if (updates == null || updates === false) return [];
  if (typeof updates !== "object" || Array.isArray(updates) || (updates.enabled !== undefined && typeof updates.enabled !== "boolean")) throw new ConfigError("updates debe ser un objeto con enabled booleano");
  if (updates.enabled !== true) return [];
  if (!Array.isArray(updates.mounts) || updates.mounts.length === 0) throw new ConfigError("updates.mounts requiere al menos un directorio");
  const paths = new Set();
  return updates.mounts.map(mount => {
    if (!mount || typeof mount.mountPath !== "string" || !mount.mountPath.trim() || typeof mount.root !== "string" || !mount.root.trim()) throw new ConfigError("Cada montaje de updates requiere mountPath y root");
    const mountPath = normalizeMountPath(mount.mountPath);
    if (/[?#\\:*()[\]{}%]/.test(mountPath) || mountPath.split("/").some(part => part === "." || part === "..")) throw new ConfigError("updates.mountPath debe ser una ruta literal");
    if (paths.has(mountPath)) throw new ConfigError(`Montaje de updates repetido: ${mountPath}`);
    if (mount.index !== undefined && typeof mount.index !== "boolean") throw new ConfigError("updates.index debe ser booleano");
    if (mount.upload !== undefined && typeof mount.upload !== "boolean") throw new ConfigError("updates.upload debe ser booleano");
    if (mount.auth !== undefined && typeof mount.auth !== "boolean") throw new ConfigError("updates.auth debe ser booleano");
    if (mount.tokenInQuery !== undefined && typeof mount.tokenInQuery !== "boolean") throw new ConfigError("updates.tokenInQuery debe ser booleano");
    const android = mount.android;
    if (android !== undefined && (!android || typeof android !== "object" || Array.isArray(android)
      || !["metadata", "apk"].every(key => typeof android[key] === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(android[key]))
      || !android.metadata.endsWith(".json") || !android.apk.endsWith(".apk"))) throw new ConfigError("updates.android requiere nombres de archivo metadata (.json) y apk (.apk)");
    paths.add(mountPath);
    return { mountPath, root: path.resolve(baseDir, mount.root), index: mount.index === true, upload: mount.upload === true, auth: mount.auth !== false, tokenInQuery: mount.tokenInQuery === true, ...(android && { android: { ...android } }) };
  }).sort((a, b) => b.mountPath.length - a.mountPath.length);
}

function installUpdateRoutes(router, mounts, authorize, routeRegistry, strategies) {
  for (const mount of mounts) {
    const register = (operation, method, file, responses, requestBody) => routeRegistry.register({
      module: "updates", operationId: `updates.${mount.mountPath}.${operation}`, serviceMethod: operation,
      method, expressPath: `${mount.mountPath === "/" ? "" : mount.mountPath}/${file}`,
      openApiPath: `${mount.mountPath === "/" ? "" : mount.mountPath}/${file}`,
      auth: { required: operation === "upload" || mount.auth, strategies, tokenInQuery: operation !== "upload" && mount.tokenInQuery }, permissions: [], summary: operation,
      responses, requestBody, updateMount: { mountPath: mount.mountPath, ...(mount.android && { android: mount.android }) },
    });
    if (mount.android) {
      register("metadata", "get", mount.android.metadata, { 200: { description: "Metadata Android", content: { "application/json": { schema: { type: "object", properties: { elements: { type: "array", items: { type: "object", properties: { versionCode: { type: "integer" } } } } } } } } } });
      register("download", "get", mount.android.apk, { 200: { description: "APK Android", content: { "application/vnd.android.package-archive": { schema: { type: "string", format: "binary" } } } }, 206: { description: "Descarga parcial" } });
    } else register("download", "get", "{filename}", { 200: { description: "Archivo de actualización", content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } } } });
    if (mount.upload) register("upload", "post", "upload", { 200: { description: "Archivos publicados" }, 400: { description: "Archivos o metadata inválidos" }, 413: { description: "Más de 100 MiB" }, 415: { description: "Se requiere multipart/form-data" } }, {
      required: true, content: { "multipart/form-data": { schema: { type: "object", required: ["apk", "json"], properties: { apk: { type: "string", format: "binary" }, json: { type: "string", format: "binary" } } } } },
    });
    const files = express.static(mount.root, { index: false, redirect: false, dotfiles: "ignore", fallthrough: false });
    const readAccess = authorize({ auth: { required: mount.auth, tokenInQuery: mount.tokenInQuery } });
    const uploadAccess = authorize({ auth: { required: true } });
    router.use(mount.mountPath, (req, res, next) => {
      if (["GET", "HEAD"].includes(req.method) && /\.apk$/i.test(req.path)) traceApkDownload(req, res, mount);
      next();
    }, (req, res, next) => (mount.upload && /^\/upload\/?$/.test(req.path) ? uploadAccess : readAccess)(req, res, next), async (req, res, next) => {
      if (["GET", "HEAD"].includes(req.method)) {
        if (req.path === "/assets/bootstrap.min.css") return res.type("css").send(bootstrapStylesheet);
        if (req.path === "/assets/viewer.css") return res.type("css").send(stylesheet);
        if (mount.upload && req.path === "/assets/updates-upload.js") return res.type("js").send(uploadScript);
      }
      if (mount.upload && ["/upload", "/upload/"].includes(req.path)) {
        if (["GET", "HEAD"].includes(req.method)) return res.set("Cache-Control", "no-store").type("html").send(renderUpdateUpload(req.baseUrl));
        if (req.method === "POST") return uploadUpdate(req, res, mount);
        return res.set("Allow", "GET, HEAD, POST").sendStatus(405);
      }
      if (!["GET", "HEAD"].includes(req.method)) return res.set("Allow", "GET, HEAD").sendStatus(405);
      let decoded;
      try { decoded = decodeURIComponent(req.path); }
      catch { return res.sendStatus(400); }
      if (decoded.includes("\0") || decoded.includes("\\") || decoded.includes(":")) return res.sendStatus(404);
      if (decoded.split("/").some(part => part.startsWith(".") && part !== "")) return res.sendStatus(404);
      try {
        const root = await realpath(mount.root);
        const target = await realpath(path.resolve(root, `.${decoded}`));
        const relative = path.relative(root, target);
        if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return res.sendStatus(404);
        if (mount.index) {
          let entries;
          try { entries = await readdir(target, { withFileTypes: true }); }
          catch (error) { if (error.code !== "ENOTDIR") throw error; }
          if (entries) {
            const base = `${req.baseUrl}${req.path.replace(/\/?$/, "/")}`;
            res.set("Cache-Control", "no-store");
            return res.type("html").send(directoryIndex(base, entries, mount.upload && relative === "", req.baseUrl));
          }
        }
        return files(req, res, next);
      } catch (error) {
        if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(error.code)) return res.sendStatus(error.code === "EACCES" || error.code === "EPERM" ? 403 : 404);
        return next(error);
      }
    });
  }
}

function traceApkDownload(req, res, mount) {
  const started = process.hrtime.bigint();
  const context = { txId: getContext()?.txId, mountPath: mount.mountPath, file: req.path,
    remoteAddress: normalizeIp(req.socket?.remoteAddress || ""), forwardedFor: req.headers["x-forwarded-for"] || null,
    method: req.method, ip: clientIp(req), range: req.headers.range || null, ifRange: req.headers["if-range"] || null };
  log("info", "updates.download", { ...context, event: "start" });
  let finished = false;
  const finish = (event, error) => {
    if (finished) return;
    finished = true;
    log(event === "error" || res.statusCode >= 500 ? "error" : event === "complete" ? "info" : "warn", "updates.download", { ...context, event,
      status: res.statusCode, durationMs: Number((Number(process.hrtime.bigint() - started) / 1e6).toFixed(2)),
      contentLength: res.getHeader("content-length") === undefined ? null : Number(res.getHeader("content-length")), contentRange: res.getHeader("content-range") || null,
      userId: req.session?.user?.id || null, ...(error && { error }),
    });
  };
  res.once("finish", () => finish(res.statusCode >= 400 ? "failed" : "complete"));
  res.once("close", () => { if (!res.writableFinished) finish("interrupted"); });
  res.once("error", error => finish("error", error));
}

function directoryIndex(base, entries, upload, mountBase) {
  const escape = value => String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
  const links = entries.filter(entry => !entry.name.startsWith(".") && (entry.isFile() || entry.isDirectory()))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(entry => {
      const suffix = entry.isDirectory() ? "/" : "";
      return `<li class="list-group-item"><a class="text-break" href="${escape(base + encodeURIComponent(entry.name) + suffix)}">${escape(entry.name + suffix)}</a></li>`;
    }).join("\n");
  return renderUpdateIndex(links, upload ? `<a class="btn btn-outline-success btn-sm" href="${escape(base + "upload")}">Subir APK y metadata</a>` : "", mountBase);
}

function installWelcomeRoute({ mainRouter, routeRegistry, config, packageInfo }) {
  const fullPath = normalizeMountPath(config.basePath) || "/";
  const packageName = packageInfo.name || "api";

  routeRegistry.register({ module: "system", operationId: "system.welcome", method: "get", expressPath: fullPath, openApiPath: fullPath, serviceMethod: "welcome", auth: { required: false, strategies: [] }, permissions: [], summary: "Backend welcome", description: "", tags: ["system"], deprecated: false });

  mainRouter.get(fullPath, (_req, res) => {res.json(ok({ name: packageName, message: `Bienvenido al backend de ${packageName}` }));});
}

function installPingRoute({ mainRouter, routeRegistry, config }) {
  const fullPath = `${normalizeMountPath(config.basePath) || ""}/ping`;

  routeRegistry.register({ module: "system", operationId: "system.ping", method: "get", expressPath: fullPath, openApiPath: fullPath, serviceMethod: "ping", auth: { required: false, strategies: [] }, permissions: [], summary: "Server ping", description: "", tags: ["system"], deprecated: false });

  mainRouter.get(fullPath, (_req, res) => {res.json(ok({ pong: true }));});
}

function createExpressRequestContext(req, { acceptClientTxId = true } = {}) {
  return createRequestContext({
    txId: acceptClientTxId ? req.headers?.["x-transaction-id"] : undefined,
    clientIp: clientIp(req),
    baseUrl: `${req.protocol}://${req.get("host")}${req.originalUrl}`,
    userId: req.user?.id,
  });
}

function expressContextMiddleware(req, _res, next) {
  return runWithContext(createExpressRequestContext(req), next);
}

function serverTransactionContextMiddleware(req, _res, next) {
  return runWithContext(createExpressRequestContext(req, { acceptClientTxId: false }), next);
}

const version = "1.8.0";

class ForbiddenError extends AppError {
  constructor(message = "Acceso denegado", { cause = null } = {}) {
    super(message, { status: 403, code: "FORBIDDEN", cause });
  }
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const HEADER = /^\[(?<timestamp>\d{4}-\d{2}-\d{2}[ T][^\]]+)\]\s*\[(?<level>[A-Z]+)\]\s*(?:\[(?<source>[^\]]+)\]\s*)?(?<message>.*)$/i;
const BARE_TX = new RegExp(`^(?:\\[(${UUID})\\]|(${UUID}))(?:\\s|$)`, "i");
const JSON_TX = /"txId"\s*:\s*"((?:\\.|[^"\\])*)"/;
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;

function metadata(text) {
  for (let start = text.indexOf("{"); start !== -1; start = text.indexOf("{", start + 1)) {
    try { return JSON.parse(text.slice(start)); } catch { /* Look for trailing JSON metadata. */ }
  }
  return null;
}

function extractDurationMs(text, scope, structured = metadata(text)) {
  let duration = structured?.sqlDurationMs ?? structured?.operationDurationMs ?? structured?.durationMs;
  if (!structured) {
    // Some loggers remove JSON escapes from quoted SQL. Read the trailing timing field anyway.
    const fields = [...text.matchAll(/"(?:sqlDurationMs|operationDurationMs|durationMs)"\s*:\s*(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)(?=\s*[,}])/g)];
    if (fields.length) duration = Number(fields.at(-1)[1]);
  }
  if (typeof duration === "number" && Number.isFinite(duration) && duration >= 0) return duration;
  if (scope === "request") {
    const legacy = /^\S+\s+(?:GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD|CONNECT|TRACE)\s+\S+\s+\d{3}\s+(\d+(?:\.\d+)?)\s+\d+(?:\s|$)/.exec(text);
    if (legacy) return Number(legacy[1]);
  }
  return null;
}

function extractTxId(text) {
  const json = JSON_TX.exec(text);
  if (json) {
    try { return JSON.parse(`"${json[1]}"`); } catch { /* Keep looking in the prefix. */ }
  }
  const match = BARE_TX.exec(text);
  return match?.[1] || match?.[2] || null;
}

/** Returns null for continuation lines; never associates unrelated entries by time. */
function parseLogLine(line) {
  const clean = line.replace(ANSI, "");
  const match = HEADER.exec(clean);
  if (!match) return null;
  const { timestamp, level, source } = match.groups;
  let { message } = match.groups;
  let scope = null;
  const bracket = /^\[([^\]]+)\]\s*/.exec(message);
  if (bracket && !BARE_TX.test(bracket[0])) {
    scope = bracket[1];
    message = message.slice(bracket[0].length);
  }
  const txId = extractTxId(message);
  const leading = BARE_TX.exec(message);
  if (leading) message = message.slice(leading[0].length);
  else if (txId && message.startsWith(`${txId} `)) message = message.slice(txId.length + 1);
  const structured = metadata(message);
  scope ||= structured?.type || null;
  const durationMs = extractDurationMs(message, scope, structured);
  return { timestamp, level: level.toUpperCase(), source: source || "Sin origen", scope, txId, message, durationMs };
}

class LogFileError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

function createLogReader({ directory, parseLine = parseLogLine } = {}) {
  if (typeof directory !== "string" || !directory) throw new TypeError("El visor requiere directory");
  const configuredRoot = path.resolve(directory);

  async function resolveFile(name) {
    if (typeof name !== "string" || !name || /[\\/\0:]/.test(name) || name === "." || name === ".." || !/\.log$/i.test(name)) {
      throw new LogFileError("Archivo de log no valido", 400);
    }
    const root = await realpath(configuredRoot);
    const target = await realpath(path.join(root, name));
    if (path.dirname(target) !== root) throw new LogFileError("Archivo fuera del directorio de logs", 403);
    return { root, target };
  }

  async function files() {
    const root = await realpath(configuredRoot);
    const entries = await readdir(root, { withFileTypes: true });
    const found = await Promise.all(entries.filter(entry => entry.isFile() && /\.log$/i.test(entry.name)).map(async entry => {
      try {
        const info = await stat(path.join(root, entry.name));
        return { name: entry.name, size: info.size, modifiedAt: info.mtime.toISOString() };
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
    }));
    return found.filter(Boolean).sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt) || a.name.localeCompare(b.name));
  }

  async function entries(name, { level = "", source = "", txId = "", text = "", before, limit = 200, maxBytes, includeSummary = true } = {}) {
    const search = text.trim().toLowerCase();
    const { target } = await resolveFile(name);
    const handle = await open(target, "r");
    let lines;
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new LogFileError("Archivo de log no valido", 400);
      const start = maxBytes === undefined ? 0 : Math.max(0, info.size - maxBytes);
      const levels = new Set();
      const sources = new Set();
      const byLevel = {};
      const transactions = new Map();
      let withoutTxId = 0;
      const selected = [];
      let total = 0;
      let matched = 0;
      let eligible = 0;
      let lineNumber = 0;
      let current = null;
      const consume = () => {
        if (!current) return;
        if (["INFO", "TRACE"].includes(current.level) && [current.source, current.scope].some(value => value?.toUpperCase() === "LOG")) return;
        current.txId ||= extractTxId(current.raw);
        current.durationMs ??= extractDurationMs(current.message, current.scope);
        if (includeSummary) {
          total++;
          levels.add(current.level);
          sources.add(current.source);
          byLevel[current.level] = (byLevel[current.level] || 0) + 1;
          if (current.txId) {
            const key = current.txId.toLowerCase();
            let transaction = transactions.get(key);
            if (!transaction) {
              transaction = { txId: current.txId, count: 0, errorCount: 0, firstLine: current.line, lastLine: current.line, timestamp: current.timestamp };
              transactions.set(key, transaction);
            }
            transaction.count++;
            if (["ERROR", "FATAL"].includes(current.level)) transaction.errorCount++;
            transaction.lastLine = current.line;
            transaction.timestamp = current.timestamp;
          } else {
            withoutTxId++;
          }
        }
        if (level && current.level !== level.toUpperCase()) return;
        if (source && current.source !== source) return;
        if (txId && current.txId?.toLowerCase() !== txId.toLowerCase()) return;
        if (search && !current.raw.toLowerCase().includes(search)) return;
        matched++;
        if (before && current.line >= before) return;
        eligible++;
        // Bounded memory: only retain one page, even for a large log file.
        if (selected.length === limit) selected.shift();
        selected.push(current);
      };
      if (info.size > 0) {
        const stream = handle.createReadStream({ encoding: "utf8", autoClose: false, start, end: info.size - 1 });
        lines = createInterface({ input: stream, crlfDelay: Infinity });
        try {
          for await (const line of lines) {
            lineNumber++;
            if (start && lineNumber === 1) continue;
            const parsed = parseLine(line);
            if (parsed) {
              consume();
              current = { ...parsed, raw: line, line: lineNumber, endLine: lineNumber };
            } else if (current) {
              current.raw += `\n${line}`;
              current.message += `\n${line}`;
              current.endLine = lineNumber;
            } else if (line.trim()) {
              current = { timestamp: null, level: "UNKNOWN", source: "Sin origen", scope: null, txId: null, message: line, raw: line, line: lineNumber, endLine: lineNumber };
            }
          }
        } finally { lines.close(); stream.destroy(); }
      }
      consume();
      return {
        file: { name, size: info.size, modifiedAt: info.mtime.toISOString() },
        entries: selected.reverse(), total, matched,
        ...(maxBytes !== undefined && { truncated: start > 0 || eligible > limit }),
        facets: { levels: [...levels].sort(), sources: [...sources].sort() },
        summary: { byLevel, transactions: transactions.size, withoutTxId },
        transactions: [...transactions.values()].sort((a, b) => b.lastLine - a.lastLine),
        nextCursor: eligible > limit ? selected.at(-1).line : null,
      };
    } finally { await handle.close(); }
  }
  return { files, entries };
}

const segmentName = /^diagnostics-\d{16}-[\da-f-]{36}\.jsonl$/;
const prefix = "diagnostics-";

function createDiagnosticJournal({ directory, maxBytes, maxFiles, maxPending }) {
  let tail = Promise.resolve();
  let queued = 0;
  let active;

  async function segments() {
    try {
      const entries = await readdir(directory, { withFileTypes: true });
      return entries.filter(entry => entry.isFile() && segmentName.test(entry.name))
        .map(entry => entry.name).sort().reverse();
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  }

  async function write(line) {
    try {
      if (active && active.size + line.length <= maxBytes) {
        await appendFile(path.join(directory, active.name), line, { flag: "a", mode: 0o600 });
        active.size += line.length;
        return;
      }
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const existing = await segments();
      const previous = Number(existing[0]?.slice(prefix.length, prefix.length + 16)) || 0;
      const sequence = String(Math.max(Date.now(), previous + 1)).padStart(16, "0");
      const name = `${prefix}${sequence}-${randomUUID()}.jsonl`;
      await appendFile(path.join(directory, name), line, { flag: "ax", mode: 0o600 });
      active = { name, size: line.length };
      for (const expired of existing.slice(maxFiles - 1)) {
        try { await unlink(path.join(directory, expired)); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
      }
    } catch (error) {
      // A failed append may have written part of a line. Start a new segment next time.
      active = undefined;
      throw error;
    }
  }

  async function append(record) {
    const line = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
    if (line.length > maxBytes) throw Object.assign(new Error("El diagnóstico supera el tamaño del archivo"), { code: "DIAGNOSTIC_TOO_LARGE" });
    if (queued >= maxPending) throw Object.assign(new Error("La cola de diagnósticos está llena"), { code: "DIAGNOSTIC_QUEUE_FULL" });
    queued++;
    const job = tail.then(() => write(line)).finally(() => { queued--; });
    tail = job.catch(() => {});
    return job;
  }

  async function readLines(name) {
    let handle;
    try {
      handle = await open(path.join(directory, name), "r");
      const { size } = await handle.stat();
      const bytes = Math.min(size, maxBytes);
      const start = size - bytes;
      const buffer = Buffer.allocUnsafe(bytes);
      let read = 0;
      while (read < bytes) {
        const result = await handle.read(buffer, read, bytes - read, start + read);
        if (!result.bytesRead) break;
        read += result.bytesRead;
      }
      const lines = buffer.toString("utf8", 0, read).split("\n");
      lines.pop(); // Only newline-terminated records are complete.
      if (start) lines.shift();
      return lines;
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    } finally {
      await handle?.close();
    }
  }

  async function* records() {
    for (const name of (await segments()).slice(0, maxFiles)) {
      const lines = await readLines(name);
      for (let i = lines.length - 1; i >= 0; i--) {
        let record;
        try { record = JSON.parse(lines[i]); }
        catch { continue; }
        if (typeof record?.data?.txId === "string" && typeof record.userId === "string") yield record;
      }
    }
  }

  return { append, records, flush: () => tail };
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const retentionMs = 24 * 60 * 60 * 1000;

function diagnosticCode(value) {
  return typeof value === "string" && /^[a-z][a-z0-9_.:-]{0,63}$/i.test(value) ? value : null;
}

function logTimestamp(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?$/.test(value) ? value : null;
}

function clientVersion(value) {
  return typeof value === "string" && /^[0-9][a-z0-9.+_-]{0,63}$/i.test(value) ? value : null;
}

function sessionInfo(session) {
  return {
    authenticated: true,
    userId: session.user.id,
    tenantId: session.tenantId ?? null,
    client: {
      appName: diagnosticCode(session.options?.client?.appName),
      appVersion: clientVersion(session.options?.client?.appVersion),
      apiKitVersion: clientVersion(session.options?.client?.version),
    },
  };
}

function createTransactionDiagnostics({ tenant, logs, storage, baseDir, maxTransactions, auditModel, mountPath }) {
  const recent = new Map();
  const pending = new Map();
  const reader = logs && createLogReader({ directory: path.resolve(baseDir, logs.directory) });
  const journal = createDiagnosticJournal({ ...storage, directory: path.resolve(baseDir, storage.directory),
    maxPending: Math.min(maxTransactions, 256) });
  let closed = false;

  async function persist(record) {
    try {
      await journal.append(record);
      return true;
    } catch (error) {
      log("error", "diagnostics.persist", { code: diagnosticCode(error.code) });
      return false;
    }
  }

  function track(req, res, next) {
    const context = getContext();
    const { txId } = context;
    const start = performance.now();
    res.set("X-Transaction-Id", txId);
    if (req.path === mountPath || req.path.startsWith(`${mountPath}/`)) return next();
    res.on("finish", () => {
      const session = req.session;
      if (closed || session?.user?.id == null || (tenant && session.tenantId == null)) return;
      const now = Date.now();
      for (const [id, item] of recent) {
        if (now - item.finishedAt < retentionMs && recent.size < maxTransactions) break;
        recent.delete(id);
      }
      const record = {
        userId: String(session.user.id),
        tenantId: session.tenantId,
        finishedAt: now,
        session: sessionInfo(session),
        data: {
          txId,
          timestamp: new Date(now).toISOString(),
          request: {
            method: req.method,
            route: typeof req.route?.path === "string" ? req.route.path : null,
            status: res.statusCode,
            durationMs: Math.round(performance.now() - start),
          },
          error: res.statusCode >= 400 ? { code: diagnosticCode(res.locals.diagnosticErrorCode) } : null,
        },
      };
      recent.set(txId, record);
      if (record.data.error) {
        const write = runWithContext(context, () => persist(record)).finally(() => pending.delete(txId));
        pending.set(txId, write);
      }
    });
    next();
  }

  function visible(record, session, readAny) {
    return record &&
      (!tenant || (session.tenantId != null && record.tenantId === session.tenantId)) &&
      (readAny || record.userId === String(session.user.id));
  }

  async function find(txId, session, readAny, { persisted = false } = {}) {
    if (typeof txId !== "string" || !uuid.test(txId)) throw new NotFoundError("Petición");
    const id = txId.toLowerCase();
    const cached = recent.get(id);
    if (!persisted && cached && Date.now() - cached.finishedAt < retentionMs) {
      if (!visible(cached, session, readAny)) throw new NotFoundError("Petición");
      return cached;
    }
    await pending.get(id);
    for await (const record of journal.records()) {
      if (record.data.txId !== id) continue;
      if (!visible(record, session, readAny)) break;
      return record;
    }
    throw new NotFoundError("Petición");
  }

  async function errors(session, readAny) {
    const records = new Map();
    for (const record of [...recent.values()].reverse()) {
      if (!record.data.error || Date.now() - record.finishedAt >= retentionMs || !visible(record, session, readAny)) continue;
      records.set(record.data.txId, record);
      if (records.size === 50) break;
    }
    try {
      let count = 0;
      for await (const record of journal.records()) {
        if (record.snapshot || !record.data.error || !visible(record, session, readAny)) continue;
        records.set(record.data.txId, record);
        if (++count === 50) break;
      }
    } catch (error) {
      log("error", "diagnostics.readJournal", { code: diagnosticCode(error.code) });
    }
    return [...records.values()].sort((a, b) => b.finishedAt - a.finishedAt ||
      b.data.txId.localeCompare(a.data.txId)).slice(0, 50).map(record => record.data);
  }

  async function saveSnapshot(record, snapshot) {
    return persist({ ...record, snapshot });
  }

  async function readLogs(txId) {
    let files;
    try { files = await reader.files(); }
    catch (error) {
      if (error.code === "ENOENT") return { status: "unknown", entries: [], truncated: false };
      throw error;
    }
    const entries = [];
    let remaining = logs.maxBytes;
    let truncated = files.length > logs.maxFiles;
    for (const file of files.slice(0, logs.maxFiles)) {
      if (remaining <= 0 || entries.length >= logs.maxEntries) {
        truncated = true;
        break;
      }
      try {
        const result = await reader.entries(file.name, {
          txId,
          limit: logs.maxEntries - entries.length,
          maxBytes: remaining,
          includeSummary: false,
        });
        remaining -= Math.min(remaining, result.file.size);
        truncated ||= result.truncated;
        entries.push(...result.entries.map(entry => ({
          timestamp: logTimestamp(entry.timestamp),
          level: diagnosticCode(entry.level),
          source: diagnosticCode(entry.source),
          event: diagnosticCode(entry.scope),
          durationMs: entry.durationMs,
        })));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        truncated = true;
      }
    }
    entries.sort((a, b) => (b.timestamp || "").localeCompare(a.timestamp || ""));
    return { status: "available", entries, truncated };
  }

  async function readAudit(txId, session) {
    const rows = await auditModel.findAll({
      attributes: ["action", "tableName", "createdAt"],
      where: { txId, ...(tenant && { [tenant.attribute]: session.tenantId }) },
      order: [["id", "DESC"]],
      limit: 101,
    });
    return {
      entries: rows.slice(0, 100).map(row => {
        const date = row.get("createdAt");
        return { action: row.get("action"), table: row.get("tableName"), timestamp: date instanceof Date ? date.toISOString() : date ?? null };
      }),
      truncated: rows.length > 100,
    };
  }

  async function close() {
    closed = true;
    await journal.flush();
    recent.clear();
  }

  return { track, find, errors, saveSnapshot, readLogs, readAudit, close };
}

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

function normalizeDiagnostics(options, auth) {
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

function createDiagnostics({ config, auditModel }) {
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

function errorHandler(err, req, res, _next) {
  if (res.headersSent) return;

  const txId = getContext()?.txId || req.headers["x-transaction-id"] || null;
  const status = err.status || err.statusCode || (err.name === "TenantError" && err.code !== "SEQ_TENANT_CONFIG" ? 403 : 500);
  const code = err.type === "entity.parse.failed" ? "INVALID_JSON" : err.code || "INTERNAL_ERROR";
  if (res.locals) res.locals.diagnosticErrorCode = code;
  const errors = err.errors && typeof err.errors === "object" ? err.errors : {};
  const message = status >= 500 && process.env.NODE_ENV === "production" ? "Error interno" : err.message;

  errorLogger(err, req, { txId, status, code, message: err.message, errors, stack: status >= 500 ? err.stack : {} });

  const body = { ok: false, code, message, errors, ...(err.details && { details: err.details }), txId };
  if (process.env.NODE_ENV === "development") body.stack = err.stack;

  res.status(status).json(body);
}

async function createApi(conf = {}) {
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

function viewerBrowser() {
  const base = document.body.dataset.base;
  const page = document.body.dataset.page;
  const $ = id => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const file = params.get("file") || "";
  let request = null;
  let cursor = null;
  let nextCursor = null;
  const history = [];
  let metadata = null;
  let timer;
  let transactionLimit = 100;

  const node = (tag, text, className) => {
    const el = document.createElement(tag);
    if (text !== undefined) el.textContent = text;
    if (className) el.className = className;
    return el;
  };
  const levelColor = level => ({ ERROR: "text-danger", FATAL: "text-danger", INFO: "text-success", WARN: "text-warning", WARNING: "text-warning", TRACE: "text-info", DEBUG: "text-info" })[level.toUpperCase()] || "text-secondary";
  const bytes = value => value < 1024 ? `${value} B` : value < 1048576 ? `${(value / 1024).toFixed(1)} KB` : `${(value / 1048576).toFixed(1)} MB`;
  async function get(endpoint, query) {
    request?.abort();
    request = new AbortController();
    const response = await fetch(`${base}${endpoint}${query ? `?${query}` : ""}`, { signal: request.signal, headers: { Accept: "application/json" } });
    const result = await response.json();
    if (!response.ok) throw new Error(result.message || "No se pudo cargar el log");
    return result;
  }
  function error(cause) {
    if (cause.name === "AbortError") return;
    $("error").textContent = cause.message;
    $("error").hidden = false;
    $("status").textContent = "No se pudo actualizar";
  }
  function options(id, values) {
    const select = $(id);
    const value = select.value;
    select.replaceChildren(new Option(id === "level" ? "Todos los niveles" : "Todos los orígenes", ""));
    for (const item of values) select.add(new Option(item, item));
    if (value && !values.includes(value)) select.add(new Option(value, value));
    select.value = value;
  }
  async function files() {
    $("error").hidden = true;
    $("status").textContent = "Buscando archivos…";
    try {
      const result = await get("/api/files");
      $("files").replaceChildren();
      $("file-count").textContent = result.files.length;
      $("status").textContent = `${result.files.length} ${result.files.length === 1 ? "archivo disponible" : "archivos disponibles"}`;
      $("empty").hidden = result.files.length > 0;
      for (const file of result.files) {
        const link = node("a", undefined, "card card-body d-flex flex-row flex-wrap align-items-center gap-3 text-decoration-none");
        link.href = `${base}/view?${new URLSearchParams({ file: file.name })}`;
        const icon = node("span", "\u21b3", "fs-3 text-success");
        const content = node("div", undefined, "flex-grow-1 text-break");
        content.append(node("h2", file.name, "h6 mb-1"), node("p", `${bytes(file.size)} · Modificado ${new Date(file.modifiedAt).toLocaleString()}`, "small text-secondary mb-0"));
        link.append(icon, content, node("span", "Abrir \u2192", "small"));
        $("files").append(link);
      }
    } catch (cause) { error(cause); }
  }
  function filterTransaction(txId) {
    $("txId").value = txId;
    restart();
    $("txId").focus();
  }
  function renderSummary(result) {
    const levels = [...new Set(["ERROR", "INFO", "TRACE", ...result.facets.levels])];
    $("level-summary").replaceChildren(...levels.map(level => {
      const button = node("button", undefined, `card card-body log-metric btn btn-outline-secondary w-100 h-100 text-start ${levelColor(level)}`);
      button.type = "button";
      button.dataset.level = level;
      button.classList.toggle("active", $("level").value === level);
      button.setAttribute("aria-pressed", String($("level").value === level));
      button.append(node("span", level, "d-block small"), node("strong", (result.summary.byLevel[level] || 0).toLocaleString(), "d-block fs-4"));
      button.title = `Filtrar por ${level}`;
      button.addEventListener("click", () => {
        const value = $("level").value === level ? "" : level;
        if (value && ![...$("level").options].some(option => option.value === value)) {
          $("level").add(new Option(level, level));
        }
        $("level").value = value;
        restart();
      });
      const column = node("div", undefined, "col");
      column.append(button);
      return column;
    }));
    $("tx-total").textContent = result.summary.transactions.toLocaleString();
    $("tx-unassigned").textContent = `${result.summary.withoutTxId.toLocaleString()} entradas sin txId`;
    renderTransactions();
  }
  function renderTransactions() {
    if (!metadata) return;
    const search = $("tx-search").value.trim().toLowerCase();
    const onlyErrors = $("tx-errors-only").checked;
    const transactions = metadata.transactions.filter(transaction => (
      (!search || transaction.txId.toLowerCase().includes(search)) && (!onlyErrors || transaction.errorCount > 0)
    ));
    $("tx-list").replaceChildren(...transactions.slice(0, transactionLimit).map(transaction => {
      const button = node("button", undefined, "list-group-item list-group-item-action text-start");
      button.type = "button";
      button.title = transaction.txId;
      button.dataset.txId = transaction.txId;
      button.classList.toggle("active", transaction.txId.toLowerCase() === $("txId").value.toLowerCase());
      button.setAttribute("aria-pressed", String(transaction.txId.toLowerCase() === $("txId").value.toLowerCase()));
      const details = node("span", undefined, "d-flex flex-wrap justify-content-between gap-2 small text-secondary mt-1");
      details.append(node("span", `${transaction.count} ${transaction.count === 1 ? "entrada" : "entradas"}`));
      if (transaction.errorCount) details.append(node("span", `${transaction.errorCount} ${transaction.errorCount === 1 ? "error" : "errores"}`, "text-danger"));
      button.append(node("code", transaction.txId, "d-block text-break"), details);
      if (transaction.timestamp) button.append(node("small", transaction.timestamp, "d-block text-secondary mt-1"));
      button.addEventListener("click", () => filterTransaction(transaction.txId));
      return button;
    }));
    $("tx-none").hidden = transactions.length > 0;
    $("tx-more").hidden = transactions.length <= transactionLimit;
    $("tx-shown").textContent = `${Math.min(transactionLimit, transactions.length)} / ${transactions.length}`;
  }
  function render(entry) {
    const tr = node("tr");
    tr.append(node("td", entry.line, "text-secondary small"));
    tr.append(node("td", entry.timestamp || "—", "text-nowrap small"));
    const level = node("td");
    level.append(node("span", entry.level, `small fw-semibold text-nowrap rounded px-2 py-1 bg-secondary-subtle ${levelColor(entry.level)}`));
    const source = node("td");
    source.append(node("span", entry.source, "small fw-semibold text-nowrap"));
    if (entry.scope) source.append(node("small", entry.scope, "d-block small text-secondary text-nowrap"));
    const tx = node("td");
    if (entry.txId) {
      const button = node("button", entry.txId, "btn btn-link btn-sm p-0 text-start text-nowrap font-monospace text-decoration-none");
      button.title = entry.txId + " - " + "Ver todas las entradas de esta transacción";
      button.addEventListener("click", () => filterTransaction(entry.txId));
      tx.append(button);
    } else { tx.append(node("span", "—", "text-secondary")); }
    const message = node("td", undefined, "text-break font-monospace small");
    const details = node("details");
    details.open = $("expand").checked;
    const summary = node("summary", entry.message.split("\n")[0]);
    details.append(summary, node("pre", entry.raw, "text-wrap text-break border rounded p-2 mt-2 mb-0"));
    message.append(details);
    const duration = node("td", typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs)
      ? `${entry.durationMs.toLocaleString("es", { maximumFractionDigits: 3 })} ms` : "—",
    "text-end text-nowrap font-monospace small");
    tr.append(level, source, tx, duration, message);
    return tr;
  }
  async function entries() {
    $("error").hidden = true;
    $("status").textContent = "Leyendo archivo…";
    const query = new URLSearchParams({ file });
    for (const field of ["level", "source", "txId", "text"]) if ($(field).value) query.set(field, $(field).value);
    const address = new URLSearchParams(query);
    if (cursor !== null) query.set("before", cursor);
    window.history.replaceState(null, "", `${location.pathname}?${address}`);
    try {
      const result = await get("/api/entries", query);
      metadata = result;
      nextCursor = result.nextCursor;
      options("level", result.facets.levels);
      options("source", result.facets.sources);
      renderSummary(result);
      $("entries").replaceChildren(...result.entries.map(render));
      $("total").textContent = result.total.toLocaleString();
      $("matched").textContent = result.matched.toLocaleString();
      $("file-size").textContent = bytes(result.file.size);
      $("file-updated").textContent = new Date(result.file.modifiedAt).toLocaleString();
      $("empty").hidden = result.entries.length > 0;
      $("status").textContent = `${result.entries.length} entradas · Más recientes primero`;
      $("older").disabled = nextCursor === null;
      $("newer").disabled = history.length === 0;
      $("page-number").textContent = `Página ${history.length + 1}`;
      $("active-tx").hidden = !$("txId").value;
      $("active-tx-value").textContent = $("txId").value;
    } catch (cause) { error(cause); }
  }
  function restart() {
    clearTimeout(timer);
    cursor = null;
    history.length = 0;
    entries();
  }
  $("refresh").addEventListener("click", () => page === "files" ? files() : restart());
  if (page === "files") { files(); return; }
  if (window.matchMedia("(max-width: 1199.98px)").matches) $("tx-panel").open = false;
  for (const id of ["tx-search", "tx-errors-only"]) $(id).addEventListener(id === "tx-search" ? "input" : "change", () => {
    transactionLimit = 100;
    renderTransactions();
  });
  $("tx-more").addEventListener("click", () => { transactionLimit += 100; renderTransactions(); });
  $("filename").textContent = file;
  for (const field of ["level", "source", "txId", "text"]) {
    const isSelect = field === "level" || field === "source";
    const value = params.get(field) || "";
    if (isSelect && value) $(field).add(new Option(value, value));
    $(field).value = value;
    $(field).addEventListener(isSelect ? "change" : "input", () => {
      clearTimeout(timer);
      timer = setTimeout(restart, isSelect ? 0 : 300);
    });
  }
  $("filters").addEventListener("submit", event => { event.preventDefault(); clearTimeout(timer); restart(); });
  $("clear").addEventListener("click", () => {
    clearTimeout(timer);
    for (const field of ["level", "source", "txId", "text"]) $(field).value = "";
    restart();
  });
  $("clear-tx").addEventListener("click", () => filterTransaction(""));
  $("copy-tx").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("txId").value);
      $("copy-tx").textContent = "Copiado";
      setTimeout(() => { $("copy-tx").textContent = "Copiar txId"; }, 1500);
    } catch { $("status").textContent = "Selecciona el txId para copiarlo"; }
  });
  $("older").addEventListener("click", () => {
    if (nextCursor === null) return;
    history.push(cursor);
    cursor = nextCursor;
    entries();
  });
  $("newer").addEventListener("click", () => { cursor = history.pop() ?? null; entries(); });
  $("expand").addEventListener("change", event => {
    for (const details of $("entries").querySelectorAll("details")) details.open = event.target.checked;
  });
  $("download").addEventListener("click", () => {
    if (!metadata) return;
    const blob = new Blob([metadata.entries.map(entry => entry.raw).reverse().join("\n")], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = node("a");
    link.href = url;
    link.download = `filtrado-${file}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  entries();
}

/** Standalone Express router: the host chooses its mount point and authorization. */
function createLogViewer(options = {}) {
  const reader = createLogReader(options);
  const pageSize = options.pageSize ?? 200;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 500) throw new TypeError("pageSize debe estar entre 1 y 500");
  const router = express.Router();
  router.use((req, res, next) => {
    req[Symbol.for("api-kit.log-viewer.request")] = true;
    res.set("Cache-Control", "no-store");
    next();
  });
  router.get("/assets/viewer.css", (_req, res) => res.type("css").send(stylesheet));
  router.get("/assets/bootstrap.min.css", (_req, res) => res.type("css").send(bootstrapStylesheet));
  router.get("/assets/viewer.js", (_req, res) => res.type("js").send(`(${viewerBrowser.toString()})();`));
  router.get("/", (req, res) => res.type("html").send(renderPage(req.baseUrl, "files")));
  router.get("/view", (req, res) => res.type("html").send(renderPage(req.baseUrl, "view")));
  router.get("/api/files", async (_req, res) => res.json({ files: await reader.files() }));
  router.get("/api/entries", async (req, res) => {
    const file = stringQuery(req.query, "file");
    const level = stringQuery(req.query, "level");
    const source = stringQuery(req.query, "source");
    const txId = stringQuery(req.query, "txId");
    const text = stringQuery(req.query, "text");
    const before = numberQuery(req.query, "before");
    const limit = numberQuery(req.query, "limit", 500) ?? pageSize;
    res.json(await reader.entries(file, { level, source, txId, text, before, limit }));
  });
  router.use((error, _req, res, _next) => {
    const status = error instanceof LogFileError ? error.status : error.code === "ENOENT" ? 404 : error.code === "EACCES" ? 403 : 500;
    const message = error instanceof LogFileError ? error.message : status === 404 ? "Archivo o directorio no encontrado" : status === 403 ? "No se puede leer el archivo" : "No se pudo leer el log";
    res.status(status).json({ ok: false, message });
  });
  return router;
}

function stringQuery(query, key) {
  const value = query[key];
  if (value === undefined) return "";
  if (typeof value !== "string" || value.length > 512) throw new LogFileError(`Filtro ${key} no valido`, 400);
  return value;
}
function numberQuery(query, key, max = Number.MAX_SAFE_INTEGER) {
  if (query[key] === undefined) return undefined;
  const value = stringQuery(query, key);
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1 || number > max) throw new LogFileError(`Filtro ${key} no valido`, 400);
  return number;
}

class ConflictError extends AppError {
  constructor(message = "Conflicto", { cause = null } = {}) {
    super(message, { status: 409, code: "CONFLICT", cause });
  }
}

class AuthRequiredError extends AppError {
  constructor(message = "Autenticacion requerida", { cause = null, headers = null } = {}) {
    super(message, { status: 401, code: "AUTH_REQUIRED", cause });
    this.headers = headers;
  }
}

class InternalError extends AppError {
  constructor(message = "Error interno", { cause = null } = {}) {
    super(message, { status: 500, code: "INTERNAL_ERROR", cause });
  }
}

export { AppError, AuthRequiredError, BaseModel, BaseModule, BaseRouter, BaseService, ConfigError, ConflictError, ForbiddenError, InternalError, NotFoundError, RouteRegistry, ValidationError, createApi, createExportPdfTemplate, createLogViewer, defineResource, getContext, list, log, ok, parseLogLine, requestLogger, runWithContext, setLogging, version };
//# sourceMappingURL=api-server.js.map
