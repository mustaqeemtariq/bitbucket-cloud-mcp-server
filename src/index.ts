#!/usr/bin/env node
import { config as loadEnv } from "dotenv";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createBitbucketClient, mergeStrategies, pullRequestStates, defaultMaxBytes, maxReadBytes, type BitbucketClient } from "./bitbucket.js";

function jsonResult(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data === undefined || data === "" ? { success: true } : data, null, 2) }] };
}

function errorResult(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  console.error("[MCP TOOL ERROR]", message);
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

interface ChangedFile {
  filePath: string;
  oldPath: string | null;
  newPath: string | null;
  /** Positions in the new file. */
  additions: number[];
  /** Positions in the old file. */
  deletions: number[];
}

// Git quotes paths using C escapes, including octal UTF-8 bytes, not JSON escaping.
function decodeDiffPath(value: string): string {
  if (!value.startsWith('"')) return value;
  if (!value.endsWith('"')) throw new Error("Malformed quoted diff path");
  const bytes: Buffer[] = [];
  const escapes: Record<string, string> = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r", '"': '"', "\\": "\\" };
  for (let i = 1; i < value.length - 1;) {
    if (value[i] !== "\\") {
      const char = String.fromCodePoint(value.codePointAt(i)!);
      bytes.push(Buffer.from(char));
      i += char.length;
      continue;
    }
    const octal = value.slice(i + 1, -1).match(/^[0-7]{1,3}/)?.[0];
    if (octal) {
      const byte = parseInt(octal, 8);
      if (byte > 255) throw new Error("Invalid octal diff path escape");
      bytes.push(Buffer.from([byte]));
      i += octal.length + 1;
    } else {
      const char = escapes[value[i + 1]];
      if (char === undefined) throw new Error("Unsupported diff path escape");
      bytes.push(Buffer.from(char));
      i += 2;
    }
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(bytes));
}

export function parseDiffFiles(diff: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  let file: ChangedFile | undefined;
  let inHunk = false;
  let oldLine = 0;
  let newLine = 0;
  for (const raw of diff.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.startsWith("diff --git ")) {
      const paths = line.match(/^diff --git ("(?:\\.|[^"\\])*"|a\/.*?) ("(?:\\.|[^"\\])*"|b\/.*)$/);
      if (!paths) throw new Error("Unsupported diff file header");
      const oldPath = decodeDiffPath(paths[1]);
      const newPath = decodeDiffPath(paths[2]);
      if (!oldPath.startsWith("a/") || !newPath.startsWith("b/")) throw new Error("Unsupported diff path prefixes");
      file = { filePath: newPath.slice(2), oldPath: oldPath.slice(2), newPath: newPath.slice(2), additions: [], deletions: [] };
      files.push(file);
      inHunk = false;
      continue;
    }
    if (!file) continue;
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      inHunk = true;
      continue;
    }
    if (inHunk) {
      if (line.startsWith("+")) file.additions.push(newLine++);
      else if (line.startsWith("-")) file.deletions.push(oldLine++);
      else if (line.startsWith(" ")) { oldLine++; newLine++; }
      // Empty split entries and "\ No newline at end of file" consume no positions.
      continue;
    }
    if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      const old = line.startsWith("--- ");
      const path = decodeDiffPath(line.slice(4).split("\t")[0]);
      const prefix = old ? "a/" : "b/";
      if (path !== "/dev/null" && !path.startsWith(prefix)) throw new Error("Unsupported diff path prefix");
      const decoded = path === "/dev/null" ? null : path.slice(2);
      if (old) file.oldPath = decoded;
      else file.newPath = decoded;
      file.filePath = file.newPath ?? file.oldPath ?? file.filePath;
    } else if (line.startsWith("rename from ")) file.oldPath = decodeDiffPath(line.slice(12));
    else if (line.startsWith("rename to ")) {
      file.newPath = decodeDiffPath(line.slice(10));
      file.filePath = file.newPath;
    } else if (line.startsWith("new file mode ")) file.oldPath = null;
    else if (line.startsWith("deleted file mode ")) file.newPath = null;
  }
  return files;
}

