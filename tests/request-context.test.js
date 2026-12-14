import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createRequestContext, getContext, runWithContext, updateContext } from "../src/server/context/request-context.js";
import { createExpressRequestContext, expressContextMiddleware } from "../src/server/context/express-context.js";

describe("request context", () => {
  it("getContext is null outside a request and runWithContext returns the callback result", async () => {
    assert.equal(getContext(), null);
    assert.equal(runWithContext(createRequestContext({ txId: "sync" }), () => getContext().txId), "sync");
    assert.equal(await runWithContext(createRequestContext({ txId: "async" }), async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return getContext().txId;
    }), "async");
    assert.equal(getContext(), null);
  });

  it("Express adapter preserves transaction id, IP, original URL and audit identity", () => {
    const req = {
      headers: { "x-transaction-id": "tx-header" },
      ip: "::ffff:127.0.0.1",
      protocol: "http",
      originalUrl: "/api/productos?page=2",
      user: { id: "u1" },
      get: (name) => (name.toLowerCase() === "host" ? "localhost:3000" : undefined),
    };
    assert.deepEqual(createExpressRequestContext(req), {
      txId: "tx-header",
      audit: { clientIp: "127.0.0.1", userId: "u1" },
      baseUrl: "http://localhost:3000/api/productos?page=2",
    });

    let observed;
    expressContextMiddleware(req, {}, () => { observed = getContext(); });
    assert.equal(observed.txId, "tx-header");
    assert.equal(getContext(), null);
  });

  it("generates a transaction id and a null user when the request has neither", () => {
    const context = createExpressRequestContext({
      headers: {}, ip: "10.0.0.1", protocol: "https", originalUrl: "/api/ping",
      get: () => "example.com",
    });
    assert.match(context.txId, /^[0-9a-f-]{36}$/i);
    assert.deepEqual(context.audit, { clientIp: "10.0.0.1", userId: null });
    assert.equal(context.baseUrl, "https://example.com/api/ping");
  });

  it("adds the user, session and tenant after authentication without losing the audit IP", () => {
    const session = { id: "s1", user: { id: "u2" }, tenantId: 9 };
    const context = runWithContext(createRequestContext({ txId: "tx-auth", clientIp: "10.0.0.2" }), () => {
      const updated = updateContext((current) => ({
        user: session.user,
        session,
        tenantId: session.tenantId,
        audit: { ...current.audit, userId: session.user.id },
      }));
      assert.equal(updated, getContext());
      return getContext();
    });
    assert.equal(context.user, session.user);
    assert.equal(context.session, session);
    assert.equal(context.tenantId, 9);
    assert.deepEqual(context.audit, { clientIp: "10.0.0.2", userId: "u2" });
  });

  it("isolates concurrent requests across awaits and errors", async () => {
    const sessions = [
      { txId: "tx-one", user: { id: "one" }, tenantId: 1 },
      { txId: "tx-two", user: { id: "two" }, tenantId: 2 },
    ];
    const results = await Promise.all(sessions.map((session) => runWithContext(
      createRequestContext({ txId: session.txId, clientIp: "10.0.0.3" }),
      async () => {
        updateContext((context) => ({
          user: session.user,
          session,
          tenantId: session.tenantId,
          audit: { ...context.audit, userId: session.user.id },
        }));
        await new Promise((resolve) => setImmediate(resolve));
        const before = { txId: getContext().txId, user: getContext().user.id,
          tenantId: getContext().tenantId, ip: getContext().audit.clientIp };
        await assert.rejects(Promise.reject(new Error("boom")), /boom/);
        await new Promise((resolve) => setImmediate(resolve));
        return { before, after: { txId: getContext().txId, user: getContext().user.id,
          tenantId: getContext().tenantId, ip: getContext().audit.clientIp } };
      },
    )));
    for (const [index, session] of sessions.entries()) {
      const expected = { txId: session.txId, user: session.user.id, tenantId: session.tenantId, ip: "10.0.0.3" };
      assert.deepEqual(results[index].before, expected);
      assert.deepEqual(results[index].after, expected);
    }
    assert.equal(getContext(), null);
  });

  it("restores the parent context after a nested one", () => {
    runWithContext(createRequestContext({ txId: "outer" }), () => {
      assert.equal(runWithContext(createRequestContext({ txId: "inner" }), () => getContext().txId), "inner");
      assert.equal(getContext().txId, "outer");
      assert.throws(() => runWithContext(createRequestContext({ txId: "throwing" }), () => {
        throw new Error("boom");
      }), /boom/);
      assert.equal(getContext().txId, "outer");
    });
    assert.equal(getContext(), null);
  });
});
