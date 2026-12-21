import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import yep from "yep";
import { Op } from "seq";
import { createTestSeq } from "./helpers/seq.js";
import { BaseService, defineResource, NotFoundError, ValidationError, getContext, runWithContext } from "../src/server/index.js";
import { createExpressRequestContext } from "../src/server/context/express-context.js";

it("compares date components of composite update keys by instant and rejects actual key changes", async () => {
  const key = { fecInv: "2026-11-30T03:00:00.000Z", codBien: "AB01" };
  let writes = 0;
  const model = {
    primaryKeyAttribute: "fecInv", primaryKeyAttributes: ["fecInv", "codBien"],
    rawAttributes: { fecInv: { type: "date" }, codBien: { type: "string" } },
    getAssociationIncludes: () => [],
    async update(_data, { where }) {
      writes++;
      assert.equal(where.fecInv.getTime(), Date.parse(key.fecInv));
      assert.equal(where.codBien, key.codBien);
    },
    async findByPk() { return { ...key, codSucursal: "03" }; },
  };
  const service = new BaseService({ model, schemas: {
    update: yep.fromJsonSchema({ type: "object", properties: { codSucursal: { type: "string" } } }),
  } });
  for (const fecInv of [key.fecInv, "2026-11-30T00:00:00.000-03:00", new Date(key.fecInv), "2026-11-30_00.00.00.000-0300"]) {
    const result = await service.update({ params: { id: { ...key, fecInv: "2026-11-30_00.00.00.000-0300" } }, body: { ...key, fecInv, codSucursal: "03" } });
    assert.equal(result.data.codSucursal, "03");
  }
  assert.equal(writes, 4);
  for (const changed of [{ fecInv: "2026-11-30T03:00:00.001Z" }, { codBien: "AB02" }]) {
    await assert.rejects(service.update({ params: { id: key }, body: { ...key, ...changed } }), /No se puede modificar la clave primaria/);
    assert.equal(writes, 4, "Changed keys must be rejected before touching the model");
  }
});

