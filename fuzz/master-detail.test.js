import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { config, forEachIteration } from "./helpers/random.js";
import { createHarness } from "./helpers/server.js";
import { detailModelFor, modelFor, ventasModule } from "./helpers/fixtures.js";
import { assertEnvelope } from "./helpers/invariants.js";
import { encodeSegment } from "./helpers/request.js";

const CODES = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

async function withVentas(run) {
  const harness = await createHarness({ modules: [ventasModule()] });
  try {
    return await run(harness, modelFor(harness, "ventas"), detailModelFor(harness, "ventas", "items"), detailModelFor(harness, "ventas", "cobros"));
  } finally {
    await harness.close();
  }
}

function item(random, index) {
  return {
    producto: `P${index}-${random.string(CODES, 2, 6)}`,
    cantidad: random.int(1, 5),
    precio: random.int(1, 1000),
    __fuzzExtra: "no declarado",
  };
}

function cobro(random, index) {
  return { medio: random.oneOf(["efectivo", "tarjeta", "transferencia"]), monto: random.int(1, 1000) };
}

function ventaBody(index, collections = {}) {
  return { cliente: `Cliente ${index}`, fecha: "2026-01-01T00:00:00.000Z", total: 100, ...collections };
}

async function createVenta(harness, body, context) {
  const response = await harness.request("POST", "/api/ventas", { body });
  assertEnvelope(response, { context });
  assert.equal(response.status, 200, `${context}: ${response.raw}`);
  return response.body.data;
}

async function updateVenta(harness, id, body, context) {
  const response = await harness.request("PUT", `/api/ventas/${encodeSegment(id)}`, { body });
  assertEnvelope(response, { context });
  assert.equal(response.status, 200, `${context}: ${response.raw}`);
  return response.body.data;
}

