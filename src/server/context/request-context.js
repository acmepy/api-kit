import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import { clientIp } from "../utils/client-ip.js";

const storage = new AsyncLocalStorage();

export function runWithContext(req, res, next) {
  const txId = req.headers["x-transaction-id"] || crypto.randomUUID();
  const context = {
    txId,
    audit: {
      clientIp: clientIp(req),
      userId: req.user?.id || null,
    },
    baseUrl: `${req.protocol}://${req.get("host")}${req.originalUrl}`
  };
  storage.run(context, () => {next()});
}

export function getContext() {
  return storage.getStore() || null;
}

