import { describe, it } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createHarness } from "./helpers/server.js";
import { listasModule, modelFor, productosModule, ventasModule } from "./helpers/fixtures.js";
import { assertAuthError, assertEnvelope } from "./helpers/invariants.js";
import { close, createRequest, encodeSegment, listen, queryString } from "./helpers/request.js";

// Seed with which both 500s were found and reduced to a single request.
const REGRESSION_SEED = 1234;

describe("fuzz / regression-seeds", () => {
  it(`seed=${REGRESSION_SEED}: detalle inexistente responde 404, no 500 (antes: TypeError en #detailAssociation)`, async () => {
    const harness = await createHarness({ modules: [ventasModule()] });
    try {
      const created = await harness.request("POST", "/api/ventas", { body: { cliente: "Ana", total: 1 } });
      assertEnvelope(created, { context: "create" });
      const id = created.body.data.id;
      for (const [method, path] of [
        ["POST", `/api/ventas/${id}/noExiste`],
        ["PUT", `/api/ventas/${id}/noExiste/1`],
        ["DELETE", `/api/ventas/${id}/noExiste/1`],
      ]) {
        const response = await harness.request(method, path, { body: method === "POST" ? { producto: "P", cantidad: 1 } : undefined });
        assertEnvelope(response, { context: `${method} ${path}` });
        assert.equal(response.status, 404, `${method} ${path}: ${response.raw}`);
      }
    } finally {
      await harness.close();
    }
  });

  it(`seed=${REGRESSION_SEED}: PK con tipo inválido responde 400`, async () => {
    const harness = await createHarness({ modules: [listasModule()] });
    try {
      const model = modelFor(harness, "listas");
      const response = await harness.request("POST", "/api/listas", { body: { codListaPrecio: null, descripcion: "sin clave" } });
      assertEnvelope(response, { context: "missing pk" });
      assert.equal(response.status, 400, response.raw);
      assert.equal(await model.count(), 0);
    } finally {
      await harness.close();
    }
  });

  it(`seed=${REGRESSION_SEED}: alias corcheteados son contrato; . y __ son campos inexistentes`, async () => {
    const harness = await createHarness({
      modules: [productosModule()],
      auth: true,
      permissions: ["productos.list"],
      seed: async ({ api }) => {
        const model = api.services.get("productos").model;
        await model.create({ codigo: "BASE001", descripcion: "Base", precio: 50, activo: true });
      },
    });
    try {
      const token = await harness.login();
      const aliased = await harness.request("GET", `/api/productos${queryString({ "precio[mayor]": "10" })}`, { token });
      assertEnvelope(aliased, { context: "precio[mayor]" });
      assert.equal(aliased.body.data.length, 1);

      for (const key of ["precio.mayor", "precio__mayor"]) {
        const literal = await harness.request("GET", `/api/productos${queryString({ [key]: "10" })}`, { token });
        assertEnvelope(literal, { context: key });
        assert.equal(literal.status, 400, `${key}: ${literal.raw}`);
      }
    } finally {
      await harness.close();
    }
  });

  it(`seed=${REGRESSION_SEED}: reemplazo de detalles sin removeMissing (colección enviada / omitida)`, async () => {
    const harness = await createHarness({ modules: [ventasModule()] });
    try {
      const created = await harness.request("POST", "/api/ventas", {
        body: { cliente: "Ana", total: 100, items: [{ producto: "Mouse", cantidad: 1, precio: 10 }], cobros: [{ medio: "efectivo", monto: 100 }] },
      });
      assertEnvelope(created, { context: "create" });
      const id = created.body.data.id;
      const cobroId = created.body.data.cobros[0].id;

      const replaced = await harness.request("PUT", `/api/ventas/${encodeSegment(id)}`, {
        body: { items: [{ producto: "Teclado", cantidad: 2, precio: 20 }] },
      });
      assertEnvelope(replaced, { context: "replace" });
      assert.equal(replaced.body.data.items.length, 1);
      assert.equal(replaced.body.data.items[0].producto, "Teclado");
      assert.equal(replaced.body.data.cobros[0].id, cobroId);

      const emptied = await harness.request("PUT", `/api/ventas/${encodeSegment(id)}`, { body: { items: [] } });
      assertEnvelope(emptied, { context: "empty" });
      assert.equal(emptied.body.data.items.length, 0);
      assert.equal(emptied.body.data.cobros[0].id, cobroId);

      const other = await harness.request("PUT", `/api/ventas/${encodeSegment(id)}`, {
        body: { cobros: [{ medio: "tarjeta", monto: 50 }] },
      });
      assertEnvelope(other, { context: "omitted" });
      assert.equal(other.body.data.items.length, 0);
      assert.equal(other.body.data.cobros[0].medio, "tarjeta");
    } finally {
      await harness.close();
    }
  });

  it(`seed=${REGRESSION_SEED}: "001" y "1" son claves distintas`, async () => {
    const harness = await createHarness({ modules: [listasModule()] });
    try {
      for (const [code, description] of [["001", "Uno"], ["1", "Sin ceros"]]) {
        const response = await harness.request("POST", "/api/listas", { body: { codListaPrecio: code, descripcion: description } });
        assertEnvelope(response, { context: code });
        assert.equal(response.status, 200, response.raw);
      }
      for (const [code, description] of [["001", "Uno"], ["1", "Sin ceros"]]) {
        const response = await harness.request("GET", `/api/listas/${encodeSegment(code)}`);
        assertEnvelope(response, { context: code });
        assert.equal(response.body.data.descripcion, description);
      }
    } finally {
      await harness.close();
    }
  });

  it(`seed=${REGRESSION_SEED}: sin token y sin permiso mantienen el envelope de IAM`, async () => {
    const harness = await createHarness({ modules: [productosModule()], auth: true, permissions: ["productos.list"] });
    try {
      assertAuthError(await harness.request("GET", "/api/productos"), 401, "anonymous");
      const token = await harness.login();
      assertAuthError(await harness.request("POST", "/api/productos", { token, body: { codigo: "A1", descripcion: "x", precio: 1 } }), 403, "denied");
    } finally {
      await harness.close();
    }
  });

  it(`seed=${REGRESSION_SEED}: con NODE_ENV=production un 500 no expone stack ni mensaje interno`, async () => {
    const harness = await createHarness({ modules: [] });
    try {
      const app = express();
      app.get("/boom", () => { throw new Error("secreto-interno"); });
      app.use(harness.api.errorHandler);
      const server = await listen(app);
      const requestBoom = createRequest(server);
      const previous = process.env.NODE_ENV;
      process.env.NODE_ENV = "production";
      try {
        const response = await requestBoom("GET", "/boom");
        assert.equal(response.status, 500);
        assert.equal(response.body.ok, false);
        assert.equal(response.body.code, "INTERNAL_ERROR");
        assert.equal(response.body.message, "Error interno");
        assert.equal(response.body.stack, undefined);
        assert.ok(!response.raw.includes("secreto-interno"));
      } finally {
        if (previous === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = previous;
        await close(server);
      }
    } finally {
      await harness.close();
    }
  });
});
