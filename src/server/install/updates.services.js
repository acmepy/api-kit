import path from "node:path";
import { realpath, readdir } from "node:fs/promises";
import express from "express";
import { ConfigError } from "../errors/config-error.js";
import { normalizeMountPath } from "../utils/normalize.js";
import { uploadUpdate } from "./update-upload.js";
import { renderUpdateUpload, renderUpdateIndex, uploadScript } from "./update-pages.js";
import { stylesheet, bootstrapStylesheet } from "../../log/viewer/page.js";
import { log } from "../logger/index.js";
import { getContext } from "../context/request-context.js";
import { clientIp, normalizeIp } from "../utils/client-ip.js";

export function normalizeUpdateMounts(updates, baseDir) {
  if (updates == null || updates === false) return [];
  if (typeof updates !== "object" || Array.isArray(updates) || (updates.enabled !== undefined && typeof updates.enabled !== "boolean")) throw new ConfigError("updates debe ser un objeto con enabled booleano");
  if (updates.enabled !== true) return [];
  if (!Array.isArray(updates.mounts) || updates.mounts.length === 0) throw new ConfigError("updates.mounts requiere al menos un directorio");
  const paths = new Set();
  return updates.mounts.map(mount => {
    if (!mount || typeof mount.mountPath !== "string" || !mount.mountPath.trim() || typeof mount.root !== "string" || !mount.root.trim()) throw new ConfigError("Cada montaje de updates requiere mountPath y root");
    const mountPath = normalizeMountPath(mount.mountPath);
    if (/[?#\\:*()[\]{}%]/.test(mountPath) || mountPath.split("/").some(part => part === "." || part === "..")) throw new ConfigError("updates.mountPath debe ser una ruta literal");
    if (paths.has(mountPath)) throw new ConfigError(`Montaje de updates repetido: ${mountPath}`);
    if (mount.index !== undefined && typeof mount.index !== "boolean") throw new ConfigError("updates.index debe ser booleano");
    if (mount.upload !== undefined && typeof mount.upload !== "boolean") throw new ConfigError("updates.upload debe ser booleano");
    if (mount.auth !== undefined && typeof mount.auth !== "boolean") throw new ConfigError("updates.auth debe ser booleano");
    if (mount.tokenInQuery !== undefined && typeof mount.tokenInQuery !== "boolean") throw new ConfigError("updates.tokenInQuery debe ser booleano");
    const android = mount.android;
    if (android !== undefined && (!android || typeof android !== "object" || Array.isArray(android)
      || !["metadata", "apk"].every(key => typeof android[key] === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(android[key]))
      || !android.metadata.endsWith(".json") || !android.apk.endsWith(".apk"))) throw new ConfigError("updates.android requiere nombres de archivo metadata (.json) y apk (.apk)");
    paths.add(mountPath);
    return { mountPath, root: path.resolve(baseDir, mount.root), index: mount.index === true, upload: mount.upload === true, auth: mount.auth !== false, tokenInQuery: mount.tokenInQuery === true, ...(android && { android: { ...android } }) };
  }).sort((a, b) => b.mountPath.length - a.mountPath.length);
}

export function installUpdateRoutes(router, mounts, authorize, routeRegistry, strategies) {
  for (const mount of mounts) {
    const register = (operation, method, file, responses, requestBody) => routeRegistry.register({
      module: "updates", operationId: `updates.${mount.mountPath}.${operation}`, serviceMethod: operation,
      method, expressPath: `${mount.mountPath === "/" ? "" : mount.mountPath}/${file}`,
      openApiPath: `${mount.mountPath === "/" ? "" : mount.mountPath}/${file}`,
      auth: { required: operation === "upload" || mount.auth, strategies, tokenInQuery: operation !== "upload" && mount.tokenInQuery }, permissions: [], summary: operation,
      responses, requestBody, updateMount: { mountPath: mount.mountPath, ...(mount.android && { android: mount.android }) },
    });
    if (mount.android) {
      register("metadata", "get", mount.android.metadata, { 200: { description: "Metadata Android", content: { "application/json": { schema: { type: "object", properties: { elements: { type: "array", items: { type: "object", properties: { versionCode: { type: "integer" } } } } } } } } } });
      register("download", "get", mount.android.apk, { 200: { description: "APK Android", content: { "application/vnd.android.package-archive": { schema: { type: "string", format: "binary" } } } }, 206: { description: "Descarga parcial" } });
    } else register("download", "get", "{filename}", { 200: { description: "Archivo de actualización", content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } } } });
    if (mount.upload) register("upload", "post", "upload", { 200: { description: "Archivos publicados" }, 400: { description: "Archivos o metadata inválidos" }, 413: { description: "Más de 100 MiB" }, 415: { description: "Se requiere multipart/form-data" } }, {
      required: true, content: { "multipart/form-data": { schema: { type: "object", required: ["apk", "json"], properties: { apk: { type: "string", format: "binary" }, json: { type: "string", format: "binary" } } } } },
    });
    const files = express.static(mount.root, { index: false, redirect: false, dotfiles: "ignore", fallthrough: false });
    const readAccess = authorize({ auth: { required: mount.auth, tokenInQuery: mount.tokenInQuery } });
    const uploadAccess = authorize({ auth: { required: true } });
    router.use(mount.mountPath, (req, res, next) => {
      if (["GET", "HEAD"].includes(req.method) && /\.apk$/i.test(req.path)) traceApkDownload(req, res, mount);
      next();
    }, (req, res, next) => (mount.upload && /^\/upload\/?$/.test(req.path) ? uploadAccess : readAccess)(req, res, next), async (req, res, next) => {
      if (["GET", "HEAD"].includes(req.method)) {
        if (req.path === "/assets/bootstrap.min.css") return res.type("css").send(bootstrapStylesheet);
        if (req.path === "/assets/viewer.css") return res.type("css").send(stylesheet);
        if (mount.upload && req.path === "/assets/updates-upload.js") return res.type("js").send(uploadScript);
      }
      if (mount.upload && ["/upload", "/upload/"].includes(req.path)) {
        if (["GET", "HEAD"].includes(req.method)) return res.set("Cache-Control", "no-store").type("html").send(renderUpdateUpload(req.baseUrl));
        if (req.method === "POST") return uploadUpdate(req, res, mount);
        return res.set("Allow", "GET, HEAD, POST").sendStatus(405);
      }
      if (!["GET", "HEAD"].includes(req.method)) return res.set("Allow", "GET, HEAD").sendStatus(405);
      let decoded;
      try { decoded = decodeURIComponent(req.path); }
      catch { return res.sendStatus(400); }
      if (decoded.includes("\0") || decoded.includes("\\") || decoded.includes(":")) return res.sendStatus(404);
      if (decoded.split("/").some(part => part.startsWith(".") && part !== "")) return res.sendStatus(404);
      try {
        const root = await realpath(mount.root);
        const target = await realpath(path.resolve(root, `.${decoded}`));
        const relative = path.relative(root, target);
        if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return res.sendStatus(404);
        if (mount.index) {
          let entries;
          try { entries = await readdir(target, { withFileTypes: true }); }
          catch (error) { if (error.code !== "ENOTDIR") throw error; }
          if (entries) {
            const base = `${req.baseUrl}${req.path.replace(/\/?$/, "/")}`;
            res.set("Cache-Control", "no-store");
            return res.type("html").send(directoryIndex(base, entries, mount.upload && relative === "", req.baseUrl));
          }
        }
        return files(req, res, next);
      } catch (error) {
        if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(error.code)) return res.sendStatus(error.code === "EACCES" || error.code === "EPERM" ? 403 : 404);
        return next(error);
      }
    });
  }
}