describe("fuzz / master-detail", () => {
  it(`POST anidado devuelve detalles con la FK forzada y descarta campos no declarados (seed=${config.seed})`, async () => {
    await withVentas(async (harness, ventas, items, cobros) => {
      const batch = forEachIteration(config.seed, "detail/create");
      await batch.run(async (index, random) => {
        const context = `detail-create seed=${config.seed} iter=${index}`;
        const beforeItems = await items.count();
        const beforeCobros = await cobros.count();
        const data = await createVenta(harness, ventaBody(index, {
          items: [item(random, index), item(random, index + 1)],
          cobros: [cobro(random, index)],
        }), context);

        assert.ok(Array.isArray(data.items), context);
        assert.equal(data.items.length, 2, context);
        assert.equal(data.cobros.length, 1, context);
        for (const row of data.items) {
          assert.equal(row.ventaId, data.id, context);
          assert.equal(row.__fuzzExtra, undefined, context);
        }
        assert.equal(data.cobros[0].ventaId, data.id, context);
        assert.equal(await items.count(), beforeItems + 2, context);
        assert.equal(await cobros.count(), beforeCobros + 1, context);
        assert.equal(await ventas.count(), index + 1, context);
      });
    });
  });

  it(`detalle inválido responde 400, agrupa errores por modelName y revierte la cabecera (seed=${config.seed})`, async () => {
    await withVentas(async (harness, ventas, items, cobros) => {
      const batch = forEachIteration(config.seed, "detail/rollback");
      await batch.run(async (index, random) => {
        const context = `detail-rollback seed=${config.seed} iter=${index}`;
        const response = await harness.request("POST", "/api/ventas", {
          body: ventaBody(index, { items: [item(random, index), { producto: "Inválido", cantidad: 0, precio: 10 }] }),
        });
        assertEnvelope(response, { context });
        assert.equal(response.status, 400, `${context}: ${response.raw}`);
        assert.equal(typeof response.body.errors?.VentaItem?.cantidad, "string", `${context}: ${response.raw}`);
        assert.equal(response.body.details?.model, "VentaItem", `${context}: ${response.raw}`);
        assert.equal(await ventas.count(), 0, context);
        assert.equal(await items.count(), 0, context);
        assert.equal(await cobros.count(), 0, context);
      });
    });
  });

  it(`PUT reemplaza la colección enviada, conserva la omitida y no toca otra cabecera (seed=${config.seed})`, async () => {
    await withVentas(async (harness, _ventas, items, cobros) => {
      const batch = forEachIteration(config.seed, "detail/replace");
      await batch.run(async (index, random) => {
        const context = `detail-replace seed=${config.seed} iter=${index}`;
        const other = await createVenta(harness, ventaBody(index + 500000, {
          items: [item(random, index + 900000)],
          cobros: [cobro(random, index + 900000)],
        }), context);
        const original = await createVenta(harness, ventaBody(index, {
          items: [item(random, index), item(random, index + 1)],
          cobros: [cobro(random, index)],
        }), context);
        const cobroOriginal = original.cobros[0].id;

        const replaced = await updateVenta(harness, original.id, { items: [item(random, index + 2)] }, context);
        assert.equal(replaced.items.length, 1, context);
        assert.equal(replaced.items[0].ventaId, original.id, context);
        assert.equal(replaced.cobros.length, 1, context);
        assert.equal(replaced.cobros[0].id, cobroOriginal, context);

        const emptied = await updateVenta(harness, original.id, { items: [] }, context);
        assert.equal(emptied.items.length, 0, context);
        assert.equal(emptied.cobros.length, 1, context);
        assert.equal(emptied.cobros[0].id, cobroOriginal, context);

        const newCobro = cobro(random, index + 3);
        const otherCollection = await updateVenta(harness, original.id, { cobros: [newCobro] }, context);
        assert.equal(otherCollection.items.length, 0, context);
        assert.equal(otherCollection.cobros.length, 1, context);
        assert.equal(otherCollection.cobros[0].medio, newCobro.medio, context);
        assert.notEqual(otherCollection.cobros[0].id, cobroOriginal, context);

        assert.ok(await items.findOne({ where: { ventaId: other.id }, plain: true }), context);
        assert.ok(await cobros.findOne({ where: { ventaId: other.id }, plain: true }), context);
      });
    });
  });

  it(`rutas individuales crean, actualizan y borran detalles forzando la FK desde la ruta (seed=${config.seed})`, async () => {
    await withVentas(async (harness, _ventas, items) => {
      const batch = forEachIteration(config.seed, "detail/routes");
      await batch.run(async (index, random) => {
        const context = `detail-routes seed=${config.seed} iter=${index}`;
        const parent = await createVenta(harness, ventaBody(index), context);
        const created = await harness.request("POST", `/api/ventas/${encodeSegment(parent.id)}/items`, {
          body: { ...item(random, index), ventaId: 999999 },
        });
        assertEnvelope(created, { context });
        assert.equal(created.status, 200, `${context}: ${created.raw}`);
        assert.equal(created.body.data.ventaId, parent.id, context);

        const detailId = created.body.data.id;
        const updated = await harness.request("PUT", `/api/ventas/${encodeSegment(parent.id)}/items/${encodeSegment(detailId)}`, {
          body: { cantidad: random.int(1, 9) },
        });
        assertEnvelope(updated, { context });
        assert.equal(updated.status, 200, `${context}: ${updated.raw}`);
        assert.equal(updated.body.data.ventaId, parent.id, context);

        const invalid = await harness.request("PUT", `/api/ventas/${encodeSegment(parent.id)}/items/${encodeSegment(detailId)}`, {
          body: { cantidad: 0 },
        });
        assertEnvelope(invalid, { context });
        assert.equal(invalid.status, 400, `${context}: ${invalid.raw}`);

        const removed = await harness.request("DELETE", `/api/ventas/${encodeSegment(parent.id)}/items/${encodeSegment(detailId)}`);
        assertEnvelope(removed, { context });
        assert.equal(removed.status, 200, `${context}: ${removed.raw}`);
        assert.equal(await items.findByPk(detailId, { plain: true }), null, context);
      });
    });
  });

  it(`nombres de detalle inexistentes responden 404 y nunca 500 (seed=${config.seed})`, async () => {
    await withVentas(async (harness) => {
      const batch = forEachIteration(config.seed, "detail/invalid-names");
      await batch.run(async (index, random) => {
        const context = `detail-names seed=${config.seed} iter=${index}`;
        const parent = await createVenta(harness, ventaBody(index), context);
        const detail = random.oneOf(["noExiste", "itemsExtra", "systemUsers", "1"]);
        const method = random.oneOf(["POST", "PUT", "DELETE"]);
        const path = method === "POST"
          ? `/api/ventas/${encodeSegment(parent.id)}/${encodeSegment(detail)}`
          : `/api/ventas/${encodeSegment(parent.id)}/${encodeSegment(detail)}/1`;
        const response = await harness.request(method, path, { body: method === "POST" ? item(random, index) : undefined });
        assertEnvelope(response, { context });
        assert.equal(response.status, 404, `${context}: ${response.raw}`);
      });
    });
  });
});
