import { getContext } from "../context/request-context.js";
import { errorLogger } from "../logger/index.js";

export function errorHandler(err, req, res, _next) {
  if (res.headersSent) return;

  const txId = getContext()?.txId || req.headers["x-transaction-id"] || null;
  const status = err.status || err.statusCode || (err.name === "TenantError" && err.code !== "SEQ_TENANT_CONFIG" ? 403 : 500);
  const code = err.type === "entity.parse.failed" ? "INVALID_JSON" : err.code || "INTERNAL_ERROR";
  if (res.locals) res.locals.diagnosticErrorCode = code;
  const errors = err.errors && typeof err.errors === "object" ? err.errors : {};
  const message = status >= 500 && process.env.NODE_ENV === "production" ? "Error interno" : err.message;

  errorLogger(err, req, { txId, status, code, message: err.message, errors, stack: status >= 500 ? err.stack : {} });

  const body = { ok: false, code, message, errors, ...(err.details && { details: err.details }), txId };
  if (process.env.NODE_ENV === "development") body.stack = err.stack;

  res.status(status).json(body);
}
