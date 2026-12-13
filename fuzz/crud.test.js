import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { config, forEachIteration, WEIRD_STRINGS } from "./helpers/random.js";
import { createHarness } from "./helpers/server.js";
import { modelFor, productosModule } from "./helpers/fixtures.js";
import { assertCount, assertEnvelope, assertNoUndeclaredFields } from "./helpers/invariants.js";
import { encodeSegment } from "./helpers/request.js";

const PERMISSIONS = ["productos.list", "productos.create", "productos.get", "productos.update", "productos.remove"];
const DECLARED = ["id", "codigo", "descripcion", "precio", "activo", "creado"];
const VALID_CODES = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
// The `changes` format is only parsed by list filters (#castFilterValue), not by body schemas.
const VALID_DATES = ["2026-01-01T00:00:00.000Z", "2026-06-15T12:30:00-03:00", "2026-01-01"];

async function withProductos(options, run) {
  const harness = await createHarness({
    modules: [productosModule()],
    auth: true,
    permissions: PERMISSIONS,
    ...options,
  });
  try {
    return await run(harness, modelFor(harness, "productos"));
  } finally {
    await harness.close();
  }
}

function validBody(random, index) {
  return {
    codigo: `FU${String(index).padStart(6, "0")}${random.string(VALID_CODES, 2, 4)}`,
    descripcion: random.string("abcdefghijklmnopqrstuvwxyz áéíóú", 3, 20),
    precio: random.oneOf([0, 1, 10.5, "10.50", 999.99]),
    activo: random.bool(),
    creado: random.oneOf(VALID_DATES),
    __fuzzExtra: random.string(VALID_CODES, 3, 6),
  };
}

