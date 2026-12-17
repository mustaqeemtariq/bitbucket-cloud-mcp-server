import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { AsyncEntry } from "@napi-rs/keyring";
import axios from "axios";
import lockfile from "proper-lockfile";
import { upstreamTokens } from "./auth.js";
import type { BitbucketConfig } from "./bitbucket.js";

const callback = new URL("http://127.0.0.1:53682/oauth/callback");
const upstream = axios.create({ timeout: 30_000, maxRedirects: 0, maxContentLength: 1024 * 1024 });
type Session = Awaited<ReturnType<typeof upstreamTokens>> & {
  workspace: string;
  consumerKey: string;
  consumerSecret: string;
  sessionId: string;
};

function openBrowser(url: string) {
  const command = process.platform === "win32" ? "rundll32.exe" : process.platform === "darwin" ? "open" : "xdg-open";
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  execFile(command, args, error => {
    if (error) console.error("Open this URL in a browser on this machine:", url);
  }).stdin?.end();
}

export function browserCode(consumerKey: string, launch = openBrowser): Promise<string> {
  const state = randomBytes(32).toString("base64url");
  const url = new URL("https://bitbucket.org/site/oauth2/authorize");
  url.search = new URLSearchParams({ client_id: consumerKey, response_type: "code", redirect_uri: callback.href, state }).toString();
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      const [path, query] = (req.url ?? "").split("?", 2);
      const params = new URLSearchParams(query);
      if (done || req.method !== "GET" || req.headers.host !== callback.host || path !== callback.pathname || params.get("state") !== state) {
        res.writeHead(400).end("Invalid login request.");
        return;
      }
      const code = params.get("code");
      if (!code || params.has("error")) {
        res.writeHead(400).end("Authorization declined.");
        finish();
        reject(new Error("Bitbucket authorization declined"));
        return;
      }
      res.end("Authorization received. Return to the terminal to check login.");
      finish();
      resolve(code);
    });
    let done = false;
    function finish() {
      done = true;
      clearTimeout(timer);
      server.close();
      server.closeIdleConnections?.();
    }
    const timer = setTimeout(() => {
      finish();
      reject(new Error("Bitbucket login timed out"));
    }, 180_000);
    server.once("error", () => {
      finish();
      reject(new Error("Cannot start login listener on 127.0.0.1:53682"));
    });
    server.listen(Number(callback.port), callback.hostname, () => launch(url.href));
  });
}

export async function localOAuth(
  mode: "--login" | "--logout" | "--oauth",
  entry: Pick<AsyncEntry, "getPassword" | "setPassword" | "deleteCredential"> =
    new AsyncEntry("bitbucket-cloud-mcp-server", "local-oauth", { linux: { store: "secret-service" } }),
  login = browserCode,
): Promise<BitbucketConfig | undefined> {
  // Multiple editors can share a rotating refresh token. Re-read after locking.
  async function locked<T>(operation: () => Promise<T>) {
    const release = await lockfile.lock(homedir(), {
      lockfilePath: join(homedir(), ".bitbucket-mcp-oauth.lock"),
      retries: { retries: 40, minTimeout: 100, maxTimeout: 1000 },
    });
    try { return await operation(); } finally { await release(); }
  }
  if (mode === "--logout") {
    await locked(() => entry.deleteCredential());
    console.error("Local Bitbucket login cleared.");
    return;
  }
  if (mode === "--login") {
    const { BITBUCKET_WORKSPACE: workspace, BITBUCKET_OAUTH_KEY: consumerKey, BITBUCKET_OAUTH_SECRET: consumerSecret } = process.env;
    if (!workspace || !consumerKey || !consumerSecret) throw new Error("Set BITBUCKET_WORKSPACE, BITBUCKET_OAUTH_KEY and BITBUCKET_OAUTH_SECRET for --login");
    if (!/^[a-zA-Z0-9_-]+$/.test(workspace)) throw new Error("Invalid workspace slug");
    const code = await login(consumerKey);
    const tokens = await upstreamTokens(upstream, { consumerKey, consumerSecret }, { grant_type: "authorization_code", code, redirect_uri: callback.href });
    const session: Session = { workspace, consumerKey, consumerSecret, sessionId: randomBytes(16).toString("hex"), ...tokens };
    await locked(() => entry.setPassword(JSON.stringify(session)));
    console.error("Logged in to Bitbucket. Start your MCP client with --oauth.");
    return;
  }
  async function readSession(expectedId?: string): Promise<Session> {
    const value = await entry.getPassword();
    if (!value) throw new Error("No local Bitbucket login. Run --login first.");
    const session: Session = JSON.parse(value);
    if (expectedId && session.sessionId !== expectedId) throw new Error("Bitbucket login changed. Restart the MCP client.");
    return session;
  }
  const { workspace, sessionId } = await readSession();
  return {
    workspace,
    authenticationError: "Bitbucket rejected the session. Run --login and restart the MCP client.",
    authorization: async () => {
      const current = await readSession(sessionId);
      if (current.upstreamExpiresAt > Date.now() / 1000 + 60) return `Bearer ${current.accessToken}`;
      return locked(async () => {
        const session = await readSession(sessionId);
        if (session.upstreamExpiresAt <= Date.now() / 1000 + 60) {
          const tokens = await upstreamTokens(upstream, session, { grant_type: "refresh_token", refresh_token: session.refreshToken });
          Object.assign(session, tokens);
          await entry.setPassword(JSON.stringify(session));
        }
        return `Bearer ${session.accessToken}`;
      });
    },
  };
}
