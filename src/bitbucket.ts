import axios from "axios";
import type { Readable } from "node:stream";

export interface Page<T> {
  values: T[];
  next: string | null;
  pagelen: number;
  size?: number;
  page?: number;
}

export interface Pagination { pageSize?: number; next?: string }
export const pullRequestStates = ["OPEN", "MERGED", "DECLINED", "SUPERSEDED"] as const;
interface Repository { name: string; slug: string; full_name: string; is_private: boolean }
interface Commit { hash: string; message?: string }
interface Branch { name: string; target: Commit; merge_strategies?: string[]; default_merge_strategy?: string }
interface PullRequest {
  id: number;
  title: string;
  state: string;
  author?: { display_name?: string };
  source?: { branch?: { name?: string }; commit?: Commit; repository?: { full_name?: string } };
  destination?: { branch?: { name?: string }; commit?: Commit; repository?: { full_name?: string } };
}
interface Comment { id: number; content?: { raw?: string }; inline?: { path: string; from?: number; to?: number } }
interface SourceEntry {
  type: "commit_file" | "commit_directory";
  path: string;
  size?: number;
  commit?: Commit;
  attributes?: string[];
}
export interface UpdatePullRequestOptions { title?: string; description?: string; destination?: string; reviewers?: string[] }
export const mergeStrategies = ["merge_commit", "squash", "fast_forward", "squash_fast_forward", "rebase_fast_forward", "rebase_merge"] as const;
export const defaultMaxBytes = 100_000;
export const maxReadBytes = 1_048_576;

export interface BitbucketConfig {
  workspace: string;
  authorization: string | (() => Promise<string>);
  authenticationError?: string;
  signal?: AbortSignal;
}