describe("fuzz / crud", () => {
  it(`smoke: levanta SQLite + IAM, hace login y lista (seed=${config.seed})`, async () => {
    await withProductos({
      seed: async ({ api }) => {
        await api.services.get("productos").model.create({ codigo: "BASE001", descripcion: "Base", precio: 10, activo: true });
      },
    }, async (harness) => {
      const token = await harness.login();
      const response = await harness.request("GET", "/api/productos", { token });
      const body = assertEnvelope(response, { context: "smoke list" });
      assert.equal(body.data.length, 1);
      assert.equal(body.data[0].codigo, "BASE001");
      assert.equal(body.pagination.total, 1);
    });
  });

  it(`POST con body válido crea una fila, normaliza y descarta campos no declarados (seed=${config.seed})`, async () => {
    await withProductos({}, async (harness, model) => {
      const token = await harness.login();
      const batch = forEachIteration(config.seed, "crud/valid-post");
      await batch.run(async (index, random) => {
        const body = validBody(random, index);
        const context = `valid-post seed=${config.seed} iter=${index} body=${JSON.stringify(body)}`;
        const before = await model.count();
        const response = await harness.request("POST", "/api/productos", { token, body });
        const result = assertEnvelope(response, { context });
        assert.equal(response.status, 200, context);
        assert.equal(result.data.codigo, body.codigo, context);
        assert.equal(result.data.descripcion, body.descripcion, context);
        assert.equal(typeof result.data.precio, "number", context);
        assert.equal(typeof result.data.activo, "boolean", context);
        assert.equal(typeof result.data.id, "number", context);
        assert.equal(result.data.__fuzzExtra, undefined, context);
        assertNoUndeclaredFields(result.data, DECLARED, context);
        await assertCount(model, before + 1, context);
        const stored = await model.findByPk(result.data.id, { plain: true });
        assertNoUndeclaredFields(stored, DECLARED, context);
      });
    });
  });

  it(`POST con body inválido responde 400 y no inserta (seed=${config.seed})`, async () => {
    await withProductos({
      seed: async ({ api }) => {
        await api.services.get("productos").model.create({ codigo: "DUP0001", descripcion: "Duplicado", precio: 1 });
      },
    }, async (harness, model) => {
      const token = await harness.login();
      const batch = forEachIteration(config.seed, "crud/invalid-post");
      const mutations = [
        (body) => { delete body.codigo; },
        (body) => { delete body.descripcion; },
        (body) => { body.codigo = null; },
        (body) => { body.codigo = body.codigo.toLowerCase(); },
        (body) => { body.codigo = "LARGO".repeat(8); },
        (body) => { body.codigo = "DUP0001"; },
        (body) => { body.precio = -1; },
        (body) => { body.precio = "abc"; },
        (body) => { body.descripcion = null; },
        (body) => { body.creado = "not-a-date"; },
      ];
      await batch.run(async (index, random) => {
        const body = validBody(random, index + 100000);
        random.oneOf(mutations)(body);
        const context = `invalid-post seed=${config.seed} iter=${index} body=${JSON.stringify(body)}`;
        const before = await model.count();
        const response = await harness.request("POST", "/api/productos", { token, body });
        assertEnvelope(response, { context });
        assert.equal(response.status, 400, `${context}: ${response.raw}`);
        await assertCount(model, before, context);
      });
    });
  });

  it(`GET /:id devuelve la clave usada al crear y 404 si no existe (seed=${config.seed})`, async () => {
    await withProductos({}, async (harness) => {
      const token = await harness.login();
      const batch = forEachIteration(config.seed, "crud/get");
      await batch.run(async (index, random) => {
        const context = `get seed=${config.seed} iter=${index}`;
        const created = await harness.request("POST", "/api/productos", { token, body: validBody(random, index + 200000) });
        assertEnvelope(created, { context });
        const found = await harness.request("GET", `/api/productos/${encodeSegment(created.body.data.id)}`, { token });
        assertEqualId(found, created.body.data.id, context);
        assert.equal(found.body.data.codigo, created.body.data.codigo, context);
        const missing = await harness.request("GET", `/api/productos/${encodeSegment(random.oneOf([999999, 0, -1, "abc"]))}`, { token });
        assertEnvelope(missing, { context });
        assert.ok([400, 404].includes(missing.status), `${context}: status ${missing.status}`);
      });
    });
  });

  it(`PUT /:id modifica solo los campos enviados; inválido no modifica; inexistente 404 (seed=${config.seed})`, async () => {
    await withProductos({}, async (harness, model) => {
      const token = await harness.login();
      const batch = forEachIteration(config.seed, "crud/put");
      await batch.run(async (index, random) => {
        const context = `put seed=${config.seed} iter=${index}`;
        const created = await harness.request("POST", "/api/productos", { token, body: validBody(random, index + 300000) });
        assertEnvelope(created, { context });
        const id = created.body.data.id;
        const descripcion = `editada-${index}-${random.string("abcdef", 2, 5)}`;
        const updated = await harness.request("PUT", `/api/productos/${encodeSegment(id)}`, { token, body: { descripcion } });
        assertEnvelope(updated, { context });
        assert.equal(updated.status, 200, `${context}: ${updated.raw}`);
        assert.equal(updated.body.data.descripcion, descripcion, context);
        assert.equal(updated.body.data.codigo, created.body.data.codigo, context);
        assert.equal(updated.body.data.precio, created.body.data.precio, context);

        const invalid = await harness.request("PUT", `/api/productos/${encodeSegment(id)}`, { token, body: { precio: -1 } });
        assertEnvelope(invalid, { context });
        assert.equal(invalid.status, 400, `${context}: ${invalid.raw}`);
        const unchanged = await model.findByPk(id, { plain: true });
        assert.equal(unchanged.descripcion, descripcion, context);
        assert.equal(unchanged.precio, created.body.data.precio, context);

        const missing = await harness.request("PUT", "/api/productos/999999", { token, body: { descripcion } });
        assertEnvelope(missing, { context });
        assert.equal(missing.status, 404, `${context}: ${missing.raw}`);
      });
    });
  });

  it(`DELETE /:id elimina la fila y una segunda llamada responde 404 (seed=${config.seed})`, async () => {
    await withProductos({}, async (harness, model) => {
      const token = await harness.login();
      const batch = forEachIteration(config.seed, "crud/delete");
      await batch.run(async (index, random) => {
        const context = `delete seed=${config.seed} iter=${index}`;
        const created = await harness.request("POST", "/api/productos", { token, body: validBody(random, index + 400000) });
        assertEnvelope(created, { context });
        const id = created.body.data.id;
        const removed = await harness.request("DELETE", `/api/productos/${encodeSegment(id)}`, { token });
        assertEnvelope(removed, { context });
        assert.equal(removed.status, 200, `${context}: ${removed.raw}`);
        assert.equal(removed.body.data.id, id, context);
        assert.equal(await model.findByPk(id, { plain: true }), null, context);
        const again = await harness.request("DELETE", `/api/productos/${encodeSegment(id)}`, { token });
        assertEnvelope(again, { context });
        assert.equal(again.status, 404, `${context}: ${again.raw}`);
      });
    });
  });

  it(`IDs de ruta malformados nunca producen 500 (seed=${config.seed})`, async () => {
    await withProductos({}, async (harness) => {
      const token = await harness.login();
      const batch = forEachIteration(config.seed, "crud/route-ids");
      const ids = [0, -1, "abc", "001", "1e3", "%2F", "x".repeat(200), ...WEIRD_STRINGS.slice(0, 8)];
      await batch.run(async (index, random) => {
        const context = `route-ids seed=${config.seed} iter=${index}`;
        const response = await harness.request("GET", `/api/productos/${encodeSegment(random.oneOf(ids))}`, { token });
        assertEnvelope(response, { context });
        assert.ok([200, 400, 404].includes(response.status), `${context}: status ${response.status}`);
      });
    });
  });
});

function assertEqualId(response, expected, context) {
  assertEnvelope(response, { context });
  assert.equal(response.status, 200, `${context}: ${response.raw}`);
  assert.equal(Number(response.body.data.id), Number(expected), context);
}