const repo = z.string().min(1).describe("Repository slug, or configured-workspace/slug (workspace must match BITBUCKET_WORKSPACE)");
const id = z.number().int().positive().describe("Pull request ID");
const pagination = {
  pageSize: z.number().int().min(1).max(100).default(30).describe("Initial page size (1–100); continuation links preserve the original page size"),
  next: z.string().optional().describe("Exact next URL from a previous page of this endpoint; opaque cursors are supported"),
};
const maxBytes = z.number().int().min(1).max(maxReadBytes).default(defaultMaxBytes).describe("Maximum content bytes returned; truncated is true when more content exists");
const readOnly = { readOnlyHint: true };
const mutation = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

export function createServer(api: BitbucketClient) {
  const {
    listRepositories, getRepository, listPullRequests, getPullRequest, createPullRequest, updatePullRequest,
    approvePullRequest, mergePullRequest, addComment, requestChanges, listCommits,
    getPullRequestDiff, getPullRequestComments, getPullRequestCommits, getMergeTaskStatus,
    getFile, listDirectory, getPullRequestStatuses, getPullRequestConflicts,
    getPullRequestMergeChecks, listBranches, getBranch, declinePullRequest,
    unapprovePullRequest, withdrawChangeRequest, resolveComment, reopenComment,
  } = api;
  // package.json exists beside dist/ in the published npm package as well as in source checkouts.
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  const server = new McpServer({ name: "bitbucket-cloud-mcp-server", version });

  server.registerTool("list_repositories", {
    title: "List Repositories", description: "List one page of repositories in the configured workspace; filtering preserves continuation information",
    annotations: readOnly, inputSchema: z.object({ includePrivate: z.boolean().default(true), ...pagination }),
  }, async ({ includePrivate, ...options }) => {
    try { return jsonResult(await listRepositories(options, includePrivate)); } catch (error) { return errorResult(error); }
  });

  server.registerTool("get_repository", {
    title: "Get Repository", description: "Get repository metadata including its default branch, visibility and links",
    annotations: readOnly, inputSchema: z.object({ repo }),
  }, async ({ repo }) => {
    try { return jsonResult(await getRepository(repo)); } catch (error) { return errorResult(error); }
  });

  server.registerTool("list_pull_requests", {
    title: "List Pull Requests", description: "List one page of pull requests by state (default OPEN). With next, the continuation URL determines the state.",
    annotations: readOnly, inputSchema: z.object({ repo, state: z.enum(pullRequestStates).optional(), ...pagination }),
  }, async ({ repo, ...options }) => {
    try { return jsonResult(await listPullRequests(repo, options)); } catch (error) { return errorResult(error); }
  });

  server.registerTool("get_pull_request", {
    title: "Get Pull Request", description: "Get pull request details, including source and destination commit hashes",
    annotations: readOnly, inputSchema: z.object({ repo, id }),
  }, async ({ repo, id }) => {
    try { return jsonResult(await getPullRequest(repo, id)); } catch (error) { return errorResult(error); }
  });

  server.registerTool("create_pull_request", {
    title: "Create Pull Request", description: "Create a pull request from source branch to destination branch",
    annotations: { ...mutation, destructiveHint: false },
    inputSchema: z.object({ repo, title: z.string(), source: z.string(), destination: z.string(), description: z.string().optional() }),
  }, async ({ repo, title, source, destination, description }) => {
    try { return jsonResult(await createPullRequest(repo, title, source, destination, description)); } catch (error) { return errorResult(error); }
  });

  server.registerTool("update_pull_request", {
    title: "Update Pull Request", description: "Update provided pull request fields; reviewers replaces the reviewer list",
    annotations: { ...mutation, idempotentHint: true },
    inputSchema: z.object({ repo, id, title: z.string().optional(), description: z.string().optional(), destination: z.string().optional(), reviewers: z.array(z.string()).optional() }),
  }, async ({ repo, id, ...options }) => {
    try { return jsonResult(await updatePullRequest(repo, id, options)); } catch (error) { return errorResult(error); }
  });

  server.registerTool("approve_pull_request", {
    title: "Approve Pull Request", description: "Approve a pull request as the authenticated user",
    annotations: { ...mutation, destructiveHint: false, idempotentHint: true }, inputSchema: z.object({ repo, id }),
  }, async ({ repo, id }) => {
    try { return jsonResult(await approvePullRequest(repo, id)); } catch (error) { return errorResult(error); }
  });

  server.registerTool("merge_pull_request", {
    title: "Merge Pull Request", description: "Merge using a repository-enabled strategy. By default deletes the source branch after merging. A pending response requires checking the merge task status.",
    annotations: mutation,
    inputSchema: z.object({ repo, id, mergeStrategy: z.enum(mergeStrategies).default("merge_commit"), closeSourceBranch: z.boolean().default(true).describe("Delete the source branch after merging (default true)") }),
  }, async ({ repo, id, mergeStrategy, closeSourceBranch }) => {
    try { return jsonResult(await mergePullRequest(repo, id, mergeStrategy, closeSourceBranch)); } catch (error) { return errorResult(error); }
  });

  server.registerTool("get_merge_task_status", {
    title: "Get Merge Task Status", description: "Read the returned asynchronous merge task: PENDING is incomplete; SUCCESS includes merge_result; errors indicate failure",
    annotations: readOnly, inputSchema: z.object({ repo, id, taskId: z.string().min(1).describe("Task ID returned by merge_pull_request (or last segment of its task status link)") }),
  }, async ({ repo, id, taskId }) => {
    try { return jsonResult(await getMergeTaskStatus(repo, id, taskId)); } catch (error) { return errorResult(error); }
  });

  server.registerTool("comment_pull_request", {
    title: "Comment Pull Request", description: "Post a general comment, or an inline comment using both filePath and line (a new-file position)",
    annotations: { ...mutation, destructiveHint: false },
    inputSchema: z.object({ repo, id, comment: z.string(), imageUrl: z.string().optional(), filePath: z.string().min(1).optional(), line: z.number().int().positive().optional().describe("New-file line number; requires filePath") })
      .refine(input => (input.filePath !== undefined) === (input.line !== undefined), "filePath and line must be provided together"),
  }, async ({ repo, id, comment, imageUrl, filePath, line }) => {
    try { return jsonResult(await addComment(repo, id, imageUrl ? `${comment}\n\n![image](${imageUrl})` : comment, filePath, line)); } catch (error) { return errorResult(error); }
  });

  server.registerTool("list_commits", {
    title: "List Commits", description: "List one page of repository commits using Bitbucket's continuation cursor",
    annotations: readOnly, inputSchema: z.object({ repo, ...pagination }),
  }, async ({ repo, ...options }) => {
    try { return jsonResult(await listCommits(repo, options)); } catch (error) { return errorResult(error); }
  });

  server.registerTool("request_changes", {
    title: "Request Changes", description: "Request changes as the authenticated user. Only use when the user explicitly asks to request changes.",
    annotations: { ...mutation, destructiveHint: false, idempotentHint: true }, inputSchema: z.object({ repo, id }),
  }, async ({ repo, id }) => {
    try { return jsonResult(await requestChanges(repo, id)); } catch (error) { return errorResult(error); }
  });

  server.registerTool("review_pull_request", {
    title: "Review Pull Request", description: "Get PR metadata, a bounded diff, and one page each of comments and commits. Follow their next links using the standalone tools; use commit hashes for source reads.",
    annotations: readOnly, inputSchema: z.object({ repo, id, pageSize: pagination.pageSize, maxBytes }),
  }, async ({ repo, id, pageSize, maxBytes }) => {
    try {
      const [pr, diff, comments, commits] = await Promise.all([
        getPullRequest(repo, id), getPullRequestDiff(repo, id, maxBytes),
        getPullRequestComments(repo, id, { pageSize }), getPullRequestCommits(repo, id, { pageSize }),
      ]);
      // A truncated final line may contain an incomplete path/header or diff content.
      const parseableDiff = diff.truncated ? diff.diff.slice(0, diff.diff.lastIndexOf("\n") + 1) : diff.diff;
      return jsonResult({
        pullRequest: { id: pr.id, title: pr.title, author: pr.author?.display_name,
          source: pr.source?.branch?.name, destination: pr.destination?.branch?.name,
          sourceCommit: pr.source?.commit?.hash, destinationCommit: pr.destination?.commit?.hash,
          sourceRepository: pr.source?.repository?.full_name, destinationRepository: pr.destination?.repository?.full_name },
        commits, comments, changedFiles: parseDiffFiles(parseableDiff), changedFilesComplete: !diff.truncated,
        ...diff,
      });
    } catch (error) { return errorResult(error); }
  });

  server.registerTool("get_file", {
    title: "Get File", description: "Read bounded UTF-8 file contents at an explicit revision. Use the PR source/destination commit hash and corresponding repository for review reads. Binary files return metadata only; LFS redirects are unavailable.",
    annotations: readOnly, inputSchema: z.object({ repo, revision: z.string().min(1), path: z.string().min(1), maxBytes }),
  }, async ({ repo, revision, path, maxBytes }) => {
    try { return jsonResult(await getFile(repo, revision, path, maxBytes)); } catch (error) { return errorResult(error); }
  });

  server.registerTool("list_directory", {
    title: "List Directory", description: "List one page of file/directory entries at an explicit revision; path defaults to the repository root. Prefer commit hashes for stable pagination.",
    annotations: readOnly, inputSchema: z.object({ repo, revision: z.string().min(1), path: z.string().default(""), ...pagination }),
  }, async ({ repo, revision, path, ...options }) => {
    try { return jsonResult(await listDirectory(repo, revision, path, options)); } catch (error) { return errorResult(error); }
  });

  server.registerTool("get_pull_request_statuses", {
    title: "Get Pull Request Statuses", description: "List one page of CI/build statuses; an empty list does not establish that checks passed",
    annotations: readOnly, inputSchema: z.object({ repo, id, ...pagination }),
  }, async ({ repo, id, ...options }) => {
    try { return jsonResult(await getPullRequestStatuses(repo, id, options)); } catch (error) { return errorResult(error); }
  });

  server.registerTool("get_pull_request_conflicts", {
    title: "Get Pull Request Conflicts", description: "List one page of file conflicts from Bitbucket's PR conflict redirect; unavailable endpoints return errors",
    annotations: readOnly, inputSchema: z.object({ repo, id, ...pagination }),
  }, async ({ repo, id, ...options }) => {
    try { return jsonResult(await getPullRequestConflicts(repo, id, options)); } catch (error) { return errorResult(error); }
  });

  server.registerTool("get_pull_request_merge_checks", {
    title: "Get Pull Request Merge Checks", description: "Get Bitbucket's reported mergeability checks and blocking states. Missing checks are unknown; unavailable checks return errors. Results do not guarantee a merge will succeed.",
    annotations: readOnly, inputSchema: z.object({ repo, id }),
  }, async ({ repo, id }) => {
    try { return jsonResult(await getPullRequestMergeChecks(repo, id)); } catch (error) { return errorResult(error); }
  });

  server.registerTool("get_pull_request_diff", {
    title: "Get Pull Request Diff", description: "Get a bounded PR diff with explicit byte count and truncation status",
    annotations: readOnly, inputSchema: z.object({ repo, id, maxBytes }),
  }, async ({ repo, id, maxBytes }) => {
    try { return jsonResult(await getPullRequestDiff(repo, id, maxBytes)); } catch (error) { return errorResult(error); }
  });

  server.registerTool("list_pull_request_comments", {
    title: "List Pull Request Comments", description: "List one page of comments, preserving IDs and old/new inline positions",
    annotations: readOnly, inputSchema: z.object({ repo, id, ...pagination }),
  }, async ({ repo, id, ...options }) => {
    try { return jsonResult(await getPullRequestComments(repo, id, options)); } catch (error) { return errorResult(error); }
  });

  server.registerTool("list_pull_request_commits", {
    title: "List Pull Request Commits", description: "List one page of PR commits, including continuation for review_pull_request results",
    annotations: readOnly, inputSchema: z.object({ repo, id, ...pagination }),
  }, async ({ repo, id, ...options }) => {
    try { return jsonResult(await getPullRequestCommits(repo, id, options)); } catch (error) { return errorResult(error); }
  });

  server.registerTool("list_branches", {
    title: "List Branches", description: "List one page of branches and their target commits",
    annotations: readOnly, inputSchema: z.object({ repo, ...pagination }),
  }, async ({ repo, ...options }) => {
    try { return jsonResult(await listBranches(repo, options)); } catch (error) { return errorResult(error); }
  });

  server.registerTool("get_branch", {
    title: "Get Branch", description: "Get branch details and target commit; branch names may contain slashes",
    annotations: readOnly, inputSchema: z.object({ repo, branch: z.string().min(1) }),
  }, async ({ repo, branch }) => {
    try { return jsonResult(await getBranch(repo, branch)); } catch (error) { return errorResult(error); }
  });

  server.registerTool("decline_pull_request", {
    title: "Decline Pull Request", description: "Decline the specified pull request",
    annotations: mutation, inputSchema: z.object({ repo, id }),
  }, async ({ repo, id }) => {
    try { return jsonResult(await declinePullRequest(repo, id)); } catch (error) { return errorResult(error); }
  });

  server.registerTool("unapprove_pull_request", {
    title: "Unapprove Pull Request", description: "Remove only the authenticated user's approval from the specified pull request",
    annotations: { ...mutation, idempotentHint: true }, inputSchema: z.object({ repo, id }),
  }, async ({ repo, id }) => {
    try { return jsonResult(await unapprovePullRequest(repo, id)); } catch (error) { return errorResult(error); }
  });

  server.registerTool("withdraw_change_request", {
    title: "Withdraw Change Request", description: "Withdraw the authenticated user's request for changes on a pull request",
    annotations: { ...mutation, idempotentHint: true }, inputSchema: z.object({ repo, id }),
  }, async ({ repo, id }) => {
    try { return jsonResult(await withdrawChangeRequest(repo, id)); } catch (error) { return errorResult(error); }
  });

  server.registerTool("resolve_comment", {
    title: "Resolve Comment", description: "Resolve the PR comment thread identified by commentId using the authenticated user",
    annotations: { ...mutation, idempotentHint: true }, inputSchema: z.object({ repo, id, commentId: z.number().int().positive() }),
  }, async ({ repo, id, commentId }) => {
    try { return jsonResult(await resolveComment(repo, id, commentId)); } catch (error) { return errorResult(error); }
  });

  server.registerTool("reopen_comment", {
    title: "Reopen Comment", description: "Reopen a resolved pull request comment thread without deleting the comment",
    annotations: { ...mutation, idempotentHint: true }, inputSchema: z.object({ repo, id, commentId: z.number().int().positive() }),
  }, async ({ repo, id, commentId }) => {
    try { return jsonResult(await reopenComment(repo, id, commentId)); } catch (error) { return errorResult(error); }
  });

  return server;
}

