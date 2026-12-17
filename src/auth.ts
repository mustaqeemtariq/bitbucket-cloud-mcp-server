import { createHash, randomBytes, randomUUID } from "node:crypto";
import axios, { type AxiosInstance } from "axios";
import type { Request, Response } from "express";
import type { OAuthServerProvider, AuthorizationParams } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { OAuthClientInformationFull, OAuthTokens, OAuthTokenRevocationRequest } from "@modelcontextprotocol/sdk/shared/auth.js";
import { InvalidClientMetadataError, InvalidGrantError, InvalidRequestError, InvalidScopeError, InvalidTokenError, ServerError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { AuthStore, type Connection, type Login, type ServiceToken } from "./auth-store.js";
import { actions, authPage } from "./auth-page.js";

const now = () => Math.floor(Date.now() / 1000);
const secret = () => randomBytes(32).toString("base64url");
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const upstreamScopes = ["account", "repository", "pullrequest:write"];
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

export interface HostedAuthConfig {
  publicUrl: string;
  consumerKey: string;
  consumerSecret: string;
  userWorkspaces: Record<string, string>;
  memberWorkspace?: string;
  discoverWorkspaces?: boolean;
}

/** SDK handles OAuth discovery, registration, redirect matching, PKCE and challenges. */
export class BitbucketAuthProvider implements OAuthServerProvider {
  readonly clientsStore: OAuthRegisteredClientsStore;
  readonly issuer: string;
  readonly resource: string;
  private readonly refreshes = new Map<string, Promise<Connection>>();

  constructor(readonly store: AuthStore, readonly config: HostedAuthConfig,
    private readonly upstream: AxiosInstance = axios.create({ timeout: 30_000, maxRedirects: 0, maxContentLength: 1024 * 1024 })) {
    const url = new URL(config.publicUrl);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
      throw new Error("PUBLIC_BASE_URL must be an HTTPS origin, without a path, query or credentials");
    }
    if (!config.consumerKey || !config.consumerSecret) throw new Error("Bitbucket OAuth consumer credentials are required");
    const workspaces = Object.values(config.userWorkspaces);
    if (config.discoverWorkspaces && (config.memberWorkspace || workspaces.length)) throw new Error("Conflicting workspace policies");
    if (config.memberWorkspace !== undefined) {
      if (workspaces.length) throw new Error("Choose either workspace membership or a user mapping");
      workspaces.push(config.memberWorkspace);
    }
    for (const workspace of workspaces) {
      if (typeof workspace !== "string" || !/^[a-zA-Z0-9_-]+$/.test(workspace)) throw new Error("Invalid hosted workspace mapping");
    }
    this.issuer = url.origin;
    this.resource = `${url.origin}/mcp`;
    this.clientsStore = {
      getClient: id => Object.hasOwn(store.data.clients, id) ? store.data.clients[id] : undefined,
      registerClient: client => {
        for (const value of client.redirect_uris) {
          const redirect = new URL(value);
          const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(redirect.hostname);
          if (redirect.username || redirect.password || redirect.hash || !(redirect.protocol === "https:" || (loopback && redirect.protocol === "http:"))) {
            throw new InvalidClientMetadataError("Redirects must use HTTPS or HTTP loopback");
          }
        }
        if (Object.keys(store.data.clients).length >= 10_000) {
          store.prune();
          const active = new Set([...Object.values(store.data.logins), ...Object.values(store.data.connections)].map(record => record.clientId));
          // UUID keys retain insertion order, including across JSON persistence.
          const oldest = Object.keys(store.data.clients).find(id => !active.has(id));
          if (!oldest) throw new InvalidClientMetadataError("Client registration capacity reached");
          delete store.data.clients[oldest];
        }
        const registered = { ...client, client_id: randomUUID(), client_id_issued_at: now() };
        store.data.clients[registered.client_id] = registered;
        store.save();
        return registered;
      },
    };
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response) {
    if (params.resource && params.resource.href !== this.resource) throw new InvalidRequestError("Invalid resource");
    if (params.scopes?.some(scope => scope !== "bitbucket")) throw new InvalidScopeError("Unsupported scope");
    if (!/^[A-Za-z0-9_-]{43}$/.test(params.codeChallenge)) throw new InvalidRequestError("Invalid S256 challenge");
    this.store.prune();
    if (Object.keys(this.store.data.logins).length >= 1000) throw new InvalidRequestError("Too many pending logins");
    const state = secret();
    const browser = secret();
    this.store.data.logins[digest(state)] = {
      clientId: client.client_id, redirectUri: params.redirectUri, codeChallenge: params.codeChallenge,
      clientState: params.state, browserHash: digest(browser), expiresAt: now() + 600,
    };
    this.store.save();
    res.cookie("__Host-bb-login", browser, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 600_000 });
    authPage(res, "Connect to Bitbucket", `
      <p><strong><bdi>${escapeHtml(client.client_name?.trim() || client.client_id)}</bdi></strong> is requesting access to one workspace using your Bitbucket permissions.</p>
      <ul>
        <li>
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M5 19V5a2 2 0 0 1 2-2h12v18H7a2 2 0 0 1 0-4h12M9 3v8l2.5-2 2.5 2V3"/></svg>
          <div><strong>Read repositories</strong><small>View files, commits and diffs, including private code.</small></div>
        </li>
        <li>
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><circle cx="6" cy="5" r="2.5"/><circle cx="6" cy="19" r="2.5"/><circle cx="18" cy="19" r="2.5"/><path d="M6 8v8m12 0V9a4 4 0 0 0-4-4h-3m3-3-3 3 3 3"/></svg>
          <div><strong>Manage pull requests</strong><small>Create, comment on, approve, decline and merge pull requests.</small></div>
        </li>
      </ul>
      <aside><strong>Return address</strong><code>${escapeHtml(params.redirectUri)}</code>
        <details><summary>Client ID</summary><code>${escapeHtml(client.client_id)}</code></details>
      </aside>
      <form method="post" action="/consent">${actions(state, "Continue to Bitbucket")}</form>`);
  }

  cancel(req: Request, res: Response) {
    const { state } = this.browserLogin(req);
    delete this.store.data.logins[digest(state)];
    this.store.save();
    res.clearCookie("__Host-bb-login", { httpOnly: true, secure: true, sameSite: "lax", path: "/" });
    authPage(res, "Connection canceled", "<p>This client received no access. You can close this tab.</p>");
  }

  private browserLogin(req: Request): { state: string; login: Login } {
    const state: unknown = req.method === "POST" ? req.body?.state : req.query.state;
    if (typeof state !== "string") throw new InvalidGrantError("Invalid login state");
    const login = this.store.data.logins[digest(state)];
    const browser = req.headers.cookie?.split(";").map(value => value.trim()).find(value => value.startsWith("__Host-bb-login="))?.slice("__Host-bb-login=".length);
    if (!login || login.expiresAt <= now() || !browser || digest(browser) !== login.browserHash) throw new InvalidGrantError("Invalid or expired browser login");
    return { state, login };
  }

  consent(req: Request, res: Response) {
    const { state, login } = this.browserLogin(req);
    if (login.consented) throw new InvalidGrantError("Consent already used");
    login.consented = true;
    this.store.save();
    const url = new URL("https://bitbucket.org/site/oauth2/authorize");
    url.search = new URLSearchParams({ client_id: this.config.consumerKey, response_type: "code", state, redirect_uri: `${this.issuer}/oauth/callback` }).toString();
    // Start a new navigation: a cross-origin redirect after the consent POST is
    // blocked by form-action 'self' in Chromium, including OAuth redirect chains.
    const destination = escapeHtml(url.href);
    res.type("html").send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${destination}"><title>Connecting to Bitbucket</title><p><a href="${destination}">Continue to Bitbucket</a></p></html>`);
  }

  private workspaceFor(userId: string) {
    const { memberWorkspace, userWorkspaces } = this.config;
    return memberWorkspace ?? (Object.hasOwn(userWorkspaces, userId) ? userWorkspaces[userId] : undefined);
  }

  private async isMember(workspace: string, userId: string, accessToken: string, signal?: AbortSignal) {
    try {
      const { data } = await this.upstream.get(`https://api.bitbucket.org/2.0/workspaces/${workspace}/members/${encodeURIComponent(userId)}`, {
        headers: { Authorization: `Bearer ${accessToken}` }, signal,
      });
      return data?.user?.uuid === userId && data?.workspace?.slug === workspace;
    } catch (error) {
      if (axios.isAxiosError(error) && error.response?.status === 404) return false;
      throw new ServerError("Unable to verify Bitbucket workspace membership");
    }
  }

  private async listWorkspaces(accessToken: string) {
    const endpoint = "https://api.bitbucket.org/2.0/user/workspaces";
    const slugs = new Set<string>();
    let next = endpoint + "?pagelen=100";
    for (let page = 0; next; page++) {
      if (page >= 20) throw new ServerError("Too many workspace pages");
      const { data } = await this.upstream.get(next, { headers: { Authorization: `Bearer ${accessToken}` } })
        .catch(() => { throw new ServerError("Unable to list Bitbucket workspaces"); });
      if (!Array.isArray(data?.values)) throw new ServerError("Invalid workspace list");
      for (const item of data.values) {
        const slug = item?.workspace?.slug;
        if (typeof slug !== "string" || !/^[a-zA-Z0-9_-]+$/.test(slug)) throw new ServerError("Invalid workspace slug");
        slugs.add(slug);
      }
      next = data.next ?? "";
      if (typeof next !== "string" || (next && !next.startsWith(endpoint + "?"))) throw new ServerError("Invalid workspace continuation");
    }
    return [...slugs].sort();
  }

  async callback(req: Request, res: Response) {
    const { state, login } = this.browserLogin(req);
    if (!login.consented || login.selection) throw new InvalidGrantError("Consent is required");
    delete this.store.data.logins[digest(state)];
    this.store.save(); // Consume state before any upstream I/O, including failures.
    if (req.query.error || typeof req.query.code !== "string") throw new InvalidGrantError("Bitbucket login was denied or invalid");
    const credentials = await upstreamTokens(this.upstream, this.config, { grant_type: "authorization_code", code: req.query.code, redirect_uri: `${this.issuer}/oauth/callback` });
    let userId: string;
    try {
      const { data } = await this.upstream.get("https://api.bitbucket.org/2.0/user", { headers: { Authorization: `Bearer ${credentials.accessToken}` } });
      if (typeof data.uuid !== "string") throw new Error("Missing user identity");
      userId = data.uuid;
    } catch { throw new InvalidGrantError("Unable to verify Bitbucket identity"); }
    let workspace = this.workspaceFor(userId);
    if (this.config.discoverWorkspaces) {
      const workspaces = await this.listWorkspaces(credentials.accessToken);
      if (workspaces.length > 1) {
        const selectionState = secret();
        this.store.data.logins[digest(selectionState)] = {
          ...login, selection: { workspaces, credentials: { ...credentials, userId } },
        };
        this.store.save();
        const options = workspaces.map(slug => `<option>${escapeHtml(slug)}</option>`).join("");
        authPage(res, "Choose a workspace", `
          <p>This connection will only have access to the workspace you select.</p>
          <form method="post" action="/oauth/workspace">
            <label>Bitbucket workspace<select required name="workspace"><option value="">Select a workspace</option>${options}</select></label>
            ${actions(selectionState, "Connect workspace")}
          </form>`);
        return;
      }
      workspace = workspaces[0];
    }
    if (!workspace || (this.config.memberWorkspace && !await this.isMember(workspace, userId, credentials.accessToken))) {
      throw new InvalidGrantError("This Bitbucket account has no authorized workspace");
    }
    this.finishLogin(login, { ...credentials, userId }, workspace, res);
  }

  selectWorkspace(req: Request, res: Response) {
    const { state, login } = this.browserLogin(req);
    const { selection, ...grant } = login;
    const workspace = req.body.workspace;
    if (!this.config.discoverWorkspaces || !selection || typeof workspace !== "string" || !selection.workspaces.includes(workspace)) {
      throw new InvalidGrantError("Invalid workspace selection");
    }
    delete this.store.data.logins[digest(state)];
    this.finishLogin(grant, selection.credentials, workspace, res);
  }

  private finishLogin(login: Login, credentials: NonNullable<Login["selection"]>["credentials"], workspace: string, res: Response) {
    res.clearCookie("__Host-bb-login", { httpOnly: true, secure: true, sameSite: "lax", path: "/" });
    const connectionId = randomUUID();
    this.store.data.connections[connectionId] = { ...credentials, workspace, clientId: login.clientId, expiresAt: now() + 90 * 86400 };
    const code = secret();
    this.store.data.codes[digest(code)] = { ...login, connectionId, expiresAt: now() + 120 };
    this.store.save();
    const redirect = new URL(login.redirectUri);
    redirect.searchParams.set("code", code);
    if (login.clientState !== undefined) redirect.searchParams.set("state", login.clientState);
    if (res.req.method === "POST") {
      // As with consent, start a new navigation to satisfy form-action 'self'.
      const destination = escapeHtml(redirect.href);
      res.type("html").send(`<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${destination}"><a href="${destination}">Return to client</a>`);
    } else res.redirect(redirect.href);
  }

  private authorizationCode(client: OAuthClientInformationFull, code: string) {
    const record = this.store.data.codes[digest(code)];
    if (!record || record.clientId !== client.client_id || record.expiresAt <= now()) throw new InvalidGrantError("Invalid authorization code");
    return record;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string) {
    return this.authorizationCode(client, code).codeChallenge;
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, code: string, _verifier?: string, redirectUri?: string, resource?: URL) {
    const record = this.authorizationCode(client, code);
    if (redirectUri !== record.redirectUri || (resource && resource.href !== this.resource)) throw new InvalidGrantError("Authorization binding mismatch");
    delete this.store.data.codes[digest(code)];
    return this.issueTokens(record.connectionId, client.client_id);
  }

  private issueTokens(connectionId: string, clientId: string): OAuthTokens {
    const connection = this.connection(connectionId);
    const access = secret();
    const refresh = secret();
    const common = { connectionId, clientId, issuer: this.issuer, resource: this.resource, scopes: ["bitbucket"] };
    this.store.data.tokens[digest(access)] = { ...common, kind: "access", expiresAt: now() + 3600 };
    this.store.data.tokens[digest(refresh)] = { ...common, kind: "refresh", expiresAt: connection.expiresAt };
    this.store.save();
    return { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 3600, scope: "bitbucket" };
  }

  private serviceToken(token: string, kind: ServiceToken["kind"]) {
    const record = this.store.data.tokens[digest(token)];
    if (!record || record.kind !== kind || record.expiresAt <= now() || record.issuer !== this.issuer || record.resource !== this.resource || !record.scopes.includes("bitbucket")) {
      throw new InvalidTokenError("Invalid or expired service token");
    }
    this.connection(record.connectionId);
    return record;
  }

  private connection(id: string) {
    const connection = Object.hasOwn(this.store.data.connections, id) ? this.store.data.connections[id] : undefined;
    if (!connection || connection.expiresAt <= now() || (!this.config.discoverWorkspaces && this.workspaceFor(connection.userId) !== connection.workspace)) {
      throw new InvalidTokenError("Connection revoked or workspace access removed");
    }
    return connection;
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refresh: string, scopes?: string[], resource?: URL) {
    let record: ServiceToken;
    try { record = this.serviceToken(refresh, "refresh"); }
    catch (error) {
      if (error instanceof InvalidTokenError) throw new InvalidGrantError("Invalid or expired refresh token");
      throw error;
    }
    if (record.clientId !== client.client_id || (resource && resource.href !== this.resource)) throw new InvalidGrantError("Refresh binding mismatch");
    if (record.consumed) {
      this.revokeConnection(record.connectionId);
      throw new InvalidGrantError("Refresh token reuse detected; reconnect this client");
    }
    if (scopes?.some(scope => scope !== "bitbucket")) throw new InvalidScopeError("Unsupported scope");
    record.consumed = true;
    return this.issueTokens(record.connectionId, client.client_id);
  }

  async verifyAccessToken(token: string) {
    const record = this.serviceToken(token, "access");
    return { token, clientId: record.clientId, scopes: record.scopes, expiresAt: record.expiresAt, resource: new URL(record.resource), extra: { connectionId: record.connectionId } };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest) {
    const record = this.store.data.tokens[digest(request.token)];
    if (record?.clientId === client.client_id) this.revokeConnection(record.connectionId);
  }

  private revokeConnection(id: string) {
    delete this.store.data.connections[id];
    for (const table of [this.store.data.tokens, this.store.data.codes]) {
      for (const [key, record] of Object.entries(table)) if (record.connectionId === id) delete table[key];
    }
    this.store.save();
  }

  async bitbucketCredentials(token: string, signal?: AbortSignal) {
    const { connectionId } = this.serviceToken(token, "access");
    let connection = this.connection(connectionId);
    if (connection.upstreamExpiresAt <= now() + 60) {
      let pending = this.refreshes.get(connectionId);
      if (!pending) {
        pending = (async () => {
          try {
            const credentials = await upstreamTokens(this.upstream, this.config, { grant_type: "refresh_token", refresh_token: connection.refreshToken });
            const current = this.connection(connectionId); // Revocation during refresh must not resurrect access.
            Object.assign(current, credentials);
            this.store.save();
            return current;
          } catch (error) {
            if (!(error instanceof InvalidGrantError)) throw error;
            this.revokeConnection(connectionId);
            throw new InvalidTokenError("Bitbucket refresh failed; reconnect this client");
          } finally { this.refreshes.delete(connectionId); }
        })();
        this.refreshes.set(connectionId, pending);
      }
      connection = await pending;
    }
    if ((this.config.memberWorkspace || this.config.discoverWorkspaces) && !await this.isMember(connection.workspace, connection.userId, connection.accessToken, signal)) {
      this.revokeConnection(connectionId);
      throw new InvalidTokenError("Workspace membership removed");
    }
    this.serviceToken(token, "access");
    return { workspace: connection.workspace, authorization: `Bearer ${connection.accessToken}` };
  }
}

