import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import axios, { AxiosError, AxiosHeaders, type AxiosAdapter, type InternalAxiosRequestConfig } from "axios";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AuthStore } from "../src/auth-store.js";
import { BitbucketAuthProvider } from "../src/auth.js";
import { createHttpApp } from "../src/http.js";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const verifier = "a".repeat(64);
const challenge = createHash("sha256").update(verifier).digest("base64url");
const redirectUri = "http://127.0.0.1:4567/callback";
const publicUrl = "https://mcp.example.test";
const scopes = "account repository pullrequest:write";

type MockResponse = { data: unknown; status?: number };

function adapter(handler: (config: InternalAxiosRequestConfig) => MockResponse | Promise<MockResponse>): AxiosAdapter {
  return async config => {
    const { data, status = 200 } = await handler(config);
    const response = { data, status, statusText: String(status), headers: new AxiosHeaders(), config };
    if (config.validateStatus && !config.validateStatus(status)) throw new AxiosError(`HTTP ${status}`, "MOCK_ERROR", config, undefined, response);
    return response;
  };
}

async function fixture(t: TestContext, memberWorkspace?: string, discoverWorkspaces = false) {
  const directory = mkdtempSync(join(tmpdir(), "bitbucket-hosted-"));
  const path = join(directory, "auth.enc");
  const key = randomBytes(32).toString("base64");
  const store = new AuthStore(path, key);
  const calls: InternalAxiosRequestConfig[] = [];
  let upstreamHandler: (config: InternalAxiosRequestConfig) => MockResponse | Promise<MockResponse> = config => {
    if (config.url?.includes("/user/workspaces?")) return { data: { values: [{ workspace: { slug: "first" } }] } };
    if (config.url?.includes("/members/")) {
      return { data: { user: { uuid: "user-first" }, workspace: { slug: "first" } } };
    }
    if (config.url?.endsWith("/user")) {
      const token = String(config.headers.get("Authorization"));
      return { data: { uuid: token.includes("second") ? "user-second" : "user-first" } };
    }
    const params = new URLSearchParams(String(config.data));
    const user = params.get("code") ?? params.get("refresh_token");
    return { data: { access_token: `upstream-${user}`, refresh_token: `refresh-${user}`, expires_in: 3600, scopes } };
  };
  const upstream = axios.create({ adapter: adapter(config => { calls.push(config); return upstreamHandler(config); }) });
  const config = {
    publicUrl, consumerKey: "consumer", consumerSecret: "consumer-secret",
    memberWorkspace, discoverWorkspaces,
    userWorkspaces: memberWorkspace || discoverWorkspaces ? {} : { "user-first": "first", "user-second": "second" },
  };
  const provider = new BitbucketAuthProvider(store, config, upstream);
  const { app, close } = createHttpApp(provider);
  const listener = app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const request = (path: string, init?: RequestInit) => fetch(`${base}${path}`, { ...init, redirect: "manual" });
  const post = (path: string, params: Record<string, string>, cookie?: string) => request(path, {
    method: "POST", body: new URLSearchParams(params), headers: cookie ? { Cookie: cookie } : undefined,
  });
  t.after(async () => {
    await close();
    listener.closeAllConnections();
    await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    rmSync(directory, { recursive: true, force: true });
  });
  async function register(name = "Hosted tests") {
    const response = await request("/register", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: name, redirect_uris: [redirectUri], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
    });
    assert.equal(response.status, 201, await response.clone().text());
    return await response.json() as { client_id: string };
  }
  async function login(clientId: string, overrides: Record<string, string> = {}) {
    const params = new URLSearchParams({ client_id: clientId, response_type: "code", redirect_uri: redirectUri,
      code_challenge: challenge, code_challenge_method: "S256", state: "client-state", scope: "bitbucket", resource: provider.resource, ...overrides });
    const response = await request(`/authorize?${params}`);
    assert.equal(response.status, 200, await response.clone().text());
    const cookieHeader = response.headers.get("set-cookie")!;
    assert.equal(response.headers.get("referrer-policy"), "same-origin");
    assert.match(cookieHeader, /HttpOnly/i);
    assert.match(cookieHeader, /Secure/i);
    assert.match(cookieHeader, /SameSite=Lax/i);
    const html = await response.text();
    const state = html.match(/name="state" value="([^"]+)"/)?.[1];
    assert.ok(state);
    return { state, cookie: cookieHeader.split(";")[0], html };
  }
  async function authorize(user = "first") {
    const client = await register();
    const browser = await login(client.client_id);
    const consent = await request("/consent", {
      method: "POST", body: new URLSearchParams({ state: browser.state }), headers: { Cookie: browser.cookie, Origin: publicUrl },
    });
    assert.equal(consent.status, 200);
    assert.equal(consent.headers.get("location"), null);
    assert.match(consent.headers.get("content-security-policy")!, /form-action 'self';/);
    const consentPage = await consent.text();
    const destination = consentPage.match(/<meta http-equiv="refresh" content="0;url=([^"]+)"/)?.[1];
    assert.ok(destination);
    assert.ok(consentPage.includes(`<a href="${destination}">Continue to Bitbucket</a>`));
    const upstreamRedirect = new URL(destination.replaceAll("&amp;", "&"));
    assert.equal(upstreamRedirect.origin, "https://bitbucket.org");
    assert.equal(upstreamRedirect.searchParams.get("state"), browser.state);
    const callback = await request(`/oauth/callback?${new URLSearchParams({ state: browser.state, code: user })}`, { headers: { Cookie: browser.cookie } });
    assert.equal(callback.status, 302, await callback.clone().text());
    const redirect = new URL(callback.headers.get("location")!);
    assert.equal(redirect.searchParams.get("state"), "client-state");
    const code = redirect.searchParams.get("code")!;
    const params = { grant_type: "authorization_code", client_id: client.client_id, code, code_verifier: verifier, redirect_uri: redirectUri, resource: provider.resource };
    return { client, browser, code, params };
  }
  async function connect(user = "first") {
    const authorization = await authorize(user);
    const response = await post("/token", authorization.params);
    assert.equal(response.status, 200, await response.clone().text());
    const tokens = await response.json() as { access_token: string; refresh_token: string; scope: string };
    return { ...authorization, tokens };
  }
  return { directory, path, key, store, provider, config, base, calls, request, post, register, login, authorize, connect,
    mockUpstream: (handler: typeof upstreamHandler) => { upstreamHandler = handler; } };
}

