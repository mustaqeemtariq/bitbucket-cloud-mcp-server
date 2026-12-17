# Hosted deployment and authentication

For self-hosting, use your own HTTPS origin. A hosting-provider subdomain is sufficient. Update both plugin configurations before distributing a self-hosted version.

## Authentication design

The service is an OAuth authorization server and an MCP protected resource. It uses MCP TypeScript SDK 1.32.1's `mcpAuthRouter`, `OAuthServerProvider`, bearer middleware, and Streamable HTTP transport, checked against the v1 documentation on 2026-10-19. The SDK implements authorization metadata, protected-resource metadata, dynamic client registration, client authentication, redirect matching, S256 PKCE verification, token routing, and revocation routing. Our provider implements browser consent and the separate Bitbucket authorization-code grant. No Bitbucket token is accepted as an MCP service token.

1. A client discovers metadata, registers its HTTPS or HTTP-loopback callback, and requests authorization with an S256 challenge. The resource is `PUBLIC_BASE_URL/mcp`; omitted resource parameters default to that resource. The only service scope is `bitbucket`.
2. A consent page identifies the requesting client and its callback. An explicit form submission starts Bitbucket authorization. A random, expiring, single-use state is bound to a Secure, HttpOnly, SameSite=Lax browser cookie. Login requires HTTPS, including during development with real accounts.
3. The service exchanges the upstream code using a confidential Bitbucket OAuth consumer and retrieves `/2.0/user`. Configure exactly one access policy below. All policies restrict each connection to one workspace. Bitbucket enforces each user's repository permissions.
4. The service issues its own short-lived authorization code, bound to the client, callback, and PKCE challenge. The SDK verifies PKCE before code exchange. Opaque, random service access and refresh tokens are stored by SHA-256 hash with issuer, audience, scope, client, connection, and expiry bindings. Access tokens last one hour; connections/refresh families expire after 90 days and require login again.
5. Each authenticated HTTP POST creates a fresh scoped Bitbucket client and MCP server. The transport is stateless, with no session IDs or SSE resumption; JSON responses preserve the existing tool contracts. GET/DELETE return 405. Refreshes for a connection are serialized, and a revoked connection cannot be resurrected by an outstanding refresh.

Bitbucket documents a confidential authorization-code flow and rotating refresh tokens. Its documentation does not establish MCP authorization discovery, dynamic registration, resource indicators, or upstream PKCE support. We therefore terminate MCP OAuth and enforce PKCE at this service, without assuming Bitbucket implements those MCP requirements. Every login requires consent for that particular MCP client, including when Bitbucket already remembers upstream consent.

Upstream tokens refresh before use when 60 seconds or less remain. If Bitbucket rejects a refresh with HTTP 400 and `invalid_grant`, the service revokes the connection. Other refresh failures return HTTP 503 and preserve the connection for a later retry. If Bitbucket rotated the token before a response was lost, the next retry may require reconnecting. Service refresh tokens rotate on use. Replay revokes the entire connection family. Invalid, expired, or revoked refresh tokens return `invalid_grant` at `/token`.

At 10,000 registered clients, each new registration replaces the oldest registration without a pending login or live connection. If all registrations are active, registration fails until capacity becomes available. Expired, unredeemed authorization codes release their connections during cleanup.

## Required Bitbucket OAuth scopes

Create a **Bitbucket Cloud OAuth consumer**, with these permissions selected. These are OAuth consumer scopes, distinct from granular API-token scopes used for local stdio:

| Consumer scope | Operations |
| --- | --- |
| `account` | Verify the authenticated user with `/2.0/user`. |
| `repository` | List repositories; read repository metadata, files/directories, commits, and branches. |
| `pullrequest:write` | Create/update/approve/unapprove/merge/decline/request changes. Implies `pullrequest` and `repository:write`; covers PR reads, comments/resolution, diffs, statuses, conflicts, merge tasks, and mergeability checks. |

Set all three explicitly on the consumer. The service checks for these scopes in the token response's `scopes` or `scope` field. Branch restrictions, account permissions, and plan-dependent API availability still apply; tools retain their existing upstream errors and limits. OAuth permission to write repositories is implied by Bitbucket's PR merge scope even though this server offers no generic repository-write tool.

