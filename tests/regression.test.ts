import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { Readable } from "node:stream";
import { readFileSync, mkdtempSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AxiosError, AxiosHeaders, type AxiosAdapter, type InternalAxiosRequestConfig } from "axios";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const { createBitbucketClient, mergeStrategies } = await import("../src/bitbucket.js");
const api = createBitbucketClient({ workspace: "test-workspace", authorization: "Basic mock-token" });
const { createServer, parseDiffFiles } = await import("../src/index.js");
const base = "/repositories/test-workspace/repo";
const origin = "https://api.bitbucket.org/2.0";
const hash = "a".repeat(40);
const server = createServer(api);
const client = new Client({ name: "regression-tests", version: "1.0.0" });
let calls: InternalAxiosRequestConfig[] = [];

function mock(handler: (config: InternalAxiosRequestConfig) => { data?: unknown; status?: number; headers?: Record<string, string> }) {
  const adapter: AxiosAdapter = async config => {
    calls.push(config);
    const { data, status = 200, headers = {} } = handler(config);
    const response = { data, status, statusText: String(status), headers: new AxiosHeaders(headers), config };
    if (config.validateStatus && !config.validateStatus(status)) throw new AxiosError(`HTTP ${status}`, "MOCK_ERROR", config, undefined, response);
    return response;
  };
  api.bitbucket.defaults.adapter = adapter;
}

async function call<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
  assert.ok(Array.isArray(result.content));
  const block: unknown = result.content[0];
  assert.ok(typeof block === "object" && block !== null && "type" in block && block.type === "text");
  assert.ok("text" in block && typeof block.text === "string");
  return JSON.parse(block.text) as T;
}

async function invalid(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, true);
}

before(async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
});
beforeEach(() => {
  calls = [];
  mock(config => { throw new Error(`Unexpected HTTP request: ${config.method} ${config.url}`); });
});
after(async () => { await client.close(); await server.close(); });

test("interleaved scoped clients preserve their workspace and credentials", async () => {
  const first = createBitbucketClient({ workspace: "first", authorization: "Bearer first-token" });
  const second = createBitbucketClient({ workspace: "second", authorization: "Bearer second-token" });
  let releaseFirst!: () => void;
  const secondStarted = new Promise<void>(resolve => { releaseFirst = resolve; });
  const seen: { url: string | undefined; authorization: unknown }[] = [];
  const adapter: AxiosAdapter = async config => {
    if (config.url?.includes("/first/")) await secondStarted;
    else releaseFirst();
    seen.push({ url: config.url, authorization: config.headers.get("Authorization") });
    return { data: { id: 1 }, status: 200, statusText: "200", headers: new AxiosHeaders(), config };
  };
  first.bitbucket.defaults.adapter = adapter;
  second.bitbucket.defaults.adapter = adapter;
  await Promise.all([first.getPullRequest("repo", 1), second.getPullRequest("repo", 1)]);
  assert.deepEqual(seen, [
    { url: "/repositories/second/repo/pullrequests/1", authorization: "Bearer second-token" },
    { url: "/repositories/first/repo/pullrequests/1", authorization: "Bearer first-token" },
  ]);
  await assert.rejects(first.getPullRequest("second/repo", 1), /configured-workspace/);
  await assert.rejects(second.getPullRequest("first/repo", 1), /configured-workspace/);
});

test("diff replacement starts at the hunk position, including header context", () => {
  const files = parseDiffFiles("diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -10,2 +10,2 @@ function context\n-old\n+new\n unchanged\n");
  assert.deepEqual(files, [{ filePath: "file", oldPath: "file", newPath: "file", additions: [10], deletions: [10] }]);
});

test("diff uses independent counters, multiple hunks, marker lines and literal ++/-- content", () => {
  const [file] = parseDiffFiles("diff --git a/file b/file\n@@ -10,3 +20,3 @@\n---old\n+++new\n\\ No newline at end of file\n context\n-old2\n+new2\n@@ -100 +200 @@ header text\n-last\n+replacement\n\\ No newline at end of file\n");
  assert.deepEqual(file.additions, [20, 22, 200]);
  assert.deepEqual(file.deletions, [10, 12, 100]);
});