export async function upstreamTokens(upstream: AxiosInstance, config: { consumerKey: string; consumerSecret: string }, params: Record<string, string>) {
  try {
    const { data } = await upstream.post("https://bitbucket.org/site/oauth2/access_token", new URLSearchParams(params).toString(), {
      auth: { username: config.consumerKey, password: config.consumerSecret },
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    if (!data?.access_token || typeof data.access_token !== "string") throw new ServerError("Bitbucket did not return an access token");
    if (!data.refresh_token || typeof data.refresh_token !== "string") throw new ServerError("Bitbucket did not return a refresh token");
    if (!Number.isFinite(data.expires_in) || data.expires_in <= 0) throw new ServerError("Invalid Bitbucket token lifetime");
    const granted = data.scopes ?? data.scope;
    const scopes = typeof granted === "string" ? granted.split(/\s+/) : [];
    const missing = upstreamScopes.filter(scope => !scopes.includes(scope));
    if (missing.length) throw new ServerError(`Bitbucket token response missing scopes: ${missing.join(", ")}`);
    return { accessToken: data.access_token, refreshToken: data.refresh_token, upstreamExpiresAt: now() + data.expires_in };
  } catch (error) {
    if (error instanceof ServerError) throw error;
    if (axios.isAxiosError(error) && error.response?.status === 400 && error.response.data?.error === "invalid_grant") {
      throw new InvalidGrantError("Bitbucket rejected the authorization grant");
    }
    const status = axios.isAxiosError(error) && error.response?.status;
    throw new ServerError(status ? `Bitbucket token exchange failed (HTTP ${status})` : "Unable to reach Bitbucket token endpoint");
  }
}
