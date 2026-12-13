// Declarative resources used by the fuzz suites. Each call returns a fresh definition so
// models from one harness never leak into another one.

export function productosModule() {
  return {
    name: "productos",
    modelName: "Producto",
    tableName: "fuzz_productos",
    timestamps: false,
    attributes: {
      id: { type: "integer", primaryKey: true, autoIncrement: true },
      codigo: { type: "string", allowNull: false, unique: true, maxLength: 20, pattern: "^[A-Z0-9-]+$" },
      descripcion: { type: "string", allowNull: false },
      precio: { type: "decimal", precision: 12, scale: 2, allowNull: false, min: 0 },
      activo: { type: "boolean", defaultValue: true },
      creado: { type: "date" },
    },
  };
}

export function ventasModule() {
  return {
    name: "ventas",
    modelName: "Venta",
    tableName: "fuzz_ventas",
    timestamps: false,
    attributes: {
      id: { type: "integer", primaryKey: true, autoIncrement: true },
      cliente: { type: "string", allowNull: false },
      fecha: { type: "date" },
      total: { type: "decimal", precision: 12, scale: 2, allowNull: false, defaultValue: 0 },
    },
    details: [
      {
        name: "items",
        modelName: "VentaItem",
        tableName: "fuzz_venta_items",
        foreignKey: "ventaId",
        attributes: {
          id: { type: "integer", primaryKey: true, autoIncrement: true },
          ventaId: { type: "integer", allowNull: false, create: false, update: false },
          producto: { type: "string", allowNull: false },
          cantidad: { type: "integer", allowNull: false, min: 1 },
          precio: { type: "decimal", precision: 12, scale: 2, allowNull: false, min: 0 },
        },
      },
      {
        name: "cobros",
        modelName: "VentaCobro",
        tableName: "fuzz_venta_cobros",
        foreignKey: "ventaId",
        attributes: {
          id: { type: "integer", primaryKey: true, autoIncrement: true },
          ventaId: { type: "integer", allowNull: false, create: false, update: false },
          medio: { type: "string", allowNull: false },
          monto: { type: "decimal", precision: 12, scale: 2, allowNull: false, min: 0 },
        },
      },
    ],
  };
}

export function listasModule() {
  return {
    name: "listas",
    modelName: "ListaPrecio",
    tableName: "fuzz_listas",
    timestamps: false,
    attributes: {
      codListaPrecio: { type: "string", primaryKey: true },
      descripcion: { type: "string" },
    },
    details: [
      {
        name: "detalles",
        modelName: "ListaPrecioDetalle",
        tableName: "fuzz_lista_detalles",
        foreignKey: "codListaPrecio",
        attributes: {
          codListaPrecio: { type: "string", primaryKey: true, allowNull: false },
          codArticulo: { type: "string", primaryKey: true, allowNull: false },
          precio: { type: "number", allowNull: false },
        },
      },
    ],
  };
}

export function movimientosModule() {
  return {
    name: "movimientos",
    modelName: "Movimiento",
    tableName: "fuzz_movimientos",
    timestamps: false,
    attributes: {
      codSucursal: { type: "string", primaryKey: true },
      codArticulo: { type: "string", primaryKey: true },
      cantidad: { type: "integer", allowNull: false, min: 1 },
    },
  };
}

export function listasMultiModule() {
  return {
    name: "listasMulti",
    modelName: "ListaMulti",
    tableName: "fuzz_listas_multi",
    timestamps: false,
    attributes: {
      codListaPrecio: { type: "string", primaryKey: true },
      descripcion: { type: "string" },
    },
    details: [
      {
        name: "detalles",
        modelName: "ListaMultiDetalle",
        tableName: "fuzz_lista_multi_detalles",
        foreignKey: "codListaPrecio",
        attributes: {
          codListaPrecio: { type: "string", primaryKey: true, allowNull: false },
          codArticulo: { type: "string", primaryKey: true, allowNull: false },
          temporada: { type: "string", primaryKey: true, allowNull: false },
          precio: { type: "number", allowNull: false },
        },
      },
    ],
  };
}

export function modelFor(harness, name) {
  return harness.api.services.get(name).model;
}

export function detailModelFor(harness, name, detail) {
  const association = modelFor(harness, name).getAssociationIncludes().find((item) => item.as === detail);
  return association.model;
}

// Mirrors tests/auth.test.js: admin/1234 with one role and the given permissions.
export async function seedIam(models, permissions) {
  const user = await models.users.create({ id: "admin", password: "1234", name: "Admin", email: "admin@fuzz.test", active: true });
  const role = await models.roles.create({ role: "admin", active: true });
  await models.usersRoles.create({ userId: user.get("id"), roleId: role.get("id"), active: true });

  for (const permissionName of permissions) {
    const permission = await models.permissions.create({ permission: permissionName, active: true });
    await models.rolesPermissions.create({ roleId: role.get("id"), permissionId: permission.get("id"), active: true });
  }
}

export async function seedProductos(harness, rows) {
  const model = modelFor(harness, "productos");
  for (const row of rows) await model.create(row);
  return model;
}

export async function seedListas(harness, rows, details = []) {
  const model = modelFor(harness, "listas");
  const detail = detailModelFor(harness, "listas", "detalles");
  for (const row of rows) await model.create(row);
  for (const row of details) await detail.create(row);
  return { model, detail };
}