/** One workspace and credential context; never shared between hosted users. */
export function createBitbucketClient({ workspace, authorization, authenticationError = "Authentication failed.", signal }: BitbucketConfig) {
  if (!workspace || workspace === "." || workspace === ".." || /[\x00-\x1f\x7f/\\]/.test(workspace)) throw new Error("Invalid Bitbucket workspace");
  if (!authorization) throw new Error("Bitbucket authorization is required");
  const apiOrigin = "https://api.bitbucket.org";
  const bitbucket = axios.create({
    baseURL: `${apiOrigin}/2.0`,
    signal,
    timeout: 30000,
    // Follow documented repository redirects explicitly, keeping credentials on this origin.
    maxRedirects: 0,
    headers: { Accept: "application/json", "Content-Type": "application/json" },
  });
  if (typeof authorization === "string") bitbucket.defaults.headers.common.Authorization = authorization;
  else bitbucket.interceptors.request.use(async config => {
    config.headers.set("Authorization", await authorization());
    return config;
  });

  async function request<T>(operation: string, endpoint: string, fn: () => Promise<{ data: T }>): Promise<T> {
    try {
      return (await fn()).data;
    } catch (error) {
      if (axios.isAxiosError<{ error?: { message?: string; detail?: string }; message?: string } | string>(error)) {
        const status = error.response?.status;
        const data = error.response?.data;
        const detail = typeof data === "string" ? data.slice(0, 1000) : data?.error?.message ?? data?.error?.detail ?? data?.message;
        const message = status === 401 ? authenticationError
          : status === 403 ? `Permission denied. ${detail ?? ""}`
          : status === 404 ? "Resource not found or unavailable to this account."
          : status === 301 || status === 302 ? "Redirected content (including Git LFS) is unavailable through this tool."
          : detail ?? error.message;
        console.error(`[Bitbucket MCP] ${operation}: ${endpoint} (${status ?? "unknown"})`);
        throw new Error(`${operation} failed (${status ?? "unknown"}): ${message}`);
      }
      throw error;
    }
  }

  /** Accept a slug or an explicitly matching configured-workspace/slug. */
  function normalizeRepo(repo: string): string {
    const parts = repo.split("/");
    if (parts.length > 2 || (parts.length === 2 && parts[0] !== workspace)) throw new Error("Repository must be a slug or configured-workspace/slug");
    const slug = parts.at(-1)!;
    // Cloud slugs and repository UUIDs are supported; URL delimiters and escapes are not.
    if (!/^(?:[a-zA-Z0-9._-]+|\{[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\})$/.test(slug) || slug === "." || slug === "..") throw new Error("Invalid repository identifier");
    return slug;
  }

  function repoEndpoint(repo: string): string {
    return `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(normalizeRepo(repo))}`;
  }

  function prEndpoint(repo: string, id: number): string {
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error("Pull request ID must be a positive integer");
    return `${repoEndpoint(repo)}/pullrequests/${id}`;
  }

  function refSegment(value: string): string {
    if (!value || value === "." || value === ".." || /[\x00-\x1f\x7f\\]/.test(value)) throw new Error("Invalid revision or branch name");
    return encodeURIComponent(value);
  }

  function sourcePath(path: string, allowRoot = false): string {
    if (allowRoot && path === "") return "";
    if (path.split("/").some(part => !part || part === "." || part === "..") || /[\x00-\x1f\x7f\\]/.test(path)) throw new Error("Path must be relative, with no empty, dot, or parent segments");
    return path.split("/").map(encodeURIComponent).join("/");
  }

  function validateDestination(destination: string, pathname: string): URL {
    const url = new URL(destination);
    if (url.origin !== apiOrigin || url.username || url.password || url.hash || url.pathname !== `/2.0${pathname}` || destination.includes("\\")) throw new Error("Continuation or redirect must target the expected Bitbucket endpoint");
    return url;
  }

  async function listPage<T>(endpoint: string, { pageSize = 30, next }: Pagination = {}, filters: Record<string, string> = {}): Promise<Page<T>> {
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) throw new Error("pageSize must be an integer from 1 to 100");
    let target = endpoint;
    let responsePageSize = pageSize;
    if (next !== undefined) {
      const url = validateDestination(next, endpoint);
      for (const length of url.searchParams.getAll("pagelen")) {
        if (!/^\d+$/.test(length) || Number(length) < 1 || Number(length) > 100) throw new Error("Continuation pagelen must be from 1 to 100");
      }
      // Follow next unchanged: changing pagelen would skip/repeat entries for numeric pages.
      responsePageSize = Number(url.searchParams.get("pagelen") ?? pageSize);
      target = url.href;
    }
    const data = await request<Partial<Page<T>>>("list", endpoint, () => bitbucket.get(target, {
      ...(next === undefined ? { params: { ...filters, pagelen: pageSize } } : {}),
      // Bound collection responses, including an accidental file path in list_directory.
      maxContentLength: 4 * 1024 * 1024,
    }));
    if (!Array.isArray(data.values)) throw new Error("Bitbucket did not return a paginated collection");
    return { ...data, values: data.values, pagelen: data.pagelen ?? responsePageSize, next: data.next ?? null };
  }

  async function listRepositories(options: Pagination = {}, includePrivate = true) {
    const data = await listPage<Repository>(`/repositories/${encodeURIComponent(workspace)}`, options);
    return { ...data, values: data.values.filter(repo => includePrivate || !repo.is_private).map(({ name, slug, full_name, is_private }) => ({ name, slug, full_name, is_private })) };
  }

  async function getRepository(repo: string) {
    const endpoint = repoEndpoint(repo);
    return request<Repository>("getRepository", endpoint, () => bitbucket.get(endpoint));
  }

  async function listPullRequests(repo: string, { state, ...options }: Pagination & { state?: typeof pullRequestStates[number] } = {}) {
    return listPage<PullRequest>(`${repoEndpoint(repo)}/pullrequests`, options, state ? { state } : {});
  }

  async function getPullRequest(repo: string, id: number) {
    const endpoint = prEndpoint(repo, id);
    return request<PullRequest>("getPullRequest", endpoint, () => bitbucket.get(endpoint));
  }

  async function createPullRequest(repo: string, title: string, source: string, destination: string, description?: string) {
    const endpoint = `${repoEndpoint(repo)}/pullrequests`;
    return request<PullRequest>("createPullRequest", endpoint, () => bitbucket.post(endpoint, {
      title, description, source: { branch: { name: source } }, destination: { branch: { name: destination } },
    }));
  }


  async function updatePullRequest(repo: string, id: number, options: UpdatePullRequestOptions) {
    const endpoint = prEndpoint(repo, id);
    const body: Record<string, unknown> = {};
    if (options.title !== undefined) body.title = options.title;
    if (options.description !== undefined) body.description = options.description;
    if (options.destination !== undefined) body.destination = { branch: { name: options.destination } };
    if (options.reviewers !== undefined) body.reviewers = options.reviewers.map(uuid => ({ uuid }));
    return request<PullRequest>("updatePullRequest", endpoint, () => bitbucket.put(endpoint, body));
  }

  async function approvePullRequest(repo: string, id: number) {
    const endpoint = `${prEndpoint(repo, id)}/approve`;
    return request<unknown>("approvePullRequest", endpoint, () => bitbucket.post(endpoint, {}));
  }


  async function mergePullRequest(repo: string, id: number, mergeStrategy: typeof mergeStrategies[number] = "merge_commit", closeSourceBranch = true) {
    const endpoint = `${prEndpoint(repo, id)}/merge`;
    if (!mergeStrategies.includes(mergeStrategy)) throw new Error("Unsupported merge strategy");
    return request("mergePullRequest", endpoint, async () => {
      const result = await bitbucket.post<{ state?: string; error?: { message?: string }; [key: string]: unknown }>(endpoint, { merge_strategy: mergeStrategy, close_source_branch: closeSourceBranch });
      if (result.data?.error) throw new Error(`Merge failed: ${result.data.error.message ?? "Unknown error"}`);
      const completed = result.status === 200 && result.data?.state === "MERGED";
      return { data: { httpStatus: result.status, completed, pending: !completed, result: result.data, location: result.headers.location ?? null } };
    });
  }

  async function getMergeTaskStatus(repo: string, id: number, taskId: string) {
    const endpoint = `${prEndpoint(repo, id)}/merge/task-status/${refSegment(taskId)}`;
    const result = await request<{ task_status?: string; error?: { message?: string }; [key: string]: unknown }>("getMergeTaskStatus", endpoint, () => bitbucket.get(endpoint));
    if (result.error) throw new Error(`Merge task failed: ${result.error.message ?? "Unknown error"}`);
    return result;
  }

  async function addComment(repo: string, id: number, comment: string, filePath?: string, line?: number) {
    const endpoint = `${prEndpoint(repo, id)}/comments`;
    if ((filePath !== undefined) !== (line !== undefined)) throw new Error("filePath and line must be provided together");
    if (line !== undefined && (!Number.isSafeInteger(line) || line <= 0)) throw new Error("line must be a positive integer in the new file");
    if (filePath !== undefined) sourcePath(filePath);
    const body: { content: { raw: string }; inline?: { path: string; to: number } } = { content: { raw: comment } };
    if (filePath !== undefined && line !== undefined) body.inline = { path: filePath, to: line };
    return request<Comment>("addComment", endpoint, () => bitbucket.post(endpoint, body));
  }

  async function listCommits(repo: string, options: Pagination = {}) {
    return listPage<Commit>(`${repoEndpoint(repo)}/commits`, options);
  }

  // PR diff/conflict endpoints redirect to the same repository's commit-spec endpoint.
  async function prReadEndpoint(repo: string, id: number, kind: "diff" | "conflicts"): Promise<string> {
    const endpoint = `${prEndpoint(repo, id)}/${kind}`;
    const location = await request("resolvePullRequestRead", endpoint, async () => {
      const result = await bitbucket.get<Readable>(endpoint, { validateStatus: status => status === 302, responseType: "stream" });
      result.data.destroy();
      const location: unknown = result.headers.location;
      return { data: typeof location === "string" ? location : undefined };
    });
    if (!location) throw new Error("Bitbucket did not return a repository redirect");
    const url = new URL(location, `${apiOrigin}/2.0${endpoint}`);
    const prefix = `/2.0${repoEndpoint(repo)}/${kind === "conflicts" ? "file-conflicts" : "diff"}/`;
    // Revision specs can include workspace/repo:hash on either side of the comparison.
    if (!url.pathname.startsWith(prefix) || url.pathname.length === prefix.length) throw new Error("Unexpected repository redirect endpoint");
    validateDestination(url.href, url.pathname.slice(4));
    return url.pathname.slice(4) + url.search;
  }


  async function readBytes(endpoint: string, maxBytes: number) {
    if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > maxReadBytes) throw new Error(`maxBytes must be from 1 to ${maxReadBytes}`);
    return request("readContent", endpoint, async () => {
      const response = await bitbucket.get<Readable>(endpoint, { responseType: "stream" });
      const chunks: Buffer[] = [];
      let bytes = 0;
      let truncated = false;
      try {
        for await (const chunk of response.data) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          const remaining = maxBytes - bytes;
          chunks.push(buffer.subarray(0, remaining));
          bytes += Math.min(buffer.length, remaining);
          if (buffer.length > remaining) { truncated = true; break; }
        }
      } finally { response.data.destroy(); }
      return { data: { buffer: Buffer.concat(chunks), truncated } };
    });
  }

  async function getPullRequestDiff(repo: string, id: number, maxBytes = defaultMaxBytes) {
    const endpoint = await prReadEndpoint(repo, id, "diff");
    const { buffer, truncated } = await readBytes(endpoint, maxBytes);
    return { diff: new TextDecoder().decode(buffer, { stream: truncated }), truncated, bytesReturned: buffer.length, maxBytes };
  }

  async function getPullRequestComments(repo: string, id: number, options: Pagination = {}) {
    return listPage<Comment>(`${prEndpoint(repo, id)}/comments`, options);
  }

  async function getPullRequestCommits(repo: string, id: number, options: Pagination = {}) {
    return listPage<Commit>(`${prEndpoint(repo, id)}/commits`, options);
  }

  async function getPullRequestStatuses(repo: string, id: number, options: Pagination = {}) {
    return listPage<Record<string, unknown>>(`${prEndpoint(repo, id)}/statuses`, options);
  }

  async function getPullRequestConflicts(repo: string, id: number, options: Pagination = {}) {
    const endpoint = await prReadEndpoint(repo, id, "conflicts");
    const url = new URL(`${apiOrigin}/2.0${endpoint}`);
    if (options.next === undefined) url.searchParams.set("pagelen", String(options.pageSize ?? 30));
    return listPage<Record<string, unknown>>(url.pathname.slice(4), { ...options, next: options.next ?? url.href });
  }

  async function getPullRequestMergeChecks(repo: string, id: number) {
    const endpoint = `${prEndpoint(repo, id)}/mergeability/checks`;
    const checks = await request<Record<string, unknown>>("getPullRequestMergeChecks", endpoint, () => bitbucket.get(endpoint));
    return { available: true, checks, note: "Only reported checks are included; omitted checks are unknown. This is not a guarantee that merging will succeed." };
  }

  async function getFile(repo: string, revision: string, path: string, maxBytes = defaultMaxBytes) {
    const encodedPath = sourcePath(path);
    const endpoint = `${repoEndpoint(repo)}/src/${refSegment(revision)}/${encodedPath}`;
    const meta = await request<SourceEntry>("getFileMetadata", endpoint, () => bitbucket.get(endpoint, { params: { format: "meta" } }));
    if (meta.type !== "commit_file") throw new Error("Path is a directory; use list_directory");
    if (!meta.commit?.hash) throw new Error("File metadata did not include a commit hash");
    const markedBinary = meta.attributes?.includes("binary") ?? false;
    const { buffer, truncated } = markedBinary ? { buffer: Buffer.alloc(0), truncated: false }
      : await readBytes(`${repoEndpoint(repo)}/src/${refSegment(meta.commit.hash)}/${encodedPath}`, maxBytes);
    let content: string | undefined;
    const binary = markedBinary || buffer.includes(0);
    try {
      if (!binary) content = new TextDecoder("utf-8", { fatal: true }).decode(buffer, { stream: truncated });
    } catch { /* Non-UTF-8 files are returned as metadata only. */ }
    return { ...meta, revision: meta.commit.hash, binary: binary || content === undefined, content, truncated, bytesReturned: buffer.length, maxBytes,
      ...(content === undefined ? { note: "Binary or non-UTF-8 content omitted." } : {}) };
  }

  async function listDirectory(repo: string, revision: string, path = "", options: Pagination = {}) {
    const base = repoEndpoint(repo);
    const encodedRevision = refSegment(revision);
    const encodedPath = sourcePath(path, true);
    // Resolve moving refs once; return this hash for stable continuation requests.
    const commit = /^[a-f0-9]{40}$/i.test(revision) ? { hash: revision }
      : await request<Commit>("resolveRevision", `${base}/commit/${encodedRevision}`, () => bitbucket.get(`${base}/commit/${encodedRevision}`));
    if (!commit.hash) throw new Error("Bitbucket did not return a revision commit hash");
    const endpoint = `${base}/src/${refSegment(commit.hash)}/${encodedPath}`;
    const page = await listPage<SourceEntry>(endpoint, options);
    if (page.values.some(entry => entry.type !== "commit_file" && entry.type !== "commit_directory")) throw new Error("Invalid directory response");
    return { ...page, revision: commit.hash };
  }

  async function listBranches(repo: string, options: Pagination = {}) {
    return listPage<Branch>(`${repoEndpoint(repo)}/refs/branches`, options);
  }

  async function getBranch(repo: string, branch: string) {
    const endpoint = `${repoEndpoint(repo)}/refs/branches/${refSegment(branch)}`;
    return request<Branch>("getBranch", endpoint, () => bitbucket.get(endpoint));
  }

  async function requestChanges(repo: string, id: number) {
    const endpoint = `${prEndpoint(repo, id)}/request-changes`;
    return request<unknown>("requestChanges", endpoint, () => bitbucket.post(endpoint, {}));
  }

  async function withdrawChangeRequest(repo: string, id: number) {
    const endpoint = `${prEndpoint(repo, id)}/request-changes`;
    return request<unknown>("withdrawChangeRequest", endpoint, () => bitbucket.delete(endpoint));
  }

  async function declinePullRequest(repo: string, id: number) {
    const endpoint = `${prEndpoint(repo, id)}/decline`;
    return request<PullRequest>("declinePullRequest", endpoint, () => bitbucket.post(endpoint, {}));
  }

  async function unapprovePullRequest(repo: string, id: number) {
    const endpoint = `${prEndpoint(repo, id)}/approve`;
    return request<unknown>("unapprovePullRequest", endpoint, () => bitbucket.delete(endpoint));
  }

  function commentResolutionEndpoint(repo: string, id: number, commentId: number) {
    if (!Number.isSafeInteger(commentId) || commentId <= 0) throw new Error("Comment ID must be a positive integer");
    return `${prEndpoint(repo, id)}/comments/${commentId}/resolve`;
  }

  async function resolveComment(repo: string, id: number, commentId: number) {
    const endpoint = commentResolutionEndpoint(repo, id, commentId);
    return request<unknown>("resolveComment", endpoint, () => bitbucket.post(endpoint, {}));
  }

  async function reopenComment(repo: string, id: number, commentId: number) {
    const endpoint = commentResolutionEndpoint(repo, id, commentId);
    return request<unknown>("reopenComment", endpoint, () => bitbucket.delete(endpoint));
  }

  return {
    bitbucket, normalizeRepo, listRepositories, getRepository, listPullRequests, getPullRequest,
    createPullRequest, updatePullRequest, approvePullRequest, mergePullRequest, getMergeTaskStatus,
    addComment, listCommits, getPullRequestDiff, getPullRequestComments, getPullRequestCommits,
    getPullRequestStatuses, getPullRequestConflicts, getPullRequestMergeChecks, getFile,
    listDirectory, listBranches, getBranch, requestChanges, declinePullRequest,
    unapprovePullRequest, withdrawChangeRequest, resolveComment, reopenComment,
  };
}

export type BitbucketClient = ReturnType<typeof createBitbucketClient>;
