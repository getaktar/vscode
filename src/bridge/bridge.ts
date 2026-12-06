import { promises as fs } from 'node:fs';

import type * as vscode from 'vscode';

import { t } from '../core/i18n.ts';
import { DEFAULT_KEY_TEMPLATE } from '../core/objectKey.ts';
import { PROVIDER_PRESETS, type DestinationConfig, type ProviderPreset } from '../core/types.ts';
import type { DestinationStore } from '../store/destinations.ts';
import { cliConfigPath, isAppToken } from './cliConfig.ts';
import { AppClient, AppError, DEFAULT_PORT, type AppDestination, type AppUpload } from './appClient.ts';

const TOKEN_SECRET = 'aktar-app-token';
const PORT_KEY = 'aktar.appPort';
/** A check younger than this is trusted before an upload. */
const FRESH_MS = 30_000;

export type BridgeState =
  | { kind: 'off' }
  | { kind: 'checking' }
  | { kind: 'connected'; version: string; destinations: AppDestination[] }
  | { kind: 'notRunning' }
  | { kind: 'error'; message: string };

/**
 * What an app destination that isn't S3 is called, or null for S3 (and for
 * a kind this version doesn't know): its preset when that says more (FTPS,
 * Nextcloud, Imgur), else its kind.
 */
export function appKindName(kind: string | undefined, provider?: string): string | null {
  switch (provider) {
    case 'ftps':
      return 'FTPS';
    case 'nextcloud':
      return 'Nextcloud';
    case 'imgur':
      return 'Imgur';
  }
  switch (kind) {
    case 'http':
      return t('Custom Uploader');
    case 'webdav':
      return 'WebDAV';
    case 'sftp':
      return 'SFTP';
    case 'ftp':
      return 'FTP';
    case 'scp':
      return 'SCP';
    case 'github':
      return 'GitHub';
    case 'immich':
      return 'Immich';
    case 'pcloud':
      return 'pCloud';
    case 'local':
      return t('Folder');
    default:
      return null;
  }
}

/**
 * The connection to the Aktar app on this computer (Mac 0.18.0 / Windows
 * 0.11.0 and later), through its local API on 127.0.0.1. When it's there,
 * its destinations are used through it: VS Code never sees the storage
 * keys, and uploads show up in Aktar's history and run its hooks.
 *
 * Connecting takes the token from Aktar's Settings > Integrations, or the
 * one `aktar login` saved for the CLI.
 */
export class AppBridge {
  state: BridgeState = { kind: 'off' };
  private client: AppClient | null = null;
  private checkedAt = 0;
  private readonly listeners = new Set<() => void>();
  private readonly secrets: vscode.SecretStorage;
  private readonly memento: vscode.Memento;
  private readonly store: DestinationStore;

  constructor(secrets: vscode.SecretStorage, memento: vscode.Memento, store: DestinationStore) {
    this.secrets = secrets;
    this.memento = memento;
    this.store = store;
  }

  onChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  private set(state: BridgeState): void {
    const changed = JSON.stringify(state) !== JSON.stringify(this.state);
    this.state = state;
    if (changed) for (const listener of this.listeners) listener();
  }

  private get port(): number {
    const stored = this.memento.get<number>(PORT_KEY, DEFAULT_PORT);
    return Number.isInteger(stored) && stored > 0 && stored < 65536 ? stored : DEFAULT_PORT;
  }

  async configured(): Promise<boolean> {
    return Boolean(await this.secrets.get(TOKEN_SECRET));
  }

  /** The connection `aktar login` saved for the CLI, if there is one. */
  async cliConnection(): Promise<{ token: string; port: number } | null> {
    try {
      const saved = JSON.parse(await fs.readFile(cliConfigPath(), 'utf8')) as { token?: unknown; port?: unknown };
      if (typeof saved.token !== 'string' || !isAppToken(saved.token)) return null;
      const port = typeof saved.port === 'number' ? saved.port : DEFAULT_PORT;
      return { token: saved.token, port };
    } catch {
      return null;
    }
  }

  /** Saves a connection and checks it. */
  async save(token: string, port: number = DEFAULT_PORT): Promise<BridgeState> {
    await this.secrets.store(TOKEN_SECRET, token.trim());
    await this.memento.update(PORT_KEY, port);
    this.client = null;
    return this.refresh();
  }

  async disconnect(): Promise<void> {
    await this.secrets.delete(TOKEN_SECRET);
    this.client = null;
    this.set({ kind: 'off' });
    // The app's destinations can't be used without it.
    await this.store.save(this.store.all().filter((d) => !d.fromApp));
  }