test("HTTP discovery and bearer challenges expose the configured HTTPS resource", async t => {
  const f = await fixture(t);
  const policy = await f.request("/privacy");
  assert.equal(policy.status, 200);
  assert.match(policy.headers.get("content-type")!, /text\/html/);
  assert.match(await policy.text(), /Disconnect or request deletion/);
  const metadata = await (await f.request("/.well-known/oauth-authorization-server")).json();
  assert.equal(metadata.issuer, `${publicUrl}/`);
  assert.equal(metadata.authorization_endpoint, `${publicUrl}/authorize`);
  assert.deepEqual(metadata.code_challenge_methods_supported, ["S256"]);
  const response = await f.request("/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(response.status, 401);
  assert.match(response.headers.get("www-authenticate")!, /resource_metadata="https:\/\/mcp\.example\.test\/\.well-known\/oauth-protected-resource\/mcp"/);
  const resource = await (await f.request("/.well-known/oauth-protected-resource/mcp")).json();
  assert.equal(resource.resource, `${publicUrl}/mcp`);
  assert.deepEqual(resource.scopes_supported, ["bitbucket"]);
  assert.equal((await f.request("/health")).status, 200);
  assert.equal((await f.request("/mcp", { method: "OPTIONS", headers: { Origin: "https://evil.test" } })).status, 403);
  const preflight = await f.request("/mcp", { method: "OPTIONS", headers: { Origin: publicUrl } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), publicUrl);
});

test("OAuth registration, PKCE exchange, refresh rotation and revocation complete through HTTP", async t => {
  const f = await fixture(t);
  const { client, tokens, params } = await f.connect();
  assert.equal(tokens.scope, "bitbucket");
  assert.notEqual(tokens.access_token, "upstream-first");
  assert.equal((await f.provider.verifyAccessToken(tokens.access_token)).clientId, client.client_id);
  assert.deepEqual(await f.provider.bitbucketCredentials(tokens.access_token), { workspace: "first", authorization: "Bearer upstream-first" });
  assert.equal((await f.post("/token", params)).status, 400, "authorization code is single use");
  const refresh = { grant_type: "refresh_token", client_id: client.client_id, refresh_token: tokens.refresh_token, resource: f.provider.resource };
  const refreshed = await f.post("/token", refresh);
  assert.equal(refreshed.status, 200, await refreshed.clone().text());
  const next = await refreshed.json();
  assert.notEqual(next.access_token, tokens.access_token);
  assert.notEqual(next.refresh_token, tokens.refresh_token);
  assert.equal((await f.post("/token", refresh)).status, 400, "refresh token is single use");
  assert.equal((await f.post("/revoke", { client_id: client.client_id, token: next.refresh_token })).status, 200);
  await assert.rejects(f.provider.verifyAccessToken(next.access_token));
  await assert.rejects(f.provider.verifyAccessToken(tokens.access_token));
  assert.equal(Object.keys(f.store.data.connections).length, 0);
  assert.ok(f.calls.every(call => call.url?.startsWith("https://")));
  const upstreamTokenCall = f.calls.find(call => call.url?.endsWith("access_token"))!;
  assert.deepEqual(upstreamTokenCall.auth, { username: "consumer", password: "consumer-secret" });
});

test("consent escapes the client name and cancellation consumes only a browser-bound login", async t => {
  const f = await fixture(t);
  const client = await f.register("<script>test</script>");
  const { state, cookie, html } = await f.login(client.client_id);
  assert.ok(html.includes("&lt;script&gt;test&lt;/script&gt;"));
  assert.ok(html.includes(redirectUri) && html.includes(client.client_id));
  assert.equal((await f.post("/oauth/cancel", { state })).status, 400);
  const canceled = await f.post("/oauth/cancel", { state }, cookie);
  assert.equal(canceled.status, 200);
  assert.match(await canceled.text(), /Connection canceled/);
  assert.equal((await f.post("/consent", { state }, cookie)).status, 400);
  assert.equal(f.calls.length, 0);
});

test("OAuth rejects invalid browser state, missing consent, expired logins and callback replay", async t => {
  const f = await fixture(t);
  const client = await f.register();
  const browser = await f.login(client.client_id);
  assert.equal((await f.post("/consent", { state: browser.state })).status, 400);
  assert.equal((await f.post("/consent", { state: "wrong" }, browser.cookie)).status, 400);
  assert.equal((await f.post("/consent", { state: browser.state }, "__Host-bb-login=wrong")).status, 400);
  assert.equal((await f.request(`/oauth/callback?state=${browser.state}&code=first`, { headers: { Cookie: browser.cookie } })).status, 400);
  assert.equal(f.calls.length, 0);
  f.store.data.logins[digest(browser.state)].expiresAt = 0;
  assert.equal((await f.post("/consent", { state: browser.state }, browser.cookie)).status, 400);
  const current = await f.login(client.client_id);
  assert.equal((await f.post("/consent", { state: current.state }, current.cookie)).status, 200);
  assert.equal((await f.post("/consent", { state: current.state }, current.cookie)).status, 400);
  const callback = `/oauth/callback?state=${current.state}&code=first`;
  assert.equal((await f.request(callback, { headers: { Cookie: current.cookie } })).status, 302);
  const count = f.calls.length;
  assert.equal((await f.request(callback, { headers: { Cookie: current.cookie } })).status, 400);
  assert.equal(f.calls.length, count);
});

test("refresh replay revokes the token family after client binding is checked", async t => {
  const f = await fixture(t);
  const { client, tokens } = await f.connect();
  const other = await f.register();
  const refresh = { grant_type: "refresh_token", client_id: client.client_id, refresh_token: tokens.refresh_token };
  const rotated = await f.post("/token", refresh);
  assert.equal(rotated.status, 200);
  const replacement = await rotated.json();
  assert.equal((await f.post("/token", { ...refresh, client_id: other.client_id })).status, 400);
  await f.provider.verifyAccessToken(replacement.access_token);
  assert.equal((await f.post("/token", refresh)).status, 400);
  await assert.rejects(f.provider.verifyAccessToken(replacement.access_token));
  assert.equal((await f.post("/token", { ...refresh, refresh_token: replacement.refresh_token })).status, 400);
  assert.equal(Object.keys(f.store.data.connections).length, 0);
});

test("discovery auto-selects the only workspace and checks membership before access", async t => {
  const f = await fixture(t, undefined, true);
  const { tokens } = await f.connect();
  assert.equal((await f.provider.bitbucketCredentials(tokens.access_token)).workspace, "first");
  f.mockUpstream(() => ({ status: 404, data: {} }));
  await assert.rejects(f.provider.bitbucketCredentials(tokens.access_token), /membership removed/);
});

test("discovery binds a paginated selection to the browser and rejects forgery and replay", async t => {
  const f = await fixture(t, undefined, true);
  const client = await f.register();
  const browser = await f.login(client.client_id);
  await f.post("/consent", { state: browser.state }, browser.cookie);
  f.mockUpstream(config => {
    if (config.method === "post") return { data: { access_token: "private-token", refresh_token: "private-refresh", expires_in: 3600, scopes } };
    if (config.url?.endsWith("/user")) return { data: { uuid: "user-first" } };
    if (config.url?.endsWith("page=2")) return { data: { values: [{ workspace: { slug: "second" } }] } };
    return { data: { values: [{ workspace: { slug: "first" } }], next: "https://api.bitbucket.org/2.0/user/workspaces?page=2" } };
  });
  const callback = await f.request(`/oauth/callback?state=${browser.state}&code=first`, { headers: { Cookie: browser.cookie } });
  const html = await callback.text();
  assert.equal(callback.status, 200);
  assert.equal(callback.headers.get("referrer-policy"), "same-origin");
  assert.match(html, /<option>first<\/option><option>second<\/option>/);
  assert.doesNotMatch(html, /private-token|private-refresh/);
  const state = html.match(/name="state" value="([^"]+)"/)![1];
  const params = { state, workspace: "second" };
  assert.equal((await f.post("/oauth/workspace", params)).status, 400);
  assert.equal((await f.post("/oauth/workspace", { state, workspace: "other" }, browser.cookie)).status, 400);
  assert.equal(Object.keys(f.store.data.connections).length, 0);
  const result = await f.post("/oauth/workspace", params, browser.cookie);
  assert.equal(result.status, 200);
  const redirect = new URL((await result.text()).match(/href="([^"]+)"/)![1].replaceAll("&amp;", "&"));
  assert.equal(redirect.searchParams.get("state"), "client-state");
  assert.equal((await f.post("/oauth/workspace", params, browser.cookie)).status, 400);
  assert.equal(Object.values(f.store.data.connections)[0].workspace, "second");
  assert.equal(Object.values(f.store.data.codes)[0].selection, undefined);
  assert.equal((await f.post("/token", { grant_type: "authorization_code", client_id: client.client_id, code: redirect.searchParams.get("code")!, code_verifier: verifier, redirect_uri: redirectUri })).status, 200);
});

