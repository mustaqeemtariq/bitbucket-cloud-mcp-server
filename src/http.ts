#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";
import express, { type ErrorRequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { InvalidTokenError, OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { createServer } from "./index.js";
import { createBitbucketClient } from "./bitbucket.js";
import { AuthStore } from "./auth-store.js";
import { BitbucketAuthProvider } from "./auth.js";

export function createHttpApp(provider: BitbucketAuthProvider, options: { allowedOrigins?: string[]; trustProxy?: string | false } = {}) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", options.trustProxy ?? false);
  const origins = new Set([provider.issuer, ...(options.allowedOrigins ?? [])]);
  const active = new Set<ReturnType<typeof createServer>>();
  let inFlight = 0;
  app.use((req, res, next) => {
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" });
    if (req.originalUrl.length > 8192) { res.sendStatus(414); return; }
    if (req.headers.origin && !origins.has(req.headers.origin)) { res.sendStatus(403); return; }
    next();
  });
  app.get("/health", (_req, res) => { res.json({ status: "ok" }); });
  app.get("/privacy", (_req, res) => {
    res.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
    res.sendFile(fileURLToPath(new URL("../docs/privacy.html", import.meta.url)));
  });
  app.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: "draft-8", legacyHeaders: false }));
  app.use(express.json({ limit: "64kb" }));
  app.use(express.urlencoded({ extended: false, limit: "16kb", parameterLimit: 30 }));
  app.use(mcpAuthRouter({ provider, issuerUrl: new URL(provider.issuer), resourceServerUrl: new URL(provider.resource), scopesSupported: ["bitbucket"] }));
  app.post("/consent", (req, res) => { provider.consent(req, res); });
  app.post("/oauth/cancel", (req, res) => { provider.cancel(req, res); });
  app.post("/oauth/workspace", (req, res) => { provider.selectWorkspace(req, res); });
  app.get("/oauth/callback", async (req, res) => { await provider.callback(req, res); });
  app.use("/mcp", (req, res, next) => {
    if (req.headers.origin) res.set("Access-Control-Allow-Origin", req.headers.origin);
    res.set({ "Access-Control-Expose-Headers": "WWW-Authenticate, MCP-Protocol-Version", "Vary": "Origin" });
    if (req.method === "OPTIONS") {
      res.set({ "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS", "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version, MCP-Session-Id" }).sendStatus(204);
      return;
    }
    next();
  });
  const authenticate = requireBearerAuth({ verifier: provider, requiredScopes: ["bitbucket"], resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(new URL(provider.resource)) });
  app.all("/mcp", authenticate, async (req, res) => {
    if (req.method !== "POST") { res.set("Allow", "POST").sendStatus(405); return; }
    // This server has no transport sessions. Never honor a client-supplied session ID.
    if (req.headers["mcp-session-id"]) { res.status(400).json({ error: "Sessions are not supported" }); return; }
    if (inFlight >= 100) { res.sendStatus(503); return; }
    inFlight++;
    let server: ReturnType<typeof createServer> | undefined;
    const controller = new AbortController();
    const timeout = setTimeout(() => res.destroy(), 60_000);
    res.once("close", () => {
      clearTimeout(timeout);
      controller.abort();
      inFlight--;
      if (server) {
        active.delete(server);
        void server.close().catch(() => {});
      }
    });
    let credentials;
    try { credentials = await provider.bitbucketCredentials(req.auth!.token, controller.signal); }
    catch (error) {
      if (res.destroyed) return;
      if (error instanceof InvalidTokenError) {
        res.set("WWW-Authenticate", `Bearer error="invalid_token", resource_metadata="${getOAuthProtectedResourceMetadataUrl(new URL(provider.resource))}"`).sendStatus(401);
      } else {
        res.sendStatus(503);
      }
      return;
    }
    if (res.destroyed) return;
    server = createServer(createBitbucketClient({ ...credentials, signal: controller.signal, authenticationError: "Bitbucket authentication failed. Reconnect this client." }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    active.add(server);
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  const errors: ErrorRequestHandler = (error, _req, res, _next) => {
    if (res.headersSent) { res.destroy(); return; }
    if (error instanceof OAuthError) { res.status(400).json(error.toResponseObject()); return; }
    const status = error?.type === "entity.too.large" ? 413 : error instanceof SyntaxError ? 400 : 500;
    res.status(status).json({ error: status === 500 ? "Internal server error" : "Invalid request body" });
  };
  app.use(errors);
  return { app, close: async () => { await Promise.allSettled([...active].map(server => server.close())); active.clear(); } };
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  loadEnv({ quiet: true });
  const required = (name: string) => {
    const value = process.env[name];
    if (!value) throw new Error(`${name} is not configured`);
    return value;
  };
  const memberWorkspace = process.env.BITBUCKET_MEMBER_WORKSPACE;
  const discoverWorkspaces = process.env.BITBUCKET_DISCOVER_WORKSPACES === "true";
  if ([memberWorkspace, discoverWorkspaces, process.env.BITBUCKET_USER_WORKSPACES].filter(Boolean).length !== 1) {
    throw new Error("Set exactly one hosted workspace policy");
  }
  const workspaces: unknown = memberWorkspace || discoverWorkspaces ? {} : JSON.parse(required("BITBUCKET_USER_WORKSPACES"));
  if (!workspaces || typeof workspaces !== "object" || Array.isArray(workspaces)) throw new Error("BITBUCKET_USER_WORKSPACES must be a JSON object");
  const provider = new BitbucketAuthProvider(new AuthStore(required("AUTH_STORE_PATH"), required("AUTH_ENCRYPTION_KEY")), {
    publicUrl: required("PUBLIC_BASE_URL"), consumerKey: required("BITBUCKET_OAUTH_KEY"), consumerSecret: required("BITBUCKET_OAUTH_SECRET"),
    discoverWorkspaces, memberWorkspace, userWorkspaces: workspaces as Record<string, string>,
  });
  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be from 1 to 65535");
  const { app, close } = createHttpApp(provider, { allowedOrigins: process.env.ALLOWED_ORIGINS?.split(","), trustProxy: process.env.TRUST_PROXY || false });
  const listener = app.listen(port, process.env.HOST ?? "127.0.0.1", () => console.error(`Bitbucket MCP HTTP listening on port ${port}`));
  listener.requestTimeout = 65_000;
  listener.headersTimeout = 15_000;
  listener.timeout = 65_000;
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => {
    const deadline = setTimeout(() => process.exit(1), 10_000).unref();
    listener.close(() => { clearTimeout(deadline); });
    void close().finally(() => listener.closeAllConnections());
  });
}
