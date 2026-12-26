import { clientIp } from "../utils/client-ip.js";
import { createRequestContext, runWithContext } from "./request-context.js";

export function createExpressRequestContext(req, { acceptClientTxId = true } = {}) {
  return createRequestContext({
    txId: acceptClientTxId ? req.headers?.["x-transaction-id"] : undefined,
    clientIp: clientIp(req),
    baseUrl: `${req.protocol}://${req.get("host")}${req.originalUrl}`,
    userId: req.user?.id,
  });
}

export function expressContextMiddleware(req, _res, next) {
  return runWithContext(createExpressRequestContext(req), next);
}

export function serverTransactionContextMiddleware(req, _res, next) {
  return runWithContext(createExpressRequestContext(req, { acceptClientTxId: false }), next);
}