test("workspace members connect without a user map and lose access on removal", async t => {
  const f = await fixture(t, "first");
  const { tokens } = await f.connect();
  assert.equal((await f.provider.bitbucketCredentials(tokens.access_token)).workspace, "first");
  const checks = f.calls.filter(call => call.url === "https://api.bitbucket.org/2.0/workspaces/first/members/user-first");
  assert.equal(checks.length, 2);
  assert.ok(checks.every(call => call.headers.get("Authorization") === "Bearer upstream-first"));
  f.mockUpstream(() => ({ status: 503, data: {} }));
  await assert.rejects(f.provider.bitbucketCredentials(tokens.access_token), /Unable to verify/);
  await f.provider.verifyAccessToken(tokens.access_token);
  f.mockUpstream(() => ({ status: 404, data: {} }));
  await assert.rejects(f.provider.bitbucketCredentials(tokens.access_token), /membership removed/);
  await assert.rejects(f.provider.verifyAccessToken(tokens.access_token));
});

test("membership must match both identity and workspace before issuing a grant", async t => {
  for (const [workspace, user] of [["first", "second"], ["other", "first"]]) {
    const f = await fixture(t, workspace);
    const client = await f.register();
    const browser = await f.login(client.client_id);
    await f.post("/consent", { state: browser.state }, browser.cookie);
    const response = await f.request(`/oauth/callback?state=${browser.state}&code=${user}`, { headers: { Cookie: browser.cookie } });
    assert.equal(response.status, 400);
    assert.equal(Object.keys(f.store.data.connections).length, 0);
    assert.equal(Object.keys(f.store.data.codes).length, 0);
  }
});

