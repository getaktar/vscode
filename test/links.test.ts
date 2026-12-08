import assert from 'node:assert/strict';
import { test } from 'node:test';

import { resolveContentType, wantsCharset, isValidUTF8 } from '../src/core/contentType.ts';
import { cliConfigPath, isAppToken } from '../src/bridge/cliConfig.ts';
import { appKindName } from '../src/bridge/bridge.ts';
import { formatLink, joinLinks, linkStyleFor, markdownLabel, markdownTarget, pastedName, snippetName } from '../src/links.ts';

test('link style follows the language', () => {
  assert.equal(linkStyleFor('markdown'), 'markdown');
  assert.equal(linkStyleFor('mdx'), 'markdown');
  assert.equal(linkStyleFor('html'), 'html');
  assert.equal(linkStyleFor('typescript'), 'plain');
});

test('markdown links embed images and name other files', () => {
  assert.equal(formatLink('markdown', 'https://f.example.com/a.png', 'Shot 1.png'), '![Shot 1](https://f.example.com/a.png)');
  assert.equal(formatLink('markdown', 'https://f.example.com/r.pdf', 'report [v2].pdf'), '[report \\[v2\\].pdf](https://f.example.com/r.pdf)');
  assert.equal(markdownTarget('https://f.example.com/a b.png'), '<https://f.example.com/a b.png>');
  assert.equal(markdownTarget('https://f.example.com/a(1).png'), '<https://f.example.com/a(1).png>');
  assert.equal(markdownLabel('two\nlines'), 'two lines');
});

test('html and plain links', () => {
  assert.equal(formatLink('html', 'https://f.example.com/a.png?x=1&y=2', 'a"b.png'), '<img src="https://f.example.com/a.png?x=1&amp;y=2" alt="a&quot;b">');
  assert.equal(formatLink('html', 'https://f.example.com/r.zip', '<r>.zip'), '<a href="https://f.example.com/r.zip">&lt;r&gt;.zip</a>');
  assert.equal(formatLink('plain', 'https://f.example.com/a.png', 'a.png'), 'https://f.example.com/a.png');
  assert.equal(joinLinks('markdown', ['a', 'b']), 'a\nb');
  assert.equal(joinLinks('plain', ['a', 'b']), 'a b');
});

test('screenshots get a dated name, named files keep theirs', () => {
  const date = new Date(2026, 10, 26, 14, 30, 12);
  assert.equal(pastedName('image.png', date), 'Pasted image 2026-11-26 143012.png');
  assert.equal(pastedName('', date), 'Pasted image 2026-11-26 143012.png');
  assert.equal(pastedName('image.JPEG', date), 'Pasted image 2026-11-26 143012.jpeg');
  assert.equal(pastedName('diagram.png', date), 'diagram.png');
});

test('snippets go up as text', () => {
  assert.equal(snippetName('/repo/src/main.ts'), 'main.ts.txt');
  assert.equal(snippetName('C:\\repo\\notes.md'), 'notes.md');
  assert.equal(snippetName('/repo/log.txt'), 'log.txt');
});

test('shared snippets are text that gets a UTF-8 charset', () => {
  assert.equal(resolveContentType(snippetName('/repo/main.ts')), 'text/plain');
  assert.equal(wantsCharset('text/plain'), true);
  assert.equal(isValidUTF8(new TextEncoder().encode('çğış')), true);
  assert.equal(isValidUTF8(new Uint8Array([0xc3])), false);
});

test('the CLI connection file and token format', () => {
  assert.equal(cliConfigPath('darwin', {}, '/Users/a'), '/Users/a/.config/aktar/cli.json');
  assert.equal(cliConfigPath('linux', { XDG_CONFIG_HOME: '/x' }, '/home/a'), '/x/aktar/cli.json');
  assert.equal(isAppToken('0123456789abcdef0123456789abcdef'), true);
  assert.equal(isAppToken('not a token'), false);
  assert.equal(isAppToken('akt_' + 'Ab9_-'.repeat(8) + 'xyz'), true);
  assert.equal(isAppToken('akt_short'), false);
});

test('app destinations are named by their kind, or their preset when it says more', () => {
  assert.deepEqual(
    [
      ['s3', 'cloudflareR2'],
      ['webdav', 'webdav'],
      ['webdav', 'nextcloud'],
      ['ftp', 'ftp'],
      ['ftp', 'ftps'],
      ['scp', 'scp'],
      ['github', 'github'],
      ['immich', 'immich'],
      ['pcloud', 'pcloud'],
      ['local', 'localFolder'],
      ['http', 'customHTTP'],
      ['http', 'imgur'],
      ['teleport', 'teleport'],
    ].map(([kind, provider]) => appKindName(kind, provider)),
    [null, 'WebDAV', 'Nextcloud', 'FTP', 'FTPS', 'SCP', 'GitHub', 'Immich', 'pCloud', 'Folder', 'Custom Uploader', 'Imgur', null],
  );
});