function traceApkDownload(req, res, mount) {
  const started = process.hrtime.bigint();
  const context = { txId: getContext()?.txId, mountPath: mount.mountPath, file: req.path,
    remoteAddress: normalizeIp(req.socket?.remoteAddress || ""), forwardedFor: req.headers["x-forwarded-for"] || null,
    method: req.method, ip: clientIp(req), range: req.headers.range || null, ifRange: req.headers["if-range"] || null };
  log("info", "updates.download", { ...context, event: "start" });
  let finished = false;
  const finish = (event, error) => {
    if (finished) return;
    finished = true;
    log(event === "error" || res.statusCode >= 500 ? "error" : event === "complete" ? "info" : "warn", "updates.download", { ...context, event,
      status: res.statusCode, durationMs: Number((Number(process.hrtime.bigint() - started) / 1e6).toFixed(2)),
      contentLength: res.getHeader("content-length") === undefined ? null : Number(res.getHeader("content-length")), contentRange: res.getHeader("content-range") || null,
      userId: req.session?.user?.id || null, ...(error && { error }),
    });
  };
  res.once("finish", () => finish(res.statusCode >= 400 ? "failed" : "complete"));
  res.once("close", () => { if (!res.writableFinished) finish("interrupted"); });
  res.once("error", error => finish("error", error));
}

function directoryIndex(base, entries, upload, mountBase) {
  const escape = value => String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
  const links = entries.filter(entry => !entry.name.startsWith(".") && (entry.isFile() || entry.isDirectory()))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(entry => {
      const suffix = entry.isDirectory() ? "/" : "";
      return `<li class="list-group-item"><a class="text-break" href="${escape(base + encodeURIComponent(entry.name) + suffix)}">${escape(entry.name + suffix)}</a></li>`;
    }).join("\n");
  return renderUpdateIndex(links, upload ? `<a class="btn btn-outline-success btn-sm" href="${escape(base + "upload")}">Subir APK y metadata</a>` : "", mountBase);
}