test("OAuth rejects unprovisioned users and missing upstream scopes without retaining credentials", async t => {
  const f = await fixture(t);
  delete (f.config.userWorkspaces as Record<string, string>)["user-first"];
  const client = await f.register();
  const browser = await f.login(client.client_id);
  await f.post("/consent", { state: browser.state }, browser.cookie);
  const response = await f.request(`/oauth/callback?state=${browser.state}&code=first`, { headers: { Cookie: browser.cookie } });
  assert.equal(response.status, 400);
  assert.equal(Object.keys(f.store.data.connections).length, 0);
  assert.equal(Object.keys(f.store.data.logins).length, 0);
  f.mockUpstream(() => ({ data: { access_token: "secret", refresh_token: "refresh", expires_in: 3600, scopes: "account" } }));
  const second = await f.login(client.client_id);
  await f.post("/consent", { state: second.state }, second.cookie);
  assert.equal((await f.request(`/oauth/callback?state=${second.state}&code=first`, { headers: { Cookie: second.cookie } })).status, 400);
  assert.equal(Object.keys(f.store.data.connections).length, 0);
});

test("OAuth enforces redirect, resource, scope, client and PKCE bindings", async t => {
  const f = await fixture(t);
  const { client, params } = await f.authorize();
  for (const override of [
    { code_verifier: "b".repeat(64) }, { redirect_uri: "https://other.test/callback" }, { resource: "https://other.test/mcp" },
  ]) assert.equal((await f.post("/token", { ...params, ...override })).status, 400);
  const other = await f.register();
  assert.equal((await f.post("/token", { ...params, client_id: other.client_id })).status, 400);
  const response = await f.post("/token", params);
  assert.equal(response.status, 200);
  const tokens = await response.json();
  for (const override of [{ client_id: other.client_id }, { resource: "https://other.test/mcp" }, { scope: "admin" }]) {
    assert.equal((await f.post("/token", { grant_type: "refresh_token", client_id: client.client_id, refresh_token: tokens.refresh_token, ...override })).status, 400);
  }
  for (const override of [{ resource: "https://other.test/mcp" }, { scope: "admin" }, { redirect_uri: "https://other.test/callback" }]) {
    const query = new URLSearchParams({ client_id: client.client_id, response_type: "code", redirect_uri: redirectUri,
      code_challenge: challenge, code_challenge_method: "S256", ...override });
    const denied = await f.request(`/authorize?${query}`);
    assert.ok([302, 400].includes(denied.status));
    if (denied.status === 302) assert.ok(new URL(denied.headers.get("location")!).searchParams.has("error"));
  }
  const invalidRegistration = await f.request("/register", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: ["http://evil.test/callback"], token_endpoint_auth_method: "none" }) });
  assert.equal(invalidRegistration.status, 400);
});

