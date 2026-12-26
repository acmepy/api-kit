import { BaseService } from "./services/base-service.js";
import dayjs from "dayjs";
import { formatUrlDateTime } from "../date-time.js";
import { defaultAdapter } from "./adapters/index.js";
import { ApiClientError } from "./errors.js";
import { encodeBody, downloadFilename } from "./http.js";
import { discoverServiceDescriptors } from "./schema-descriptors.js";
import { PendingService } from "./services/pending-service.js";
import { SchemaService } from "./services/schema-service.js";
import { SessionService } from "./services/session-service.js";
import { joinUrl, normalizeTimeout } from "./utils.js";
import { version } from "../version.js";

const DEFAULT_PREFIX = "api";
const DEFAULT_SESSION_KEY = `${DEFAULT_PREFIX}:session`;
const DEFAULT_PING_INTERVAL = 5000;
const DEFAULT_PING_TIMEOUT = 3000;
const DEFAULT_SSE_WATCHDOG_TIMEOUT = 25000;
const DEFAULT_SYNC_CACHE_TIMEOUT = 5 * 60 * 1000;
const DEFAULT_SERVICE_SYNC_DELAY = 1000;

function normalizeCacheTimeout(value, fallback) {
  if (value === undefined || value === null) return fallback;
  const timeout = Number(value);
  return Number.isFinite(timeout) && timeout >= 0 ? timeout : fallback;
}

function normalizeServiceSyncDelay(value) {
  if (value === false) return false;
  if (value === undefined || value === null) return DEFAULT_SERVICE_SYNC_DELAY;
  const delay = Number(value);
  return Number.isFinite(delay) && delay >= 0 ? delay : DEFAULT_SERVICE_SYNC_DELAY;
}

export function createApiClient(options = {}) {
  return new ApiClient(options);
}

export class ApiClient {
  #host;
  #baseUrl;
  #fetch;
  #adapter;
  #createAdapter;
  #prefix;
  #sessionKey;
  #session = null;
  #sessionVersion = 0;
  #expireSessionPromise = null;
  #authExpired = false;
  #sessionSyncEnabled = true;
  #services = new Map();
  #syncState = new Map();
  #listeners = new Set();
  #online = false;
  #lastReceivedAt = null;
  #lastPing = null;
  #receivedAtWrite = Promise.resolve();
  #syncServicesPromise = null;
  #backgroundSyncPromise = null;
  #backgroundServiceSyncs = new Map();
  #scheduledServiceSyncs = new Map();
  #cachedRequests = new Map();
  #changesPromise = null;
  #changesAbort = null;
  #pingTimer = null;
  #pingAbort = null;
  #pingPromise = null;
  #sseAbort = null;
  #sseReader = null;
  #sseOpenPromise = null;
  #watchdogTimer = null;
  #pingInterval;
  #pingTimeout;
  #sseWatchdogTimeout;
  #syncCacheTimeout;
  #serviceSyncDelay;
  #changesEnabled;
  #sseEnabled;
  #logging;
  #paths;
  #clientHeaders;
  #tenantChangePromise = null;
  #tenantChanging = false;
  #tenantReloading = false;
  #tenantConflict = false;
  #tenantVerified = false;
  #tenantVerification = null;
  #activeOperations = new Set();
  #requests = new Set();
  #tenantChannel = null;

  constructor(options = {}) {
    this.#clientHeaders = {};
    if (options.appName) this.#clientHeaders["X-App-Name"] = options.appName;
    this.#clientHeaders["X-Client-Version"] = version;
    if (options.appVersion) this.#clientHeaders["X-App-Version"] = options.appVersion;
    const url = new URL(options.url || "http://localhost:3000/api");
    this.#host = url.origin;
    this.#baseUrl = url.pathname.replace(/\/+$/g, "");
    this.#fetch = options.fetch || globalThis.fetch?.bind(globalThis);
    this.#adapter = options.adapter || defaultAdapter(options);
    this.#createAdapter = options.createAdapter || ((adapterOptions = {}) => defaultAdapter({ ...options, ...adapterOptions }));
    this.#prefix = options.prefix || DEFAULT_PREFIX;
    this.#sessionKey = options.sessionKey || (this.#prefix === DEFAULT_PREFIX ? DEFAULT_SESSION_KEY : `${this.#prefix}:session`);
    this.#services.set("pending", new PendingService({ client: this, prefix: this.#prefix, createAdapter: this.#createAdapter }));
    this.#pingInterval = normalizeTimeout(options.pingInterval ?? options.pingIntervalMs, DEFAULT_PING_INTERVAL);
    this.#pingTimeout = normalizeTimeout(options.pingTimeout ?? options.pingTimeoutMs, DEFAULT_PING_TIMEOUT);
    this.#sseWatchdogTimeout = normalizeTimeout(options.sseWatchdogTimeout ?? options.sseWatchdogTimeoutMs, DEFAULT_SSE_WATCHDOG_TIMEOUT);
    this.#syncCacheTimeout = normalizeCacheTimeout(options.syncCacheTimeout, DEFAULT_SYNC_CACHE_TIMEOUT);
    this.#serviceSyncDelay = normalizeServiceSyncDelay(options.serviceSyncDelay);
    this.#changesEnabled = options.changes !== false;
    this.#sseEnabled = options.sse !== false;
    this.#logging = options.logging || false;
    this.#paths = {
      login: options.loginPath || "/login",
      logout: options.logoutPath || "/logout",
      session: options.sessionPath || "/session",
      ping: options.pingPath || "/ping",
      schema: options.schemaPath || "/schema.json",
      changes: options.changesPath || "/changes",
      sse: options.ssePath || "/sse",
    };

