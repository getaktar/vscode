import * as vscode from 'vscode';

import { t } from '../core/i18n.ts';
import { formatLink, joinLinks, linkStyleFor, pastedName } from '../links.ts';
import type { Actions, PendingFile } from '../actions.ts';

/** The kind of every edit Aktar offers, for `editor.pasteAs.preferences` and `editor.dropIntoEditor.preferences`. */
export const AKTAR_EDIT_KIND = vscode.DocumentDropOrPasteEditKind.Empty.append('aktar', 'upload');

/**
 * Paste: files from the operating system (a screenshot, files copied in
 * Finder or Explorer). Drop: those, and files dragged from VS Code's
 * Explorer. A file copied inside VS Code pastes as its path, as before.
 */
const PASTE_MIME_TYPES = ['files'];
const DROP_MIME_TYPES = ['files', 'text/uri-list'];

/** The files in a paste or drop: their bytes are read now, uploaded only if this edit is picked. */
async function collect(dataTransfer: vscode.DataTransfer, withUriList: boolean): Promise<PendingFile[]> {
  const files: PendingFile[] = [];
  const seen = new Set<string>();
  for (const [mime, item] of dataTransfer) {
    const file = item.asFile();
    if (!file) continue;
    // A screenshot comes as image/png with a generic name.
    const name = mime.startsWith('image/') ? pastedName(file.name) : file.name;
    const key = file.uri?.toString() ?? `${mime}:${file.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    files.push({ name, data: file.data() });
  }
  if (files.length > 0 || !withUriList) return files;

  const uriList = await dataTransfer.get('text/uri-list')?.asString();
  for (const line of uriList?.split(/\r?\n/) ?? []) {
    const text = line.trim();
    if (!text || text.startsWith('#')) continue;
    let uri: vscode.Uri;
    try {
      uri = vscode.Uri.parse(text, true);
    } catch {
      continue;
    }
    // Only real files: a web link pasted into a note stays a link.
    if (uri.scheme !== 'file' && uri.scheme !== 'vscode-remote') continue;
    if (seen.has(uri.toString())) continue;
    seen.add(uri.toString());
    const stat = await vscode.workspace.fs.stat(uri).then(
      (s) => s,
      () => null,
    );
    if (!stat || stat.type & vscode.FileType.Directory) continue;
    files.push({ name: uri.path.split('/').pop() || 'file', data: Promise.resolve(vscode.workspace.fs.readFile(uri)), uri });
  }
  return files;
}

function title(count: number): string {
  return count === 1 ? t('Upload to your bucket with Aktar') : t('Upload {0} files to your bucket with Aktar', count);
}

class AktarPasteEdit extends vscode.DocumentPasteEdit {
  readonly files: PendingFile[];
  readonly document: vscode.TextDocument;

  constructor(files: PendingFile[], document: vscode.TextDocument) {
    super('', title(files.length), AKTAR_EDIT_KIND);
    this.files = files;
    this.document = document;
  }
}

class AktarDropEdit extends vscode.DocumentDropEdit {
  readonly files: PendingFile[];
  readonly document: vscode.TextDocument;
  readonly position: vscode.Position;

  constructor(files: PendingFile[], document: vscode.TextDocument, position: vscode.Position) {
    super('', title(files.length), AKTAR_EDIT_KIND);
    this.files = files;
    this.document = document;
    this.position = position;
  }
}

/**
 * Paste and drop files into any text file: Aktar is one of the options
 * VS Code offers (the paste/drop widget), and the upload only happens once
 * it's picked. Markdown gets `![name](url)`, HTML `<img>`, anything else
 * the bare URL.
 */
export function registerPasteDrop(actions: Actions): vscode.Disposable[] {
  const selector: vscode.DocumentSelector = [{ scheme: 'file' }, { scheme: 'untitled' }, { scheme: 'vscode-remote' }];

  const links = async (files: PendingFile[], document: vscode.TextDocument, token: vscode.CancellationToken): Promise<string | null> => {
    const uploaded = await actions.uploadPending(files, document, token);
    if (!uploaded || uploaded.length === 0) return null;
    const style = linkStyleFor(document.languageId);
    return joinLinks(
      style,
      uploaded.map((u) => formatLink(style, u.url, u.filename)),
    );
  };

  const paste = vscode.languages.registerDocumentPasteEditProvider(
    selector,
    {
      async provideDocumentPasteEdits(document, _ranges, dataTransfer, _context, token) {
        const files = await collect(dataTransfer, false);
        if (files.length === 0 || token.isCancellationRequested) return undefined;
        return [new AktarPasteEdit(files, document)];
      },
      async resolveDocumentPasteEdit(edit, token) {
        if (!(edit instanceof AktarPasteEdit)) return edit;
        const text = await links(edit.files, edit.document, token);
        // Nothing went up: leave the document as it was.
        edit.insertText = text ?? '';
        return edit;
      },
    },
    { providedPasteEditKinds: [AKTAR_EDIT_KIND], pasteMimeTypes: PASTE_MIME_TYPES },
  );

  const drop = vscode.languages.registerDocumentDropEditProvider(
    selector,
    {
      async provideDocumentDropEdits(document, position, dataTransfer, token) {
        const files = await collect(dataTransfer, true);
        if (files.length === 0 || token.isCancellationRequested) return undefined;
        return [new AktarDropEdit(files, document, position)];
      },
      async resolveDocumentDropEdit(edit, token) {
        if (!(edit instanceof AktarDropEdit)) return edit;
        // A drop's own text is fixed before it's resolved, so the links go in as an additional edit at the drop position.
        const text = await links(edit.files, edit.document, token);
        if (text) {
          const additional = new vscode.WorkspaceEdit();
          additional.insert(edit.document.uri, edit.position, text);
          edit.additionalEdit = additional;
        }
        return edit;
      },
    },
    { providedDropEditKinds: [AKTAR_EDIT_KIND], dropMimeTypes: DROP_MIME_TYPES },
  );

  return [paste, drop];
}