  /** Checks again unless a check just succeeded. */
  async ensureFresh(): Promise<BridgeState> {
    if (this.state.kind === 'connected' && Date.now() - this.checkedAt < FRESH_MS) return this.state;
    return this.refresh();
  }

  async refresh(): Promise<BridgeState> {
    const token = await this.secrets.get(TOKEN_SECRET);
    if (!token) {
      this.client = null;
      this.set({ kind: 'off' });
      return this.state;
    }
    if (!this.client || this.client.connection.token !== token || this.client.connection.port !== this.port) {
      this.client = new AppClient({ token, port: this.port });
    }
    if (this.state.kind !== 'connected') this.set({ kind: 'checking' });
    try {
      const [status, destinations] = await Promise.all([this.client.status(), this.client.destinations()]);
      this.checkedAt = Date.now();
      this.set({ kind: 'connected', version: status.version, destinations });
      await this.adopt(destinations, status.defaultDestinationId);
    } catch (error) {
      if (error instanceof AppError && error.kind === 'notRunning') this.set({ kind: 'notRunning' });
      else this.set({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
    }
    return this.state;
  }

  /**
   * The app's destinations become the extension's, under the same IDs a
   * transfer code would give, so the same bucket is one destination whether
   * it's used through the app or with keys on this computer.
   */
  private async adopt(destinations: AppDestination[], defaultId: string | null): Promise<void> {
    const current = this.store.all();
    let changed = false;
    for (const app of destinations) {
      const id = app.id.toUpperCase();
      const existing = current.find((d) => d.id.toUpperCase() === id);
      const appKind = app.kind && app.kind !== 's3' ? app.kind : undefined;
      // The preset (or the custom uploader's provider), for the name: FTPS, Nextcloud, Imgur.
      const appProvider = appKind ? app.uploadProvider || app.provider || undefined : undefined;
      if (existing) {
        if (existing.name !== app.name || existing.bucket !== app.bucket || existing.publicBaseURL !== app.publicBaseURL || !existing.fromApp || existing.appKind !== appKind || existing.appProvider !== appProvider) {
          Object.assign(existing, { name: app.name, bucket: app.bucket, publicBaseURL: app.publicBaseURL, fromApp: true, appKind, appProvider });
          changed = true;
        }
        continue;
      }
      const preset: ProviderPreset = (PROVIDER_PRESETS as readonly string[]).includes(app.provider) ? (app.provider as ProviderPreset) : 'customS3';
      const destination: DestinationConfig = {
        id,
        name: app.name,
        preset,
        endpoint: '',
        region: 'auto',
        bucket: app.bucket,
        publicBaseURL: app.publicBaseURL,
        objectPathTemplate: DEFAULT_KEY_TEMPLATE,
        forcePathStyle: false,
        fromApp: true,
        ...(appKind ? { appKind } : {}),
        ...(appProvider ? { appProvider } : {}),
      };
      current.push(destination);
      changed = true;
    }
    // Gone from the app and without keys here: nothing could upload to it.
    const appIds = new Set(destinations.map((d) => d.id.toUpperCase()));
    const kept: DestinationConfig[] = [];
    for (const destination of current) {
      if (destination.fromApp && !appIds.has(destination.id.toUpperCase()) && !(await this.store.credentials(destination.id))) {
        changed = true;
        continue;
      }
      kept.push(destination);
    }
    if (changed) await this.store.save(kept);
    const chosen = this.store.defaultDestination();
    if (!chosen || (changed && kept.every((d) => d.fromApp) && defaultId)) {
      const preferred = defaultId?.toUpperCase();
      const next = kept.find((d) => d.id.toUpperCase() === preferred) ?? kept[0];
      if (next && next.id !== chosen?.id) await this.store.setDefault(next.id);
    }
  }

  /** The app is connected and has this destination. */
  knows(destinationId: string): boolean {
    return this.state.kind === 'connected' && this.state.destinations.some((d) => d.id.toUpperCase() === destinationId.toUpperCase());
  }

  async upload(destinationId: string, filename: string, data: Uint8Array): Promise<AppUpload> {
    if (!this.client || this.state.kind !== 'connected') throw new AppError('notRunning', t('Aktar isn’t running, or its local API is off.'));
    const app = this.state.destinations.find((d) => d.id.toUpperCase() === destinationId.toUpperCase());
    return this.client.upload(app?.id ?? destinationId, filename, data);
  }

  describe(): string {
    switch (this.state.kind) {
      case 'off':
        return t('Not connected.');
      case 'checking':
        return t('Checking…');
      case 'connected':
        return t('Connected to Aktar {0}.', this.state.version);
      case 'notRunning':
        return t('Aktar isn’t running, or its local API is off.');
      case 'error':
        return this.state.message;
    }
  }
}
