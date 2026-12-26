export interface StorageAdapter<T = unknown> {
  getAll(): Promise<T[]>;
  get(key: string | number): Promise<T | null>;
  add(value: T | T[]): Promise<T | T[]>;
  put(key: string | number, value: T): Promise<T>;
  delete(key: string | number): Promise<void>;
  clear(): Promise<void>;
}

export class BaseAdapter<T = unknown> implements StorageAdapter<T> {
  getAll(): Promise<T[]>;
  get(key: string | number): Promise<T | null>;
  add(value: T | T[]): Promise<T | T[]>;
  put(key: string | number, value: T): Promise<T>;
  delete(key: string | number): Promise<void>;
  clear(): Promise<void>;
}

export class MapAdapter<T = unknown> extends BaseAdapter<T> {
  constructor(map?: Map<string | number, T>, keyOf?: (record: T) => string | number);
}

export interface LocalStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export class LocalStorageAdapter<T = unknown> extends BaseAdapter<T> {
  constructor(options?: { storage?: LocalStorageLike; prefix?: string; service?: string; keyOf?: (record: T) => string | number });
}

export interface IndexedDbKeyval {
  createStore(dbName: string, storeName: string): unknown;
  values(store: unknown): Promise<unknown[]>;
  get(key: string | number, store: unknown): Promise<unknown>;
  set(key: string | number, value: unknown, store: unknown): Promise<void>;
  setMany(entries: Array<[string | number, unknown]>, store: unknown): Promise<void>;
  del(key: string | number, store: unknown): Promise<void>;
  clear(store: unknown): Promise<void>;
}

export interface IndexedDbAdapterOptions {
  indexedDB?: IDBFactory;
  dbName?: string;
  storeName?: string;
  idbKeyval?: IndexedDbKeyval;
  keyOf?: (record: any) => string | number;
}

export class IndexedDbAdapter<T = unknown> extends BaseAdapter<T> {
  constructor(options?: IndexedDbAdapterOptions);
}

export interface CreateAdapterOptions extends IndexedDbAdapterOptions {
  type?: "memory" | "map" | "localStorage" | "indexedDB";
  storage?: LocalStorageLike;
  prefix?: string;
  service?: string;
}
export function createAdapter<T = unknown>(options?: CreateAdapterOptions): StorageAdapter<T>;

export interface ValidationErrors {
  [field: string]: string | ValidationErrors;
}

export interface ApiResponse<T = unknown> {
  data?: T;
  error?: string;
  message?: string;
  [key: string]: unknown;
}

export interface ExportFile { blob: Blob; filename: string | null; contentType: string; }
export interface ImportOptions { type?: "json" | "csv"; atomic?: boolean; preview?: boolean; duplicates?: "error" | "skip"; mapping?: Record<string, string>; }
export interface ImportRowError { row: number; errors: ValidationErrors; }
export interface ImportColumn { name: string; title: string; type: string; required: boolean; schema: Record<string, unknown>; }
export interface ImportSummary {
  total: number; created: number; valid: number; skipped: number; failed: number; rolledBack: boolean; preview: boolean;
  errors: ImportRowError[];
  columns?: ImportColumn[]; headers?: string[];
  rows?: Array<{ row: number; status: "valid" | "skipped" | "error"; data?: Record<string, unknown>; errors?: ValidationErrors }>;
}
export interface ImportResponse { ok: boolean; data: ImportSummary; }
export class ApiClientError extends Error {
  errors: ValidationErrors | null;
  status?: number;
  response?: ApiResponse;
  code: string | null;
  txId: string | null;
  constructor(message: string, options?: { status?: number; response?: ApiResponse; txId?: string | null; cause?: unknown });
}

export interface ClientDiagnostics {
  timestamp: string;
  application: { name: string | null; version: string | null; apiKitVersion: string };
  connection: { online: boolean; sseConnected: boolean; lastPing: { timestamp: string; latencyMs: number } | null };
  session: { status: "local" | "expired" | "missing" | "unknown"; tenantConflict: boolean };
  storage: { available: boolean };
  sync: {
    lastReceivedAt: string | null;
    pending: number | null;
    failed: number | null;
    services: Array<{ service: string; pending: number | null; failed: number | null }>;
  };
}