test("diff retains modification, addition, deletion, rename and binary paths", () => {
  const files = parseDiffFiles([
    "diff --git a/new file b/new file", "new file mode 100644", "--- /dev/null", "+++ b/new file", "@@ -0,0 +1 @@", "+new",
    "diff --git a/gone b/gone", "deleted file mode 100644", "--- a/gone", "+++ /dev/null", "@@ -3 +0,0 @@", "-gone",
    "diff --git a/old b/new", "similarity index 100%", "rename from old", "rename to new",
    "diff --git a/image.png b/image.png", "Binary files a/image.png and b/image.png differ", "",
  ].join("\n"));
  assert.deepEqual(files.map(file => [file.filePath, file.oldPath, file.newPath]), [["new file", null, "new file"], ["gone", "gone", null], ["new", "old", "new"], ["image.png", "image.png", "image.png"]]);
  assert.deepEqual(files[0].additions, [1]);
  assert.deepEqual(files[1].deletions, [3]);
});

test("diff decodes Git quoted paths with octal UTF-8 and rejects malformed escapes", () => {
  const [file] = parseDiffFiles('diff --git "a/caf\\303\\251\\t.txt" "b/caf\\303\\251\\t.txt"\n--- "a/caf\\303\\251\\t.txt"\n+++ "b/caf\\303\\251\\t.txt"\n@@ -1 +1 @@\n-a\n+b\n');
  assert.equal(file.filePath, "café\t.txt");
  assert.throws(() => parseDiffFiles('diff --git "a/bad\\q" "b/bad\\q"\n'), /escape/);
  assert.throws(() => parseDiffFiles('diff --git "a/unclosed b/file\n'), /header/);
});

test("repository slug and matching workspace use the same encoded endpoint", async () => {
  mock(() => ({ data: { id: 1 } }));
  await api.getPullRequest("repo", 1);
  await api.getPullRequest("test-workspace/repo", 1);
  assert.deepEqual(calls.map(config => config.url), [`${base}/pullrequests/1`, `${base}/pullrequests/1`]);
  await api.getRepository("{12345678-1234-1234-1234-123456789abc}");
  assert.match(calls[2].url!, /%7B12345678-1234-1234-1234-123456789abc%7D$/);
});

test("get_repository returns metadata for the configured workspace", async () => {
  const data = { slug: "repo", mainbranch: { name: "main" } };
  mock(() => ({ data }));
  assert.deepEqual(await call("get_repository", { repo: "test-workspace/repo" }), data);
  assert.equal(calls[0].url, base);
  assert.equal(calls[0].method, "get");
});

test("malformed repository identifiers fail before reads and mutations", async () => {
  for (const repo of ["", "other/repo", "/repo", "test-workspace/", "a/b/c", "../repo", ".", "..", "repo?x=1", "repo#x", "repo%2Fother", "repo\\other", "repo\n"]) {
    await assert.rejects(api.getPullRequest(repo, 1));
    await assert.rejects(api.mergePullRequest(repo, 1));
    await invalid("comment_pull_request", { repo, id: 1, comment: "text" });
  }
  assert.equal(calls.length, 0);
});

test("repository defaults include private repos; filtering keeps empty-page continuation", async () => {
  const next = `${origin}/repositories/test-workspace?page=2`;
  mock(config => ({ data: config.url?.includes("page=2")
    ? { values: [{ slug: "public", is_private: false }], pagelen: 30 }
    : { values: [{ slug: "private", is_private: true }], next, pagelen: 30, size: 2 } }));
  const defaultPage = await call<{ values: { slug: string }[]; next: string }>("list_repositories");
  assert.equal(defaultPage.values[0].slug, "private");
  assert.deepEqual(calls[0].params, { pagelen: 30 });
  const filtered = await call<{ values: unknown[]; next: string }>("list_repositories", { includePrivate: false });
  assert.deepEqual(filtered.values, []);
  assert.equal(filtered.next, next);
  const last = await call<{ values: { slug: string }[]; next: null }>("list_repositories", { includePrivate: false, next: filtered.next });
  assert.equal(last.values[0].slug, "public");
  assert.equal(last.next, null);
});

