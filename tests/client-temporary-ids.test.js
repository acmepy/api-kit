import { test } from "node:test";
import assert from "node:assert/strict";
import { BaseService } from "../src/client/services/base-service.js";
import { MapAdapter } from "../src/client/adapters/index.js";

test("temporary IDs stay negative, avoid cached IDs after reload and reserve concurrent keys", async () => {
  const adapter = new MapAdapter();
  await adapter.add({ id: 1, name: "Server record" });
  const options = { name: "inventory", client: { connected: () => false }, createAdapter: () => adapter };
  let service = new BaseService(options);
  const first = await service.create({ name: "First" });
  assert.equal(first.data.id, -1);
  assert.equal((await service.get(1)).data.name, "Server record");
  service = new BaseService(options);
  const second = await service.create({ name: "Second" });
  assert.equal(second.data.id, -2);
  assert.equal((await service.pending()).data.length, 2);
  const concurrent = await Promise.all(Array.from({ length: 10 }, (_, i) => service.create({ name: String(i) })));
  assert.equal(new Set(concurrent.map(result => result.data.id)).size, 10);
  assert.ok(concurrent.every(result => result.data.id < -2));
  assert.equal((await service.pending()).data.length, 12);
});
