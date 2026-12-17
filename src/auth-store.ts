import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";

export interface Login {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  clientState?: string;
  browserHash: string;
  expiresAt: number;
  consented?: boolean;
  selection?: {
    workspaces: string[];
    credentials: Pick<Connection, "accessToken" | "refreshToken" | "upstreamExpiresAt" | "userId">;
  };
}

export interface Connection {
  userId: string;
  workspace: string;
  clientId: string;
  accessToken: string;
  refreshToken: string;
  upstreamExpiresAt: number;
  expiresAt: number;
}

export interface ServiceToken {
  connectionId: string;
  clientId: string;
  issuer: string;
  resource: string;
  scopes: string[];
  expiresAt: number;
  kind: "access" | "refresh";
  consumed?: boolean;
}

interface StoredState {
  clients: Record<string, OAuthClientInformationFull>;
  logins: Record<string, Login>;
  codes: Record<string, Login & { connectionId: string }>;
  connections: Record<string, Connection>;
  tokens: Record<string, ServiceToken>;
}

/** Single-process store. The whole file, including upstream credentials, is encrypted. */
export class AuthStore {
  readonly data: StoredState;
  private readonly key: Buffer;

  constructor(private readonly path: string, encryptionKey: string) {
    this.key = Buffer.from(encryptionKey, "base64");
    if (this.key.length !== 32) throw new Error("AUTH_ENCRYPTION_KEY must be a base64-encoded 32-byte key");
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    if (existsSync(path)) {
      const bytes = readFileSync(path);
      const decipher = createDecipheriv("aes-256-gcm", this.key, bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      this.data = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString());
    } else {
      this.data = { clients: {}, logins: {}, codes: {}, connections: {}, tokens: {} };
    }
    this.save();
  }

  prune() {
    const now = Date.now() / 1000;
    for (const [id, code] of Object.entries(this.data.codes)) {
      if (code.expiresAt <= now) {
        delete this.data.connections[code.connectionId];
        delete this.data.codes[id];
      }
    }
    for (const table of [this.data.logins, this.data.tokens, this.data.connections]) {
      for (const [id, record] of Object.entries(table)) if (record.expiresAt <= now) delete table[id];
    }
  }

  save() {
    this.prune();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(this.data)), cipher.final()]);
    writeFileSync(`${this.path}.tmp`, Buffer.concat([iv, cipher.getAuthTag(), encrypted]), { mode: 0o600 });
    renameSync(`${this.path}.tmp`, this.path);
  }
}