test("MCP list tools expose the second page and preserve opaque cursors", async () => {
  const endpoints = [
    ["list_pull_requests", "/pullrequests"], ["list_commits", "/commits"],
    ["list_pull_request_comments", "/pullrequests/1/comments"], ["list_pull_request_commits", "/pullrequests/1/commits"],
    ["get_pull_request_statuses", "/pullrequests/1/statuses"], ["list_branches", "/refs/branches"],
  ];
  for (const [name, suffix] of endpoints) {
    const next = `${origin}${base}${suffix}?cursor=opaque%2Ftoken&pagelen=2`;
    mock(config => ({ data: { values: [{ id: config.url?.includes("cursor=") ? 2 : 1 }], next: config.url?.includes("cursor=") ? undefined : next, pagelen: 2 } }));
    const first = await call<{ values: { id: number }[]; next: string }>(name, { repo: "repo", id: 1, pageSize: 2 });
    assert.equal(first.values[0].id, 1);
    const second = await call<{ values: { id: number }[]; next: null }>(name, { repo: "repo", id: 1, pageSize: 2, next: first.next });
    assert.equal(second.values[0].id, 2);
    assert.equal(second.next, null);
    assert.match(calls.at(-1)!.url!, /cursor=opaque%2Ftoken/);
  }
});

test("PR state filters apply only to the initial page", async () => {
  mock(() => ({ data: { values: [] } }));
  const repo = "repo";
  await invalid("list_pull_requests", { repo, state: "CLOSED" });
  await call("list_pull_requests", { repo });
  assert.deepEqual(calls[0].params, { pagelen: 30 });
  await call("list_pull_requests", { repo, state: "MERGED", pageSize: 5 });
  assert.deepEqual(calls[1].params, { state: "MERGED", pagelen: 5 });
  const next = `${origin}${base}/pullrequests?state=MERGED&page=2&pagelen=5`;
  await call("list_pull_requests", { repo, state: "OPEN", next });
  assert.equal(calls[2].url, next);
  assert.equal(calls[2].params, undefined);
});

test("pagination rejects oversized requests and invalid destinations before HTTP", async () => {
  await invalid("list_commits", { repo: "repo", pageSize: 101 });
  for (const next of ["https://evil.invalid/2.0" + base + "/commits", `${origin}${base}/pullrequests`, `${origin}${base}/commits/extra`, `${origin}${base}/commits?pagelen=101`, `${origin}${base}/commits?pagelen=0`, `${origin}${base}/commits#fragment`, "http://api.bitbucket.org/2.0" + base + "/commits", `https://user:password@api.bitbucket.org/2.0${base}/commits`]) {
    await invalid("list_commits", { repo: "repo", next });
  }
  await assert.rejects(api.listCommits("repo", { pageSize: 101 }));
  assert.equal(calls.length, 0);
});

test("continuation preserves pagelen when pageSize is omitted or changed", async () => {
  const next = `${origin}${base}/pullrequests?page=2&pagelen=2`;
  mock(() => ({ data: { values: [{ id: 3 }, { id: 4 }], pagelen: 2 } }));
  await call("list_pull_requests", { repo: "repo", next });
  assert.equal(calls[0].url, next);
  await call("list_pull_requests", { repo: "repo", next, pageSize: 100 });
  assert.equal(calls[1].url, next);
});

test("positive integer IDs and paired inline inputs are checked through MCP", async () => {
  await invalid("reopen_comment", { repo: "repo", id: 1, commentId: 0 });
  await invalid("withdraw_change_request", { repo: "repo", id: 0 });
  for (const name of ["get_pull_request", "merge_pull_request", "decline_pull_request", "resolve_comment", "get_pull_request_diff"]) {
    for (const id of [0, -1, 1.5]) await invalid(name, { repo: "repo", id, commentId: 1 });
  }
  for (const fields of [{ filePath: "src/file.ts" }, { line: 2 }, { filePath: "" , line: 1 }, { filePath: "file", line: 0 }, { filePath: "file", line: 1.5 }]) {
    await invalid("comment_pull_request", { repo: "repo", id: 1, comment: "comment", ...fields });
  }
  await assert.rejects(api.addComment("repo", 1, "comment", "file"));
  await assert.rejects(api.addComment("repo", 1, "comment", undefined, 2));
  assert.equal(calls.length, 0);
});

