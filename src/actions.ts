import * as vscode from 'vscode';

import { appKindName, type AppBridge } from './bridge/bridge.ts';
import { isAppToken } from './bridge/cliConfig.ts';
import { DEFAULT_PORT } from './bridge/appClient.ts';
import { FILES_AT_ONCE, runLimited } from './core/batch.ts';
import { t } from './core/i18n.ts';
import { formatTransferCodeInput, looksLikeTransferLink, openTransfer, parseTransferLink, TransferError } from './core/transfer.ts';
import { normalizeBaseURL } from './core/publicUrl.ts';
import type { WorkspaceContext } from './core/objectKey.ts';
import {
  deriveR2Endpoint,
  errorMessage,
  PROVIDER_PRESETS,
  presetDefaultForcePathStyle,
  presetDefaultRegion,
  presetDisplayName,
  type DestinationConfig,
  type ProviderPreset,
} from './core/types.ts';
import { snippetName } from './links.ts';
import type { DestinationStore } from './store/destinations.ts';
import type { UploadedFile, Uploads } from './uploads.ts';

/** A file waiting to go up: its bytes may still be on their way. */
export interface PendingFile {
  name: string;
  data: Thenable<Uint8Array> | Promise<Uint8Array>;
  uri?: vscode.Uri;
}

export interface RecentUpload {
  url: string;
  filename: string;
  destination: string;
  at: number;
}

const RECENT_KEY = 'aktar.recent';
const RECENT_LIMIT = 30;
const WELCOMED_KEY = 'aktar.welcomed';
export const PASTE_PREFERENCE = 'aktar.upload';

function transferErrorMessage(error: unknown): string {
  if (!(error instanceof TransferError)) return errorMessage(error);
  switch (error.kind) {
    case 'notAktar':
      return t('This isn’t an Aktar transfer link.');
    case 'newerVersion':
      return t('This link is from a newer Aktar. Update the extension and try again.');
    case 'wrongCode':
      return t('That code doesn’t open this link. Check it on the other device.');
    case 'expired':
      return t('This link has expired. Share the destination again on the other device.');
  }
}

/** Everything the commands, the paste and drop edits and the status bar do. */
export class Actions {
  private readonly context: vscode.ExtensionContext;
  private readonly store: DestinationStore;
  private readonly bridge: AppBridge;
  private readonly uploads: Uploads;

  constructor(context: vscode.ExtensionContext, store: DestinationStore, bridge: AppBridge, uploads: Uploads) {
    this.context = context;
    this.store = store;
    this.bridge = bridge;
    this.uploads = uploads;
  }

  // MARK: Uploading

  private workspaceContext(uri: vscode.Uri | undefined): WorkspaceContext {
    const folder = uri ? vscode.workspace.getWorkspaceFolder(uri) : vscode.workspace.workspaceFolders?.[0];
    const name = uri?.path.split('/').pop() ?? '';
    let documentFolder = '';
    if (uri && folder) {
      const relative = vscode.workspace.asRelativePath(uri, false);
      documentFolder = relative.includes('/') ? relative.slice(0, relative.lastIndexOf('/')) : '';
    }
    return { workspace: folder?.name ?? '', document: name.replace(/\.[^.]+$/, ''), documentFolder };
  }

  /** The destination to upload to, offering to set one up when there's none. */
  async destination(): Promise<DestinationConfig | null> {
    if (await this.bridge.configured()) await this.bridge.ensureFresh();
    const chosen = this.store.defaultDestination();
    if (chosen) return chosen;
    const setUp = t('Set Up Aktar');
    const answer = await vscode.window.showWarningMessage(t('Aktar has no destination to upload to yet.'), setUp);
    if (answer === setUp) await this.setUp();
    return this.store.defaultDestination() ?? null;
  }

