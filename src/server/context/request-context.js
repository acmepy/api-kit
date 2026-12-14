import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";

const storage = new AsyncLocalStorage();

// Framework adapters build this shape; the storage itself knows nothing about HTTP.
export function createRequestContext({ txId, clientIp, baseUrl, userId } = {}) {
  return {
    txId: txId || crypto.randomUUID(),
    audit: { clientIp: clientIp || "", userId: userId || null },
    baseUrl,
  };
}

// Returns the callback result so callers no longer need to wrap it in a Promise.
export function runWithContext(context, callback) {
  return storage.run(context, callback);
}

export function getContext() {
  return storage.getStore() || null;
}

// Used after authentication to add the user, session and tenant to the active context.
export function updateContext(update) {
  const context = storage.getStore();
  if (!context) return null;
  return Object.assign(context, typeof update === "function" ? update(context) : update);
}
