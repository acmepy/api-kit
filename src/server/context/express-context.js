import { clientIp } from "../utils/client-ip.js";
import { createRequestContext, runWithContext } from "./request-context.js";

export function createExpressRequestContext(req) {
  return createRequestContext({
    txId: req.headers?.["x-transaction-id"],
    clientIp: clientIp(req),
    baseUrl: `${req.protocol}://${req.get("host")}${req.originalUrl}`,
    userId: req.user?.id,
  });
}

export function expressContextMiddleware(req, _res, next) {
  return runWithContext(createExpressRequestContext(req), next);
}