test("general and inline comments produce correct payloads", async () => {
  mock(() => ({ data: { id: 4 } }));
  await call("comment_pull_request", { repo: "repo", id: 1, comment: "general" });
  await call("comment_pull_request", { repo: "repo", id: 1, comment: "inline", filePath: "src/file.ts", line: 10, imageUrl: "https://example.invalid/image.png" });
  assert.deepEqual(JSON.parse(calls[0].data), { content: { raw: "general" } });
  assert.deepEqual(JSON.parse(calls[1].data), { content: { raw: "inline\n\n![image](https://example.invalid/image.png)" }, inline: { path: "src/file.ts", to: 10 } });
});

test("merge defaults and all documented strategies are passed through", async () => {
  mock(() => ({ data: { state: "MERGED" } }));
  const result = await call("merge_pull_request", { repo: "repo", id: 1 });
  assert.equal(result.completed, true);
  assert.equal(result.pending, false);
  assert.deepEqual(JSON.parse(calls[0].data), { merge_strategy: "merge_commit", close_source_branch: true });
  for (const mergeStrategy of mergeStrategies) {
    await call("merge_pull_request", { repo: "repo", id: 1, mergeStrategy, closeSourceBranch: false });
    assert.deepEqual(JSON.parse(calls.at(-1)!.data), { merge_strategy: mergeStrategy, close_source_branch: false });
  }
});

test("pending and failed merges cannot report completed success", async () => {
  const location = `${origin}${base}/pullrequests/1/merge/task-status/task-1`;
  mock(() => ({ status: 202, data: { task_id: "task-1" }, headers: { location } }));
  const result = await call("merge_pull_request", { repo: "repo", id: 1 });
  assert.equal(result.pending, true);
  assert.equal(result.completed, false);
  assert.equal(result.location, location);
  mock(() => ({ data: { task_status: "PENDING" } }));
  assert.equal((await call("get_merge_task_status", { repo: "repo", id: 1, taskId: "task-1" })).task_status, "PENDING");
  assert.equal(calls.at(-1)!.url, `${base}/pullrequests/1/merge/task-status/task-1`);
  mock(() => ({ status: 409, data: { error: { message: "Merge conflict" } } }));
  await invalid("merge_pull_request", { repo: "repo", id: 1 });
  mock(() => ({ data: { error: { message: "Task failed" } } }));
  await invalid("get_merge_task_status", { repo: "repo", id: 1, taskId: "task-1" });
});

test("documented workflow mutations use precise HTTP methods and handle empty bodies", async () => {
  mock(() => ({ status: 204, data: undefined }));
  for (const [name, suffix, method] of [
    ["decline_pull_request", "/decline", "post"], ["unapprove_pull_request", "/approve", "delete"], ["resolve_comment", "/comments/7/resolve", "post"],
    ["withdraw_change_request", "/request-changes", "delete"], ["reopen_comment", "/comments/7/resolve", "delete"],
  ]) {
    assert.deepEqual(await call(name, { repo: "repo", id: 1, commentId: 7 }), { success: true });
    const config = calls.at(-1)!;
    assert.equal(config.url, `${base}/pullrequests/1${suffix}`);
    assert.equal(config.method, method);
    assert.equal(config.data, method === "post" ? "{}" : undefined);
  }
  mock(() => ({ status: 204, data: "" }));
  assert.deepEqual(await call("unapprove_pull_request", { repo: "repo", id: 1 }), { success: true });
});

test("branch names and source paths encode slashes and URL delimiters safely", async () => {
  mock(config => config.params?.format === "meta"
    ? { data: { type: "commit_file", path: "src/a #?.ts", size: 5, commit: { hash } } }
    : config.responseType === "stream" ? { data: Readable.from([Buffer.from("hello")]) }
    : { data: { name: "feature/auth", target: { hash } } });
  await call("get_branch", { repo: "repo", branch: "feature/auth" });
  assert.equal(calls[0].url, `${base}/refs/branches/feature%2Fauth`);
  const file = await call("get_file", { repo: "repo", revision: "feature/auth", path: "src/a #?.ts" });
  assert.equal(file.content, "hello");
  assert.equal(file.revision, hash);
  assert.equal(file.truncated, false);
  assert.equal(calls[1].url, `${base}/src/feature%2Fauth/src/a%20%23%3F.ts`);
  assert.equal(calls[2].url, `${base}/src/${hash}/src/a%20%23%3F.ts`);
});