describe("BaseService list filters", () => {
  let service;

  beforeEach(async () => {
    const productResource = defineResource({
      modelName: "Product",
      tableName: "products",
      timestamps: false,
      attributes: {
        id: { type: "integer", primaryKey: true, autoIncrement: true },
        name: { type: "string", allowNull: false },
        email: { type: "string", allowNull: false, unique: true },
        price: { type: "decimal", precision: 12, scale: 2, allowNull: false },
        active: { type: "boolean", defaultValue: true },
        created_at: { type: "string" },
      },
    });

    const seq = createTestSeq({ models: [productResource.model], logging: false });
    await seq.authenticate();
    await seq.init();
    await seq.sync({ force: true });

    await productResource.model.create({ name: "Basic", email: "basic@test.com", price: 10, active: true, created_at: "2026-01-01" });
    await productResource.model.create({ name: "Plus", email: "plus@test.com", price: 20, active: true, created_at: "2026-06-01" });
    await productResource.model.create({ name: "Legacy", email: "legacy@test.com", price: 30, active: false, created_at: "2025-01-01" });

    service = new BaseService({
      model: productResource.model,
      schemas: productResource.schemas,
      config: { resource: productResource },
    });
  });

  it("keeps plain query filters as typed equality", async () => {
    const result = await service.list({ query: { active: "true" } });

    assert.equal(result.pagination.total, 2);
    assert.deepEqual(result.data.map((item) => item.name), ["Basic", "Plus"]);
  });

  it("accepts only a native Seq where with OR and nested AND groups", async () => {
    const where = { [Op.or]: [
      { name: "Basic" },
      { [Op.and]: [{ active: false }, { price: { [Op.gte]: 30 } }] },
    ] };
    const result = await service.list({ where });
    assert.deepEqual(result.data.map(row => row.name), ["Basic", "Legacy"]);
    assert.equal(result.pagination.total, 2);
    assert.equal(result.pagination.limit, 100);
  });

  it("ANDs query and native where without overriding filters, including conflicts on one attribute", async () => {
    const where = { [Op.or]: [{ name: "Basic" }, { name: "Legacy" }] };
    const result = await service.list({ query: { active: "true" }, where });
    assert.deepEqual(result.data.map(row => row.name), ["Basic"]);
    assert.equal(result.pagination.total, 1);
    const conflict = await service.list({ query: { active: "true" }, where: { active: false } });
    assert.deepEqual(conflict.data, []);
    assert.equal(conflict.pagination.total, 0);
    await assert.rejects(service.list({ query: { price: "invalid" }, where }), { name: "ValidationError" });
  });

  it("counts and paginates the restricted rows using the active transaction", async () => {
    const where = { [Op.or]: [{ name: "Basic" }, { name: "Plus" }] };
    const result = await service.model.seq.transaction(async transaction => {
      const result = await service.list({ where, query: { page: "2", limit: "1" }, transaction });
      return result;
    });
    assert.deepEqual(result.data.map(row => row.name), ["Plus"]);
    assert.equal(result.pagination.total, 2);
    assert.equal(result.pagination.pages, 2);
    assert.equal(result.pagination.offset, 1);
  });

  it("defaults to 100 records per page without maxSize or limit", async () => {
    const result = await service.list();

    assert.equal(result.pagination.limit, 100);
    assert.equal(result.pagination.pages, 1);
    assert.equal(result.data.length, 3);
  });

  it("uses configured maxSize as the default and maximum page size", async () => {
    service.config.maxSize = 2;

    for (const query of [{}, { limit: "100" }]) {
      const result = await service.list({ query });

      assert.equal(result.pagination.limit, 2);
      assert.equal(result.pagination.pages, 2);
      assert.equal(result.data.length, 2);
    }
  });

  it("returns limit and offset pagination metadata", async () => {
    const result = await service.list({ query: { page: "2", limit: "1" } });

    assert.equal(result.pagination.page, 2);
    assert.equal(result.pagination.limit, 1);
    assert.equal(result.pagination.offset, 1);
    assert.equal(result.pagination.total, 3);
    assert.equal(result.pagination.pages, 3);
  });

  it("adds pagination links when baseUrl is available", async () => {
    const result = await runInRequestContext({
      originalUrl: "/api/products?page=2&limit=1&active=true",
    }, () => service.list({
      query: { page: "2", limit: "1", active: "true" },
    }));

    assert.deepEqual(result.pagination.links, {
      self: "http://localhost/api/products?page=2&limit=1&active=true",
      next: false,
      prev: "http://localhost/api/products?page=1&limit=1&active=true",
    });
  });

  it("does not accept a user identity from request headers", async () => {
    const audit = await runInRequestContext({
      headers: { "x-user-id": "spoofed", "x-usuario-id": "also-spoofed" },
    }, () => getContext().audit);

    assert.equal(audit.userId, null);
  });

  it("maps greater and less operators", async () => {
    const result = await service.list({ query: { "price[mayor]": "10", "price[menor]": "30" } });

    assert.equal(result.pagination.total, 1);
    assert.equal(result.data[0].name, "Plus");
  });

  it("maps between operator", async () => {
    const result = await service.list({ query: { "price[between]": "10,20" } });

    assert.equal(result.pagination.total, 2);
    assert.deepEqual(result.data.map((item) => item.name), ["Basic", "Plus"]);
  });

  it("maps in operator", async () => {
    const result = await service.list({ query: { "name[in]": "Basic,Legacy" } });

    assert.equal(result.pagination.total, 2);
    assert.deepEqual(result.data.map((item) => item.name), ["Basic", "Legacy"]);
  });

  it("casts in operator values by field type", async () => {
    const result = await service.list({ query: { "price[in]": "10,30" } });

    assert.equal(result.pagination.total, 2);
    assert.deepEqual(result.data.map((item) => item.name), ["Basic", "Legacy"]);
  });

  it("filters correctly with snake_case attributes and operators", async () => {
    const result = await service.list({ query: { "created_at[gte]": "2026-01-01" } });

    assert.equal(result.pagination.total, 2);
    assert.deepEqual(result.data.map((item) => item.name), ["Basic", "Plus"]);
  });

  /*it("maps nested query parser operator objects", async () => {
    const result = await service.list({ query: { price: { mayor: "10", menor: "30" } } });

    assert.equal(result.pagination.total, 1);
    assert.equal(result.data[0].name, "Plus");
  });*/

  it("updates boolean false values", async () => {
    const result = await service.update({
      params: { id: 1 },
      body: { name: "Basic updated", active: false },
    });

    assert.equal(result.data.name, "Basic updated");
    assert.equal(result.data.active, false);
  });

  it("updates a record partially without requiring every field", async () => {
    const result = await service.update({
      params: { id: 1 },
      body: { name: "Basic renamed" },
    });

    assert.equal(result.data.name, "Basic renamed");
    assert.equal(result.data.email, "basic@test.com");
    assert.equal(Number(result.data.price), 10);
    assert.equal(result.data.active, true);
  });

  it("omits autoincrement primary key values from create bodies", async () => {
    const result = await service.create({
      body: { id: 99, name: "Generated", email: "generated@test.com", price: 50 },
    });

    assert.notEqual(result.data.id, 99);
    assert.equal(result.data.name, "Generated");
  });

  it("keeps non autoincrement primary key values in create bodies", async () => {
    const skuResource = defineResource({
      modelName: "CreateSku",
      tableName: "create_skus",
      timestamps: false,
      attributes: {
        id: { type: "string", primaryKey: true },
        name: { type: "string", allowNull: false },
      },
    });

    const seq = createTestSeq({ models: [skuResource.model], logging: false });
    await seq.authenticate();
    await seq.init();
    await seq.sync({ force: true });

    const skuService = new BaseService({
      model: skuResource.model,
      schemas: skuResource.schemas,
      config: { resource: skuResource },
    });

    const result = await skuService.create({
      body: { id: "SKU-1", name: "Created" },
    });

    assert.equal(result.data.id, "SKU-1");
    assert.equal(result.data.name, "Created");
  });

  it("omits primary key values from update bodies by default", async () => {
    const result = await service.update({
      params: { id: 1 },
      body: { id: 99, name: "Basic with ignored id" },
    });

    assert.equal(result.data.id, 1);
    assert.equal(result.data.name, "Basic with ignored id");
  });

  it("omits update false fields from update bodies", async () => {
    const skuResource = defineResource({
      modelName: "Sku",
      tableName: "skus",
      timestamps: false,
      attributes: {
        id: { type: "string", primaryKey: true, update: false },
        name: { type: "string", allowNull: false },
      },
    });

    const seq = createTestSeq({ models: [skuResource.model], logging: false });
    await seq.authenticate();
    await seq.init();
    await seq.sync({ force: true });

    await skuResource.model.create({ id: "SKU-1", name: "Original" });
    const skuService = new BaseService({
      model: skuResource.model,
      schemas: skuResource.schemas,
      config: { resource: skuResource },
    });

    const result = await skuService.update({
      params: { id: "SKU-1" },
      body: { id: "SKU-2", name: "Renamed" },
    });

    assert.equal(result.data.id, "SKU-1");
    assert.equal(result.data.name, "Renamed");
    assert.equal(await skuResource.model.findByPk("SKU-2"), null);
  });

  it("allows primary key updates when the attribute declares update true", async () => {
    const skuResource = defineResource({
      modelName: "MutableSku",
      tableName: "mutable_skus",
      timestamps: false,
      attributes: {
        id: { type: "string", primaryKey: true, update: true },
        name: { type: "string", allowNull: false },
      },
    });

    const seq = createTestSeq({ models: [skuResource.model], logging: false });
    await seq.authenticate();
    await seq.init();
    await seq.sync({ force: true });

    await skuResource.model.create({ id: "SKU-1", name: "Original" });
    const skuService = new BaseService({
      model: skuResource.model,
      schemas: skuResource.schemas,
      config: { resource: skuResource },
    });

    const result = await skuService.update({
      params: { id: "SKU-1" },
      body: { id: "SKU-2", name: "Renamed" },
    });

    assert.equal(result.data.id, "SKU-2");
    assert.equal(result.data.name, "Renamed");
    assert.equal(await skuResource.model.findByPk("SKU-1"), null);
    assert.equal((await skuResource.model.findByPk("SKU-2")).get("name"), "Renamed");
  });

  it("validates date strings through yep schemas", async () => {
    const taskResource = defineResource({
      modelName: "Task",
      tableName: "tasks",
      timestamps: false,
      attributes: {
        id: { type: "integer", primaryKey: true, autoIncrement: true },
        name: { type: "string", allowNull: false },
        dueAt: { type: "date", allowNull: false },
      },
    });

    const seq = createTestSeq({ models: [taskResource.model], logging: false });
    await seq.authenticate();
    await seq.init();
    await seq.sync({ force: true });

    const taskService = new BaseService({
      model: taskResource.model,
      schemas: taskResource.schemas,
      config: { resource: taskResource },
    });

    const result = await taskService.create({
      body: { name: "Release", dueAt: "2026-07-28T10:00:00.000Z" },
    });

    assert.equal(result.data.name, "Release");
    assert.equal(new Date(result.data.dueAt).toISOString(), "2026-07-28T10:00:00.000Z");
  });

  it("ignores unknown update body fields through the update schema", async () => {
    const result = await service.update({ params: { id: 1 }, body: { name: "Basic updated", activo: false } });

    assert.equal(result.data.name, "Basic updated");
    assert.equal(result.data.active, true);
  });

  it("rejects invalid typed filter values", async () => {
    await assert.rejects(
      () => service.list({ query: { "price[mayor]": "x" } }),
      (error) => error.name === "ValidationError" && error.message === "Price debe ser de tipo number",
    );
  });

  it("rejects invalid typed in filter values", async () => {
    await assert.rejects(
      () => service.list({ query: { "price[in]": "10,x" } }),
      (error) => error.name === "ValidationError" && error.message === "Price debe ser de tipo number",
    );
  });

  it("rejects range operators for boolean fields", async () => {
    await assert.rejects(
      () => service.list({ query: { "active[mayor]": "false" } }),
      (error) => error instanceof ValidationError && error.message === 'Filtro "active" no soporta operador "mayor"',
    );
  });

  it("validates unique values before reaching the database", async () => {
    await assert.rejects(
      () => service.create({ body: { name: "Duplicate", email: "basic@test.com", price: 40 } }),
      (error) => {
        assert.equal(error.status, 400);
        assert.equal(error.code, "VALIDATION_ERROR");
        assert.deepEqual(error.errors, { email: "Ya existe un registro con este valor" });
        return true;
      },
    );
  });
});

