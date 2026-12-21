import express from "express";
import { RBAC } from "iam";
import { SeqAdapter } from "iam/adapters";
import { auth as iamAuth, can as iamCan } from "iam/express";
import { getContext, updateContext } from "../context/request-context.js";
import { joinPaths } from "../utils/paths.js";
import { normalizeMountPath, toIamStrategies } from "../utils/normalize.js";
import { log } from "../logger/index.js";

function clientMetadata(req) {
  const client = {};
  for (const [header, key] of [["x-app-name", "appName"], ["x-client-version", "version"], ["x-app-version", "appVersion"]]) {
    const value = req.headers?.[header];
    if (typeof value === "string" && value.trim()) client[key] = value.trim();
  }
  return client;
}

export function clientSessionMetadata(adapter) {
  return async (req, _res, next) => {
    const client = clientMetadata(req);
    const session = req.session;
    if (!session?.id || !Object.keys(client).length) return next();
    const previous = session.options?.client || {};
    if (Object.entries(client).every(([key, value]) => previous[key] === value)) return next();
    try {
      const options = { ...session.options, client: { ...previous, ...client } };
      const updated = await adapter.updateSession(session.id, { options });
      if (updated) session.options = updated.options;
    } catch (error) {
      log("error", "auth.client-metadata", error);
    }
    return next();
  };
}

export function installAuthRoutes({ mainRouter, routeRegistry, config, auth }) {
  if (!auth) return null;
  const authContext = createAuthContext(config, auth);

  const loginPath = joinPaths(config.basePath, authContext.loginPath);
  const sessionPath = joinPaths(config.basePath, authContext.sessionPath);
  const logoutPath = joinPaths(config.basePath, authContext.logoutPath);

  routeRegistry.register({module: "auth", operationId: "auth.login", method: "post", expressPath: loginPath, openApiPath: loginPath, serviceMethod: "login", auth: { required: false, strategies: [] }, permissions: [], summary: "Login", description: "", tags: ["auth"], deprecated: false});
  routeRegistry.register({module: "auth", operationId: "auth.session", method: "get", expressPath: sessionPath, openApiPath: sessionPath, serviceMethod: "session", auth: { required: true, strategies: authContext.strategies }, permissions: [], summary: "Session", description: "", tags: ["auth"], deprecated: false});
  routeRegistry.register({module: "auth", operationId: "auth.logout", method: "post", expressPath: logoutPath, openApiPath: logoutPath, serviceMethod: "logout", auth: { required: true, strategies: authContext.strategies }, permissions: [], summary: "Logout", description: "", tags: ["auth"], deprecated: false});

  const basePath = normalizeMountPath(config.basePath) || "/";
  const authRouter = express.Router();
  authRouter.post(authContext.loginPath, (req, _res, next) => {
    const client = clientMetadata(req);
    if (req.body && Object.keys(client).length) {
      req.body = { ...req.body, options: { ...req.body.options, client: { ...req.body.options?.client, ...client } } };
    }
    next();
  }, authContext.middleware);
  authRouter.get(authContext.sessionPath, authContext.middleware);
  authRouter.post(authContext.logoutPath, authContext.middleware);
  for (const [method, path, operation] of [
    ["patch", "/me/options", "updateUserOptions"], ["patch", "/session/options", "updateSessionOptions"],
    ...(config.tenant ? [["get", "/me/tenants", "getTenants"], ["patch", "/me/tenant", "setUserTenant"], ["patch", "/session/tenant", "setSessionTenant"]] : []),
  ]) {
    const fullPath = joinPaths(config.basePath, path);
    routeRegistry.register({ module: "auth", operationId: `auth.${operation}`, method, expressPath: fullPath, openApiPath: fullPath,
      serviceMethod: operation, auth: { required: true, strategies: authContext.strategies }, permissions: [], summary: operation, description: "", tags: ["auth"], deprecated: false });
    authRouter[method](path, (req, res, next) => {
      if (operation === "setSessionTenant") res.on("finish", () => {
        if (res.statusCode < 400 && req.session) config.audit?.events?.emit("session-tenant-changed", { sessionId: req.session.id, tenantId: req.session.tenantId });
      });
      return authContext.middleware(req, res, next);
    });
  }
  mainRouter.use(basePath, authRouter);
  return authContext;
}

export function createAuthContext(config, authBackend) {
  const adapter = authBackend.adapter || new SeqAdapter({ seq: config.seq, models: authBackend.models, tenant: Boolean(config.tenant) });
  const rbac = new RBAC({ adapter });
  const logging = authBackend.logging ?? config.logging;
  const authConfig = { ...authBackend, logging };
  const middleware = iamAuth(iamAuthOptions(authConfig, adapter));
  const tokenInQueryMiddleware = iamAuth({ ...iamAuthOptions(authConfig, adapter), tokenInQuery: true });
  return { ...authConfig, adapter, rbac, middleware, tokenInQueryMiddleware, models: adapter.models || authBackend.models || null, seq: config.seq};
}

export function createAuthorizer(resolveAuthContext) {
  return ({ auth = { required: false }, permissions = [] } = {}) => {
    if (!auth?.required) return (_req, _res, next) => next();
    return (req, res, next) => {
      const authContext = typeof resolveAuthContext === "function" ? resolveAuthContext() : resolveAuthContext;
      if (!authContext) return res.status(401).json({ ok: false, code: "UNAUTHORIZED", message: "No autorizado" });

      return composeMiddlewares([
        auth.tokenInQuery === true ? authContext.tokenInQueryMiddleware : authContext.middleware,
        clientSessionMetadata(authContext.adapter),
        syncAuthContext,
        ...(permissions || []).filter(Boolean).map((permission) => iamCan(permission)),
        syncAuthContext,
      ])(req, res, next);
    };
  };
}

function setAuthContext(session) {
  return updateContext((context) => ({
    user: session.user,
    session,
    audit: { ...(context.audit || {}), userId: session.user?.id || null },
  }));
}

function syncAuthContext(req, _res, next) {
  if (req.session) {
    req.user = req.session.user;
    setAuthContext(req.session);
  }
  next();
}

function composeMiddlewares(middlewares) {
  return (req, res, next) => {
    let index = 0;
    const run = (error) => {
      if (error) return next(error);
      const middleware = middlewares[index++];
      if (!middleware) return next();
      try {
        return Promise.resolve(middleware(req, res, run)).catch(next);
      } catch (err) {
        return next(err);
      }
    };
    return run();
  };
}

function iamAuthOptions(auth, adapter) {
  return {
    adapter,
    tenant: Boolean(auth.tenant),
    getContext,
    logging: auth.logging,
    jwt: {
      secret: auth.secret,
      expiresIn: auth.tokenExpiresIn,
    },
    strategies: toIamStrategies(auth.strategies || ["bearer", "basic"]),
    createSession: auth.createSession,
  };
}