Primary references checked during implementation: [MCP authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization), [MCP proxy security](https://modelcontextprotocol.io/docs/2025-11-25/tutorials/security/security_best_practices), [SDK v1](https://github.com/modelcontextprotocol/typescript-sdk/tree/v1.x), [Bitbucket authentication and scope definitions](https://developer.atlassian.com/cloud/bitbucket/rest/intro/), [PR endpoint scopes](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/), [repositories](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-repositories/), [source](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-source/), [commits](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-commits/), [refs](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-refs/), and [users](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-users/). The [Atlassian reference project](https://github.com/atlassian/atlassian-mcp-server) is a distribution reference for a separate service; this project is independent.

## Generic Node deployment

Run one Node 22 instance with a persistent writable disk behind the provider's HTTPS ingress. The Dockerfile supplies this runtime and runs as an unprivileged user. A source deployment can use `npm ci`, `npm run build`, then `npm run start:http`. Stdio remains the default `npm start` and executable behavior.

1. Create a Node service or build the supplied Dockerfile on your provider. Obtain a stable provider-issued HTTPS URL. Do not use an ephemeral preview URL for production callbacks.
2. Attach a persistent disk at `/data`. For a new Railway volume set `AUTH_STORE_PATH=/data/bitbucket/auth.enc`. The container initializes that private directory as root, then drops privileges to UID 1000 before starting Node. Keep the original path on existing installations unless you migrate the encrypted file. Run one replica and one process because the store cannot coordinate multiple writers. Hosting and persistent disks may incur costs.
3. In Bitbucket workspace settings, create an OAuth consumer for this independent service. Register the exact callback `https://YOUR-PROVIDER-HOST/oauth/callback`, enable the three scopes above, and store its key and secret in the provider's secret manager. For automatic access, set `BITBUCKET_MEMBER_WORKSPACE` to the workspace slug and leave `BITBUCKET_USER_WORKSPACES` unset.
4. Configure environment variables, start the service, and configure the health check as `GET /health` on the internal service port. It returns only `{"status":"ok"}`. HTTPS termination belongs to the provider; the Node listener serves HTTP behind it.
5. Check metadata at `/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource/mcp`, then follow [client installation](clients.md). A request to `/mcp` without credentials must return 401 with a protected-resource metadata challenge.

| Variable | Purpose |
| --- | --- |
| `PUBLIC_BASE_URL` | Required HTTPS origin, e.g. `https://YOUR-PROVIDER-HOST`, without a path, query, or credentials. Sets issuer, audience, metadata and callback. |
| `BITBUCKET_OAUTH_KEY` / `BITBUCKET_OAUTH_SECRET` | Required confidential consumer credentials. |
| `BITBUCKET_MEMBER_WORKSPACE` | Allow all verified members of one workspace, e.g. `team-workspace`. The server checks [Bitbucket membership](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-workspaces/#api-workspaces-workspace-members-member-get) at login and before each MCP POST using the existing `account` scope. |
| `BITBUCKET_DISCOVER_WORKSPACES` | Set to `true` for open enrollment. Any Bitbucket user can authorize the service. The server lists `/2.0/user/workspaces`, automatically selects the sole workspace or offers a browser picker. Each connection is limited to one selected workspace and membership is checked before each MCP POST. Leave unset for private deployments. |
| `BITBUCKET_USER_WORKSPACES` | Alternative for selected users only. Map exact Bitbucket UUIDs (including braces) to workspace slugs, e.g. `{"{USER-UUID}":"team-workspace"}`. |
| `AUTH_STORE_PATH` | Required absolute path to persistent encrypted storage, e.g. `/data/auth.enc`; Docker sets this default. |
| `AUTH_ENCRYPTION_KEY` | Required base64-encoded random 32-byte AES-256 key. Generate privately with `node -e 'console.log(require("node:crypto").randomBytes(32).toString("base64"))'`. Store as a secret and retain across restarts. |
| `HOST` / `PORT` | Default `127.0.0.1:3000`; Docker uses `0.0.0.0:3000`. Use `HOST=0.0.0.0` when the provider routes directly to the container. |
| `TRUST_PROXY` | Defaults to false. Set to the ingress proxy's trusted IP/CIDR list (Express format, comma separated) only after verifying the provider topology. Ingress must replace forwarded headers and prevent direct access. No implicit trust of arbitrary proxies. |
| `ALLOWED_ORIGINS` | Optional comma-separated exact browser origins, in addition to `PUBLIC_BASE_URL`. Native clients without Origin are allowed; unexpected origins return 403. Add web-client origins only when needed. |

The store encrypts registrations, pending login state, service-token hashes and upstream tokens with AES-256-GCM, using an atomic file replacement and restrictive file permissions. Keep the containing directory private. Back up the encrypted file and key separately. Changing the key without migrating storage prevents startup; loss of either requires all users to reconnect. Changing the public URL invalidates existing service tokens. File encryption does not protect against a compromised service process or administrator with both file and key.

The service bounds JSON requests to 64 KiB, form requests to 16 KiB, URLs to 8 KiB, active MCP requests to 100, and MCP execution to 60 seconds. It limits requests per source IP and applies the SDK's additional OAuth rate limits. Upstream calls time out after 30 seconds. Existing pagination destination restrictions, one-workspace access and read limits remain in force. Large mutation inputs above the HTTP body limit must use local stdio. Configure trusted proxy handling before relying on per-client IP limits behind ingress.

## Logout and revocation

Clients can POST to the advertised `/revoke` endpoint using their registered client authentication, with form fields `token=<service access or refresh token>` and optional `token_type_hint`. Public clients include `client_id`; confidential clients use their registered token endpoint authentication method. This deletes that client's connection, upstream credentials, authorization codes, and every service token in the family immediately. Other clients' connections remain independent. Reconnect through browser login afterward. Removing a client configuration alone may only discard local credentials.

In membership mode, remove the user from the Bitbucket workspace. A failed membership check blocks access. In user mapping mode, remove their UUID from `BITBUCKET_USER_WORKSPACES` and restart the service. Existing service tokens then fail validation. To revoke the upstream consumer authorization at Bitbucket as well, remove the authorized app in that user's Bitbucket account settings. This service does not invent a Bitbucket revocation endpoint: its `/revoke` deletes the stored upstream tokens but does not claim to revoke previously issued Bitbucket tokens at Atlassian.

## Remaining external acceptance

The Node tests cover existing tools and stdio, real SDK clients over localhost HTTP, workspace and credential isolation, OAuth callbacks and PKCE, token validation and replay, upstream refresh recovery, revocation, encrypted restart, capacity limits, and request cancellation. The Docker image has also been built and started on Railway.

See [client verification](clients.md#troubleshooting-and-pending-verification) for the tested clients. Before publication, verify live token refresh and revocation, confirm service availability beyond the Railway trial, and check that both plugin configurations and the Registry remote point to the intended endpoint.
