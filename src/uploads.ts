import type { AppBridge } from './bridge/bridge.ts';
import { AppError } from './bridge/appClient.ts';
import { keyGroup, nameGroup, Turns } from './core/batch.ts';
import { t } from './core/i18n.ts';
import { DEFAULT_KEY_TEMPLATE, type WorkspaceContext } from './core/objectKey.ts';
import { StorageError, type DestinationConfig, type StorageCredentials } from './core/types.ts';
import { S3Client, type HttpClient } from './s3/client.ts';
import type { DestinationStore } from './store/destinations.ts';
import { uploadFile } from './upload/uploader.ts';

export interface UploadedFile {
  url: string;
  key: string;
  /** The name it went up as. */
  filename: string;
  destination: DestinationConfig;
  /** Went through the Aktar app (it named the file and kept it in its history). */
  viaApp: boolean;
}

export interface UploadSettings {
  /** The path template for uploads with keys on this computer; "" uses the destination's own. */
  pathTemplate: string;
  removeLocation: boolean;
}

/** S3 requests through Node's fetch in the extension host: no CORS, no Origin header. */
export const fetchHttp: HttpClient = async (request) => {
  const response = await fetch(request.url, { method: request.method, headers: request.headers, body: request.body });
  const arrayBuffer = await response.arrayBuffer();
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => (headers[key] = value));
  return { status: response.status, headers, text: new TextDecoder().decode(arrayBuffer), arrayBuffer };
};

function toArrayBuffer(data: Uint8Array): ArrayBuffer {
  return data.byteOffset === 0 && data.byteLength === data.buffer.byteLength && data.buffer instanceof ArrayBuffer
    ? data.buffer
    : (data.slice().buffer as ArrayBuffer);
}

/**
 * Sends one file to a destination: through the Aktar app when it's running
 * and has the destination, otherwise straight to the bucket with the keys
 * on this computer.
 */
export class Uploads {
  private readonly store: DestinationStore;
  private readonly bridge: AppBridge;
  private readonly settings: () => UploadSettings;
  private readonly http: HttpClient;
  private readonly turns = new Turns();

  constructor(store: DestinationStore, bridge: AppBridge, settings: () => UploadSettings, http: HttpClient = fetchHttp) {
    this.store = store;
    this.bridge = bridge;
    this.settings = settings;
    this.http = http;
  }

  /** Several can be asked for at once; files that may end up under the same name go up one after another. */
  upload(data: Uint8Array, filename: string, destination: DestinationConfig, workspace: WorkspaceContext): Promise<UploadedFile> {
    const date = new Date();
    const key = keyGroup(this.template(destination), filename, { date, workspace });
    const groups = key === null ? [] : [`${destination.id} key ${key}`];
    if (destination.fromApp || this.bridge.state.kind !== 'off') groups.push(`${destination.id} name ${nameGroup(filename)}`);
    return this.turns.take(groups, () => this.send(data, filename, destination, workspace, date));
  }

  private template(destination: DestinationConfig): string {
    return this.settings().pathTemplate.trim() || destination.objectPathTemplate || DEFAULT_KEY_TEMPLATE;
  }

  private async send(data: Uint8Array, filename: string, destination: DestinationConfig, workspace: WorkspaceContext, date: Date): Promise<UploadedFile> {
    if (destination.fromApp || this.bridge.state.kind !== 'off') await this.bridge.ensureFresh();
    if (this.bridge.knows(destination.id)) {
      try {
        const upload = await this.bridge.upload(destination.id, filename, data);
        return { url: upload.url, key: upload.objectKey, filename: upload.filename || filename, destination, viaApp: true };
      } catch (error) {
        // Only fall back to the keys here when the app is gone, never after it refused.
        if (!(error instanceof AppError && error.kind === 'notRunning')) throw error;
      }
    }
    const credentials = await this.store.credentials(destination.id);
    if (!credentials) {
      if (destination.fromApp) throw new StorageError({ kind: 'unknown', message: t('“{0}” is used through the Aktar app. Open Aktar and try again.', destination.name) });
      throw new StorageError({ kind: 'credentialsMissing', destination: destination.name });
    }
    return this.direct(data, filename, destination, credentials, workspace, date);
  }

  private async direct(data: Uint8Array, filename: string, destination: DestinationConfig, credentials: StorageCredentials, workspace: WorkspaceContext, date: Date): Promise<UploadedFile> {
    const client = new S3Client(destination, credentials, this.http);
    const outcome = await uploadFile({
      data: toArrayBuffer(data),
      filename,
      destination,
      client,
      template: this.template(destination),
      workspace,
      date,
      removeLocation: this.settings().removeLocation,
    });
    return { url: outcome.url, key: outcome.key, filename: outcome.filename, destination, viaApp: false };
  }

  /** Checks a destination with keys here: can it list, write, and be read from its public URL? */
  async test(destination: DestinationConfig, credentials: StorageCredentials) {
    return new S3Client(destination, credentials, this.http).testConnection();
  }
}
