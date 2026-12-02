import yep from "yep";
import { Model, DataTypes } from "seq";
import { schemaValidationTransaction } from "../base/nested-schema-validation.js";
import { tenantAttribute } from "../context/tenant-context.js";
import { ConfigError } from "../errors/config-error.js";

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

export function defineResource(definition = {}) {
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

export function configureResourceTenant(resource, tenant) {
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






