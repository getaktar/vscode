/**
 * The extension in a real VS Code (downloaded into .vscode-test the first
 * time), uploading to a throwaway MinIO. Run with `pnpm test:e2e`; needs
 * the `minio` binary.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { runTests } from '@vscode/test-electron';

import { EMPTY_PAYLOAD_HASH, signRequest } from '../src/s3/sigv4.ts';

function freePort(): Promise<number> {
  return new Promise((done) => {
    const server = createServer();
    server.listen(0, () => {
      const port = (server.address() as { port: number }).port;
      server.close(() => done(port));
    });
  });
}

const root = resolve(import.meta.dirname, '..');
const dataDir = mkdtempSync(join(tmpdir(), 'aktar-e2e-minio-'));
const workspace = mkdtempSync(join(tmpdir(), 'aktar-e2e-workspace-'));
writeFileSync(join(workspace, 'shot.png'), Buffer.from('89504e470d0a1a0a0000000049454e44ae426082', 'hex'));
writeFileSync(join(workspace, 'notes.md'), '# Notes\n');
const port = await freePort();
const minio = spawn('minio', ['server', dataDir, '--address', `127.0.0.1:${port}`, '--console-address', `127.0.0.1:${await freePort()}`, '--quiet'], {
  env: { ...process.env, MINIO_ROOT_USER: 'minioadmin', MINIO_ROOT_PASSWORD: 'minioadmin' },
  stdio: 'ignore',
});
const endpoint = `http://127.0.0.1:${port}`;
let code = 1;
try {
  for (let i = 0; i < 100; i++) {
    if (await fetch(`${endpoint}/minio/health/live`).then((r) => r.ok, () => false)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const headers = signRequest(
    { method: 'PUT', host: `127.0.0.1:${port}`, path: '/e2e', query: [], headers: {}, payloadHash: EMPTY_PAYLOAD_HASH },
    { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' },
    'us-east-1',
  );
  if (!(await fetch(`${endpoint}/e2e`, { method: 'PUT', headers })).ok) throw new Error('bucket not created');
  code = await runTests({
    extensionDevelopmentPath: root,
    extensionTestsPath: join(root, 'e2e', 'suite.cjs'),
    launchArgs: [workspace, '--disable-extensions', '--skip-welcome', '--skip-release-notes'],
    extensionTestsEnv: { AKTAR_EXTENSION_TEST: '1', AKTAR_E2E_ENDPOINT: endpoint, AKTAR_E2E_WORKSPACE: workspace },
  });
} catch (error) {
  console.error(error);
} finally {
  const exited = once(minio, 'exit');
  minio.kill();
  await exited;
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
}
process.exit(code);