test("service tokens reject upstream credentials, expiry, wrong audience and withdrawn provisioning", async t => {
  const f = await fixture(t);
  const { tokens } = await f.connect();
  await assert.rejects(f.provider.verifyAccessToken("upstream-first"));
  await assert.rejects(f.provider.verifyAccessToken(tokens.refresh_token));
  const record = f.store.data.tokens[digest(tokens.access_token)];
  for (const property of ["issuer", "resource"] as const) {
    const previous = record[property];
    record[property] = "https://wrong.test";
    await assert.rejects(f.provider.verifyAccessToken(tokens.access_token));
    record[property] = previous;
  }
  const expiresAt = record.expiresAt;
  record.expiresAt = 0;
  await assert.rejects(f.provider.verifyAccessToken(tokens.access_token));
  record.expiresAt = expiresAt;
  record.scopes = [];
  await assert.rejects(f.provider.verifyAccessToken(tokens.access_token));
  record.scopes = ["bitbucket"];
  f.config.userWorkspaces["user-first"] = "changed";
  await assert.rejects(f.provider.verifyAccessToken(tokens.access_token));
});

test("HTTP denies invalid, expired and revoked credentials before private tool access", async t => {
  const f = await fixture(t);
  const { client, tokens } = await f.connect();
  const invoke = (token: string) => f.request("/mcp", { method: "POST", headers: {
    Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
  }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  for (const token of ["invalid", "upstream-first", tokens.refresh_token]) assert.equal((await invoke(token)).status, 401);
  const record = f.store.data.tokens[digest(tokens.access_token)];
  const expiry = record.expiresAt;
  record.expiresAt = 0;
  assert.equal((await invoke(tokens.access_token)).status, 401);
  record.expiresAt = expiry;
  await f.post("/revoke", { client_id: client.client_id, token: tokens.access_token });
  assert.equal((await invoke(tokens.access_token)).status, 401);
});

test("disconnecting an MCP request cancels its Bitbucket call", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const { tokens } = await f.connect();
  const previous = axios.defaults.adapter;
  t.after(() => { axios.defaults.adapter = previous; });
  const controller = new AbortController();
  let cancelled!: () => void;
  const aborted = new Promise<void>(resolve => { cancelled = resolve; });
  axios.defaults.adapter = adapter(async config => {
    config.signal!.addEventListener!("abort", cancelled, { once: true });
    controller.abort();
    await aborted;
    return { data: {} };
  });
  await assert.rejects(f.request("/mcp", {
    method: "POST", signal: controller.signal,
    headers: { Authorization: `Bearer ${tokens.access_token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_pull_request", arguments: { repo: "repo", id: 1 } } }),
  }), { name: "AbortError" });
  await aborted;
});

test("registration at capacity preserves active clients and releases abandoned grants", async t => {
  const f = await fixture(t);
  const active = await f.connect();
  const pending = await f.register();
  await f.login(pending.client_id);
  const abandoned = await f.authorize("first");
  const code = f.store.data.codes[digest(abandoned.code)];
  code.expiresAt = 0;
  const clients = f.store.data.clients;
  for (let i = Object.keys(clients).length; i < 10_000; i++) {
    const id = `unused-${i}`;
    clients[id] = { ...clients[pending.client_id], client_id: id };
  }
  const replacement = await f.register();
  assert.equal(Object.keys(clients).length, 10_000);
  assert.ok(clients[active.client.client_id] && clients[pending.client_id] && clients[replacement.client_id]);
  assert.equal(clients[abandoned.client.client_id], undefined);
  assert.equal(f.store.data.connections[code.connectionId], undefined);
});

test("HTTP reserves request capacity while upstream credentials are pending", async t => {
  const f = await fixture(t);
  const { tokens } = await f.connect();
  let release!: () => void;
  let allEntered!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { allEntered = resolve; });
  let count = 0;
  f.provider.bitbucketCredentials = async () => {
    if (++count === 100) allEntered();
    await pending;
    return { workspace: "first", authorization: "Bearer upstream-first" };
  };
  const invoke = () => f.request("/mcp", { method: "POST", headers: {
    Authorization: `Bearer ${tokens.access_token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
  }, body: "{}" });
  const requests = Array.from({ length: 100 }, invoke);
  try {
    await entered;
    assert.equal((await invoke()).status, 503);
    assert.equal(count, 100);
  } finally { release(); }
  await Promise.all(requests);
});

test("concurrent upstream refresh shares one rotation and persists the replacement", async t => {
  const f = await fixture(t);
  const { tokens } = await f.connect();
  const connection = Object.values(f.store.data.connections)[0];
  connection.upstreamExpiresAt = 0;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let refreshes = 0;
  f.mockUpstream(async config => {
    refreshes++;
    assert.equal(new URLSearchParams(String(config.data)).get("refresh_token"), "refresh-first");
    await pending;
    return { data: { access_token: "rotated-access", refresh_token: "rotated-refresh", expires_in: 3600, scopes } };
  });
  const first = f.provider.bitbucketCredentials(tokens.access_token);
  const second = f.provider.bitbucketCredentials(tokens.access_token);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(refreshes, 1);
  release();
  assert.deepEqual(await Promise.all([first, second]), Array(2).fill({ workspace: "first", authorization: "Bearer rotated-access" }));
  const restarted = new AuthStore(f.path, f.key);
  assert.equal(Object.values(restarted.data.connections)[0].refreshToken, "rotated-refresh");
});

test("invalid, expired and revoked service refresh tokens return invalid_grant", async t => {
  const f = await fixture(t);
  const { client, tokens } = await f.connect();
  const record = f.store.data.tokens[digest(tokens.refresh_token)];
  record.expiresAt = 0;
  for (const refresh_token of ["unknown", tokens.refresh_token, tokens.access_token]) {
    const response = await f.post("/token", { grant_type: "refresh_token", client_id: client.client_id, refresh_token });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, "invalid_grant");
  }
  await f.post("/revoke", { client_id: client.client_id, token: tokens.access_token });
  const response = await f.post("/token", { grant_type: "refresh_token", client_id: client.client_id, refresh_token: tokens.refresh_token });
  assert.equal((await response.json()).error, "invalid_grant");
});

test("temporary Bitbucket refresh errors return 503 and allow retry without login", async t => {
  const f = await fixture(t);
  const { tokens } = await f.connect();
  Object.values(f.store.data.connections)[0].upstreamExpiresAt = 0;
  for (const status of [0, 429, 502]) {
    f.mockUpstream(() => {
      if (!status) throw new Error("network timeout");
      return { status, data: {} };
    });
    const response = await f.request("/mcp", { method: "POST", headers: { Authorization: `Bearer ${tokens.access_token}` } });
    assert.equal(response.status, 503);
    assert.equal(response.headers.has("www-authenticate"), false);
  }
  f.mockUpstream(() => ({ data: { access_token: "new", refresh_token: "replacement", expires_in: 3600, scopes } }));
  assert.equal((await f.provider.bitbucketCredentials(tokens.access_token)).authorization, "Bearer new");
});

test("upstream invalid_grant revokes credentials and a concurrent revocation cannot restore them", async t => {
  const f = await fixture(t);
  const first = await f.connect();
  Object.values(f.store.data.connections)[0].upstreamExpiresAt = 0;
  f.mockUpstream(() => ({ status: 400, data: { error: "invalid_grant" } }));
  await assert.rejects(f.provider.bitbucketCredentials(first.tokens.access_token), /reconnect this client/);
  await assert.rejects(f.provider.verifyAccessToken(first.tokens.access_token));
  assert.equal(Object.keys(f.store.data.connections).length, 0);
  f.mockUpstream(config => config.url?.endsWith("/user") ? { data: { uuid: "user-first" } }
    : { data: { access_token: "next", refresh_token: "next-refresh", expires_in: 3600, scopes } });
  const second = await f.connect();
  Object.values(f.store.data.connections)[0].upstreamExpiresAt = 0;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  f.mockUpstream(async () => { await pending; return { data: { access_token: "rotated", refresh_token: "rotated-refresh", expires_in: 3600, scopes } }; });
  const refreshing = f.provider.bitbucketCredentials(second.tokens.access_token);
  await f.post("/revoke", { client_id: second.client.client_id, token: second.tokens.refresh_token });
  release();
  await assert.rejects(refreshing);
  assert.equal(Object.keys(f.store.data.connections).length, 0);
  assert.equal(Object.keys(f.store.data.tokens).length, 0);
});

test("encrypted persistence survives restart without storing plaintext credentials or bearer tokens", async t => {
  const f = await fixture(t);
  const { tokens } = await f.connect();
  const bytes = readFileSync(f.path);
  for (const value of ["upstream-first", "refresh-first", tokens.access_token, tokens.refresh_token, "consumer-secret"])
    assert.equal(bytes.includes(Buffer.from(value)), false);
  assert.equal(statSync(f.path).mode & 0o777, 0o600);
  const restarted = new BitbucketAuthProvider(new AuthStore(f.path, f.key), f.config);
  assert.deepEqual(await restarted.bitbucketCredentials(tokens.access_token), { workspace: "first", authorization: "Bearer upstream-first" });
  assert.throws(() => new AuthStore(f.path, randomBytes(32).toString("base64")));
  assert.throws(() => new AuthStore(join(f.directory, "invalid"), "bad"), /32-byte/);
});

test("SDK HTTP clients list and call tools concurrently with isolated workspace credentials", async t => {
  const f = await fixture(t);
  const first = await f.connect("first");
  const second = await f.connect("second");
  const previousAdapter = axios.defaults.adapter;
  t.after(() => { axios.defaults.adapter = previousAdapter; });
  const seen: { url: string | undefined; authorization: unknown }[] = [];
  let release!: () => void;
  const secondStarted = new Promise<void>(resolve => { release = resolve; });
  axios.defaults.adapter = adapter(async config => {
    if (config.url?.includes("/first/")) await secondStarted;
    else release();
    seen.push({ url: config.url, authorization: config.headers.get("Authorization") });
    return { data: { id: config.url?.includes("/first/") ? 1 : 2 } };
  });
  const clients = [first, second].map(({ tokens }, index) => {
    const client = new Client({ name: `hosted-${index}`, version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(`${f.base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
    });
    t.after(() => client.close());
    return { client, transport };
  });
  await Promise.all(clients.map(({ client, transport }) => client.connect(transport)));
  const lists = await Promise.all(clients.map(({ client }) => client.listTools()));
  assert.deepEqual(lists[0].tools.map(tool => tool.name), lists[1].tools.map(tool => tool.name));
  assert.ok(lists[0].tools.some(tool => tool.name === "get_pull_request"));
  const results = await Promise.all(clients.map(({ client }) => client.callTool({ name: "get_pull_request", arguments: { repo: "repo", id: 1 } })));
  assert.ok(results.every(result => !result.isError));
  assert.deepEqual(seen, [
    { url: "/repositories/second/repo/pullrequests/1", authorization: "Bearer upstream-second" },
    { url: "/repositories/first/repo/pullrequests/1", authorization: "Bearer upstream-first" },
  ]);
  const crossWorkspace = await clients[0].client.callTool({ name: "get_pull_request", arguments: { repo: "second/repo", id: 1 } });
  assert.equal(crossWorkspace.isError, true);
  assert.equal(seen.length, 2);
  const sessionAttempt = await f.request("/mcp", { method: "POST", headers: { Authorization: `Bearer ${first.tokens.access_token}`, "Mcp-Session-Id": "another-user", "Content-Type": "application/json" }, body: "{}" });
  assert.equal(sessionAttempt.status, 400);
});
