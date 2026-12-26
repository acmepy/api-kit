export interface RequestContext { requestId?: string; txId?: string; tenantId?: string | number; user?: unknown; session?: unknown; audit?: { clientIp?: string; userId?: string | number | null; [key: string]: unknown }; baseUrl?: string; [key: string]: unknown; }
export { createLogViewer, parseLogLine } from "./api-log-viewer";
export type { LogViewerOptions, ParsedLogLine } from "./api-log-viewer";
export interface ApiResponse<T = unknown> { ok: true; data: T; [key: string]: unknown; }
export interface ListResponse<T = unknown> extends ApiResponse<T[]> { total?: number; page?: number; pageSize?: number; }
export class AppError extends Error { status: number; code?: string; details?: unknown; constructor(message?: string, options?: Record<string, unknown>); }
export class ConfigError extends AppError {}
export class ValidationError extends AppError {}
export class NotFoundError extends AppError {}
export class ConflictError extends AppError {}
export class AuthRequiredError extends AppError {}
export class ForbiddenError extends AppError {}
export class InternalError extends AppError {}
export class BaseModel { static init(...args: unknown[]): unknown; }
export interface ExportResult { body: string | Uint8Array; contentType: string; filename: string; }
export interface ExportColumn { name: string; title?: string; type?: string; maxLength?: number; precision?: number; scale?: number; }
export type { ImportColumn, ImportSummary, ImportResponse } from "./api-client";
export function createExportPdfTemplate(options?: { title?: string; columns?: ExportColumn[]; data?: Record<string, unknown>[] }): Record<string, unknown>;
export class BaseService<T = Record<string, unknown>> {
  constructor(options?: Record<string, unknown>);
  list(options?: { params?: Record<string, unknown>; query?: Record<string, unknown>; body?: unknown; where?: Record<PropertyKey, unknown>; transaction?: unknown }): Promise<{ data: T[]; pagination: Record<string, unknown> }>;
  get(id: string | number, options?: Record<string, unknown>): Promise<T>;
  create(data: Partial<T>, options?: Record<string, unknown>): Promise<T>;
  update(id: string | number, data: Partial<T>, options?: Record<string, unknown>): Promise<T>;
  remove(id: string | number, options?: Record<string, unknown>): Promise<void>;
  export(args?: Record<string, unknown>): Promise<ExportResult>;
  exportJson(args?: Record<string, unknown>): Promise<ExportResult>;
  exportCsv(args?: Record<string, unknown>): Promise<ExportResult>;
  exportPdf(args?: Record<string, unknown>): Promise<ExportResult>;
  exportData(args?: Record<string, unknown>): Promise<T[]>;
  exportColumns(): ExportColumn[];
  exportPdfTemplate(data: T[]): Record<string, unknown>;
  import(args?: Record<string, unknown>): Promise<import("./api-client").ImportResponse>;
  importJson(args?: Record<string, unknown>): Promise<import("./api-client").ImportResponse>;
  importCsv(args?: Record<string, unknown>): Promise<import("./api-client").ImportResponse>;
  importRows(rows: Record<string, unknown>[], args?: Record<string, unknown>): Promise<import("./api-client").ImportResponse>;
  importColumns(): import("./api-client").ImportColumn[];
  importExamples(): Record<string, unknown>[] | Promise<Record<string, unknown>[]>;
  importTemplate(args?: Record<string, unknown>): Promise<ExportResult>;
}
export class BaseRouter { constructor(options?: Record<string, unknown>); }
export class BaseModule { constructor(options?: Record<string, unknown>); }
export interface ResourceDefinition { name: string; cache?: boolean; tenant?: boolean | { attribute: string }; [key: string]: unknown; }
export function defineResource(definition: ResourceDefinition): ResourceDefinition;
export interface RouteDefinition { method: string; path: string; permission?: string; handler?: (...args: unknown[]) => unknown; [key: string]: unknown; }
export class RouteRegistry { add(route: RouteDefinition): RouteDefinition; all(): RouteDefinition[]; find(method: string, path: string): RouteDefinition | undefined; }
export interface TenantConfig { attribute: string; type?: string; maxLength?: number; }
export interface UpdateMount { mountPath: string; root: string; index?: boolean; upload?: boolean; auth?: boolean; tokenInQuery?: boolean; android?: { metadata: string; apk: string }; }
export interface UpdatesOptions { enabled?: boolean; mounts?: UpdateMount[]; }
export type DiagnosticStatus = "healthy" | "degraded" | "unhealthy" | "unknown";
export interface DiagnosticCheck {
  description?: string;
  permission: string;
  check(context: { userId: string | number; tenantId: string | number | null; signal: AbortSignal }):
    { status: DiagnosticStatus; code?: string } | Promise<{ status: DiagnosticStatus; code?: string }>;
}
export interface DiagnosticsOptions {
  enabled?: boolean;
  system?: boolean;
  session?: boolean;
  database?: boolean;
  audit?: boolean;
  timeoutMs?: number;
  maxTransactions?: number;
  storage?: { directory?: string; maxBytes?: number; maxFiles?: number };
  logs?: false | { directory: string; maxFiles?: number; maxBytes?: number; maxEntries?: number };
  checks?: Record<string, DiagnosticCheck>;
}
export interface CreateApiOptions { diagnostics?: boolean | DiagnosticsOptions; updates?: false | UpdatesOptions; tenant?: boolean | TenantConfig; modules?: unknown[]; models?: unknown[]; services?: unknown[]; routes?: RouteDefinition[]; [key: string]: unknown; }
export interface ApiInstance { app: unknown; router: unknown; errorHandler: (...args: unknown[]) => unknown; modules: unknown; models: unknown; services: unknown; routes: RouteRegistry; schemas: unknown; events: unknown; audit: { sseClients(): unknown[] }; auth: unknown; close(): Promise<void>; }
export function createApi(options?: CreateApiOptions): Promise<ApiInstance>;
export function getContext(): RequestContext | null;
export function runWithContext<T>(context: RequestContext, callback: () => T): T;
export type LogLevel = "trace" | "debug" | "info" | "warn" | "error";
export type Logging = boolean | ((source: string, level: LogLevel, ...data: unknown[]) => unknown)
  | Partial<Record<LogLevel, false | ((source: string, ...data: unknown[]) => unknown)>>;
export function log(level: LogLevel, type: string, ...data: unknown[]): void;
export function requestLogger(...args: unknown[]): unknown;
export function setLogging(options?: Logging): void;
export function ok<T>(data: T, options?: Record<string, unknown>): ApiResponse<T>;
export function list<T>(data: T[], options?: Record<string, unknown>): ListResponse<T>;
export const version: string;