    if (!this.#fetch) throw new Error("ApiClient requiere fetch");
    this.#tenantChannel = options.tenantChannel || (typeof window !== "undefined" && typeof BroadcastChannel === "function"
      ? new BroadcastChannel(`api-tenant:${this.#host}${this.#baseUrl}:${this.#prefix}`) : null);
    if (this.#tenantChannel) this.#tenantChannel.onmessage = ({ data }) => {
      if (data?.sessionId != null && data.sessionId === this.#session?.id && !this.#tenantChanging) this.#adoptExternalTenant();
    };
    queueMicrotask(() => this.#startPing());
  }

  get baseUrl() {
    return this.#baseUrl;
  }

  get adapter() {
    return this.#adapter;
  }

  async login(credentials = {}, { sync = true } = {}) {
    const response = await this.request(this.#paths.login, { method: "POST", body: credentials, auth: false });
    if (this.#expireSessionPromise) await this.#expireSessionPromise;
    const previousSession = (await this.sessionService().adapter.getAll())[0];
    if (previousSession?.authExpired && previousSession.user?.id != null && previousSession.user.id !== response.data?.user?.id) {
      throw new ApiClientError("Debe reconectar con el mismo usuario para conservar los datos locales", {
        status: 409,
        response: { ok: false, code: "SESSION_USER_MISMATCH" },
      });
    }
    if ((previousSession?.tenantId !== undefined || response.data?.tenantId !== undefined)
        && (previousSession?.tenantId !== response.data?.tenantId || previousSession?.user?.id !== response.data?.user?.id)) {
      return this.#startTenantChange(response.data?.tenantId, { supplied: response, sync });
    }
    if (previousSession?.user?.id !== response.data?.user?.id) this.#clearSyncState();
    this.#sessionSyncEnabled = sync;
    this.#authExpired = false;
    this.#stopPing();
    this.#closeSse();
    this.#clearWatchdog();
    this.#clearScheduledServiceSyncs();
    await this.sessionService().create(response.data || null);
    this.#session = response.data || null;
    this.#tenantVerified = response.data?.tenantId !== undefined;
    this.#sessionVersion++;
    this.#onLine("login", response.data);

    if (!sync) return response;
    await this.syncServices();
    if (this.#changesEnabled) await this.changes();
    this.#stopPing();
    if (this.#sseEnabled) await this.#openSse();
    return response;
  }

  async logout() {
    let response;
    try {
      response = await this.request(this.#paths.logout, { method: "POST" });
    } catch (error) {
      if (error.status !== 401 && error.code !== "NETWORK_ERROR") throw error;
      await this.#resetSession("logout", null);
      return { ok: true, data: null };
    }
    await this.#resetSession("logout", response.data);
    return response;
  }

  tenantChanging() { return this.#tenantChanging; }
  tenantId() { return this.#session?.tenantId; }

  async refreshSession() {
    if (this.#tenantChanging) throw this.#tenantError("Cambio de tenant en curso", "TENANT_CHANGE_IN_PROGRESS");
    const previous = this.#session || (await this.sessionService().adapter.getAll())[0];
    const response = await this.request(this.#paths.session, { token: previous?.token, requireToken: true, tenantChange: true });
    if ((previous?.tenantId !== undefined || response.data?.tenantId !== undefined)
        && (previous?.tenantId !== response.data?.tenantId || previous?.user?.id !== response.data?.user?.id)) {
      return this.#startTenantChange(response.data?.tenantId, { supplied: response, external: true });
    }
    this.#session = { ...previous, ...response.data };
    await this.sessionService().create(this.#session);
    this.#tenantVerified = response.data?.tenantId !== undefined;
    this.#emitChange({ type: "session", source: "session-updated" });
    return response;
  }

  getTenants() { return this.request("/me/tenants"); }

  async #androidUpdate(mountPath) {
    await this.syncServices();
    const schema = await this.#cachedDocument(this.#services.get("schema"));
    const mounts = (schema?.updates || []).filter(mount => mount.platform === "android" && (!mountPath || mount.mountPath === mountPath));
    if (mounts.length !== 1) throw new Error(mounts.length ? "Hay varios montajes Android; indique mountPath" : "No hay actualizaciones Android configuradas");
    return mounts[0];
  }

  #updateUrl(path) {
    if (typeof path !== "string" || !path) throw new TypeError("Ruta de actualización inválida");
    const url = new URL(path, `${this.#host}/`);
    if (url.origin !== new URL(this.#host).origin) throw new TypeError("La actualización debe pertenecer al mismo servidor");
    return url.href;
  }

  async checkAndroidUpdate({ mountPath, updater } = {}) {
    if (typeof updater?.getInstalledVersion !== "function") throw new TypeError("updater requiere getInstalledVersion()");
    const mount = await this.#androidUpdate(mountPath);
    const installed = await updater.getInstalledVersion();
    const current = installed?.version?.code;
    if (!Number.isSafeInteger(current) || current < 0) throw new TypeError("Código de versión instalada inválido");
    const metadata = await this.request(this.#updateUrl(mount.operations.metadata?.path), { requireToken: true, cache: "no-store" });
    const available = metadata?.elements?.[0]?.versionCode;
    if (!Number.isSafeInteger(available) || available < 0) throw new TypeError("versionCode inválido en la metadata");
    return available > current;
  }

  async downloadAndroidUpdate({ mountPath, updater, downloadOptions = {} } = {}) {
    if (typeof updater?.download !== "function") throw new TypeError("updater requiere download()");
    if (typeof updater?.stop !== "function") throw new TypeError("updater requiere stop()");
    const mount = await this.#androidUpdate(mountPath);
    const token = await this.token();
    if (!token) throw new ApiClientError("Sesion local requerida", { status: 401 });
    const url = this.#updateUrl(mount.operations.download?.path);
    const downloadId = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const started = performance.now();
    let lastProgress = null;
    let lastProgressLog = -Infinity;
    let active = true;
    const errorDetails = error => Object.fromEntries(["name", "message", "code", "status", "stack"].filter(key => error?.[key] !== undefined)
      .map(key => [key, typeof error[key] === "string" ? error[key].replaceAll(token, "[REDACTED]") : error[key]]));
    const debug = (event, details = {}) => {
      try { this.#log("android.download", event, { downloadId, mountPath: mount.mountPath, path: new URL(url).pathname,
        durationMs: Math.round(performance.now() - started), ...details }); } catch { /* Logging must not interrupt a native download. */ }
    };
    debug("start", { timeoutMs: 120_000 });
    let timer;
    try {
      const result = await Promise.race([
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            debug("timeout", { lastProgress });
            reject(new ApiClientError("La descarga del APK superó los 2 minutos", {
              response: { ok: false, code: "DOWNLOAD_TIMEOUT" },
            }));
            Promise.resolve().then(() => { debug("stop.start"); return updater.stop(); })
              .then(() => debug("stop.complete"), error => debug("stop.error", { error: errorDetails(error) }));
          }, 120_000);
        }),
        updater.download(url, { ...downloadOptions, authorization: `Bearer ${token}`, onDownloadProgress: event => {
          if (!active) return;
          lastProgress = Object.fromEntries(["progress", "bytes", "bytesReceived", "bytesWritten"].filter(key => Number.isFinite(event?.[key])).map(key => [key, event[key]]));
          if (performance.now() - lastProgressLog >= 1000 || event?.progress === 100) {
            lastProgressLog = performance.now();
            debug("progress", lastProgress);
          }
          downloadOptions.onDownloadProgress?.(event);
        } }),
      ]);
      debug("complete", { lastProgress });
      return result;
    } catch (error) {
      debug("error", { error: errorDetails(error), lastProgress });
      throw error;
    } finally { active = false; clearTimeout(timer); }
  }

  async updateUserOptions(options) {
    return this.#updateUser("/me/options", { options });
  }

  async setUserTenant(tenantId) {
    return this.#updateUser("/me/tenant", { tenantId });
  }

  async #updateUser(path, body) {
    const response = await this.request(path, { method: "PATCH", body });
    const session = (await this.sessionService().adapter.getAll())[0];
    await this.sessionService().create({ ...session, user: response.data });
    this.#session = { ...session, user: response.data };
    this.#emitChange({ type: "session", source: "session-updated" });
    return response;
  }

  async updateSessionOptions(options) {
    const response = await this.request("/session/options", { method: "PATCH", body: { options } });
    const session = (await this.sessionService().adapter.getAll())[0];
    this.#session = { ...session, ...response.data };
    await this.sessionService().create(this.#session);
    this.#emitChange({ type: "session", source: "session-updated" });
    return response;
  }

  setSessionTenant(tenantId) { return this.#startTenantChange(tenantId); }

  #startTenantChange(tenantId, options = {}) {
    if (this.#tenantChangePromise) return Promise.reject(this.#tenantError("Cambio de tenant en curso", "TENANT_CHANGE_IN_PROGRESS"));
    let failed = false;
    const task = this.#changeTenant(tenantId, options).catch(error => { failed = true; throw error; }).finally(() => {
      this.#tenantChangePromise = null;
      this.#tenantChanging = false;
      this.#tenantReloading = false;
      this.#emitChange({ type: "session", source: "tenant-change-finished" });
      if (failed && !this.#tenantConflict && this.#sessionSyncEnabled) this.#startPing();
    });
    this.#tenantChangePromise = task;
    return task;
  }

  async #changeTenant(tenantId, { supplied, external = false, sync = true } = {}) {
    this.#tenantChanging = true;
    const previous = this.#session || (await this.sessionService().adapter.getAll())[0];
    const wasSyncEnabled = this.#sessionSyncEnabled;
    let changed = false;
    let committed = false;
    let mutationSent = false;
    try {
      this.#sessionSyncEnabled = false;
      this.#sessionVersion++;
      this.#stopPing(); this.#closeSse(); this.#clearWatchdog(); this.#clearScheduledServiceSyncs();
      this.#changesAbort?.abort();
      for (const controller of this.#requests) controller.abort();
      this.#emitChange({ type: "session", source: "tenant-changing" });
      await Promise.allSettled([...this.#activeOperations, ...this.#backgroundServiceSyncs.values(), ...this.#cachedRequests.values(),
        this.#syncServicesPromise, this.#backgroundSyncPromise, this.#changesPromise].filter(Boolean));
      const cachedSchema = await this.#cachedDocument(this.#services.get("schema") || new SchemaService({ client: this, prefix: this.#prefix, createAdapter: this.#createAdapter }));
      const services = new Map(this.#services);
      for (const descriptor of discoverServiceDescriptors(cachedSchema || {}, this.#baseUrl)) {
        if (!services.has(descriptor.name)) services.set(descriptor.name, new BaseService({ client: this, prefix: this.#prefix, createAdapter: this.#createAdapter, ...descriptor }));
      }
      const hasPending = async () => {
        for (const [name, service] of services) if (!["schema", "session", "pending"].includes(name) && (await service.pending()).data.length) return true;
        return false;
      };
      if (!external && (tenantId !== previous?.tenantId || supplied && supplied.data?.user?.id !== previous?.user?.id) && await hasPending()) {
        throw this.#tenantError("Envie o elimine los pendientes antes de cambiar de tenant", "TENANT_PENDING_OPERATIONS");
      }
      const stored = (await this.sessionService().adapter.getAll())[0];
      mutationSent = !external && !supplied;
      const response = supplied || await this.request(external ? this.#paths.session : "/session/tenant", {
        method: external ? "GET" : "PATCH", body: external ? undefined : { tenantId },
        token: external ? stored?.token || previous?.token : previous?.token, tenantChange: true, requireToken: true,
      });
      const session = { ...previous, ...response.data, token: response.data?.token || stored?.token || previous?.token, authExpired: false };
      changed = session.tenantId !== previous?.tenantId || session.user?.id !== previous?.user?.id;
      if (external && changed && await hasPending()) {
        this.#tenantConflict = true;
        throw this.#tenantError("El tenant cambio en otra conexion y hay pendientes locales; restaure el tenant anterior para enviarlos", "TENANT_CHANGED_WITH_PENDING");
      }
      if (changed) {
        this.#clearSyncState();
        for (const service of services.values()) await service.clear();
        await this.#adapter.clear();
        this.#services.clear();
        this.#services.set("pending", new PendingService({ client: this, prefix: this.#prefix }));
        this.#lastReceivedAt = null;
      }
      this.#session = session;
      await this.sessionService().create(session);
      committed = true;
      this.#tenantConflict = false;
      this.#tenantVerified = true;
      this.#authExpired = false;
      this.#sessionSyncEnabled = sync;
      this.#tenantReloading = true;
      this.#onLine("tenant-changed", session);
      if (!external) this.#tenantChannel?.postMessage({ sessionId: previous?.id });
      if (sync) {
        await this.syncServices(changed);
        if (changed) {
          this.#clearScheduledServiceSyncs();
          const pulls = await Promise.allSettled([...this.#services].filter(([name]) => !["schema", "session", "pending"].includes(name)).map(([, service]) => service.pull()));
          const failure = pulls.find(result => result.status === "rejected");
          if (failure) throw failure.reason;
        }
        if (this.#changesEnabled) await this.changes();
        if (this.#sseEnabled) await this.#openSse();
      }
      return response;
    } catch (error) {
      if (!changed) this.#sessionSyncEnabled = wasSyncEnabled;
      if (changed && !committed || mutationSent && error.code === "NETWORK_ERROR") this.#tenantConflict = true;
      if (this.#tenantConflict) this.#sessionSyncEnabled = false;
      this.#emitChange({ type: "session", source: "tenant-change-failed", error });
      throw error;
    }
  }

  #tenantError(message, code) { return new ApiClientError(message, { status: 409, response: { ok: false, code } }); }

  async #verifyTenantSession() {
    if (this.#tenantVerified || this.#session?.tenantId === undefined) return;
    if (this.#tenantVerification) return this.#tenantVerification;
    const verification = (async () => {
      const response = await this.request(this.#paths.session, { token: this.#session.token, tenantChange: true, requireToken: true });
      if (response.data?.tenantId !== this.#session.tenantId || response.data?.user?.id !== this.#session.user?.id) {
        this.#adoptExternalTenant();
        throw this.#tenantError("El tenant cambio en el servidor; espere la recarga", "TENANT_CHANGED");
      }
      this.#tenantVerified = true;
    })();
    this.#tenantVerification = verification;
    try { await verification; }
    finally { if (this.#tenantVerification === verification) this.#tenantVerification = null; }
  }

  #adoptExternalTenant() {
    if (this.#tenantChanging) return;
    this.#startTenantChange(undefined, { external: true }).catch(error => this.#emitChange({ type: "error", source: "tenant-change-failed", error }));
  }

  async #checkStoredTenant() {
    if (this.#tenantChanging) return;
    const stored = (await this.sessionService().adapter.getAll())[0];
    if (!this.#session) { this.#session = stored || null; return; }
    if (stored && (stored.tenantId !== this.#session.tenantId || stored.user?.id !== this.#session.user?.id)) {
      this.#adoptExternalTenant();
      throw this.#tenantError("El tenant de la sesion cambio; espere la recarga", "TENANT_CHANGED");
    }
  }

  trackServiceOperation(service, method, execute) {
    if (this.#session?.tenantId === undefined && !this.#tenantChanging && !this.#tenantConflict) return execute();
    return this.#trackTenantOperation(service, method, execute);
  }

  async #trackTenantOperation(service, method, execute) {
    await this.#checkStoredTenant();
    if (this.#tenantConflict) throw this.#tenantError("Restaure el tenant de los pendientes locales", "TENANT_CHANGED_WITH_PENDING");
    if (this.#tenantChanging && !(this.#tenantReloading && ["pull", "pullOne", "applyData"].includes(method))) {
      throw this.#tenantError("Cambio de tenant en curso", "TENANT_CHANGE_IN_PROGRESS");
    }
    if (this.#services.get(service.name) !== service) throw this.#tenantError("El servicio fue reemplazado; obtengalo nuevamente", "SERVICE_REPLACED");
    const task = Promise.resolve().then(execute);
    this.#activeOperations.add(task);
    const done = () => this.#activeOperations.delete(task);
    task.then(done, done);
    return task;
  }

  async #resetSession(source, data) {
    this.#tenantVerified = false;
    if (source !== "auth-expired") { this.#session = null; this.#tenantConflict = false; }
    this.#sessionVersion++;
    this.#stopPing();
    this.#closeSse();
    this.#clearWatchdog();
    this.#changesAbort?.abort();
    this.#changesAbort = null;
    this.#changesPromise = null;
    this.#clearScheduledServiceSyncs();
    if (source === "auth-expired") {
      this.#authExpired = true;
      this.#sessionSyncEnabled = false;
      const previousSession = (await this.sessionService().adapter.getAll())[0] || { id: "session" };
      await this.sessionService().create({ ...previousSession, token: null, authExpired: true });
    } else {
      this.#clearSyncState();
      await this.#clearServices();
      await this.#adapter.clear();
      this.#services.clear();
      this.#services.set("pending", new PendingService({ client: this, prefix: this.#prefix, createAdapter: this.#createAdapter }));
      this.#lastReceivedAt = null;
      this.#authExpired = false;
      this.#sessionSyncEnabled = true;
    }
    this.#offLine(source, data);
    this.#startPing();
  }

  sessionService(){
    if (!this.#services.has("session")) this.#services.set('session', new SessionService({ client: this, prefix: this.#prefix, createAdapter: this.#createAdapter, path: this.#paths.session }));    
    return this.service("session")
  }
  async session() {
    const session = (await this.sessionService().adapter.getAll()).find(record => record && (Object.hasOwn(record, "token") || record.authExpired)) || {};
    if (session.authExpired) {
      this.#authExpired = true;
      this.#sessionSyncEnabled = false;
      return {};
    }
    if (!this.#session?.token) this.#session = session;
    if (session?.token && this.#sessionSyncEnabled && !this.#tenantChanging && !this.#syncServicesPromise) await this.syncServices();
    return session;
  }

  async #expireSession(error, sessionVersion) {
    if (this.#expireSessionPromise) return this.#expireSessionPromise;
    if (sessionVersion !== this.#sessionVersion) return;

    const expiration = this.#resetSession("auth-expired", error?.response || null);
    this.#expireSessionPromise = expiration;
    try {
      await expiration;
    } finally {
      if (this.#expireSessionPromise === expiration) this.#expireSessionPromise = null;
    }
  }

  async token() {
    return (await this.session())?.token || null;
  }

  service(name) {
    const service = this.#services.get(name);
    if (!service) throw new Error(`Servicio "${name}" no descubierto`);
    return service;
  }

  services() {
    return new Map(this.#services);
  }

  async cachedRequest(key, path, { force = false, ...options } = {}) {
    const cacheKey = `cache:${key}`;
    const cached = await this.#adapter.get(cacheKey);
    if (!force && cached && Object.hasOwn(cached, "data")) {
      const response = { ok: true, data: cached.data, cached: true };
      if (!this.#isSyncCacheFresh(cached)) response.refresh = this.#refreshCachedRequest(cacheKey, path, options);
      return response;
    }
    return this.#refreshCachedRequest(cacheKey, path, options);
  }

  async markServiceCacheUpdated(name) {
    const id = this.#serviceCacheKey(name);
    await this.#adapter.put(id, { id, lastUpdateAt: this.#lastUpdateAt() });
  }

  async syncServices(force = false) {
    if (this.#authExpired) throw new ApiClientError("Sesion expirada; vuelva a iniciar sesion", { status: 401 });
    this.#sessionSyncEnabled = true;
    if (this.#syncServicesPromise) {
      this.#log("schema", "reutilizando sincronizacion en curso");
      return this.#syncServicesPromise;
    }
    if (!force && this.#services.get("schema")) {
      this.#log("schema", "servicios ya registrados");
      return;
    }

    const sync = this.#synchronizeServices(force);
    this.#syncServicesPromise = sync;
    try {
      return await sync;
    } finally {
      if (this.#syncServicesPromise === sync) this.#syncServicesPromise = null;
    }
  }

  async #synchronizeServices(force) {
    const schemaService = new SchemaService({ client: this, prefix: this.#prefix, createAdapter: this.#createAdapter, path: this.#paths.schema });
    this.#services.set("schema", schemaService);
    const cachedSchema = await this.#cachedDocument(schemaService);
    const cacheMetadata = await schemaService.adapter.get("metadata");

    if (!force && cachedSchema && this.#isSyncCacheFresh(cacheMetadata)) {
      this.#log("schema", "usando manifiesto local vigente");
      await this.#registerSchemaServices(cachedSchema, schemaService);
      return;
    }

    if (!force && cachedSchema && cacheMetadata) {
      this.#log("schema", "usando manifiesto local vencido y actualizando en segundo plano");
      await this.#registerSchemaServices(cachedSchema, schemaService);
      if (this.#online) this.#refreshSchemaDocumentInBackground(schemaService);
      return;
    }

    await this.#refreshSchemaDocument(schemaService, force, cachedSchema);
  }

  async #refreshSchemaDocument(schemaService, force, fallbackSchema = null) {
    let schema = fallbackSchema;
    try {
      if (!this.#online) throw Error("OffLine");
      this.#log("schema", "descargando", { path: this.#paths.schema, force });
      const document = await schemaService.pull();
      if (!Array.isArray(document?.services)) throw new Error("Documento schema invalido");
      schema = document;
      this.#log("schema", "descargado", { services: document.services.length });
    } catch (error) {
      if (error.status === 401) {
        throw error;
      }
      schema ||= await this.#cachedDocument(schemaService);
      if (!schema) {
        if (error.message === "OffLine") {
          this.#log("schema", "sin conexion ni manifiesto local");
          return;
        }
        throw error;
      }
      this.#log("schema", "fallo la descarga; usando manifiesto local", { message: error.message, status: error.status });
    }

    await this.#registerSchemaServices(schema, schemaService, { force });
    if (schema && schema !== fallbackSchema) {
      await schemaService.adapter.put("metadata", { id: "metadata", lastUpdateAt: this.#lastUpdateAt() });
      this.#log("schema", "cache actualizado");
    }
  }

  #refreshSchemaDocumentInBackground(schemaService) {
    if (this.#backgroundSyncPromise) return;
    this.#log("schema", "iniciando actualizacion en segundo plano");
    const refresh = this.#refreshSchemaDocument(schemaService, false)
      .catch((error) => {
        if (error?.status !== 401) console.error("api-client, syncServices", error);
      })
      .finally(() => {
        if (this.#backgroundSyncPromise === refresh) this.#backgroundSyncPromise = null;
      });
    this.#backgroundSyncPromise = refresh;
  }

  async #registerSchemaServices(schema, schemaService, { force = false } = {}) {
    this.#log("schema", "registrando servicios", { services: schema.services?.length || 0 });
    for (const descriptor of discoverServiceDescriptors(schema, this.#baseUrl)) {
      if (!descriptor.operations.list) continue;
      const service = new BaseService({ client: this, prefix: this.#prefix, createAdapter: this.#createAdapter, ...descriptor });
      if (service.cache && this.#session?.tenantId !== undefined) {
        const scopeId = `tenant:${descriptor.name}`;
        const scope = await this.#adapter.get(scopeId);
        if (scope?.tenantId !== this.#session.tenantId || scope?.userId !== this.#session.user?.id) {
          if ((await service.pending()).data.length) {
            this.#services.set(descriptor.name, service);
            this.#tenantConflict = true;
            throw this.#tenantError("Hay pendientes cuyo tenant local no coincide con la sesion", "TENANT_CHANGED_WITH_PENDING");
          }
          await service.clear();
        }
        await this.#adapter.put(scopeId, { id: scopeId, tenantId: this.#session.tenantId, userId: this.#session.user?.id });
      }
      this.#services.set(descriptor.name, service);
      if (Object.keys(descriptor.schemas || {}).length > 0) await schemaService.update(descriptor.name, descriptor.schemas);
      if (!service.cache) continue;
      try {
        const localRecords = (await service.list()).data;
        const cacheFresh = await this.#isServiceCacheFresh(descriptor.name);
        if (force || localRecords.length === 0 || !cacheFresh) {
          this.#scheduleServiceRefresh(service, { force, reason: localRecords.length === 0 ? "sin datos locales" : "cache vencido" });
        }
      } catch (error) {
        if (error?.status === 401) {
          throw error;
        }
        console.error("api-client, syncServices", error);
      }
    }
  }

  #refreshServiceInBackground(service) {
    if (!service.cache) return;
    if (!this.#online || !this.#sessionSyncEnabled || this.#authExpired) return;
    if (this.#backgroundServiceSyncs.has(service.name)) return;
    this.#log("service", "actualizando en segundo plano", { service: service.name });
    const refresh = service.pull()
      .catch((error) => {
        if (error?.status !== 401) console.error("api-client, service refresh", service.name, error);
      })
      .finally(() => this.#backgroundServiceSyncs.delete(service.name));
    this.#backgroundServiceSyncs.set(service.name, refresh);
  }

  #scheduleServiceRefresh(service, { force = false, reason } = {}) {
    if (!service.cache) return;
    if (!this.#online || !this.#sessionSyncEnabled || this.#authExpired) return;
    if (this.#serviceSyncDelay === false) {
      this.#log("service", "precarga desactivada", { service: service.name, reason });
      return;
    }
    if (this.#backgroundServiceSyncs.has(service.name) || this.#scheduledServiceSyncs.has(service.name)) return;

    const delay = force ? 0 : this.#serviceSyncDelay;
    this.#log("service", "precarga programada", { service: service.name, delay, reason });
    const timer = setTimeout(async () => {
      this.#scheduledServiceSyncs.delete(service.name);
      const localRecords = (await service.list()).data;
      if (!force && localRecords.length > 0 && await this.#isServiceCacheFresh(service.name)) {
        this.#log("service", "precarga omitida; cache actualizada", { service: service.name });
        return;
      }
      this.#refreshServiceInBackground(service);
    }, delay);
    timer.unref?.();
    this.#scheduledServiceSyncs.set(service.name, timer);
  }

  #serviceCacheKey(name) {
    return `sync:${name}`;
  }

  async #isServiceCacheFresh(name) {
    return this.#isSyncCacheFresh(await this.#adapter.get(this.#serviceCacheKey(name)));
  }

  #refreshCachedRequest(cacheKey, path, options) {
    if (this.#cachedRequests.has(cacheKey)) return this.#cachedRequests.get(cacheKey);
    const refresh = this.request(path, options)
      .then(async (response) => {
        await this.#adapter.put(cacheKey, { id: cacheKey, data: response.data, lastUpdateAt: this.#lastUpdateAt() });
        return response;
      })
      .finally(() => this.#cachedRequests.delete(cacheKey));
    this.#cachedRequests.set(cacheKey, refresh);
    return refresh;
  }

  async #cachedDocument(service) {
    const document = await service.adapter.get("document");
    if (document) return document;
    return (await service.adapter.getAll()).find((record) => record?.schema) || null;
  }

  #isSyncCacheFresh(metadata) {
    const updatedAt = Date.parse(metadata?.lastUpdateAt || "");
    return Number.isFinite(updatedAt) && Date.now() - updatedAt < this.#syncCacheTimeout;
  }

  #lastUpdateAt() {
    return dayjs().format("YYYY-MM-DDTHH:mm:ss.SSSZ");
  }

  connected() {
    return this.#online;
  }

  async diagnostics() {
    const sessionVersion = this.#sessionVersion;
    const services = [...this.#services.values()].filter(service => service.cache && !["schema", "session", "pending"].includes(service.name));
    let session;
    try {
      const records = await this.sessionService().adapter.getAll();
      session = records.find(record => record && (Object.hasOwn(record, "token") || record.authExpired)) || null;
    } catch {
      session = undefined;
    }
    const pending = await Promise.all(services.map(async service => {
      try {
        const { data } = await service.pending();
        return { service: service.name, pending: data.length, failed: data.filter(record => record.status === "error").length };
      } catch {
        return { service: service.name, pending: null, failed: null };
      }
    }));
    if (sessionVersion !== this.#sessionVersion || this.#tenantChanging || this.#tenantReloading) {
      throw new ApiClientError("La sesión cambió durante el diagnóstico", { status: 409, response: { code: "SESSION_CHANGED" } });
    }
    const complete = session !== undefined && pending.every(item => item.pending !== null);
    const expired = this.#authExpired || Boolean(session?.authExpired);
    return {
      timestamp: new Date().toISOString(),
      application: { name: this.#clientHeaders["X-App-Name"] ?? null, version: this.#clientHeaders["X-App-Version"] ?? null, apiKitVersion: version },
      connection: { online: this.#online, sseConnected: Boolean(this.#sseReader), lastPing: this.#lastPing && { ...this.#lastPing } },
      session: { status: expired ? "expired" : session === undefined ? "unknown" : session?.token ? "local" : "missing", tenantConflict: this.#tenantConflict },
      storage: { available: complete },
      sync: {
        lastReceivedAt: this.#lastReceivedAt,
        pending: complete ? pending.reduce((total, item) => total + item.pending, 0) : null,
        failed: complete ? pending.reduce((total, item) => total + item.failed, 0) : null,
        services: pending,
      },
    };
  }

  lastReceivedAt() {
    return this.#lastReceivedAt;
  }

  syncState() {
    return [...this.#syncState.values()].map(({ state }) => ({ ...state,
      ...(state.error && { error: { ...state.error } }),
    }));
  }

  /** Internal lifecycle shared by service downloads and pending uploads. */
  beginSync(service, direction) {
    const key = `${direction}:${service}`;
    const run = { state: { service, direction, status: "starting", count: 0, total: null, succeeded: 0, failed: 0 } };
    const update = patch => {
      if (this.#syncState.get(key) !== run) return;
      run.state = { ...run.state, ...patch };
      const event = { ...run.state, ...(run.state.error && { error: { ...run.state.error } }) };
      this.#emitChange({ type: "sync", ...event });
    };
    this.#syncState.set(key, run);
    update({});
    return {
      update,
      complete: patch => update({ ...patch, status: "completed" }),
      fail: error => update({ status: "error", error: {
        name: error?.name || "Error", message: error?.message || String(error),
        ...(error?.code !== undefined && { code: error.code }),
        ...(error?.status !== undefined && { status: error.status }),
      } }),
    };
  }

  #clearSyncState() {
    this.#syncState.clear();
    this.#emitChange({ type: "sync", source: "reset" });
  }

  destroy() {
    this.#clearSyncState();
    this.#tenantChannel?.close();
    for (const controller of this.#requests) controller.abort();
    this.#stopPing();
    this.#clearScheduledServiceSyncs();
    this.#closeSse();
    this.#clearWatchdog();
    this.#listeners.clear();
  }

  /** Stops background synchronization and releases client listeners; alias of destroy(). */
  disconnect() {
    this.destroy();
  }

  onChange(listener) {
    if (typeof listener !== "function") throw new TypeError("listener debe ser una funcion");
    this.#listeners.add(listener);
    return () => this.offChange(listener);
  }

  offChange(listener) {
    this.#listeners.delete(listener);
  }

  notifyChange(event = {}) {
    this.#emitChange({ type: "cache", ...event });
  }

  async changes(since) {
    if (this.#changesPromise) return this.#changesPromise;

    const changes = this.#requestChanges(since);
    this.#changesPromise = changes;
    try {
      return await changes;
    } finally {
      if (this.#changesPromise === changes) this.#changesPromise = null;
    }
  }

  async #requestChanges(since) {
    const controller = new AbortController();
    this.#changesAbort = controller;
    await this.#restoreLastReceivedAt();
    const requestedSince = formatUrlDateTime(since || this.#lastReceivedAt || new Date(0));
    const query = { since: requestedSince };
    let response;
    try {
      response = await this.request(this.#paths.changes, { query, signal: controller.signal });
      controller.signal.throwIfAborted();
    } finally {
      if (this.#changesAbort === controller) this.#changesAbort = null;
    }
    const applied = await this.#applyChangesData(response.data);
    if (applied) await this.markDataReceived(response.lastUpdateAt);
    const receivedAt = this.#lastReceivedAt;
    this.#onLine("changes", response.data, { lastReceivedAt: receivedAt });
    this.#emitChange({ type: "changes", data: response.data, lastReceivedAt: receivedAt });
    return response;
  }

  async request(path, options = {}) {
    if (!options.tenantChange) {
      if (this.#tenantConflict) throw this.#tenantError("El tenant cambio y hay pendientes locales", "TENANT_CHANGED_WITH_PENDING");
      if (this.#tenantChanging && !this.#tenantReloading) throw this.#tenantError("Cambio de tenant en curso", "TENANT_CHANGE_IN_PROGRESS");
      if (this.#session?.tenantId !== undefined) await this.#checkStoredTenant();
    }
    const controller = new AbortController();
    this.#requests.add(controller);
    try {
      return await this.#request(path, { ...options, sessionVersion: this.#sessionVersion,
        signal: options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal });
    } finally { this.#requests.delete(controller); }
  }

  async #request(path, options = {}) {
    const url = this.url(path, options.query);
    const headers = { Accept: "application/json", ...this.#clientHeaders, ...(options.headers || {}) };
    const body = encodeBody(options.body, headers);
    const token = options.auth === false ? null : options.token || await this.token() || null;
    if (options.auth !== false && token && !options.tenantChange) await this.#verifyTenantSession();
    if (options.auth !== false && this.#authExpired) throw new ApiClientError("Sesion expirada; vuelva a iniciar sesion", { status: 401 });
    const sessionVersion = options.sessionVersion;
    if (sessionVersion !== this.#sessionVersion) throw new DOMException("Sesion cambiada", "AbortError");
    if (options.requireToken && !token) throw new ApiClientError("Sesion local requerida", { status: 401 });
    if (options.auth !== false && token) headers.Authorization = `Bearer ${token}`;

    let response;
    try {
      response = await this.#fetch(url, { method: options.method || "GET", headers, body, signal: options.signal, cache: options.cache });
    } catch (error) {
      if (options.signal?.aborted || error.name === "AbortError") throw error;
      const payload = { ok: false, code: "NETWORK_ERROR", message: error.message || "Error de red", error };
      if (sessionVersion === this.#sessionVersion) {
        this.#closeSse();
        this.#clearWatchdog();
        this.#offLine("request", payload);
        this.#startPing();
      }
      throw new ApiClientError(payload.message, { response: payload });
    }
    const contentType = response.headers?.get?.("content-type") || "";
    const payload = options.responseType === "blob" && response.ok
      ? { blob: await response.blob(), filename: downloadFilename(response.headers.get("content-disposition") || ""), contentType }
      : contentType.includes("application/json") ? await response.json() : await response.text();
    if (!response.ok || payload?.ok === false){
      const error = new ApiClientError(payload?.message || response.statusText, {
        status: response.status, response: payload, txId: response.headers?.get?.("x-transaction-id") || null,
      });
      if (error.status === 401 && options.auth !== false) await this.#expireSession(error, sessionVersion);
      if (error.code === "TENANT_MISMATCH" && !options.tenantChange && !this.#tenantChanging) {
        this.#tenantVerified = false;
        this.#adoptExternalTenant();
      }
      throw error;
    }

    if (options.auth !== false && sessionVersion !== this.#sessionVersion) throw new DOMException("Sesion cambiada", "AbortError");
    return payload;
  }

  url(path, query = {}) {
    const url = new URL(/^https?:\/\//i.test(path) ? path : joinUrl(joinUrl(this.#host, this.#baseUrl), path));
    if (url.origin !== new URL(this.#host).origin) throw new TypeError("La URL debe pertenecer al mismo servidor");
    for (const [key, value] of Object.entries(query || {})) {
      if (value === undefined || value === null) continue;
      url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  async #ping() {
    if (this.#pingPromise) return this.#pingPromise;

    const ping = this.#runPing();
    this.#pingPromise = ping;
    try {
      return await ping;
    } finally {
      if (this.#pingPromise === ping) this.#pingPromise = null;
    }
  }

  async #runPing() {
    const controller = new AbortController();
    this.#pingAbort = controller;
    const timeout = setTimeout(() => controller.abort(), this.#pingTimeout);
    timeout.unref?.();
    try {
      await this.#pingRequest(controller.signal);
    } catch {
      if (this.#pingAbort === controller) this.#offLine("ping");
      if (this.#pingAbort === controller) this.#pingAbort = null;
      clearTimeout(timeout);
      return;
    }

    try {
      if (!this.#sessionSyncEnabled) return;
      const localSession = await this.session() || null;
      if (!localSession?.token) throw new ApiClientError("Sesion local requerida", { status: 401 });
      await this.#verifyTenantSession();
      await this.syncServices();
      if (this.#changesEnabled) await this.changes();
      this.#stopPing();
      if (this.#sseEnabled) await this.#openSse();
    } catch {
      this.#closeSse();
    } finally {
      if (this.#pingAbort === controller) this.#pingAbort = null;
      clearTimeout(timeout);
    }
  }

  async #pingRequest(signal) {
    const started = performance.now();
    const response = await this.request(this.#paths.ping, { method: "GET", auth: false, signal });
    this.#lastPing = { timestamp: new Date().toISOString(), latencyMs: Math.round(performance.now() - started) };
    const localSession = (await this.sessionService().adapter.getAll())[0];
    signal.throwIfAborted();
    if (localSession?.authExpired) {
      this.#authExpired = true;
      this.#sessionSyncEnabled = false;
    }
    if (!this.#authExpired) this.#onLine("ping", response.data);
    return response;
  }

  #startPing() {
    if (this.#tenantChanging || this.#tenantConflict) return;
    if (this.#pingTimer) return;
    this.#pingTimer = setInterval(() => {this.#ping()}, this.#pingInterval);
    this.#pingTimer.unref?.();
    this.#ping();
  }

  #stopPing() {
    const abort = this.#pingAbort;
    this.#pingAbort = null;
    abort?.abort();
    if (!this.#pingTimer) return;
    clearInterval(this.#pingTimer);
    this.#pingTimer = null;
  }

  async #openSse() {
    if (!this.#sseEnabled) return;
    if (this.#sseAbort) return;

    if (this.#sseOpenPromise) return this.#sseOpenPromise;

    const opening = this.#startSse();
    this.#sseOpenPromise = opening;
    try {
      return await opening;
    } finally {
      if (this.#sseOpenPromise === opening) this.#sseOpenPromise = null;
    }
  }

  async #startSse() {
    if (!(await this.token())) return;
    if (this.#sseAbort) return;
    const controller = new AbortController();
    this.#sseAbort = controller;
    const headers = { Accept: "text/event-stream", ...this.#clientHeaders };
    const token = await this.token();
    if (token) headers.Authorization = `Bearer ${token}`;
    const sessionVersion = this.#sessionVersion;

    this.#fetch(this.url(this.#paths.sse), { headers, signal: controller.signal })
      .then(async (response) => {
        controller.signal.throwIfAborted();
        if (response.status === 401) {
          const error = new ApiClientError(response.statusText, { status: response.status });
          await this.#expireSession(error, sessionVersion);
          throw error;
        }
        if (!response.ok) throw new Error(response.statusText);
        this.#resetWatchdog();
        return this.#readSse(response, sessionVersion);
      })
      .catch(() => {
        if (this.#sseAbort === controller) {
          this.#closeSse();
          this.#offLine("sse");
          this.#startPing();
        }
      });
  }

  async #readSse(response, sessionVersion) {
    if (!response.body?.getReader) return;
    const reader = response.body.getReader();
    this.#sseReader = reader;
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (this.#sseAbort) {
        const { done, value } = await reader.read();
        if (done || !this.#sseAbort || this.#sseReader !== reader) break;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split(/\r?\n\r?\n/);
        buffer = parts.pop() || "";
        for (const part of parts) {
          if (sessionVersion !== this.#sessionVersion) break;
          await this.#handleSseMessage(part, sessionVersion);
        }
      }
    } finally {
      if (this.#sseReader === reader) this.#sseReader = null;
      reader.releaseLock?.();
    }
  }

  async #handleSseMessage(raw, sessionVersion) {
    if (!raw.trim()) return;
    if (/^event:\s*tenant-changed\s*$/m.test(raw)) { this.#closeSse(); this.#adoptExternalTenant(); return; }
    if (/^event:\s*(auth-expired|session-closed)\s*$/m.test(raw)) {
      await this.#expireSession(new ApiClientError("La sesion fue cerrada o expiro", {
        status: 401, response: { ok: false, code: "SESSION_CLOSED" },
      }), sessionVersion);
      return;
    }
    this.#onLine("sse");
    this.#resetWatchdog();
    const lines = raw.split(/\r?\n/);
    const dataLines = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart());
    if (dataLines.length === 0) return;

    let data = dataLines.join("\n");
    try {
      data = JSON.parse(data);
    } catch (error) {
      console.error("[api] [sse]", error);
    }
    if (await this.#applyServiceData(data)) await this.markDataReceived(data?.lastUpdateAt);
    const receivedAt = this.#lastReceivedAt;
    this.#emitChange({ type: "sse", data, lastReceivedAt: receivedAt });
  }

  async #applyServiceData(data) {
    if (!data || typeof data !== "object") return;
    const serviceName = data.service || data.serviceName || data.tableName;
    if (!serviceName || serviceName === "audit") return;
    const service = data.service || data.serviceName ? this.#services.get(serviceName)
      : [...this.#services.values()].find(service => service.tableName === data.tableName) || this.#services.get(serviceName);
    if (!service) return;
    await service.applyData(data);
    return true;
  }

  async #applyChangesData(data) {
    if (!Array.isArray(data)) return 0;
    let applied = 0;
    for (const change of data) if (await this.#applyServiceData(change)) applied++;
    return applied;
  }

  #resetWatchdog() {
    this.#clearWatchdog();
    this.#watchdogTimer = setTimeout(() => {
      this.#closeSse();
      this.#offLine("watchdog");
      this.#startPing();
    }, this.#sseWatchdogTimeout);
    this.#watchdogTimer.unref?.();
  }

  #clearWatchdog() {
    if (!this.#watchdogTimer) return;
    clearTimeout(this.#watchdogTimer);
    this.#watchdogTimer = null;
  }

  #closeSse() {
    const abort = this.#sseAbort;
    const reader = this.#sseReader;
    this.#sseAbort = null;
    this.#sseReader = null;
    abort?.abort();
    reader?.cancel?.().catch?.(() => {});
  }

  async #clearServices() {
    this.#clearScheduledServiceSyncs();
    for (const [serviceName, service] of this.#services.entries()) {
      await service.clear();
      await this.#adapter.delete(this.#serviceCacheKey(serviceName));
    }
  }

  #onLine(source, data, extra = {}) {
    const changed = !this.#online;
    this.#online = true;
    this.#emitChange({ type: "online", source, data, changed, ...extra });
  }

  #offLine(source, data) {
    const changed = this.#online;
    this.#online = false;
    this.#emitChange({ type: "offline", source, data, changed });
  }

  #emitChange(event) {
    for (const listener of this.#listeners) listener(event);
  }

  async #restoreLastReceivedAt() {
    if (this.#lastReceivedAt) return;
    const saved = await this.#adapter.get("changes:metadata");
    if (saved?.lastUpdateAt) this.#lastReceivedAt = formatUrlDateTime(saved.lastUpdateAt);
  }

  async markDataReceived(lastUpdateAt) {
    if (!Number.isFinite(Date.parse(lastUpdateAt))) return;
    const version = this.#sessionVersion;
    const write = this.#receivedAtWrite.then(async () => {
      const saved = await this.#adapter.get("changes:metadata");
      if (version !== this.#sessionVersion) return;
      const value = Date.parse(saved?.lastUpdateAt) > Date.parse(lastUpdateAt) ? saved.lastUpdateAt : lastUpdateAt;
      await this.#adapter.put("changes:metadata", { id: "changes:metadata", lastUpdateAt: value });
      this.#lastReceivedAt = formatUrlDateTime(value);
    });
    this.#receivedAtWrite = write.catch(() => {});
    return write;
  }

  #clearScheduledServiceSyncs() {
    for (const timer of this.#scheduledServiceSyncs.values()) clearTimeout(timer);
    this.#scheduledServiceSyncs.clear();
  }

  #log(...args) {
    if (!this.#logging) return;
    const logger = this.#logging === true ? console : this.#logging;
    logger.log?.("[api-client]", ...args);
  }
}

