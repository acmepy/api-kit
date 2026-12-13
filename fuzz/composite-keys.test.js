import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { config, forEachIteration } from "./helpers/random.js";
import { createHarness } from "./helpers/server.js";
import { detailModelFor, listasModule, listasMultiModule, modelFor, movimientosModule } from "./helpers/fixtures.js";
import { assertAuthError, assertEnvelope } from "./helpers/invariants.js";
import { encodeSegment, queryString } from "./helpers/request.js";

const ALL_PERMISSIONS = [
  "listas.list", "listas.get", "listas.create", "listas.update", "listas.remove",
  "listas.createDetail", "listas.updateDetail", "listas.removeDetail",
];

async function withHarness(modules, options, run) {
  const harness = await createHarness({ modules, ...options });
  try {
    return await run(harness);
  } finally {
    await harness.close();
  }
}

async function createLista(harness, codigo, descripcion = "Descripcion") {
  const response = await harness.request("POST", "/api/listas", { body: { codListaPrecio: codigo, descripcion } });
  assertEnvelope(response, { context: `create lista ${codigo}` });
  assert.equal(response.status, 200, `${codigo}: ${response.raw}`);
  return response.body.data;
}

describe("fuzz / composite-keys", () => {
  it(`sin token responde 401, con token inválido 401 y sin permiso 403 (seed=${config.seed})`, async () => {
    await withHarness([listasModule()], { auth: true, permissions: ALL_PERMISSIONS }, async (harness) => {
      const anonymous = await harness.request("GET", "/api/listas");
      assertAuthError(anonymous, 401, "anonymous");

      const invalid = await harness.request("GET", "/api/listas", { token: "token-invalido" });
      assertAuthError(invalid, 401, "invalid token");

      const token = await harness.login();
      const allowed = await harness.request("GET", "/api/listas", { token });
      assertEnvelope(allowed, { context: "allowed" });
      assert.equal(allowed.status, 200, allowed.raw);
    });

    await withHarness([listasModule()], { auth: true, permissions: ["listas.list"] }, async (harness) => {
      const token = await harness.login();
      const denied = await harness.request("POST", "/api/listas", { token, body: { codListaPrecio: "001" } });
      assertAuthError(denied, 403, "denied");
    });
  });

  it(`claves con ceros iniciales se preservan y la FK de detalle se fuerza desde la ruta (seed=${config.seed})`, async () => {
    await withHarness([listasModule()], {}, async (harness) => {
      const detail = detailModelFor(harness, "listas", "detalles");
      const batch = forEachIteration(config.seed, "composite/leading-zeros");
      await batch.run(async (index, random) => {
        const context = `leading-zeros seed=${config.seed} iter=${index}`;
        const codes = [`${String(index).padStart(3, "0")}`, `${index}`].filter((value, position, values) => values.indexOf(value) === position);
        for (const code of codes) await createLista(harness, code, `Lista ${code}`);

        for (const code of codes) {
          const found = await harness.request("GET", `/api/listas/${encodeSegment(code)}`);
          assertEnvelope(found, { context });
          assert.equal(found.status, 200, `${context}: ${found.raw}`);
          assert.equal(found.body.data.codListaPrecio, code, context);
          assert.equal(found.body.data.descripcion, `Lista ${code}`, context);
        }

        const parent = codes[0];
        const articulo = `A${index % 7}`;
        const created = await harness.request("POST", `/api/listas/${encodeSegment(parent)}/detalles`, {
          body: { codListaPrecio: codes.at(-1), codArticulo: articulo, precio: random.int(1, 999) },
        });
        assertEnvelope(created, { context });
        assert.equal(created.status, 200, `${context}: ${created.raw}`);
        assert.equal(created.body.data.codListaPrecio, parent, context);
        assert.equal(created.body.data.codArticulo, articulo, context);

        const updated = await harness.request("PUT", `/api/listas/${encodeSegment(parent)}/detalles/${encodeSegment(articulo)}`, {
          body: { precio: random.int(1, 999) },
        });
        assertEnvelope(updated, { context });
        assert.equal(updated.status, 200, `${context}: ${updated.raw}`);
        assert.equal(updated.body.data.codListaPrecio, parent, context);

        const stored = await detail.findByPk({ codListaPrecio: parent, codArticulo: articulo }, { plain: true });
        assert.ok(stored, context);
        assert.equal(Number(stored.precio), Number(updated.body.data.precio), context);

        const removed = await harness.request("DELETE", `/api/listas/${encodeSegment(parent)}/detalles/${encodeSegment(articulo)}`);
        assertEnvelope(removed, { context });
        assert.equal(removed.status, 200, `${context}: ${removed.raw}`);
        assert.equal(await detail.findByPk({ codListaPrecio: parent, codArticulo: articulo }, { plain: true }), null, context);
      });
    });
  });

  it(`PK compuesta del maestro requiere todos sus componentes y no permite cambiarlos (seed=${config.seed})`, async () => {
    await withHarness([movimientosModule()], {}, async (harness) => {
      const model = modelFor(harness, "movimientos");
      await model.create({ codSucursal: "001", codArticulo: "A1", cantidad: 3 });
      const batch = forEachIteration(config.seed, "composite/master-pk");
      await batch.run(async (index, random) => {
        const context = `master-pk seed=${config.seed} iter=${index}`;
        const missing = await harness.request("GET", `/api/movimientos/${encodeSegment(random.oneOf(["001", "999"]))}`);
        assertEnvelope(missing, { context });
        assert.equal(missing.status, 400, `${context}: ${missing.raw}`);

        const found = await harness.request("GET", `/api/movimientos/001${queryString({ codArticulo: "A1" })}`);
        assertEnvelope(found, { context });
        assert.equal(found.status, 200, `${context}: ${found.raw}`);
        assert.equal(found.body.data.cantidad, 3, context);

        const changedKey = await harness.request("PUT", `/api/movimientos/001${queryString({ codArticulo: "A1" })}`, {
          body: { codArticulo: "A2", cantidad: 5 },
        });
        assertEnvelope(changedKey, { context });
        assert.equal(changedKey.status, 400, `${context}: ${changedKey.raw}`);
      });
    });
  });

  it(`detalle con dos componentes propios de PK responde 400 en rutas individuales (seed=${config.seed})`, async () => {
    await withHarness([listasMultiModule()], {}, async (harness) => {
      const response = await harness.request("POST", "/api/listasMulti", { body: { codListaPrecio: "001", descripcion: "Multi" } });
      assertEnvelope(response, { context: "create multi" });
      assert.equal(response.status, 200, response.raw);
      const batch = forEachIteration(config.seed, "composite/detail-pk");
      await batch.run(async (index, random) => {
        const context = `detail-pk seed=${config.seed} iter=${index}`;
        const articulo = `A${String(index).padStart(4, "0")}`;
        const created = await harness.request("POST", "/api/listasMulti/001/detalles", {
          body: { codArticulo: articulo, temporada: "T1", precio: random.int(1, 999) },
        });
        assertEnvelope(created, { context });
        assert.equal(created.status, 200, `${context}: ${created.raw}`);
        for (const method of ["PUT", "DELETE"]) {
          const invalid = await harness.request(method, `/api/listasMulti/001/detalles/${encodeSegment(articulo)}`, {
            body: method === "PUT" ? { precio: 5 } : undefined,
          });
          assertEnvelope(invalid, { context });
          assert.equal(invalid.status, 400, `${context}: ${invalid.raw}`);
        }
      });
    });
  });

  it(`auditoría registra escrituras correctas y no registra las rechazadas (seed=${config.seed})`, async () => {
    await withHarness([listasModule()], { audit: true }, async (harness) => {
      const changes = [];
      harness.api.events.on("change", (change) => changes.push(change));
      const batch = forEachIteration(config.seed, "composite/audit");
      await batch.run(async (index, random) => {
        const context = `audit seed=${config.seed} iter=${index}`;
        const before = changes.length;
        const valid = await harness.request("POST", "/api/listas", {
          body: { codListaPrecio: `AUD${String(index).padStart(6, "0")}`, descripcion: random.string("abc", 3, 6) },
        });
        assertEnvelope(valid, { context });
        assert.equal(valid.status, 200, `${context}: ${valid.raw}`);
        assert.equal(changes.length, before + 1, context);
        const change = changes.at(-1);
        assert.equal(change.tableName, "fuzz_listas", context);
        assert.match(String(change.rowId), /^AUD/, context);
        assert.equal(typeof change.action, "string", context);

        const invalid = await harness.request("POST", "/api/listas", { body: { codListaPrecio: null, descripcion: "sin clave" } });
        assertEnvelope(invalid, { context });
        assert.equal(invalid.status, 400, `${context}: ${invalid.raw}`);
        assert.equal(changes.length, before + 1, context);
      });
    });
  });
});