test("source reads bound bytes, distinguish directories, and omit binary/non-UTF-8 content", async () => {
  let content = Buffer.from("abcdefghij");
  let type = "commit_file";
  mock(config => ({ data: config.responseType === "stream" ? Readable.from([content]) : { type, path: "file", commit: { hash } } }));
  const file = await call("get_file", { repo: "repo", revision: hash, path: "file", maxBytes: 4 });
  assert.equal(file.content, "abcd");
  assert.equal(file.truncated, true);
  assert.equal(file.bytesReturned, 4);
  for (const buffer of [Buffer.from([0, 1, 2]), Buffer.from([0xff, 0xfe])]) {
    content = buffer;
    const binary = await call("get_file", { repo: "repo", revision: hash, path: "file" });
    assert.equal(binary.binary, true);
    assert.equal(binary.content, undefined);
  }
  type = "commit_directory";
  await invalid("get_file", { repo: "repo", revision: hash, path: "dir" });
});

test("Bitbucket binary metadata omits content without downloading it", async () => {
  mock(() => ({ data: { type: "commit_file", path: "image.png", attributes: ["binary"], size: 10000000, commit: { hash } } }));
  const file = await call("get_file", { repo: "repo", revision: hash, path: "image.png" });
  assert.equal(file.binary, true);
  assert.equal(file.content, undefined);
  assert.equal(file.bytesReturned, 0);
  assert.equal(calls.length, 1);
});

test("directories resolve branch revisions and paginate at the pinned hash", async () => {
  const next = `${origin}${base}/src/${hash}/src?cursor=next`;
  mock(config => ({ data: config.url?.includes("/commit/") ? { hash }
    : { values: [{ type: "commit_file", path: "src/file.ts", commit: { hash } }], next: config.url?.includes("cursor=") ? undefined : next } }));
  const first = await call<{ revision: string; next: string }>("list_directory", { repo: "repo", revision: "feature/auth", path: "src" });
  assert.equal(calls[0].url, `${base}/commit/feature%2Fauth`);
  assert.equal(first.revision, hash);
  const second = await call("list_directory", { repo: "repo", revision: first.revision, path: "src", next: first.next });
  assert.equal(second.next, null);
  assert.equal(calls.length, 3);
});

test("diff reads safely follow the documented redirect and bound streamed output", async () => {
  let content = "0123456789";
  mock(config => config.url?.endsWith("/pullrequests/1/diff")
    ? { status: 302, data: Readable.from([]), headers: { location: `${origin}${base}/diff/dest..source` } }
    : { data: Readable.from([content]) });
  const result = await call("get_pull_request_diff", { repo: "repo", id: 1, maxBytes: 4 });
  assert.deepEqual(result, { diff: "0123", truncated: true, bytesReturned: 4, maxBytes: 4 });
  content = "1234";
  assert.equal((await call("get_pull_request_diff", { repo: "repo", id: 1, maxBytes: 4 })).truncated, false);
  for (const location of [
    `https://evil.invalid/2.0${base}/diff/a..b`,
    `${origin}/repositories/test-workspace/other-repo/diff/a..b`,
    `${origin}/repositories/other-workspace/repo/diff/a..b`,
    `${origin}${base}/commits/a..b`,
    `${origin}${base}/diff/`,
  ]) {
    mock(() => ({ status: 302, data: Readable.from([]), headers: { location } }));
    const count = calls.length;
    await invalid("get_pull_request_diff", { repo: "repo", id: 1 });
    assert.equal(calls.length, count + 1);
  }
});

test("diff redirects accept repository-qualified revision specs on either side", async () => {
  for (const spec of [
    `test-workspace/repo:${hash}..${"b".repeat(40)}`,
    `${hash}..fork-workspace/fork-repo:${"b".repeat(40)}`,
    `test-workspace/repo:${hash}..fork-workspace/fork-repo:${"b".repeat(40)}`,
  ]) {
    const endpoint = `${base}/diff/${spec}?topic=true`;
    mock(config => config.url === `${base}/pullrequests/1/diff`
      ? { status: 302, data: Readable.from([]), headers: { location: `${origin}${endpoint}` } }
      : { data: Readable.from(["qualified diff"]) });
    const result = await call("get_pull_request_diff", { repo: "repo", id: 1 });
    assert.equal(result.diff, "qualified diff");
    assert.equal(calls.at(-1)!.url, endpoint);
  }
});

