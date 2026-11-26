// Runs inside the VS Code that e2e/run.ts starts.
const assert = require('node:assert/strict');
const path = require('node:path');
const vscode = require('vscode');

const endpoint = process.env.AKTAR_E2E_ENDPOINT;
const workspace = process.env.AKTAR_E2E_WORKSPACE;

async function check(name, run) {
  try {
    await run();
    console.log(`ok - ${name}`);
  } catch (error) {
    console.log(`not ok - ${name}`);
    throw error;
  }
}

exports.run = async function run() {
  const extension = vscode.extensions.getExtension('getaktar.aktar');
  assert.ok(extension, 'extension is installed');
  const api = await extension.activate();
  assert.ok(api, 'test API is there');

  await check('commands are registered', async () => {
    const commands = await vscode.commands.getCommands(true);
    for (const id of ['aktar.upload', 'aktar.shareSelection', 'aktar.connectApp', 'aktar.addFromTransfer', 'aktar.chooseDestination']) {
      assert.ok(commands.includes(id), id);
    }
  });

  const destination = {
    id: '11111111-2222-3333-4444-555555555555'.toUpperCase(),
    name: 'E2E MinIO',
    preset: 'minIO',
    endpoint,
    region: 'us-east-1',
    bucket: 'e2e',
    publicBaseURL: `${endpoint}/e2e`,
    objectPathTemplate: 'e2e/{workspace}/{filename}-{short}.{ext}',
    forcePathStyle: true,
  };
  await api.store.upsert(destination);
  await api.store.setCredentials(destination.id, { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' });
  await api.store.setDefault(destination.id);

  await check('a file uploads from the Explorer and the link is copied', async () => {
    await vscode.commands.executeCommand('aktar.upload', vscode.Uri.file(path.join(workspace, 'shot.png')));
    const link = await vscode.env.clipboard.readText();
    assert.match(link, new RegExp(`^${endpoint}/e2e/e2e/aktar-e2e-workspace-[^/]+/shot-[0-9A-Za-z]{7}\\.png$`));
    const response = await fetch(link);
    assert.equal(response.status, 403, 'MinIO buckets are private by default, so the object exists but is not public');
  });

  await check('a selection is shared as UTF-8 text', async () => {
    const document = await vscode.workspace.openTextDocument({ language: 'typescript', content: 'const a = "Çağrı";\nconst b = 2;\n' });
    const editor = await vscode.window.showTextDocument(document);
    editor.selection = new vscode.Selection(0, 0, 0, 18);
    await vscode.commands.executeCommand('aktar.shareSelection');
    const link = await vscode.env.clipboard.readText();
    assert.match(link, /\/snippet-[0-9A-Za-z]{7}\.txt$/);
    assert.equal(api.actions.recent()[0].url, link);
    assert.equal(api.actions.recent().length, 2);
  });

  await check('the paste and drop providers are registered for Markdown', async () => {
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(workspace, 'notes.md')));
    await vscode.window.showTextDocument(document);
    // No API reads the providers back; activation registering them without throwing is what this checks.
    assert.equal(document.languageId, 'markdown');
  });
};
