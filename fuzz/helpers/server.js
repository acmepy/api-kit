import assert from "node:assert/strict";
import { Seq, SQLiteAdapter } from "seq";
import { createApi } from "../../src/server/index.js";
import { seedIam } from "./fixtures.js";
import { close, createRequest, listen } from "./request.js";

export const SECRET = "fuzz-test-secret";
export const CREDENTIALS = { username: "admin", password: "1234" };

// Decision documented here (plan 5.1 / risk 10):
// - SQLite is forced with `new SQLiteAdapter({ database: ":memory:" })` so fuzz never
//   depends on API_KIT_ADAPTER / SEQ_MYSQL_TEST and never touches example/data.
// - We do NOT import tests/helpers/seq.js: its global afterEach closes every
//   `shared: false` instance after each `it`, which would wipe the seeded database
//   between iterations. This harness keeps one Seq per suite and closes it explicitly
//   with `t.after(harness.close)` (equivalent to the plan's `shared: true` option).
// - createApi registers its models on seq, so sync runs once after it, before seeding.
export async function createHarness({ modules, auth = false, audit = false, permissions = [], seed = null, basePath = "/api" } = {}) {
  const seq = new Seq({ adapter: new SQLiteAdapter({ database: ":memory:" }), logging: false });
  let api = null;
  let server = null;

  try {
    await seq.authenticate();
    await seq.init();
    api = await createApi({
      seq,
      basePath,
      modules,
      logging: false,
      ...(auth && { auth: { required: true, secret: SECRET, logging: false } }),
      ...(audit && { audit: true }),
    });
    await seq.sync({ force: true });
    if (auth) await seedIam(api.auth.models, permissions);
    if (seed) await seed({ seq, api, basePath });
    server = await listen(api.app);
  } catch (error) {
    if (server) await close(server).catch(() => {});
    if (api) await api.close().catch(() => {});
    await seq.close().catch(() => {});
    throw error;
  }

  const request = createRequest(server);

  async function login() {
    const response = await request("POST", `${basePath}/login`, { body: CREDENTIALS });
    assert.equal(response.status, 200, `login falló: ${response.raw}`);
    assert.equal(response.body.ok, true);
    assert.equal(typeof response.body.data.token, "string");
    return response.body.data.token;
  }

  async function closeHarness() {
    if (server) await close(server);
    server = null;
    if (api) await api.close();
    api = null;
    await seq.close();
  }

  return { seq, api, server, request, basePath, login, close: closeHarness };
}
