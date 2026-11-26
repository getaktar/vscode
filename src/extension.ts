import * as vscode from 'vscode';

import { Actions } from './actions.ts';
import { AppBridge } from './bridge/bridge.ts';
import { setTranslator, t } from './core/i18n.ts';
import { registerPasteDrop } from './editor/pasteDrop.ts';
import { DestinationStore } from './store/destinations.ts';
import { Uploads } from './uploads.ts';

function statusBar(store: DestinationStore, bridge: AppBridge): vscode.StatusBarItem {
  const item = vscode.window.createStatusBarItem('aktar.destination', vscode.StatusBarAlignment.Right, 90);
  item.name = 'Aktar';
  item.command = 'aktar.chooseDestination';
  const update = () => {
    const show = vscode.workspace.getConfiguration('aktar').get<boolean>('showStatusBar', true);
    const destination = store.defaultDestination();
    if (!show) {
      item.hide();
      return;
    }
    if (!destination) {
      item.text = '$(cloud-upload) Aktar';
      item.tooltip = t('Aktar: set up where uploads go');
    } else {
      const waiting = destination.fromApp && bridge.state.kind !== 'connected' && bridge.state.kind !== 'checking';
      item.text = `${waiting ? '$(warning)' : '$(cloud-upload)'} ${destination.name}`;
      item.tooltip = destination.fromApp
        ? `${t('Aktar: uploads go to {0} through the Aktar app.', destination.name)}\n${bridge.describe()}`
        : t('Aktar: uploads go to {0}.', destination.name);
    }
    item.show();
  };
  store.onChange(update);
  bridge.onChange(update);
  vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration('aktar.showStatusBar')) update();
  });
  update();
  return item;
}

/** Only for the extension's own integration tests (AKTAR_EXTENSION_TEST=1); other extensions get nothing. */
export interface TestAPI {
  store: DestinationStore;
  actions: Actions;
}

export function activate(context: vscode.ExtensionContext): TestAPI | undefined {
  setTranslator((key, ...args) => vscode.l10n.t(key, ...args));

  const store = new DestinationStore(context.globalState, context.secrets);
  const bridge = new AppBridge(context.secrets, context.globalState, store);
  const uploads = new Uploads(store, bridge, () => {
    const config = vscode.workspace.getConfiguration('aktar');
    return { pathTemplate: config.get<string>('pathTemplate', ''), removeLocation: config.get<boolean>('removeLocation', true) };
  });
  const actions = new Actions(context, store, bridge, uploads);

  const command = (id: string, run: (...args: never[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(id, run));
  command('aktar.upload', (uri?: vscode.Uri, selected?: vscode.Uri[]) => actions.uploadResources(uri, selected));
  command('aktar.uploadFile', () => actions.uploadPicked());
  command('aktar.shareSelection', () => actions.shareSelection());
  command('aktar.recentUploads', () => actions.showRecent());
  command('aktar.chooseDestination', () => actions.chooseDestination());
  command('aktar.setUp', () => actions.setUp());
  command('aktar.connectApp', () => actions.connectApp());
  command('aktar.disconnectApp', () => actions.disconnectApp());
  command('aktar.addFromTransfer', () => actions.addFromTransfer());
  command('aktar.addManually', () => actions.addManually());
  command('aktar.removeDestination', () => actions.removeDestination());
  command('aktar.usePasteByDefault', () => actions.usePasteByDefault());
  command('aktar.stopPasteByDefault', () => actions.stopPasteByDefault());

  context.subscriptions.push(...registerPasteDrop(actions), statusBar(store, bridge));

  // The app's destinations, and whether it's running, without waiting for the first upload.
  void bridge.refresh();
  context.subscriptions.push(
    vscode.window.onDidChangeWindowState((state) => {
      if (state.focused && bridge.state.kind !== 'off' && bridge.state.kind !== 'connected') void bridge.refresh();
    }),
  );
  return process.env.AKTAR_EXTENSION_TEST === '1' ? { store, actions } : undefined;
}

export function deactivate(): void {}
