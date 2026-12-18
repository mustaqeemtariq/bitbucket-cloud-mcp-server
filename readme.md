# <img src="plugins/bitbucket/.claude-plugin/icon.png" width="40" alt=""> Bitbucket Cloud MCP Server
[![npm version](https://img.shields.io/npm/v/bitbucket-cloud-mcp-server)](https://www.npmjs.com/package/bitbucket-cloud-mcp-server)

Explore repositories, review diffs, and manage pull requests from your AI client. This independent Model Context Protocol (MCP) server provides [28 tools](#tools) for Bitbucket Cloud.

| Connection | What you need |
| --- | --- |
| [Hosted browser login](#hosted-installation) | A Bitbucket account and an MCP client with HTTP and OAuth support |
| [Local browser login](#local-browser-login) | A checkout of this repository, Node.js, a Bitbucket OAuth consumer and an OS credential store |
| [Local API token](#local-installation-stdio) | Node.js, a workspace slug, your Atlassian email and an API token |
| [Self-hosted HTTP](docs/hosting.md) | An HTTPS endpoint, persistent storage and an OAuth consumer |

## Features

* List repositories in a Bitbucket workspace
* List, inspect, create, update, approve, merge, and comment on pull requests
* Fetch pull request metadata, commits, comments, and diff content for reviews
* List repository commits
* Read files and directories at a revision, discover branches, and inspect CI statuses, conflicts, and merge checks
* Decline pull requests, remove your approval, and resolve comment threads
* Read-only annotations on safe exploration tools
* Runs over MCP stdio, or an optional authenticated hosted Streamable HTTP endpoint at `/mcp`

## Hosted installation

Connect with your Bitbucket account. You don't need to install the npm package, generate an API token, or register an OAuth consumer.

**Remote MCP URL**

```text
https://bitbucket-mcp.up.railway.app/mcp
```

Review the [privacy policy](https://bitbucket-mcp.up.railway.app/privacy) before approving access. The hosted service stores encrypted OAuth credentials and can read private code and manage pull requests with your permissions. The endpoint runs on a Railway trial and may go offline when credits expire.

**Choose your client** · [Codex](#codex) · [Claude Code](#claude-code) · [Claude Desktop and web](#claude-desktop-and-web) · [Cursor](#cursor) · [VS Code](#vs-code-with-github-copilot) · [Gemini CLI](#gemini-cli) · [OpenCode](#opencode) · [Other agents](#other-mcp-agents)

### Codex

Run these commands in your terminal. The alias `bitbucket-hosted` lets you keep an existing local `bitbucket` server. You can use any unused name in both commands.

```sh
codex mcp add bitbucket-hosted --url https://bitbucket-mcp.up.railway.app/mcp
codex mcp login bitbucket-hosted
```

### Claude Code

Run this command from your project directory. Add `--scope user` before `bitbucket` to make it available across projects.

```sh
claude mcp add --transport http bitbucket https://bitbucket-mcp.up.railway.app/mcp
```

Open Claude Code, run `/mcp`, select `bitbucket`, and choose **Authenticate**. See [Claude Code MCP setup](https://code.claude.com/docs/en/mcp).

### Claude Desktop and web

1. Open **Connectors** and choose **+ Add → Add custom connector**.
2. Paste the remote MCP URL above, select **Continue**, and confirm the connector name.
3. Select **Connect** and complete browser login. Enable the connector in your conversation.

On managed workspaces, an owner may need to [add the connector](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) first.

### Cursor

Merge this entry into `.cursor/mcp.json` for one project or `~/.cursor/mcp.json` for all projects. Preserve any other servers already in the file.

```json
{
  "mcpServers": {
    "bitbucket": {
      "url": "https://bitbucket-mcp.up.railway.app/mcp"
    }
  }
}
```

In Cursor settings, find the Bitbucket MCP server and follow the login prompt. For Cursor CLI, run `agent mcp login bitbucket` and verify with `agent mcp list-tools bitbucket`.

### VS Code with GitHub Copilot

1. In the Command Palette, run **MCP: Add Server** and choose **HTTP**.
2. Paste the remote MCP URL above, name the server `bitbucket`, and choose where to save it.
3. Run **MCP: List Servers**, select `bitbucket`, and choose **Start**. Review the trust prompt and sign in.

For manual configuration, use the [VS Code MCP configuration reference](https://code.visualstudio.com/docs/agents/reference/mcp-configuration).

### Gemini CLI

Merge this entry into `~/.gemini/settings.json`. Start a new Gemini CLI session and run `/mcp auth bitbucket`. See [Gemini CLI MCP setup](https://geminicli.com/docs/tools/mcp-server/).

```json
{
  "mcpServers": {
    "bitbucket": {
      "httpUrl": "https://bitbucket-mcp.up.railway.app/mcp"
    }
  }
}
```

### OpenCode

Merge this entry into your project's `opencode.json`, then run `opencode mcp auth bitbucket`. See [OpenCode MCP setup](https://opencode.ai/docs/mcp-servers/).

```json
{
  "mcp": {
    "bitbucket": {
      "type": "remote",
      "url": "https://bitbucket-mcp.up.railway.app/mcp"
    }
  }
}
```

### Other MCP agents

Add a remote server named `bitbucket`, select **Streamable HTTP**, and paste the remote MCP URL including `/mcp`. Choose **OAuth** with automatic client registration. Leave custom headers and credentials empty. If your agent only supports stdio, use [local installation](#local-installation-stdio).

### Verify the connection

Sign in to Bitbucket and review the requested permissions. The server selects your workspace automatically if you have just one. If you have several, choose one in the browser. Try asking **“List the repositories in my connected workspace.”**

Browser login has been tested with Codex, Claude Code, and Cursor CLI. The other client instructions are configuration guidance. See [client troubleshooting](docs/clients.md#troubleshooting-and-pending-verification) or [self-hosting](docs/hosting.md).

## Local browser login

This checkout supports Bitbucket OAuth over local stdio. No public endpoint or API token is needed. [Bitbucket's authorization code flow](https://developer.atlassian.com/cloud/bitbucket/oauth-2/) requires a consumer key and secret. Create a separate consumer for your own machine. Never distribute its secret with a plugin.

1. In [Bitbucket workspace settings](https://support.atlassian.com/bitbucket-cloud/docs/use-oauth-on-bitbucket-cloud/), add an OAuth consumer. Set the callback to exactly `http://127.0.0.1:53682/oauth/callback`. Enable Account Read, Repositories Read and Pull requests Write (`account`, `repository`, `pullrequest:write`).
2. In the project root, set these variables in your shell or in the ignored `.env` file. Keep the file private.

   ```dotenv
   BITBUCKET_WORKSPACE=your-workspace-slug
   BITBUCKET_OAUTH_KEY=your-consumer-key
   BITBUCKET_OAUTH_SECRET=your-consumer-secret
   ```

3. Run `npm ci`, `npm run build`, then `node dist/index.js --login`. Approve access in a browser on the same machine. Wait for the terminal to confirm login. Port 53682 must be free during login.
4. Configure the MCP client to launch `node` with arguments `["/absolute/path/to/dist/index.js", "--oauth"]`. See [client configuration](docs/clients.md). No credentials need to be passed to the client.

The server stores one login per OS user in the system credential store (Linux requires an unlocked Secret Service). This includes the consumer credentials for automatic refresh. You can remove the OAuth variables from `.env` after login. Logging in again replaces the workspace and session. Restart connected clients after switching accounts.

Run `node dist/index.js --logout` to delete the saved login. Revoke the app separately in Bitbucket settings to invalidate upstream access. If authorization expires, repeat login.

## Local installation (stdio)

### API-token requirements

* Node.js 18 or newer
* A Bitbucket Cloud workspace
* A Bitbucket API token with the [required scopes](#required-scopes)

Run without installing:

```bash
npx bitbucket-cloud-mcp-server
```

Or install globally:

```bash
npm install -g bitbucket-cloud-mcp-server
bitbucket-cloud-mcp-server
```

### Configuration

Set these environment variables in your MCP client configuration:

| Variable | Description |
| --- | --- |
| `BITBUCKET_WORKSPACE` | Bitbucket workspace slug |
| `BITBUCKET_EMAIL` | Atlassian account email |
| `BITBUCKET_TOKEN` | Bitbucket API token |

Example:

```json
{
  "mcpServers": {
    "bitbucket": {
      "command": "npx",
      "args": ["-y", "bitbucket-cloud-mcp-server"],
      "env": {
        "BITBUCKET_WORKSPACE": "my-workspace",
        "BITBUCKET_EMAIL": "my-email@example.com",
        "BITBUCKET_TOKEN": "my-api-token"
      }
    }
  }
}
```

If you installed the package globally, you can use the binary directly:

```json
{
  "mcpServers": {
    "bitbucket": {
      "command": "bitbucket-cloud-mcp-server",
      "env": {
        "BITBUCKET_WORKSPACE": "my-workspace",
        "BITBUCKET_EMAIL": "my-email@example.com",
        "BITBUCKET_TOKEN": "my-api-token"
      }
    }
  }
}
```

### Verify API-token credentials

Use your account email and workspace slug below. Enter your API token at the password prompt to keep it out of shell history.

```bash
curl -u "my-email@example.com" \
  "https://api.bitbucket.org/2.0/repositories/my-workspace"
```

A successful response returns repository information for the workspace.

## Tools

All tools use `BITBUCKET_WORKSPACE`. `repo` accepts a repository slug or `configured-workspace/slug`; a different workspace or malformed path is rejected before the repository request. PR IDs, comment IDs, and inline line numbers must be positive integers. MCP annotations describe effects and do not grant authorization.

Paginated tools accept `pageSize` (1–100, default 30) for the initial page and `next` (the previous response's exact continuation URL). With `next`, the URL is followed unchanged, preserving its page size and cursor; `pageSize` does not resize continuation pages. They fetch one page and return `{ "values": [...], "pagelen": 30, "next": "https://api.bitbucket.org/2.0/..." }`, with `next: null` when complete. Upstream `size` and `page` are preserved when available. Commits can use opaque cursors, so numeric page inputs are not offered. Continuations must target the same Bitbucket API endpoint; other origins, repositories, endpoints, and oversized `pagelen` values are rejected.

**Response change:** repository, PR, commit, and review comment/commit lists now return page objects instead of arrays. Always inspect `next`, including when `values` is empty. For filtered repository pages, `size` describes the upstream collection, not the filtered count. No tool automatically fetches every page.

Collection responses larger than 4 MiB fail explicitly; request a smaller initial `pageSize` if needed.

File and diff reads accept `maxBytes` (default 100,000; maximum 1,048,576). Results include `truncated`, `bytesReturned`, and `maxBytes`. A truncated response is a prefix, not complete content; increase `maxBytes` within the limit if necessary. Content beyond the hard limit requires another client. Binary/non-UTF-8 file prefixes return metadata with `binary: true` and no content. Git LFS redirects return an explicit error.

### `list_repositories`

Lists repositories in the configured workspace. `includePrivate` defaults to `true`; `false` filters private entries on each page while retaining continuation information. No workspace argument is required. `{}` is also valid input.

Input:

```json
{
  "includePrivate": true
}
```

### `get_repository`

Get repository metadata, including visibility, links and the default branch when available.

```json
{ "repo": "my-repository" }
```

### `list_pull_requests`

Lists open pull requests by default. Set `state` to `OPEN`, `MERGED`, `DECLINED` or `SUPERSEDED` on the first page. When you supply `next`, its URL determines the filter.

Input:

```json
{
  "repo": "my-repository",
  "state": "MERGED"
}
```

### `get_pull_request`

Gets pull request details.

Input:

```json
{
  "repo": "my-repository",
  "id": 123
}
```

### `review_pull_request`

Returns pull request metadata, commits, existing comments, and diff content for review.

Comments and commits are bounded page objects; continue them with `list_pull_request_comments` and `list_pull_request_commits`. Optional `pageSize` and `maxBytes` control the initial reads. `diff` remains a string, with accompanying truncation fields. `changedFilesComplete` is false for a truncated diff. Each changed file includes `oldPath`/`newPath` (null for additions/deletions); `additions` uses new-file positions and `deletions` uses old-file positions.

`pullRequest.sourceCommit` and `destinationCommit` provide revisions for subsequent source reads. Use the corresponding `sourceRepository`/`destinationRepository` when present, especially for forks. A fork in another workspace requires a server configured for that workspace. Separate PR requests are not an atomic snapshot; refetch if the PR changes during review.

Input:

```json
{
  "repo": "my-repository",
  "id": 123
}
```

### `create_pull_request`

Creates a pull request.

Input:

```json
{
  "repo": "my-repository",
  "title": "Add authentication",
  "source": "feature/auth",
  "destination": "main",
  "description": "Adds login functionality"
}
```

### `update_pull_request`

Updates an existing pull request's title, description, destination branch, or reviewers. All fields are optional — only provided fields are updated.

Input:

```json
{
  "repo": "my-repository",
  "id": 123,
  "title": "Updated title",
  "description": "Updated description",
  "destination": "develop",
  "reviewers": ["{user-uuid-1}", "{user-uuid-2}"]
}
```

### `approve_pull_request`

Approves a pull request.

Input:

```json
{
  "repo": "my-repository",
  "id": 123
}
```

Bitbucket may prevent users from approving their own pull requests depending on repository settings.

### `merge_pull_request`

Merges a pull request. Defaults preserve previous behavior: `mergeStrategy: "merge_commit"` and `closeSourceBranch: true`, which deletes the source branch after merging. Set `closeSourceBranch: false` to retain it.

Strategies: `merge_commit`, `squash`, `fast_forward`, `squash_fast_forward`, `rebase_fast_forward`, and `rebase_merge`. The destination branch's enabled `merge_strategies`, permissions, branch restrictions, and merge checks still apply; Bitbucket rejects disallowed operations. `get_branch` exposes its enabled and default strategies. See the official [branch API](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-refs/) and [merge strategies](https://support.atlassian.com/bitbucket-cloud/docs/merge-a-pull-request/).

Returns `{ "httpStatus": 200, "completed": true, "pending": false, "result": {...}, "location": null }` for a confirmed merged PR. HTTP 202 returns `completed: false`, `pending: true`, the unmodified task response in `result`, and its `location` header when present. Follow up with `get_merge_task_status`; an accepted request is not a completed merge.

Input:

```json
{
  "repo": "my-repository",
  "id": 123
}
```

### `comment_pull_request`

Adds a comment to a pull request. Optionally provide `filePath` and `line` to make it an inline comment on a specific line in the diff.

`filePath` and `line` must be provided together. `line` is a positive integer in the new file; commenting on deleted lines is not supported. With neither field, a general comment is posted. Optional `imageUrl` appends a Markdown image.

General comment:

```json
{
  "repo": "my-repository",
  "id": 123,
  "comment": "Looks good to me."
}
```

Inline comment on a specific file and line:

```json
{
  "repo": "my-repository",
  "id": 123,
  "comment": "Consider renaming this variable.",
  "filePath": "src/index.ts",
  "line": 42
}
```

### `request_changes`

Requests changes on a pull request, signaling the author needs to address feedback.

Input:

```json
{
  "repo": "my-repository",
  "id": 123
}
```

### `withdraw_change_request`

Withdraw your own request for changes on a pull request.

```json
{ "repo": "my-repository", "id": 123 }
```

### `list_commits`

Lists commits for a repository.

Input:

```json
{
  "repo": "my-repository"
}
```

### `get_file`

Read a file at an explicit revision (no default revision). Prefer a full commit hash from the PR for reviews; branch names containing slashes are supported. Metadata and content reads are pinned to the metadata's resolved commit. Directories return an error directing callers to `list_directory`.

```json
{ "repo": "my-repository", "revision": "feature/auth", "path": "src/index.ts", "maxBytes": 100000 }
```

Returns file metadata, the resolved `revision`, `content` when text, `binary`, and the byte/truncation fields described above. Files marked binary by Bitbucket return metadata without downloading content; otherwise binary detection examines only the returned prefix.

### `list_directory`

List files (`type: "commit_file"`) and directories (`type: "commit_directory"`) at an explicit revision. `path` defaults to `""` (root). Returns a page object plus the resolved commit hash in `revision`. **Use that returned hash as `revision` on continuation calls**, along with the same path, so moving branches cannot change the paginated snapshot.

```json
{ "repo": "my-repository", "revision": "main", "path": "src", "pageSize": 30 }
```

### `get_pull_request_statuses`

List a page of CI/build statuses, preserving their reported states. An empty page does not mean CI passed.

```json
{ "repo": "my-repository", "id": 123, "pageSize": 30 }
```

### `get_pull_request_conflicts`

List a page of file conflicts using Bitbucket's documented redirect to the repository `file-conflicts` endpoint. Follow `next` using the same PR inputs. If the PR commits change between calls, restart pagination. Missing endpoints or permission failures return errors, not an empty successful check.

```json
{ "repo": "my-repository", "id": 123, "pageSize": 30 }
```

### `get_pull_request_merge_checks`

Returns `{ "available": true, "checks": <original API response>, "note": "..." }`. Reported check states and `blocking` fields are preserved. Missing or unconfigured checks are unknown; failed checks need not block merging. Checks that Bitbucket cannot evaluate before merging may be absent. Unavailable checks or permission failures return MCP errors, never an inferred pass. See the official [mergeability API](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/#api-repositories-workspace-repo-slug-pullrequests-pull-request-id-mergeability-checks-get).

```json
{ "repo": "my-repository", "id": 123 }
```

### `get_pull_request_diff`

Read just the diff, returning `{ "diff": "...", "truncated": false, "bytesReturned": 123, "maxBytes": 100000 }`.

```json
{ "repo": "my-repository", "id": 123, "maxBytes": 100000 }
```

### `list_pull_request_comments`

List a page of comments with their original IDs, content, and inline positions (`from` for old-file lines, `to` for new-file lines).

```json
{ "repo": "my-repository", "id": 123, "pageSize": 30 }
```

### `list_pull_request_commits`

List a page of PR commits, or continue the commits page returned by `review_pull_request`.

```json
{ "repo": "my-repository", "id": 123, "pageSize": 30 }
```

### `list_branches`

List a page of branch details including target commits.

```json
{ "repo": "my-repository", "pageSize": 30 }
```

### `get_branch`

Get a branch's details, target commit, and configured merge strategies. Do not include a `refs/heads/` prefix.

```json
{ "repo": "my-repository", "branch": "feature/auth" }
```

### `get_merge_task_status`

Read an asynchronous merge task. Take `taskId` from the merge response, or the last segment of its task-status link. `task_status: "PENDING"` means unfinished; `"SUCCESS"` includes `merge_result`. Failures return an error. This tool never initiates a merge or automatically polls.

```json
{ "repo": "my-repository", "id": 123, "taskId": "returned-task-id" }
```

### `decline_pull_request`

Decline the specified PR.

```json
{ "repo": "my-repository", "id": 123 }
```

### `unapprove_pull_request`

Remove the authenticated user's approval, leaving other reviewers' approvals intact.

```json
{ "repo": "my-repository", "id": 123 }
```

### `resolve_comment`

Resolve the thread identified by its comment ID using the documented comment resolution endpoint.

```json
{ "repo": "my-repository", "id": 123, "commentId": 456 }
```

### `reopen_comment`

Reopen a resolved thread using the ID of the resolved comment.

```json
{ "repo": "my-repository", "id": 123, "commentId": 456 }
```

Mutations return the API response; documented empty success bodies return `{ "success": true }`. HTTP failures return MCP error results.

## Required scopes

| Operations | API token scopes | OAuth scopes |
| --- | --- | --- |
| Repositories, commits, source, branches | `read:repository:bitbucket` | `repository` |
| PR reads, listing comments, resolving or reopening threads, statuses, merge checks, task status | `read:pullrequest:bitbucket` | `pullrequest` |
| PR diff/conflicts (including repository redirect) | Both read scopes above | `pullrequest`, `repository` |
| PR creation, updates, posting comments, approvals, merges, declines, unapproval, requesting changes or withdrawing a request | `read:pullrequest:bitbucket`, `write:pullrequest:bitbucket` | `pullrequest:write` |

Scopes do not override repository permissions or restrictions. Browser login requires `account`, `repository` and `pullrequest:write` on the OAuth consumer. Local API-token mode uses Basic authentication with your Atlassian email and API token.

See the official [pull request API](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/), [source API](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-source/), [refs API](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-refs/), and [pagination guidance](https://developer.atlassian.com/cloud/bitbucket/rest/intro/#pagination).

## Development

Install dependencies:

```bash
npm ci
```

Run in development mode:

```bash
npm run dev
```

Run mocked regression tests (Node.js 18.19+ for the test loader) and check types:

```bash
npm test
npx tsc --noEmit
```

Tests cover MCP tools, stdio, hosted HTTP and browser login. They use local listeners and mock Bitbucket responses, so no real credentials are required.

Build:

```bash
npm run build
```

Preview the npm package contents:

```bash
npm run pack:dry-run
```

## Publishing

Before publishing, confirm you are logged in:

```bash
npm whoami
```

Then publish:

```bash
npm publish --access public
```

The `prepublishOnly` script rebuilds `dist` before publishing.

## License

ISC
