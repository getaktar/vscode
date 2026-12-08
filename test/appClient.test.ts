/**
 * The bridge to the Aktar app: the /v1/hello check before the token is
 * sent, against a stand-in for the app's local API.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { after, before, test } from 'node:test';

import { AppClient, AppError, helloProof, tokenId } from '../src/bridge/appClient.ts';

const TOKEN = 'ab'.repeat(32);
let server: Server;
let port = 0;
const helloClients: (string | null)[] = [];

before(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/v1/hello') {
      helloClients.push(url.searchParams.get('client'));
      // Like an app with a token per client: without the token's id it proves itself with its Default token.
      const proofToken = url.searchParams.get('client') === tokenId(TOKEN) ? TOKEN : 'cd'.repeat(32);
      res.end(JSON.stringify({ app: 'Aktar', proof: helloProof(proofToken, url.searchParams.get('nonce') ?? '') }));
      return;
    }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: 'Unauthorized.' }));
      return;
    }
    if (url.pathname === '/v1/status') return res.end(JSON.stringify({ app: 'Aktar', version: '0.28.0', apiVersion: 1, defaultDestinationId: null }));
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
});

after(() => server.close());

test('a token’s id is the first 16 hex characters of its SHA-256', () => {
  assert.equal(tokenId('abc'), 'ba7816bf8f01cfea');
  assert.match(tokenId(TOKEN), /^[0-9a-f]{16}$/);
});

test('hello names the token by its id, so an app with several tokens proves itself with this one', async () => {
  helloClients.length = 0;
  const status = await new AppClient({ port, token: TOKEN }).status();
  assert.equal(status.version, '0.28.0');
  assert.deepEqual(helloClients, [tokenId(TOKEN)]);
});

test('another token’s proof is not enough', async () => {
  await assert.rejects(new AppClient({ port, token: 'ef'.repeat(32) }).status(), (error: unknown) => error instanceof AppError && error.kind === 'unverified');
});
