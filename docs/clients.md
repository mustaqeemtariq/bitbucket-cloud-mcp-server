# Client installation and distribution

The hosted plugin connects to `https://bitbucket-mcp.up.railway.app/mcp`. Review the [privacy policy](https://bitbucket-mcp.up.railway.app/privacy), sign in through Bitbucket and select a workspace if prompted. The trial service can sleep or stop when its credits expire. For self-hosting, substitute your own HTTPS origin and keep the `/mcp` path.

No directory listing or marketplace publication is implied by these files. Never place Bitbucket credentials, service tokens, or client secrets in installation links or manifests.

## Local stdio with browser login

Complete [local login](../readme.md#local-browser-login) before starting your client. For Codex, use the following in `~/.codex/config.toml` with the absolute path to your build. Replace any existing Bitbucket entry if you wish to switch authentication methods.

```toml
[mcp_servers.bitbucket]
command = "node"
args = ["/absolute/path/to/dist/index.js", "--oauth"]
```

In VS Code, put this in `.vscode/mcp.json` when opening this repository.

```json
{
  "servers": {
    "bitbucket": {
      "type": "stdio",
      "command": "node",
      "args": ["${workspaceFolder}/dist/index.js", "--oauth"]
    }
  }
}
```

## Local stdio with an API token

Run `npx -y bitbucket-cloud-mcp-server` with `BITBUCKET_WORKSPACE`, `BITBUCKET_EMAIL`, and `BITBUCKET_TOKEN` in the server process environment. See [local setup](../readme.md) for credentials and restrictions.

For Codex, allow those environment variables through in `~/.codex/config.toml`:

```toml
[mcp_servers.bitbucket]
command = "npx"
args = ["-y", "bitbucket-cloud-mcp-server"]
env_vars = ["BITBUCKET_WORKSPACE", "BITBUCKET_EMAIL", "BITBUCKET_TOKEN"]
```

The environment variables must already be set when Codex starts. [Official OpenAI documentation](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).

## Hosted clients

| Client | Add the deployed endpoint | Authenticate |
| --- | --- | --- |
| Codex CLI | `codex mcp add bitbucket-hosted --url https://bitbucket-mcp.up.railway.app/mcp` | `codex mcp login bitbucket-hosted` |
| Claude Code | `claude mcp add --transport http bitbucket https://bitbucket-mcp.up.railway.app/mcp` | Open `/mcp` and follow the login flow. |
| Cursor | Add the configuration below to `.cursor/mcp.json` or `~/.cursor/mcp.json`. | Follow the server's OAuth connection prompt. |
| VS Code | Use **MCP: Add Server**, select HTTP, and enter the deployed endpoint. | Follow the browser OAuth prompt on connection. |

In Codex, `bitbucket-hosted` is a local name that lets the remote server coexist with a local `bitbucket` entry. You can use any unused name in both commands. The consent page shows the requesting app’s registered name. Codex also accepts `[mcp_servers.bitbucket-hosted]` with a `url` in `config.toml`. [Official OpenAI documentation](https://learn.chatgpt.com/docs/extend/mcp?surface=cli). Claude's remote HTTP setup and browser authentication are documented in [Claude Code MCP](https://code.claude.com/docs/en/mcp).

Cursor configuration:

```json
{
  "mcpServers": {
    "bitbucket": {
      "url": "https://bitbucket-mcp.up.railway.app/mcp"
    }
  }
}
```

See [Cursor MCP configuration](https://cursor.com/docs/mcp). VS Code uses `{"mcpServers":{"bitbucket":{"type":"http","url":"https://bitbucket-mcp.up.railway.app/mcp"}}}` in workspace `.mcp.json`, or a top-level `servers` object in `.vscode/mcp.json`. These differ from the portable plugin transport format below. [VS Code configuration reference](https://code.visualstudio.com/docs/agents/reference/mcp-configuration).

## Generate installation links

Run this command to generate Cursor and VS Code installation links for the hosted endpoint. These links contain only public connection settings.

```sh
node --input-type=module - 'https://bitbucket-mcp.up.railway.app/mcp' <<'JS'
const url = new URL(process.argv[2]);
if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
  throw new Error('Use a public HTTPS endpoint without credentials, query, or fragment');
}
const name = 'bitbucket';
const config = Buffer.from(JSON.stringify({ url: url.href })).toString('base64');
console.log(`cursor://anysphere.cursor-deeplink/mcp/install?name=${name}&config=${encodeURIComponent(config)}`);
console.log(`vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name, type: 'http', url: url.href }))}`);
JS
```

Formats: [Cursor installation links](https://cursor.com/docs/mcp/install-links), [VS Code installation URLs](https://code.visualstudio.com/api/extension-guides/ai/mcp). Codex and Claude Code use the commands above; this project supplies no unverified install URL for either.

## Plugin packages and Registry metadata

[`plugins/bitbucket`](../plugins/bitbucket) contains the portable Agent Plugins manifest and Claude Code compatibility manifest. Both connect directly to the hosted service. The portable configuration uses `streamable-http` and Claude Code uses `http`. No local MCP executable is required.

Test the plugin from the repository root using Claude Code.

```sh
claude plugin validate ./plugins/bitbucket
claude --plugin-dir ./plugins/bitbucket mcp login plugin:bitbucket-cloud-mcp-server:bitbucket
claude --plugin-dir ./plugins/bitbucket mcp list
```

[`server.json`](../server.json) prepares the project's own Registry identity, npm stdio package, and hosted remote using the [Registry schema](https://github.com/modelcontextprotocol/registry/blob/main/docs/reference/server-json/generic-server-json.md). Before publication, verify the release version, and publish npm with matching `mcpName: "io.github.mustaqeemtariq/bitbucket-cloud-mcp-server"`. Registry publication requires namespace ownership and the published npm verification marker. See [Registry publishing](https://github.com/modelcontextprotocol/registry/blob/main/docs/modelcontextprotocol-io/quickstart.mdx). These metadata files do not publish anything.

## Troubleshooting and pending verification

If connection fails, check the deployed `/health` endpoint, the exact `/mcp` URL, OAuth discovery, registered callbacks, client status, and server logs without exposing credentials. A session identifier is not a login credential. Removing client configuration does not necessarily revoke upstream access; follow the service's documented revocation procedure.

Codex and Claude Code completed browser login against the hosted service. Claude Code reported the plugin connected. Cursor CLI completed OAuth and listed all 25 tools. VS Code accepted the HTTP configuration in an isolated profile. VS Code browser login and both editors’ installation links still need interactive testing.

The Claude manifest includes an icon and a [public privacy policy](https://bitbucket-mcp.up.railway.app/privacy). Local validation does not constitute directory approval.