function runInRequestContext(reqOverrides, callback) {
  const req = {
    headers: {},
    ip: "127.0.0.1",
    protocol: "http",
    originalUrl: "/",
    socket: {},
    get(name) {
      return name.toLowerCase() === "host" ? "localhost" : undefined;
    },
    ...reqOverrides,
  };

  return runWithContext(createExpressRequestContext(req), callback);
}

describe("BaseService details", () => {
  let seq;
  let ventaResource;
  let itemResource;
  let cobroResource;
  let service;

  beforeEach(async () => {
    if (typeof yep.string().detallePermitidoTest !== "function") {
      yep.addTest("detallePermitidoTest", (value) => value !== "Prohibido");
    }
    ventaResource = defineResource({
      modelName: "Venta",
      tableName: "ventas",
      timestamps: false,
      attributes: {
        id: { type: "integer", primaryKey: true, autoIncrement: true },
        cliente: { type: "string", allowNull: false },
        total: { type: "decimal", precision: 12, scale: 2, allowNull: false, defaultValue: 0 },
      },
    });

    itemResource = defineResource({
      modelName: "VentaItem",
      tableName: "venta_items",
      timestamps: false,
      attributes: {
        id: { type: "integer", primaryKey: true, autoIncrement: true },
        ventaId: { type: "integer", allowNull: false },
        producto: { type: "string", allowNull: false, regexp: "^[A-Za-z ]+$", detallePermitidoTest: true },
        cantidad: { type: "integer", allowNull: false, min: 1 },
      },
    });

    cobroResource = defineResource({
      modelName: "VentaCobro",
      tableName: "venta_cobros",
      timestamps: false,
      attributes: {
        id: { type: "integer", primaryKey: true, autoIncrement: true },
        ventaId: { type: "integer", allowNull: false },
        medio: { type: "string", allowNull: false, unique: true },
        monto: { type: "decimal", precision: 12, scale: 2, allowNull: false },
      },
    });

    ventaResource.model.hasMany(itemResource.model, { as: "items", foreignKey: "ventaId" });
    itemResource.model.belongsTo(ventaResource.model, { as: "venta", foreignKey: "ventaId" });
    ventaResource.model.hasMany(cobroResource.model, { as: "cobros", foreignKey: "ventaId" });
    cobroResource.model.belongsTo(ventaResource.model, { as: "venta", foreignKey: "ventaId" });

    seq = createTestSeq({ models: [ventaResource.model, itemResource.model, cobroResource.model], logging: false });
    await seq.authenticate();
    await seq.init();
    await seq.sync({ force: true });

    service = new BaseService({
      model: ventaResource.model,
      schemas: ventaResource.schemas,
      seq,
      config: {
        resource: ventaResource,
        details: {
          items: { association: "items" },
          cobros: { association: "cobros" },
        },
      },
    });
  });

  it("creates a master record with multiple details in one call", async () => {
    const result = await service.create({
      body: {
        cliente: "Ana",
        total: 150,
        items: [
          { producto: "Mouse", cantidad: 1 },
          { producto: "Teclado", cantidad: 2 },
        ],
        cobros: [{ medio: "efectivo", monto: 150 }],
      },
    });

    assert.equal(result.data.cliente, "Ana");
    assert.equal(result.data.items.length, 2);
    assert.equal(result.data.cobros.length, 1);
    assert.equal(result.data.items[0].ventaId, result.data.id);
    assert.equal(await itemResource.model.count(), 2);
    assert.equal(await cobroResource.model.count(), 1);
  });

  for (const operation of ["create", "update"]) {
    for (const location of ["master", "detail"]) {
      it(`filters unknown ${location} fields through Yep during nested ${operation}`, async () => {
        const existing = operation === "update" ? await service.create({
          body: { cliente: "Original", items: [{ producto: "Mouse", cantidad: 1 }] },
        }) : null;
        const item = { producto: "Teclado", cantidad: "2", ...(location === "detail" && { desArticulo: "Display only" }) };
        const body = { cliente: "Ana", total: "150", items: [item], cobros: [{ medio: "efectivo", monto: "150" }],
          ...(location === "master" && { desArticulo: "Display only" }),
        };
        const result = await service[operation]({ body, ...(existing && { params: { id: existing.data.id } }) });
        assert.equal(result.data.cliente, "Ana");
        assert.equal(Object.hasOwn(result.data, "desArticulo"), false);
        assert.equal(result.data.items.length, 1);
        assert.equal(Object.hasOwn(result.data.items[0], "desArticulo"), false);
        assert.equal(result.data.items[0].cantidad, 2);
        assert.equal(result.data.items[0].ventaId, result.data.id);
        assert.equal(result.data.cobros.length, 1);
        const stored = await itemResource.model.findOne({ where: { ventaId: result.data.id }, plain: true });
        assert.equal(stored.producto, "Teclado");
        assert.equal(stored.cantidad, 2);
        assert.equal(Object.hasOwn(stored, "desArticulo"), false);
        assert.equal(await ventaResource.model.count(), 1);
        assert.equal(await itemResource.model.count(), 1);
        assert.equal(body.desArticulo ?? item.desArticulo, "Display only");
      });
    }
  }

  it("keeps Seq rejection of unknown attributes when bypassing the resource schema", async () => {
    await assert.rejects(() => ventaResource.model.create({ cliente: "Ana", desArticulo: "Unknown" }),
      { code: "SEQ_VALIDATION_UNKNOWN_ATTRIBUTE" });
    assert.equal(await ventaResource.model.count(), 0);
  });

  it("returns plain objects for included details when reloading a master record", async () => {
    const result = await service.create({
      body: {
        cliente: "Ana",
        total: 150,
        items: [{ producto: "Mouse", cantidad: 1 }],
      },
    });

    assert.equal(result.data.items[0].constructor.name, "Object");
    assert.equal(result.data.items[0].dataValues, undefined);
    assert.equal(result.data.items[0].producto, "Mouse");
    assert.equal(result.data.items[0].ventaId, result.data.id);
  });

  for (const [field, value] of [["cantidad", 0], ["producto", "Mouse!"], ["producto", "Prohibido"]]) {
    for (const operation of ["create", "update"]) {
      it(`validates nested ${field}=${value} during ${operation} and preserves database atomicity`, async () => {
        const existing = operation === "update" ? await service.create({
          body: { cliente: "Original", items: [{ producto: "Mouse", cantidad: 1 }] },
        }) : null;
        await assert.rejects(() => service[operation]({
          ...(existing && { params: { id: existing.data.id } }),
          body: {
            cliente: "Cambio",
            desArticulo: "Display only",
            items: [{ producto: "Teclado", cantidad: 2, desArticulo: "Display only" }, { producto: "Mouse", cantidad: 1, [field]: value }],
            cobros: [{ medio: "efectivo", monto: 100 }],
          },
        }), (error) => error.code === "VALIDATION_ERROR" && typeof error.errors?.VentaItem?.[field] === "string");
        assert.equal(await ventaResource.model.count(), existing ? 1 : 0);
        assert.equal(await itemResource.model.count(), existing ? 1 : 0);
        assert.equal(await cobroResource.model.count(), 0);
        if (existing) {
          const unchanged = await ventaResource.model.findByPk(existing.data.id, { plain: true });
          assert.equal(unchanged.cliente, "Original");
          const item = await itemResource.model.findOne({ plain: true });
          assert.equal(item.producto, "Mouse");
          assert.equal(item.cantidad, 1);
        }
      });
    }
  }

  it("uses normalized values from nested schemas and validates the assigned foreign key", async () => {
    const result = await service.create({ body: {
      cliente: "Ana", items: [{ producto: "Mouse", cantidad: "2" }],
    } });
    assert.equal(result.data.items[0].cantidad, 2);
    assert.equal(result.data.items[0].ventaId, result.data.id);
  });

  it("validates nested uniqueness using the active transaction", async () => {
    await assert.rejects(() => service.create({ body: {
      cliente: "Ana", cobros: [{ medio: "efectivo", monto: 1 }, { medio: "efectivo", monto: 2 }],
    } }), (error) => error.code === "VALIDATION_ERROR" && typeof error.errors?.VentaCobro?.medio === "string");
    assert.equal(await ventaResource.model.count(), 0);
    assert.equal(await cobroResource.model.count(), 0);
  });

  it("runs the actual detail schema once per child across repeated operations", async () => {
    const schema = itemResource.schemas.create;
    const validate = schema.validate.bind(schema);
    const validated = [];
    schema.validate = async (data) => {
      validated.push(data.producto);
      return validate(data);
    };
    await service.create({ body: { cliente: "Ana", items: [{ producto: "Mouse", cantidad: 1 }] } });
    await service.create({ body: { cliente: "Beto", items: [{ producto: "Teclado", cantidad: 1 }] } });
    assert.deepEqual(validated, ["Mouse", "Teclado"]);
  });

  it("rolls back the master when a detail fails its schema", async () => {
    await assert.rejects(
      () =>
        service.create({
          body: {
            cliente: "Ana",
            total: 150,
            items: [{ producto: "Mouse" }],
          },
        }),
      (error) =>
        error.name === "ValidationError" &&
        typeof error.errors?.VentaItem?.cantidad === "string",
    );

    assert.equal(await ventaResource.model.count(), 0);
    assert.equal(await itemResource.model.count(), 0);
  });

  it("replaces details on update using seq native include handling", async () => {
    const created = await service.create({
      body: {
        cliente: "Ana",
        total: 150,
        items: [
          { producto: "Mouse", cantidad: 1 },
          { producto: "Teclado", cantidad: 2 },
        ],
      },
    });

    const updated = await service.update({
      params: { id: created.data.id },
      body: {
        cliente: "Ana Maria",
        items: [
          { producto: "Mouse gamer", cantidad: 3 },
          { producto: "Monitor", cantidad: 1 },
        ],
      },
    });

    assert.equal(updated.data.cliente, "Ana Maria");
    assert.equal(updated.data.items.length, 2);
    assert.ok(updated.data.items.some((item) => item.producto === "Mouse gamer" && item.cantidad === 3));
    assert.ok(updated.data.items.some((item) => item.producto === "Monitor"));
    assert.equal(updated.data.items.some((item) => item.producto === "Teclado"), false);
    assert.equal(await itemResource.model.count(), 2);
  });

  it("creates replacement details on update without explicit foreign keys", async () => {
    service = new BaseService({
      model: ventaResource.model,
      schemas: ventaResource.schemas,
      seq,
      config: {
        resource: ventaResource,
        details: {
          items: { association: "items" },
        },
      },
    });

    const created = await service.create({
      body: {
        cliente: "Ana",
        total: 150,
        items: [
          { producto: "Mouse", cantidad: 1 },
          { producto: "Teclado", cantidad: 2 },
        ],
      },
    });

    const updated = await service.update({
      params: { id: created.data.id },
      body: {
        items: [{ producto: "Mouse", cantidad: 5 }],
      },
    });

    assert.equal(updated.data.items.length, 1);
    assert.equal(updated.data.items[0].cantidad, 5);
    assert.equal(updated.data.items[0].ventaId, created.data.id);
    assert.equal(await itemResource.model.count(), 1);
  });

  it("creates, updates, and removes individual details through seq methods", async () => {
    const created = await service.create({ body: { cliente: "Ana", total: 0 } });
    const detail = await service.createDetail({
      params: { id: created.data.id, detail: "items" },
      body: { ventaId: created.data.id, producto: "Mouse", cantidad: 1 },
    });

    assert.equal(detail.data.ventaId, created.data.id);

    const updated = await service.updateDetail({
      params: { id: created.data.id, detail: "items", detailId: detail.data.id },
      body: { producto: "Mouse", cantidad: 4 },
    });

    assert.equal(updated.data.cantidad, 4);
    assert.equal(await itemResource.model.count(), 1);

    await assert.rejects(
      () =>
        service.updateDetail({
          params: { id: created.data.id, detail: "items", detailId: 9999 },
          body: { producto: "Ghost", cantidad: 1 },
        }),
      NotFoundError,
    );
    assert.equal(await itemResource.model.count(), 1);

    const other = await service.create({ body: { cliente: "Beto", total: 0 } });
    await assert.rejects(
      () =>
        service.updateDetail({
          params: { id: other.data.id, detail: "items", detailId: detail.data.id },
          body: { producto: "Otro", cantidad: 2 },
        }),
      NotFoundError,
    );

    const removed = await service.removeDetail({
      params: { id: created.data.id, detail: "items", detailId: detail.data.id },
    });

    assert.equal(removed.data.producto, "Mouse");
    assert.equal(await itemResource.model.count(), 0);

    await assert.rejects(
      () =>
        service.removeDetail({
          params: { id: other.data.id, detail: "items", detailId: detail.data.id },
        }),
      NotFoundError,
    );
  });
});