export interface ApiClientOptions {
  appName?: string;
  appVersion?: string;
  url?: string;
  baseUrl?: string;
  token?: string;
  headers?: Record<string, string>;
  adapter?: StorageAdapter;
  storage?: CreateAdapterOptions["type"];
  prefix?: string;
  changes?: boolean;
  sse?: boolean;
  schema?: boolean;
  schemaTimeout?: number;
  [key: string]: unknown;
}
export interface RequestOptions {
  responseType?: "blob";
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  query?: Record<string, unknown>;
  [key: string]: unknown;
}
export interface ChangeEvent {
  service?: string;
  action?: string;
  data?: unknown;
  [key: string]: unknown;
}

export interface SyncState {
  service: string;
  direction: "download" | "upload";
  status: "starting" | "downloading" | "uploading" | "completed" | "error";
  count: number;
  total: number | null;
  succeeded: number;
  failed: number;
  error?: { name: string; message: string; code?: string; status?: number };
}
export type SyncChangeEvent = (SyncState & { type: "sync" }) | { type: "sync"; source: "reset" };

export interface LoginOptions { sync?: boolean; }
export interface TenantInfo { id: string | number; name: string; }
export interface ClientSession {
  id?: string | number | null;
  token?: string | null;
  tenantId?: string | number;
  user?: { id: string | number; tenantId?: string | number; options?: Record<string, unknown>; [key: string]: unknown };
  options?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface AndroidUpdateOptions {
  mountPath?: string;
  updater: { getInstalledVersion(): Promise<{ version: { code: number } }> };
}
export interface AndroidDownloadOptions {
  mountPath?: string;
  updater: { download(url: string, options: Record<string, unknown>): Promise<unknown>; stop(): Promise<unknown> };
  downloadOptions?: Record<string, unknown>;
}
export class ApiClient {
  diagnostics(): Promise<ClientDiagnostics>;
  constructor(options?: ApiClientOptions);
  readonly baseUrl: string;
  readonly adapter: StorageAdapter;
  login(credentials?: Record<string, unknown>, options?: LoginOptions): Promise<unknown>;
  logout(): Promise<void>;
  tenantChanging(): boolean;
  tenantId(): string | number | undefined;
  refreshSession(): Promise<ApiResponse<ClientSession>>;
  getTenants(): Promise<ApiResponse<TenantInfo[]>>;
  checkAndroidUpdate(options: AndroidUpdateOptions): Promise<boolean>;
  downloadAndroidUpdate(options: AndroidDownloadOptions): Promise<unknown>;
  setUserTenant(tenantId: string | number): Promise<ApiResponse<NonNullable<ClientSession["user"]>>>;
  setSessionTenant(tenantId: string | number): Promise<ApiResponse<ClientSession>>;
  updateUserOptions(options: Record<string, unknown>): Promise<ApiResponse<NonNullable<ClientSession["user"]>>>;
  updateSessionOptions(options: Record<string, unknown>): Promise<ApiResponse<ClientSession>>;
  sessionService(): SessionService;
  session(): Promise<ClientSession>;
  token(): string | null;
  service(name: string): BaseService | undefined;
  services(): Map<string, BaseService>;
  cachedRequest<T = unknown>(key: string, path: string, options?: RequestOptions & { force?: boolean }): Promise<T>;
  markServiceCacheUpdated(name: string): void;
  markDataReceived(lastUpdateAt: string): Promise<void>;
  syncServices(force?: boolean): Promise<void>;
  syncState(): SyncState[];
  connected(): boolean;
  lastReceivedAt(): string | null;
  destroy(): void;
  disconnect(): void;
  onChange(listener: (event: ChangeEvent) => void): () => void;
  offChange(listener: (event: ChangeEvent) => void): void;
  notifyChange(event?: ChangeEvent): void;
  changes(since?: string | number): Promise<ChangeEvent[]>;
  request<T = unknown>(path: string, options?: RequestOptions): Promise<T>;
  url(path: string, query?: Record<string, unknown>): string;
}
export function createApiClient(options?: ApiClientOptions): ApiClient;

export interface ServiceOptions {
  client: ApiClient;
  name: string;
  tableName?: string;
  cache?: boolean;
  path?: string;
  operations?: Record<string, unknown>;
  schemas?: Record<string, unknown>;
  primaryKeyAttributes?: string[];
  primaryKeyTypes?: Record<string, string>;
  details?: Record<string, { foreignKey: string; primaryKeyAttributes: string[]; tenant?: { attribute: string }; schemas?: Record<string, unknown> }>;
  tenant?: { attribute: string };
  prefix?: string;
  createAdapter?: (options?: CreateAdapterOptions) => StorageAdapter;
}
export interface PushResult {
  ok: boolean;
  id?: string | number;
  operation?: string;
  service?: string;
  response?: ApiResponse;
  error?: string;
  errors?: ValidationErrors | null;
}
export interface PushResponse extends ApiResponse {
  ok: boolean;
  results: PushResult[];
  errors: PushResult[];
}
export type ServiceId = string | number | Record<string, string | number>;
export interface ServiceRecord { id?: string | number; [key: string]: unknown; }
export class BaseService<T extends ServiceRecord = ServiceRecord> {
  import(data: Blob | string | Record<string, unknown>[], options?: ImportOptions): Promise<ImportResponse>;
  importTemplate(query?: { type?: "json" | "csv" }): Promise<ExportFile>;
  export(query?: Record<string, unknown> & { type?: string }): Promise<ExportFile>;
  constructor(options: ServiceOptions);
  readonly client: ApiClient;
  readonly name: string;
  readonly tableName?: string;
  readonly cache: boolean;
  readonly path: string;
  readonly operations: Record<string, unknown>;
  readonly schemas: Record<string, unknown> | null;
  readonly primaryKeyAttributes: string[];
  readonly primaryKeyTypes: Record<string, string>;
  readonly details: NonNullable<ServiceOptions["details"]>;
  readonly prefix: string;
  readonly adapter: StorageAdapter<T>;
  keyOf(record?: Partial<T>): string | number | undefined;
  list(query?: Record<string, unknown>): Promise<ApiResponse<T[]>>;
  pending(): Promise<ApiResponse<T[]>>;
  get(id: ServiceId, query?: Record<string, unknown>): Promise<ApiResponse<T | null>>;
  create(data: Partial<T>, options?: { pending?: boolean }): Promise<ApiResponse<T>>;
  save(data: Partial<T>, options?: { pending?: boolean }): Promise<ApiResponse<T>>;
  update(id: ServiceId, data: Partial<T>, options?: { pending?: boolean }): Promise<ApiResponse<T>>;
  remove(id: ServiceId, options?: { pending?: boolean }): Promise<ApiResponse<T>>;
  createDetail(id: ServiceId, detail: string, data?: Record<string, unknown>): Promise<ApiResponse>;
  updateDetail(id: ServiceId, detail: string, detailId: string | number, data?: Record<string, unknown>): Promise<ApiResponse>;
  removeDetail(id: ServiceId, detail: string, detailId: string | number): Promise<ApiResponse>;
  pull(query?: Record<string, unknown>): Promise<ApiResponse<T[]>>;
  pullOne(id: ServiceId, query?: Record<string, unknown>): Promise<ApiResponse<T>>;
  applyData(data: ChangeEvent): Promise<void>;
  nextTemporaryId(): Promise<number>;
  push(id?: ServiceId | null): Promise<PushResponse>;
  pushOne(record: T): Promise<PushResult | { ok: true; data: T }>;
  validate(data: Partial<T>, operation?: string): Promise<Partial<T>>;
  validateAt(field: string, data?: Partial<T>, operation?: string): Promise<unknown>;
  validateDetail(detail: string, data?: Record<string, unknown>, operation?: string): Promise<Record<string, unknown>>;
  validateDetailAt(detail: string, field: string, data?: Record<string, unknown>, operation?: string): Promise<unknown>;
  unique(field: string, value: unknown, data?: Partial<T>): Promise<Error | null>;
  permissions(operation: string): string[];
  request<R = unknown>(operation: string, options?: { params?: Record<string, unknown>; query?: Record<string, unknown>; body?: unknown }): Promise<ApiResponse<R>>;
  clear(): Promise<void>;
}
export class PendingService<T extends ServiceRecord = ServiceRecord> extends BaseService<T> {
  list(): Promise<ApiResponse<Array<T & { service: string }>>>;
  push(): Promise<PushResponse>;
}
export class SchemaService<T extends ServiceRecord = ServiceRecord> extends BaseService<T> {}
export class SessionService<T extends ServiceRecord = ServiceRecord> extends BaseService<T> {}
export const version: string;