  /**
   * Uploads a few files at once, with a notification that can stop what
   * hasn't started yet. Returns what went up (in order), or null when
   * nothing could start.
   */
  async uploadPending(files: PendingFile[], document: vscode.TextDocument | undefined, token?: vscode.CancellationToken): Promise<UploadedFile[] | null> {
    const destination = await this.destination();
    if (!destination) return null;
    const workspace = this.workspaceContext(document?.uri ?? files[0]?.uri);
    const done = new Array<UploadedFile | null>(files.length).fill(null);
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: files.length === 1 ? t('Aktar: uploading {0}', files[0].name) : t('Aktar: uploading {0} files', files.length),
        cancellable: true,
      },
      async (progress, cancel) => {
        const stopped = () => cancel.isCancellationRequested || token?.isCancellationRequested === true;
        await runLimited(
          files,
          FILES_AT_ONCE,
          async (file, index) => {
            if (files.length > 1) progress.report({ message: `${index + 1}/${files.length} ${file.name}` });
            try {
              const uploaded = await this.uploads.upload(await file.data, file.name, destination, workspace);
              done[index] = uploaded;
              await this.remember(uploaded);
            } catch (error) {
              void vscode.window.showErrorMessage(t('Couldn’t upload {0}: {1}', file.name, errorMessage(error)));
            }
            if (files.length > 1) progress.report({ increment: 100 / files.length });
          },
          stopped,
        );
      },
    );
    return done.filter((uploaded) => uploaded !== null);
  }

  private async remember(uploaded: UploadedFile): Promise<void> {
    const recent = this.recent().filter((r) => r.url !== uploaded.url);
    recent.unshift({ url: uploaded.url, filename: uploaded.filename, destination: uploaded.destination.name, at: Date.now() });
    await this.context.globalState.update(RECENT_KEY, recent.slice(0, RECENT_LIMIT));
  }

  recent(): RecentUpload[] {
    const raw = this.context.globalState.get<RecentUpload[]>(RECENT_KEY, []);
    return Array.isArray(raw) ? raw.filter((r) => typeof r?.url === 'string') : [];
  }

  /** Copies the links (one per line) and says so, with a way to open the first. */
  private async announce(uploaded: UploadedFile[]): Promise<void> {
    if (uploaded.length === 0) return;
    const copy = vscode.workspace.getConfiguration('aktar').get<boolean>('copyLinkAfterUpload', true);
    if (copy) await vscode.env.clipboard.writeText(uploaded.map((u) => u.url).join('\n'));
    const open = t('Open');
    const message =
      uploaded.length === 1
        ? copy
          ? t('{0} is uploaded. The link is on the clipboard.', uploaded[0].filename)
          : t('{0} is uploaded.', uploaded[0].filename)
        : copy
          ? t('{0} files are uploaded. The links are on the clipboard.', uploaded.length)
          : t('{0} files are uploaded.', uploaded.length);
    // Not awaited: the command is done once the links are copied, whether or not the message is answered.
    void vscode.window.showInformationMessage(message, ...(copy ? [open] : [open, t('Copy Link')])).then(async (answer) => {
      if (answer === open) await vscode.env.openExternal(vscode.Uri.parse(uploaded[0].url, true));
      else if (answer) await vscode.env.clipboard.writeText(uploaded.map((u) => u.url).join('\n'));
    });
  }

  /** Explorer, editor tab and command palette: the files selected, or the one open. */
  async uploadResources(uri?: vscode.Uri, selected?: vscode.Uri[]): Promise<void> {
    let uris = selected && selected.length > 0 ? selected : uri ? [uri] : [];
    if (uris.length === 0) {
      const active = vscode.window.activeTextEditor?.document.uri;
      uris = active && active.scheme === 'file' ? [active] : [];
    }
    if (uris.length === 0) return this.uploadPicked();
    const files: PendingFile[] = [];
    for (const item of uris) {
      const stat = await vscode.workspace.fs.stat(item);
      if (stat.type & vscode.FileType.Directory) {
        void vscode.window.showWarningMessage(t('Folders can’t be uploaded yet. Select the files inside instead.'));
        continue;
      }
      files.push({ name: item.path.split('/').pop() || 'file', data: Promise.resolve(vscode.workspace.fs.readFile(item)), uri: item });
    }
    if (files.length === 0) return;
    const uploaded = await this.uploadPending(files, undefined);
    if (uploaded) await this.announce(uploaded);
  }

  async uploadPicked(): Promise<void> {
    const picked = await vscode.window.showOpenDialog({ canSelectMany: true, openLabel: t('Upload') });
    if (!picked || picked.length === 0) return;
    await this.uploadResources(undefined, picked);
  }

  /** The selection (or the whole file) as a text file in the bucket. */
  async shareSelection(editor: vscode.TextEditor | undefined = vscode.window.activeTextEditor): Promise<void> {
    if (!editor) return;
    const selections = editor.selections.filter((s) => !s.isEmpty);
    const text = selections.length > 0 ? selections.map((s) => editor.document.getText(s)).join('\n\n') : editor.document.getText();
    if (!text.trim()) {
      void vscode.window.showWarningMessage(t('There’s nothing to share.'));
      return;
    }
    const name = snippetName(editor.document.isUntitled ? 'snippet.txt' : editor.document.fileName);
    const uploaded = await this.uploadPending([{ name, data: Promise.resolve(new TextEncoder().encode(text)) }], editor.document);
    if (uploaded) await this.announce(uploaded);
  }

  async showRecent(): Promise<void> {
    const recent = this.recent();
    if (recent.length === 0) {
      void vscode.window.showInformationMessage(t('Nothing uploaded from VS Code yet.'));
      return;
    }
    const pick = await vscode.window.showQuickPick(
      recent.map((r) => ({ label: r.filename, description: r.destination, detail: r.url, upload: r })),
      { placeHolder: t('Copy a link'), matchOnDetail: true },
    );
    if (!pick) return;
    await vscode.env.clipboard.writeText(pick.upload.url);
    void vscode.window.showInformationMessage(t('The link is on the clipboard.'));
  }

  // MARK: Destinations

  async setUp(): Promise<void> {
    const items: (vscode.QuickPickItem & { run: () => Promise<unknown> })[] = [
      { label: `$(plug) ${t('Connect to the Aktar App')}`, detail: t('Use the destinations of Aktar for Mac, Windows or Linux on this computer. VS Code never sees the keys.'), run: () => this.connectApp() },
      { label: `$(key) ${t('Add from a Transfer Link')}`, detail: t('In Aktar on any device, open a destination and choose Share.'), run: () => this.addFromTransfer() },
      { label: `$(edit) ${t('Add Manually')}`, detail: t('Enter the endpoint, bucket, public URL and keys.'), run: () => this.addManually() },
    ];
    const pick = await vscode.window.showQuickPick(items, { placeHolder: t('Where should uploads go?') });
    await pick?.run();
  }

  async connectApp(): Promise<void> {
    const cli = await this.bridge.cliConnection();
    let token: string | undefined;
    let port = DEFAULT_PORT;
    if (cli) {
      const use = t('Use It');
      const answer = await vscode.window.showInformationMessage(t('The Aktar CLI on this computer is already connected to the app. Use the same connection?'), use, t('Paste a Token'));
      if (!answer) return;
      if (answer === use) {
        token = cli.token;
        port = cli.port;
      }
    }
    if (!token) {
      token = await vscode.window.showInputBox({
        title: t('Connect to the Aktar App'),
        prompt: t('In Aktar, open Settings > Integrations, turn on Allow local connections and copy the token.'),
        password: true,
        ignoreFocusOut: true,
        validateInput: (value) => (value.trim() === '' || isAppToken(value) ? null : t('That doesn’t look like an Aktar token.')),
      });
      if (!token?.trim()) return;
    }
    const state = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('Connecting to Aktar…') }, () => this.bridge.save(token, port));
    if (state.kind === 'connected') {
      const count = state.destinations.length;
      void vscode.window.showInformationMessage(
        count === 1 ? t('Connected to Aktar {0}. 1 destination is ready.', state.version) : t('Connected to Aktar {0}. {1} destinations are ready.', state.version, count),
      );
      await this.offerPasteDefault();
    } else {
      void vscode.window.showErrorMessage(t('Couldn’t connect to Aktar: {0}', this.bridge.describe()));
    }
  }

  async disconnectApp(): Promise<void> {
    await this.bridge.disconnect();
    void vscode.window.showInformationMessage(t('Disconnected from the Aktar app.'));
  }

  async addFromTransfer(): Promise<void> {
    const clipboard = (await vscode.env.clipboard.readText()).trim();
    const link = await vscode.window.showInputBox({
      title: t('Add from a Transfer Link'),
      prompt: t('In Aktar on your Mac, PC or phone, open the destination, choose Share and copy the transfer link.'),
      value: looksLikeTransferLink(clipboard) ? clipboard : '',
      placeHolder: 'aktar://import#…',
      ignoreFocusOut: true,
      validateInput: (value) => {
        if (!value.trim()) return null;
        try {
          parseTransferLink(value);
          return null;
        } catch (error) {
          return transferErrorMessage(error);
        }
      },
    });
    if (!link?.trim()) return;
    const code = await vscode.window.showInputBox({
      title: t('Add from a Transfer Link'),
      prompt: t('Type the 12-character code shown next to the link.'),
      placeHolder: 'XXXX-XXXX-XXXX',
      ignoreFocusOut: true,
      validateInput: (value) => (formatTransferCodeInput(value).replace(/-/g, '').length === 12 || !value ? null : t('The code has 12 characters.')),
    });
    if (!code) return;
    try {
      const { destination, credentials } = await openTransfer(link, code);
      const existing = this.store.find(destination.id);
      await this.store.upsert({ ...destination, fromApp: existing?.fromApp });
      await this.store.setCredentials(destination.id, credentials);
      await this.store.setDefault(destination.id);
      void vscode.window.showInformationMessage(t('“{0}” is added, and uploads go there now.', destination.name));
      await this.offerPasteDefault();
    } catch (error) {
      void vscode.window.showErrorMessage(transferErrorMessage(error));
    }
  }

  async addManually(): Promise<void> {
    const title = t('Add a Destination');
    const presetPick = await vscode.window.showQuickPick(
      PROVIDER_PRESETS.map((preset) => ({ label: presetDisplayName(preset), preset })),
      { title, placeHolder: t('Storage provider') },
    );
    if (!presetPick) return;
    const preset: ProviderPreset = presetPick.preset;
    const ask = (prompt: string, options: Partial<vscode.InputBoxOptions> = {}) =>
      vscode.window.showInputBox({ title, prompt, ignoreFocusOut: true, ...options });

    let endpoint: string | undefined;
    let accountID: string | null = null;
    if (preset === 'cloudflareR2') {
      const account = await ask(t('Cloudflare account ID'), { validateInput: (v) => (/^[0-9a-f]{32}$/i.test(v.trim()) ? null : t('The account ID is 32 hexadecimal characters.')) });
      if (!account) return;
      accountID = account.trim();
      endpoint = deriveR2Endpoint(accountID);
    } else {
      endpoint = await ask(t('Endpoint URL'), {
        value: preset === 'amazonS3' ? 'https://s3.us-east-1.amazonaws.com' : '',
        validateInput: (v) => (/^https?:\/\/[^\s/]+/i.test(v.trim()) ? null : t('Starts with https://')),
      });
      if (!endpoint) return;
    }
    const region =
      preset === 'cloudflareR2' ? 'auto' : await ask(t('Region'), { value: presetDefaultRegion(preset), validateInput: (v) => (v.trim() ? null : t('Required')) });
    if (!region) return;
    const bucket = await ask(t('Bucket'), { validateInput: (v) => (v.trim() ? null : t('Required')) });
    if (!bucket) return;
    const publicBaseURL = await ask(t('Public URL the links start with'), {
      placeHolder: 'https://files.example.com',
      validateInput: (v) => (/^https?:\/\/[^\s/]+/i.test(v.trim()) ? null : t('Starts with https://')),
    });
    if (!publicBaseURL) return;
    const accessKeyId = await ask(t('Access Key ID'), { validateInput: (v) => (v.trim() ? null : t('Required')) });
    if (!accessKeyId) return;
    const secretAccessKey = await ask(t('Secret Access Key'), { password: true, validateInput: (v) => (v.trim() ? null : t('Required')) });
    if (!secretAccessKey) return;

    const destination: DestinationConfig = {
      id: crypto.randomUUID().toUpperCase(),
      name: `${presetDisplayName(preset)} · ${bucket.trim()}`,
      preset,
      accountID,
      endpoint: endpoint.trim().replace(/\/+$/, ''),
      region: region.trim(),
      bucket: bucket.trim(),
      publicBaseURL: normalizeBaseURL(publicBaseURL.trim()),
      objectPathTemplate: '{year}/{month}/{short}.{ext}',
      forcePathStyle: presetDefaultForcePathStyle(preset),
    };
    const credentials = { accessKeyId, secretAccessKey };
    try {
      const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('Checking the bucket…') }, () =>
        this.uploads.test(destination, credentials),
      );
      if (!result.writable) {
        void vscode.window.showErrorMessage(t('Connected, but this key cannot upload files.'));
        return;
      }
      if (result.publicLink && result.publicLink.kind !== 'reachable') {
        const keep = t('Add Anyway');
        const answer = await vscode.window.showWarningMessage(t('Uploads work, but a test file couldn’t be opened from the public URL. Links may not open for others.'), keep);
        if (answer !== keep) return;
      }
    } catch (error) {
      void vscode.window.showErrorMessage(errorMessage(error));
      return;
    }
    await this.store.upsert(destination);
    await this.store.setCredentials(destination.id, credentials);
    await this.store.setDefault(destination.id);
    void vscode.window.showInformationMessage(t('“{0}” is added, and uploads go there now.', destination.name));
    await this.offerPasteDefault();
  }

  private appDescription(kind: string | undefined, provider?: string): string {
    const name = appKindName(kind, provider);
    return name ? t('{0}, through the Aktar app', name) : t('through the Aktar app');
  }

  private destinationItems() {
    const current = this.store.defaultDestination();
    return this.store.all().map((d) => ({
      label: `${d.id === current?.id ? '$(check) ' : ''}${d.name}`,
      description: d.fromApp ? this.appDescription(d.appKind, d.appProvider) : presetDisplayName(d.preset),
      detail: d.publicBaseURL,
      destination: d,
    }));
  }

  async chooseDestination(): Promise<void> {
    if (await this.bridge.configured()) await this.bridge.refresh();
    const items = this.destinationItems();
    const add = { label: `$(add) ${t('Add a Destination…')}`, description: '', detail: undefined, destination: null };
    const pick = await vscode.window.showQuickPick([...items, add], { placeHolder: t('Uploads go to…') });
    if (!pick) return;
    if (!pick.destination) return this.setUp();
    await this.store.setDefault(pick.destination.id);
  }

  async removeDestination(): Promise<void> {
    const pick = await vscode.window.showQuickPick(this.destinationItems(), { placeHolder: t('Remove which destination from VS Code?') });
    if (!pick) return;
    const remove = t('Remove');
    const answer = await vscode.window.showWarningMessage(
      t('Remove “{0}” from VS Code? Its keys are deleted from this computer. Nothing in the bucket changes.', pick.destination.name),
      { modal: true },
      remove,
    );
    if (answer !== remove) return;
    await this.store.remove(pick.destination.id);
  }

  // MARK: Paste and drop default

  /** Puts Aktar first for paste and drop, so a pasted screenshot goes to the bucket without the picker. */
  async usePasteByDefault(): Promise<void> {
    const config = vscode.workspace.getConfiguration('editor');
    for (const setting of ['pasteAs.preferences', 'dropIntoEditor.preferences']) {
      const current = config.get<string[]>(setting, []) ?? [];
      if (current[0] === PASTE_PREFERENCE) continue;
      await config.update(setting, [PASTE_PREFERENCE, ...current.filter((p) => p !== PASTE_PREFERENCE)], vscode.ConfigurationTarget.Global);
    }
    void vscode.window.showInformationMessage(t('Pasted and dropped files now go to your bucket. The paste widget still offers the other options.'));
  }

  async stopPasteByDefault(): Promise<void> {
    const config = vscode.workspace.getConfiguration('editor');
    for (const setting of ['pasteAs.preferences', 'dropIntoEditor.preferences']) {
      const current = config.get<string[]>(setting, []) ?? [];
      if (!current.includes(PASTE_PREFERENCE)) continue;
      await config.update(setting, current.filter((p) => p !== PASTE_PREFERENCE), vscode.ConfigurationTarget.Global);
    }
    void vscode.window.showInformationMessage(t('Paste and drop are back to VS Code’s default. Aktar is still in the paste widget.'));
  }

  private async offerPasteDefault(): Promise<void> {
    if (this.context.globalState.get<boolean>(WELCOMED_KEY)) return;
    await this.context.globalState.update(WELCOMED_KEY, true);
    const pasteAs = vscode.workspace.getConfiguration('editor').get<string[]>('pasteAs.preferences', []) ?? [];
    if (pasteAs[0] === PASTE_PREFERENCE) return;
    const yes = t('Upload by Default');
    const answer = await vscode.window.showInformationMessage(
      t('Pasting or dropping a file into an editor offers “Upload to your bucket with Aktar”. Upload by default instead?'),
      yes,
      t('Keep Asking'),
    );
    if (answer === yes) await this.usePasteByDefault();
  }
}