test("conflicts use file-conflicts and preserve pagination; checks preserve API state", async () => {
  const next = `${origin}${base}/file-conflicts/a..b?page=2`;
  mock(config => config.url?.endsWith("/pullrequests/1/conflicts")
    ? { status: 302, data: Readable.from([]), headers: { location: `${origin}${base}/file-conflicts/a..b` } }
    : { data: { values: [{ path: "file", scenario: "content" }], next: config.url?.includes("page=2") ? undefined : next } });
  const first = await call<{ next: string }>("get_pull_request_conflicts", { repo: "repo", id: 1 });
  assert.equal(first.next, next);
  assert.equal((await call("get_pull_request_conflicts", { repo: "repo", id: 1, next: first.next })).next, null);
  const checks = { values: [{ type: "git_mergeability_check", state: "FAILED", blocking: true }] };
  mock(() => ({ data: checks }));
  const result = await call("get_pull_request_merge_checks", { repo: "repo", id: 1 });
  assert.deepEqual(result.checks, checks);
  mock(() => ({ status: 404, data: { error: { message: "Unavailable" } } }));
  await invalid("get_pull_request_merge_checks", { repo: "repo", id: 1 });
});

test("review convenience response exposes continuation, commit hashes and truncation", async () => {
  mock(config => {
    if (config.url?.endsWith("/pullrequests/1/diff")) return { status: 302, data: Readable.from([]), headers: { location: `${origin}${base}/diff/test-workspace/repo:${hash}..test-workspace/repo:${"b".repeat(40)}` } };
    if (config.url?.includes("/diff/")) return { data: Readable.from(["diff --git a/file b/file\n@@ -10 +10 @@\n-old\n+new\n"]) };
    if (config.url?.endsWith("/pullrequests/1")) return { data: { id: 1, title: "PR", source: { commit: { hash } }, destination: { commit: { hash: "b".repeat(40) } } } };
    return { data: { values: [], next: `${origin}${config.url}?cursor=next`, pagelen: 2 } };
  });
  const result = await call<{ pullRequest: { sourceCommit: string }; comments: { next: string }; commits: { next: string }; changedFiles: { additions: number[] }[]; truncated: boolean }>("review_pull_request", { repo: "repo", id: 1, pageSize: 2 });
  assert.equal(result.pullRequest.sourceCommit, hash);
  assert.ok(result.comments.next);
  assert.ok(result.commits.next);
  assert.deepEqual(result.changedFiles[0].additions, [10]);
  assert.equal(result.truncated, false);
  const partial = await call("review_pull_request", { repo: "repo", id: 1, maxBytes: 15 });
  assert.equal(partial.truncated, true);
  assert.equal(partial.changedFilesComplete, false);
});

test("all tools advertise accurate read annotations and package version", async () => {
  const mutations = new Set(["create_pull_request", "update_pull_request", "approve_pull_request", "merge_pull_request", "comment_pull_request", "request_changes", "withdraw_change_request", "decline_pull_request", "unapprove_pull_request", "resolve_comment", "reopen_comment"]);
  for (const tool of (await client.listTools()).tools) assert.equal(tool.annotations?.readOnlyHint, !mutations.has(tool.name), tool.name);
  const metadata = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  assert.equal(client.getServerVersion()?.version, metadata.version);
});

test("stdio entry starts through an npm-style symlink", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bitbucket-mcp-cli-"));
  const entry = join(dir, "bitbucket-mcp-server.ts");
  symlinkSync(fileURLToPath(new URL("../src/index.ts", import.meta.url)), entry);
  const cli = new Client({ name: "cli-regression", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: ["--import", "tsx", entry], stderr: "pipe",
    env: { BITBUCKET_WORKSPACE: "test-workspace", BITBUCKET_EMAIL: "test@example.invalid", BITBUCKET_TOKEN: "mock-token" },
  });
  let stderr = "";
  transport.stderr?.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-2000); });
  try {
    await cli.connect(transport);
    assert.equal(cli.getServerVersion()?.version, client.getServerVersion()?.version);
    assert.ok((await cli.listTools()).tools.some(tool => tool.name === "get_file"));
  } catch (error) {
    throw new Error(`CLI startup failed: ${stderr}`, { cause: error });
  } finally {
    await cli.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
