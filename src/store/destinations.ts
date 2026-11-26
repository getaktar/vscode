import type * as vscode from 'vscode';

import { PROVIDER_PRESETS, type DestinationConfig, type StorageCredentials } from '../core/types.ts';

const DESTINATIONS_KEY = 'aktar.destinations';
const DEFAULT_KEY = 'aktar.defaultDestinationId';

function isDestination(value: unknown): value is DestinationConfig {
  const d = value as Partial<DestinationConfig> | null;
  return (
    typeof d?.id === 'string' &&
    typeof d.name === 'string' &&
    (PROVIDER_PRESETS as readonly string[]).includes(d.preset as string) &&
    typeof d.endpoint === 'string' &&
    typeof d.bucket === 'string' &&
    typeof d.publicBaseURL === 'string'
  );
}

/**
 * The destinations this computer uploads to. They're kept in VS Code's
 * global state, which stays on this machine (Settings Sync isn't asked to
 * carry it), and their keys in VS Code's secret storage (the system
 * keychain) under "aktar-<destination id>". Settings never hold either.
 *
 * Destinations that come from the Aktar app (`fromApp`) have no keys here:
 * uploads to them go through the app, which keeps the keys itself.
 */
export class DestinationStore {
  private readonly state: vscode.Memento;
  private readonly secrets: vscode.SecretStorage;
  private readonly listeners = new Set<() => void>();

  constructor(state: vscode.Memento, secrets: vscode.SecretStorage) {
    this.state = state;
    this.secrets = secrets;
  }

  onChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }

  all(): DestinationConfig[] {
    const raw = this.state.get<unknown[]>(DESTINATIONS_KEY, []);
    return Array.isArray(raw) ? raw.filter(isDestination) : [];
  }

  find(id: string): DestinationConfig | undefined {
    return this.all().find((d) => d.id.toUpperCase() === id.toUpperCase());
  }

  defaultDestination(): DestinationConfig | undefined {
    const all = this.all();
    const id = this.state.get<string | null>(DEFAULT_KEY, null);
    return all.find((d) => d.id === id) ?? all[0];
  }

  async setDefault(id: string): Promise<void> {
    await this.state.update(DEFAULT_KEY, id);
    this.changed();
  }

  async save(destinations: DestinationConfig[]): Promise<void> {
    await this.state.update(DESTINATIONS_KEY, destinations);
    this.changed();
  }

  /** Adds or replaces (by ID) a destination. */
  async upsert(destination: DestinationConfig): Promise<void> {
    const others = this.all().filter((d) => d.id.toUpperCase() !== destination.id.toUpperCase());
    await this.save([...others, destination]);
  }

  async remove(id: string): Promise<void> {
    await this.save(this.all().filter((d) => d.id.toUpperCase() !== id.toUpperCase()));
    await this.secrets.delete(DestinationStore.secretId(id));
  }

  private static secretId(destinationId: string): string {
    return `aktar-${destinationId.toLowerCase().replace(/[^a-z0-9-]/g, '')}`;
  }

  async credentials(destinationId: string): Promise<StorageCredentials | null> {
    const raw = await this.secrets.get(DestinationStore.secretId(destinationId));
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<StorageCredentials>;
      if (typeof parsed.accessKeyId !== 'string' || typeof parsed.secretAccessKey !== 'string') return null;
      if (!parsed.accessKeyId || !parsed.secretAccessKey) return null;
      return { accessKeyId: parsed.accessKeyId, secretAccessKey: parsed.secretAccessKey, sessionToken: parsed.sessionToken ?? null };
    } catch {
      return null;
    }
  }

  async setCredentials(destinationId: string, credentials: StorageCredentials): Promise<void> {
    const value: StorageCredentials = { accessKeyId: credentials.accessKeyId.trim(), secretAccessKey: credentials.secretAccessKey.trim() };
    if (credentials.sessionToken) value.sessionToken = credentials.sessionToken.trim();
    await this.secrets.store(DestinationStore.secretId(destinationId), JSON.stringify(value));
  }
}
