import { getContext } from "../context/request-context.js";
import { NotFoundError } from "../errors/not-found-error.js";
import { clientIp } from "../utils/client-ip.js";
import { redactUrlTokens } from "../utils/redact-url.js";

let _logging = false;
const requestStarts = new WeakMap();
const loggedErrors = new WeakSet();

function requestDuration(req) {
  const start = requestStarts.get(req);
  return start === undefined ? undefined : Number((Number(process.hrtime.bigint() - start) / 1e6).toFixed(2));
}

export function setLogging(logging) {
  _logging = logging;
}

export function log(level, path, ...args) {
  return writeLog("[API]", level, path, args);
}

function writeLog(prefix, level, path, args) {
  if (!_logging) return;
  const data = args.length === 1 && args[0] instanceof Error ? { error: args[0] }
    : args.length === 1 && args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) ? args[0]
      : args.length ? { data: args } : {};
  const txId = data.txId || getContext()?.txId;
  const seen = new WeakSet();
  const payload = JSON.stringify({ type: path, ...data, ...(txId && { txId }) }, (_key, value) => {
    if (typeof value === "string") return redactUrlTokens(value);
    if (typeof value === "bigint") return String(value);
    if (value && typeof value === "object") {
      if (seen.has(value)) return "[Circular]";
      seen.add(value);
    }
    if (value instanceof Error) return { name: value.name, message: value.message, code: value.code,
      errors: value.errors, details: value.details, stack: value.stack };
    return value;
  });
  const output = [...(txId ? [txId] : []), payload];
  if (_logging === true) return console[level]?.(prefix, ...output);
  if (typeof _logging === "function") return _logging(prefix, level, ...output);
  if (typeof _logging === "object" && typeof _logging[level] === "function") return _logging[level](prefix, ...output);
}

function logHttp(req, level, path, data) {
  const prefix = req[Symbol.for("api-kit.log-viewer.request")] ? "[LOG]" : "[API]";
  return writeLog(prefix, level, path, [data]);
}

export function requestLogger(req, res, next) {
  requestStarts.set(req, process.hrtime.bigint());
  const userAgent = req.headers["user-agent"] || "";
  const txId = getContext()?.txId || req.headers["x-transaction-id"] || "";

  res.on("finish", () => {
    if (res.statusCode === 404 && !loggedErrors.has(req)) {
      const error = new NotFoundError("Ruta o recurso");
      errorLogger(error, req, { txId, status: 404, code: error.code });
    }
    const ip = clientIp(req);
    logHttp(req, "info", "request", { txId, ip, method: req.method, path: req.originalUrl,
      status: res.statusCode, durationMs: requestDuration(req),
      contentLength: Number(res.getHeader("content-length") || 0), userAgent });
  });

  next();
}

export function errorLogger(err, req, { txId, status, code, errors }) {
  loggedErrors.add(req);
  logHttp(req, status >= 500 ? "error" : "warn", "http.error", {
    txId, status, ip: clientIp(req), method: req.method, path: req.originalUrl || req.url, durationMs: requestDuration(req),
    error: { name: err.name || err.constructor?.name || "Error", message: err.message, code,
      errors, ...(err.details && { details: err.details }), ...(status >= 500 && err.stack && { stack: err.stack }) },
  });
}
