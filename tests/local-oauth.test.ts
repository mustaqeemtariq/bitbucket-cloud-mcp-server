import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import axios, { AxiosHeaders } from "axios";
import { createBitbucketClient } from "../src/bitbucket.js";

test("local OAuth validates browser state, rotates once across clients and clears login", async t => {
  const home = mkdtempSync(join(tmpdir(), "bitbucket-oauth-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, BITBUCKET_WORKSPACE: "team",
    BITBUCKET_OAUTH_KEY: "consumer", BITBUCKET_OAUTH_SECRET: "private",
  });
  let saved: string | null = null;
  const entry = {
    async getPassword() { return saved; },
    async setPassword(value: string) { saved = value; },
    async deleteCredential() { saved = null; return true; },
  };
  let refreshes = 0;
  axios.defaults.adapter = async config => {
    const response = { config, status: 200, statusText: "OK", headers: new AxiosHeaders() };
    if (config.url === "/repositories/team") {
      assert.equal(config.headers.get("Authorization"), "Bearer rotated");
      return { ...response, data: { values: [] } };
    }
    assert.equal(config.url, "https://bitbucket.org/site/oauth2/access_token");
    assert.equal(config.auth?.username, "consumer");
    const params = new URLSearchParams(config.data);
    const refresh = params.get("grant_type") === "refresh_token";
    if (refresh) {
      refreshes++;
      assert.equal(params.get("refresh_token"), "original");
    } else {
      assert.equal(params.get("code"), "approved");
      assert.equal(params.get("redirect_uri"), "http://127.0.0.1:53682/oauth/callback");
    }
    return { ...response, data: {
      access_token: refresh ? "rotated" : "initial", refresh_token: refresh ? "replacement" : "original",
      expires_in: refresh ? 3600 : 30, scopes: "account repository pullrequest:write",
    } };
  };
  const { browserCode, localOAuth } = await import("../src/local-oauth.js");
  await assert.rejects(localOAuth("--oauth", entry), /No local Bitbucket login/);
  let opened!: (url: string) => void;
  const browser = new Promise<string>(resolve => { opened = resolve; });
  const login = localOAuth("--login", entry, key => browserCode(key, opened));
  const url = new URL(await browser);
  assert.equal(url.origin, "https://bitbucket.org");
  assert.equal(url.searchParams.has("client_secret"), false);
  const callback = new URL(url.searchParams.get("redirect_uri")!);
  callback.searchParams.set("code", "approved");
  callback.searchParams.set("state", "wrong");
  assert.equal((await fetch(callback)).status, 400);
  assert.equal(saved, null);
  callback.searchParams.set("state", url.searchParams.get("state")!);
  assert.equal((await fetch(callback)).status, 200);
  await login;
  const first = createBitbucketClient((await localOAuth("--oauth", entry))!);
  const second = createBitbucketClient((await localOAuth("--oauth", entry))!);
  await Promise.all([first.listRepositories(), second.listRepositories()]);
  assert.equal(refreshes, 1);
  assert.equal(JSON.parse((await entry.getPassword())!).refreshToken, "replacement");
  await localOAuth("--login", entry, async () => "approved");
  await assert.rejects(first.listRepositories(), /login changed/);
  await localOAuth("--logout", entry);
  await assert.rejects(second.listRepositories(), /No local Bitbucket login/);
});
