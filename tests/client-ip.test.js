import { it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { clientIp, normalizeIp } from "../src/server/utils/client-ip.js";
import { runWithContext, getContext } from "../src/server/context/request-context.js";
import { createExpressRequestContext } from "../src/server/context/express-context.js";
import { requestLogger, setLogging } from "../src/server/logger/index.js";

it("normalizes mapped IPv4 in context and request logs while preserving real IPv6", () => {
  const events = [];
  setLogging({ info: (...args) => events.push(JSON.parse(args.at(-1))) });
  try {
    for (const [ip, expected] of [["::ffff:10.0.2.2", "10.0.2.2"], ["::FFFF:127.0.0.1", "127.0.0.1"], ["10.0.2.2", "10.0.2.2"], ["::1", "::1"], ["2001:db8::1", "2001:db8::1"]]) {
      const req = { ip, headers: {}, method: "GET", originalUrl: "/apk", protocol: "http", get: () => "localhost" };
      const res = Object.assign(new EventEmitter(), { statusCode: 200, getHeader: () => 0 });
      runWithContext(createExpressRequestContext(req), () => {
        assert.equal(getContext().audit.clientIp, expected);
        requestLogger(req, res, () => {});
        res.emit("finish");
      });
      assert.equal(events.at(-1).ip, expected);
    }
    assert.equal(clientIp({ socket: { remoteAddress: "::ffff:10.0.2.2" } }), "10.0.2.2");
    assert.equal(clientIp({}), "");
    assert.equal(normalizeIp("::ffff:999.0.0.1"), "::ffff:999.0.0.1");
  } finally { setLogging(false); }
});
