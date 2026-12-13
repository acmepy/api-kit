import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { config, forEachIteration, WEIRD_STRINGS } from "./helpers/random.js";
import { createHarness } from "./helpers/server.js";
import { modelFor, productosModule } from "./helpers/fixtures.js";
import { assertEnvelope, assertListEnvelope } from "./helpers/invariants.js";
import { queryString } from "./helpers/request.js";

const ROWS = Array.from({ length: 10 }, (_, index) => ({
  codigo: `FU${String(index).padStart(5, "0")}`,
  descripcion: `Item ${index}`,
  precio: index * 10,
  activo: index % 2 === 0,
  creado: new Date(Date.UTC(2026, 0, 1 + index)).toISOString(),
}));

const FILTERS = [
  { query: { activo: "true" }, test: (row) => row.activo === true },
  { query: { activo: "false" }, test: (row) => row.activo === false },
  { query: { "precio[eq]": "50" }, test: (row) => row.precio === 50 },
  { query: { "precio[equal]": "50" }, test: (row) => row.precio === 50 },
  { query: { "precio[igual]": "50" }, test: (row) => row.precio === 50 },
  { query: { "precio[gt]": "50" }, test: (row) => row.precio > 50 },
  { query: { "precio[greater]": "50" }, test: (row) => row.precio > 50 },
  { query: { "precio[mayor]": "50" }, test: (row) => row.precio > 50 },
  { query: { "precio[gte]": "50" }, test: (row) => row.precio >= 50 },
  { query: { "precio[greaterOrEqual]": "50" }, test: (row) => row.precio >= 50 },
  { query: { "precio[mayorIgual]": "50" }, test: (row) => row.precio >= 50 },
  { query: { "precio[lt]": "50" }, test: (row) => row.precio < 50 },
  { query: { "precio[less]": "50" }, test: (row) => row.precio < 50 },
  { query: { "precio[menor]": "50" }, test: (row) => row.precio < 50 },
  { query: { "precio[lte]": "50" }, test: (row) => row.precio <= 50 },
  { query: { "precio[lessOrEqual]": "50" }, test: (row) => row.precio <= 50 },
  { query: { "precio[menorIgual]": "50" }, test: (row) => row.precio <= 50 },
  { query: { "precio[between]": "20,40" }, test: (row) => row.precio >= 20 && row.precio <= 40 },
  { query: { "precio[in]": "10,30,50" }, test: (row) => [10, 30, 50].includes(row.precio) },
  { query: { "precio[incluido]": "10,30" }, test: (row) => [10, 30].includes(row.precio) },
  { query: { "codigo[like]": "FU000%" }, test: (row) => row.codigo.startsWith("FU000") },
  { query: { "codigo[notLike]": "FU000%" }, test: (row) => !row.codigo.startsWith("FU000") },
  { query: { "creado[gte]": "2026-01-05" }, test: (row) => Date.parse(row.creado) >= Date.parse("2026-01-05") },
  { query: { "creado[between]": "2026-01-02,2026-01-04" }, test: (row) => Date.parse(row.creado) >= Date.parse("2026-01-02") && Date.parse(row.creado) <= Date.parse("2026-01-04") },
  { query: { "creado[between]": "2026-01-01_00.00.00.000+0000,2026-01-03_00.00.00.000+0000" }, test: (row) => Date.parse(row.creado) <= Date.parse("2026-01-03T00:00:00.000Z") },
];

const INVALID_FILTERS = [
  { attr: "desconocido", value: "1" },
  { attr: "precio[nope]", value: "1" },
  { attr: "precio.mayor", value: "10" },
  { attr: "precio__mayor", value: "10" },
  { attr: "precio[between]", value: "10" },
  { attr: "precio[between]", value: "10,20,30" },
  { attr: "precio[in]", value: "" },
  { attr: "activo[gt]", value: "true" },
  { attr: "activo[between]", value: "false,true" },
  { attr: "creado[gt]", value: "not-a-date" },
];

async function withProductos(options, run) {
  const harness = await createHarness({
    modules: [productosModule()],
    seed: async ({ api }) => {
      const model = api.services.get("productos").model;
      for (const row of ROWS) await model.create({ ...row, creado: new Date(row.creado) });
    },
    ...options,
  });
  try {
    return await run(harness, modelFor(harness, "productos"));
  } finally {
    await harness.close();
  }
}