async function main() {
  const mode = process.argv[2];
  if (mode === "--login" || mode === "--logout" || mode === "--oauth") {
    if (mode === "--login") loadEnv({ quiet: true });
    const { localOAuth } = await import("./local-oauth.js");
    const config = await localOAuth(mode);
    if (config) await createServer(createBitbucketClient(config)).connect(new StdioServerTransport());
    return;
  }
  loadEnv({ quiet: true });
  const workspace = process.env.BITBUCKET_WORKSPACE;
  const email = process.env.BITBUCKET_EMAIL;
  const token = process.env.BITBUCKET_TOKEN;
  if (!workspace) throw new Error("BITBUCKET_WORKSPACE is not configured");
  if (!email) throw new Error("BITBUCKET_EMAIL is not configured");
  if (!token) throw new Error("BITBUCKET_TOKEN is not configured");
  const api = createBitbucketClient({
    workspace,
    authorization: `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`,
    authenticationError: "Authentication failed. Check BITBUCKET_EMAIL and BITBUCKET_TOKEN.",
  });
  await createServer(api).connect(new StdioServerTransport());
  console.error("Bitbucket MCP Server started");
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  await main().catch(error => {
    console.error(error instanceof Error ? error.message : "Bitbucket startup failed");
    process.exitCode = 1;
  });
}
