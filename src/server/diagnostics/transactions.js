import { performance } from "node:perf_hooks";
import path from "node:path";
import { createLogReader } from "../../log/core/reader.js";
import { getContext, runWithContext } from "../context/request-context.js";
import { NotFoundError } from "../errors/not-found-error.js";
import { log } from "../logger/index.js";
import { createDiagnosticJournal } from "./storage.js";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const retentionMs = 24 * 60 * 60 * 1000;

export function diagnosticCode(value) {
  return typeof value === "string" && /^[a-z][a-z0-9_.:-]{0,63}$/i.test(value) ? value : null;
}

function logTimestamp(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?$/.test(value) ? value : null;
}

function clientVersion(value) {
  return typeof value === "string" && /^[0-9][a-z0-9.+_-]{0,63}$/i.test(value) ? value : null;
}

export function sessionInfo(session) {
  return {
    authenticated: true,
    userId: session.user.id,
    tenantId: session.tenantId ?? null,
    client: {
      appName: diagnosticCode(session.options?.client?.appName),
      appVersion: clientVersion(session.options?.client?.appVersion),
      apiKitVersion: clientVersion(session.options?.client?.version),
    },
  };
}

export function createTransactionDiagnostics({ tenant, logs, storage, baseDir, maxTransactions, auditModel, mountPath }) {
  const recent = new Map();
  const pending = new Map();
  const reader = logs && createLogReader({ directory: path.resolve(baseDir, logs.directory) });
  const journal = createDiagnosticJournal({ ...storage, directory: path.resolve(baseDir, storage.directory),
    maxPending: Math.min(maxTransactions, 256) });
  let closed = false;

  async function persist(record) {
    try {
      await journal.append(record);
      return true;
    } catch (error) {
      log("error", "diagnostics.persist", { code: diagnosticCode(error.code) });
      return false;
    }
  }

  function track(req, res, next) {
    const context = getContext();
    const { txId } = context;
    const start = performance.now();
    res.set("X-Transaction-Id", txId);
    if (req.path === mountPath || req.path.startsWith(`${mountPath}/`)) return next();
    res.on("finish", () => {
      const session = req.session;
      if (closed || session?.user?.id == null || (tenant && session.tenantId == null)) return;
      const now = Date.now();
      for (const [id, item] of recent) {
        if (now - item.finishedAt < retentionMs && recent.size < maxTransactions) break;
        recent.delete(id);
      }
      const record = {
        userId: String(session.user.id),
        tenantId: session.tenantId,
        finishedAt: now,
        session: sessionInfo(session),
        data: {
          txId,
          timestamp: new Date(now).toISOString(),
          request: {
            method: req.method,
            route: typeof req.route?.path === "string" ? req.route.path : null,
            status: res.statusCode,
            durationMs: Math.round(performance.now() - start),
          },
          error: res.statusCode >= 400 ? { code: diagnosticCode(res.locals.diagnosticErrorCode) } : null,
        },
      };
      recent.set(txId, record);
      if (record.data.error) {
        const write = runWithContext(context, () => persist(record)).finally(() => pending.delete(txId));
        pending.set(txId, write);
      }
    });
    next();
  }

  function visible(record, session, readAny) {
    return record &&
      (!tenant || (session.tenantId != null && record.tenantId === session.tenantId)) &&
      (readAny || record.userId === String(session.user.id));
  }

  async function find(txId, session, readAny, { persisted = false } = {}) {
    if (typeof txId !== "string" || !uuid.test(txId)) throw new NotFoundError("Petición");
    const id = txId.toLowerCase();
    const cached = recent.get(id);
    if (!persisted && cached && Date.now() - cached.finishedAt < retentionMs) {
      if (!visible(cached, session, readAny)) throw new NotFoundError("Petición");
      return cached;
    }
    await pending.get(id);
    for await (const record of journal.records()) {
      if (record.data.txId !== id) continue;
      if (!visible(record, session, readAny)) break;
      return record;
    }
    throw new NotFoundError("Petición");
  }

  async function errors(session, readAny) {
    const records = new Map();
    for (const record of [...recent.values()].reverse()) {
      if (!record.data.error || Date.now() - record.finishedAt >= retentionMs || !visible(record, session, readAny)) continue;
      records.set(record.data.txId, record);
      if (records.size === 50) break;
    }
    try {
      let count = 0;
      for await (const record of journal.records()) {
        if (record.snapshot || !record.data.error || !visible(record, session, readAny)) continue;
        records.set(record.data.txId, record);
        if (++count === 50) break;
      }
    } catch (error) {
      log("error", "diagnostics.readJournal", { code: diagnosticCode(error.code) });
    }
    return [...records.values()].sort((a, b) => b.finishedAt - a.finishedAt ||
      b.data.txId.localeCompare(a.data.txId)).slice(0, 50).map(record => record.data);
  }

  async function saveSnapshot(record, snapshot) {
    return persist({ ...record, snapshot });
  }

  async function readLogs(txId) {
    let files;
    try { files = await reader.files(); }
    catch (error) {
      if (error.code === "ENOENT") return { status: "unknown", entries: [], truncated: false };
      throw error;
    }
    const entries = [];
    let remaining = logs.maxBytes;
    let truncated = files.length > logs.maxFiles;
    for (const file of files.slice(0, logs.maxFiles)) {
      if (remaining <= 0 || entries.length >= logs.maxEntries) {
        truncated = true;
        break;
      }
      try {
        const result = await reader.entries(file.name, {
          txId,
          limit: logs.maxEntries - entries.length,
          maxBytes: remaining,
          includeSummary: false,
        });
        remaining -= Math.min(remaining, result.file.size);
        truncated ||= result.truncated;
        entries.push(...result.entries.map(entry => ({
          timestamp: logTimestamp(entry.timestamp),
          level: diagnosticCode(entry.level),
          source: diagnosticCode(entry.source),
          event: diagnosticCode(entry.scope),
          durationMs: entry.durationMs,
        })));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        truncated = true;
      }
    }
    entries.sort((a, b) => (b.timestamp || "").localeCompare(a.timestamp || ""));
    return { status: "available", entries, truncated };
  }

  async function readAudit(txId, session) {
    const rows = await auditModel.findAll({
      attributes: ["action", "tableName", "createdAt"],
      where: { txId, ...(tenant && { [tenant.attribute]: session.tenantId }) },
      order: [["id", "DESC"]],
      limit: 101,
    });
    return {
      entries: rows.slice(0, 100).map(row => {
        const date = row.get("createdAt");
        return { action: row.get("action"), table: row.get("tableName"), timestamp: date instanceof Date ? date.toISOString() : date ?? null };
      }),
      truncated: rows.length > 100,
    };
  }

  async function close() {
    closed = true;
    await journal.flush();
    recent.clear();
  }

  return { track, find, errors, saveSnapshot, readLogs, readAudit, close };
}
