import * as http from 'node:http';

import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

/**
 * The Aktar app's local API on this computer (Mac 0.18.0 / Windows 0.11.0
 * and later), the same one the CLI and the Raycast extension use. Aktar
 * keeps the storage keys; this only sends files to it on 127.0.0.1.
 *
 * Requests go through Node's `http`: the local API turns away anything
 * that looks like a web page (an Origin header), so a browser-style request
 * wouldn't do.
 */

export const DEFAULT_PORT = 47913;
const HELLO_PREFIX = 'aktar-hello-v1:';
const REQUEST_TIMEOUT_MS = 30_000;

export interface AppConnection {
  port: number;
  token: string;
}

export interface AppStatus {
  app: string;
  version: string;
  apiVersion: number;
  defaultDestinationId: string | null;
}

export interface AppDestination {
  id: string;
  name: string;
  /**
   * "s3", "webdav", "sftp", "http" (a Custom Uploader), and from Mac 0.28.0 /
   * desktop 0.22.0 "ftp", "scp", "github", "immich", "pcloud" and "local" (a
   * folder). Older apps leave it out: "s3".
   */
  kind?: string;
  /** The preset: "nextcloud" for a WebDAV kind, "ftps" for an FTP one... */
  provider: string;
  providerName: string;
  bucket: string;
  publicBaseURL: string;
  isDefault: boolean;
  /** A custom uploader set up from the app's list ("imgur"); null otherwise. */
  uploadProvider?: string | null;
}

export interface AppUpload {
  id: string;
  filename: string;
  objectKey: string;
  url: string;
  destinationId: string;
  size: number;
}

export type AppErrorKind = 'notRunning' | 'unauthorized' | 'unverified' | 'failed';

export class AppError extends Error {
  readonly kind: AppErrorKind;
  readonly status?: number;

  constructor(kind: AppErrorKind, message: string, status?: number) {
    super(message);
    this.name = 'AppError';
    this.kind = kind;
    this.status = status;
  }
}

/**
 * The id the app knows a token by: the first 16 lowercase hex characters of
 * SHA-256 over the token's UTF-8 bytes. Sent as `client=` in /v1/hello, so an
 * app with a token per client proves itself with this one; older apps
 * ignore it and answer with their only token.
 */
export function tokenId(token: string): string {
  return bytesToHex(sha256(utf8ToBytes(token))).slice(0, 16);
}

/** The proof the app has to give: HMAC-SHA256 of the nonce, keyed with the token. */
export function helloProof(token: string, nonce: string): string {
  return bytesToHex(hmac(sha256, utf8ToBytes(token), utf8ToBytes(`${HELLO_PREFIX}${nonce}`)));
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export class AppClient {
  readonly connection: AppConnection;
  private verified: Promise<void> | null = null;

  constructor(connection: AppConnection) {
    this.connection = connection;
  }

  /**
   * The app proves it has the token before the token is sent, so a program
   * squatting the port while Aktar isn't running never gets it, or a file.
   */
  verify(): Promise<void> {
    if (!this.verified) {
      const check = this.hello();
      this.verified = check;
      check.catch(() => {
        if (this.verified === check) this.verified = null;
      });
    }
    return this.verified;
  }

  private async hello(): Promise<void> {
    const nonce = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
    let reply: { app?: unknown; proof?: unknown };
    try {
      reply = await this.request('GET', 'hello', { query: { nonce, client: tokenId(this.connection.token) }, anonymous: true });
    } catch (error) {
      if (error instanceof AppError && error.kind !== 'notRunning' && error.status !== undefined) {
        throw new AppError('unverified', 'This Aktar is too old to connect. Update to Aktar for Mac 0.18.0 or Windows 0.11.0 or later.', error.status);
      }
      throw error;
    }
    const proof = typeof reply.proof === 'string' ? reply.proof.toLowerCase() : '';
    if (reply.app !== 'Aktar' || !/^[0-9a-f]{64}$/.test(proof) || !constantTimeEqual(proof, helloProof(this.connection.token, nonce))) {
      throw new AppError('unverified', `The app on port ${this.connection.port} couldn't prove it's Aktar, so nothing was sent. Connect again with “Aktar: Connect to the Aktar App”.`);
    }
  }

  status(): Promise<AppStatus> {
    return this.request('GET', 'status');
  }

  async destinations(): Promise<AppDestination[]> {
    return (await this.request<{ destinations: AppDestination[] }>('GET', 'destinations')).destinations ?? [];
  }

  /**
   * Uploads the way a file dropped on Aktar would go: named by the
   * destination's own path template, with its image processing, short links
   * and hooks, and listed in Aktar's history.
   */
  async upload(destinationId: string, filename: string, data: Uint8Array): Promise<AppUpload> {
    const reply = await this.request<{ upload: AppUpload }>('POST', 'uploads', {
      query: { destinationId, filename },
      body: data,
      timeoutMs: 0,
    });
    return reply.upload;
  }

  private async request<T>(
    method: string,
    route: string,
    options: { query?: Record<string, string | number | undefined>; json?: unknown; body?: Uint8Array; anonymous?: boolean; timeoutMs?: number } = {},
  ): Promise<T> {
    if (!options.anonymous) await this.verify();
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(options.query ?? {})) if (value !== undefined) search.set(key, String(value));
    const query = search.toString();
    const headers: Record<string, string | number> = { Accept: 'application/json' };
    if (!options.anonymous) headers.Authorization = `Bearer ${this.connection.token}`;
    let body: Uint8Array | undefined;
    if (options.json !== undefined) {
      body = utf8ToBytes(JSON.stringify(options.json));
      headers['Content-Type'] = 'application/json';
    } else if (options.body) {
      body = options.body;
      headers['Content-Type'] = 'application/octet-stream';
    }
    if (body || method !== 'GET') headers['Content-Length'] = body?.length ?? 0;

    return new Promise<T>((resolve, reject) => {
      const request = http.request(
        {
          host: '127.0.0.1',
          port: this.connection.port,
          method,
          path: `/v1/${route}${query ? `?${query}` : ''}`,
          headers,
          timeout: options.timeoutMs ?? REQUEST_TIMEOUT_MS,
        },
        (response) => {
          const chunks: Uint8Array[] = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('end', () => {
            const total = chunks.reduce((sum, c) => sum + c.length, 0);
            const bytes = new Uint8Array(total);
            let offset = 0;
            for (const chunk of chunks) {
              bytes.set(chunk, offset);
              offset += chunk.length;
            }
            const text = new TextDecoder().decode(bytes);
            let payload: unknown = {};
            try {
              payload = text ? JSON.parse(text) : {};
            } catch {
              payload = {};
            }
            const status = response.statusCode ?? 0;
            if (status >= 200 && status < 300) {
              resolve(payload as T);
              return;
            }
            const message = (payload as { error?: string }).error ?? `Aktar answered HTTP ${status}.`;
            reject(new AppError(status === 401 ? 'unauthorized' : 'failed', message, status));
          });
        },
      );
      request.on('timeout', () => request.destroy(new Error('Aktar took too long to answer.')));
      request.on('error', (error: Error & { code?: string }) => {
        if (error.code === 'ECONNREFUSED') reject(new AppError('notRunning', 'Aktar isn’t running, or its local API is off.'));
        else reject(new AppError('failed', error.message));
      });
      request.end(body);
    });
  }
}