describe("fuzz / list-query", () => {
  it(`page/limit respetan maxSize y producen metadata coherente (seed=${config.seed})`, async () => {
    await withProductos({}, async (harness) => {
      const batch = forEachIteration(config.seed, "list/pagination");
      const values = [undefined, 1, 0, -1, 1.5, "abc", "", 999999, ...WEIRD_STRINGS.slice(0, 6)];
      await batch.run(async (index, random) => {
        const context = `pagination seed=${config.seed} iter=${index}`;
        const query = {};
        if (random.bool()) query.page = random.oneOf(values);
        if (random.bool()) query.limit = random.oneOf(values);
        const response = await harness.request("GET", `/api/productos${queryString(query)}`);
        const body = assertListEnvelope(response, ROWS.length, 100, { context });
        const pagination = body.pagination;
        const expectedLength = Math.max(0, Math.min(pagination.limit, ROWS.length - pagination.offset));
        assert.equal(body.data.length, expectedLength, context);
      });
    });
  });

  it(`paginar todas las páginas devuelve cada fila una sola vez (seed=${config.seed})`, async () => {
    await withProductos({}, async (harness) => {
      for (const limit of [1, 2, 3, 7]) {
        const seen = [];
        for (let page = 1; page <= Math.ceil(ROWS.length / limit) + 1; page++) {
          const response = await harness.request("GET", `/api/productos${queryString({ page, limit })}`);
          const body = assertListEnvelope(response, ROWS.length, 100, { context: `pages limit=${limit}` });
          seen.push(...body.data.map((row) => row.codigo));
        }
        assert.equal(seen.length, ROWS.length, `limit=${limit}: filas duplicadas o faltantes`);
        assert.equal(new Set(seen).size, ROWS.length, `limit=${limit}: códigos repetidos`);
      }
    });
  });

  it(`filtros y alias aplican realmente el predicado (seed=${config.seed})`, async () => {
    await withProductos({}, async (harness) => {
      const batch = forEachIteration(config.seed, "list/filters");
      await batch.run(async (index, random) => {
        const filter = random.oneOf(FILTERS);
        const context = `filters seed=${config.seed} iter=${index} query=${JSON.stringify(filter.query)}`;
        const response = await harness.request("GET", `/api/productos${queryString(filter.query)}`);
        const body = assertListEnvelope(response, ROWS.filter(filter.test).length, 100, { context });
        assert.equal(response.status, 200, `${context}: ${response.raw}`);
        const expected = ROWS.filter(filter.test).map((row) => row.codigo).sort();
        assert.deepEqual(body.data.map((row) => row.codigo).sort(), expected, context);
        for (const row of body.data) assert.ok(filter.test(row), `${context}: ${row.codigo} no cumple`);
      });
    });
  });

  it(`filtros inválidos responden 400 nunca error SQL ni 500 (seed=${config.seed})`, async () => {
    await withProductos({}, async (harness) => {
      const batch = forEachIteration(config.seed, "list/invalid-filters");
      await batch.run(async (index, random) => {
        const filter = random.oneOf(INVALID_FILTERS);
        const context = `invalid-filters seed=${config.seed} iter=${index} query=${JSON.stringify(filter)}`;
        const response = await harness.request("GET", `/api/productos${queryString({ [filter.attr]: filter.value })}`);
        assertEnvelope(response, { context });
        assert.equal(response.status, 400, `${context}: ${response.raw}`);
      });
    });
  });

  it(`maxSize viene de la configuración y ?maxSize se ignora (seed=${config.seed})`, async () => {
    const module = productosModule();
    module.maxSize = 2;
    const harness = await createHarness({ modules: [module] });
    try {
      for (const query of [{}, { limit: "50" }]) {
        const response = await harness.request("GET", `/api/productos${queryString(query)}`);
        const body = assertListEnvelope(response, 0, 2, { context: `maxSize ${JSON.stringify(query)}` });
        assert.equal(body.pagination.limit, 2, JSON.stringify(query));
      }
      // `maxSize` is never a query param: it is not a declared attribute, so #buildWhere
      // rejects it as an unknown filter instead of using it as the page size.
      for (const query of [{ maxSize: "99" }, { limit: "50", maxSize: "99" }]) {
        const response = await harness.request("GET", `/api/productos${queryString(query)}`);
        assertEnvelope(response, { context: `maxSize ${JSON.stringify(query)}` });
        assert.equal(response.status, 400, `${JSON.stringify(query)}: ${response.raw}`);
      }
    } finally {
      await harness.close();
    }
  });
});
