import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import {
  ALWAYS_SHIPPED_PATTERNS,
  PackError,
  WhitelistError,
  inspectTarball,
  isAlwaysShipped,
  packFresh,
  parseFilesWhitelist,
  verifyFileList,
  verifyTarball,
} from '../tools/pack/verify-pack.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const CLI = path.join(REPO_ROOT, 'tools', 'pack', 'verify-pack.mjs');

function tempDir(t, prefix = 'bt-pack-') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

function writeText(buffer, offset, value, length) {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length > length) throw new Error(`tar field too long: ${JSON.stringify(value)}`);
  bytes.copy(buffer, offset, 0, Math.min(bytes.length, length));
}

function writeOctal(buffer, offset, length, value) {
  const text = value.toString(8).padStart(length - 1, '0');
  if (text.length > length - 1) throw new Error(`tar numeric field overflow: ${value}`);
  writeText(buffer, offset, text, length - 1);
  buffer[offset + length - 1] = 0;
}

function makeHeader({
  name = '',
  prefix = '',
  type = '0',
  mode = 0o644,
  uid = 0,
  gid = 0,
  size = 0,
  mtime = 0,
  linkname = '',
  magic = 'ustar\0',
  version = '00',
} = {}) {
  const header = Buffer.alloc(512, 0);
  writeText(header, 0, name, 100);
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, uid);
  writeOctal(header, 116, 8, gid);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, mtime);
  header.fill(0x20, 148, 156);
  writeText(header, 156, type, 1);
  writeText(header, 157, linkname, 100);
  writeText(header, 257, magic, 6);
  writeText(header, 263, version, 2);
  writeText(header, 265, 'root', 32);
  writeText(header, 297, 'root', 32);
  writeOctal(header, 329, 8, 0);
  writeOctal(header, 337, 8, 0);
  writeText(header, 345, prefix, 155);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  writeText(header, 148, `${checksum.toString(8).padStart(6, '0')}\0 `, 8);
  return header;
}

function padBlock(content) {
  if (content.length === 0) return Buffer.alloc(0);
  const padded = Buffer.alloc(Math.ceil(content.length / 512) * 512, 0);
  content.copy(padded);
  return padded;
}

function paxRecord(key, value) {
  let length = 0;
  for (;;) {
    const record = `${length} ${key}=${value}\n`;
    const size = Buffer.byteLength(record, 'utf8');
    if (size === length) return record;
    length = size;
  }
}

function buildTar(entries, options = {}) {
  const chunks = [];
  for (const entry of entries) {
    if (entry.pax !== undefined) {
      const data = Buffer.from(
        Object.entries(entry.pax).map(([key, value]) => paxRecord(key, String(value))).join(''),
        'utf8',
      );
      chunks.push(makeHeader({ name: entry.paxHeaderName ?? 'PaxHeaders/entry', type: 'x', size: data.length }));
      chunks.push(padBlock(data));
    }
    if (entry.gnuLongName !== undefined) {
      const data = Buffer.from(`${entry.gnuLongName}\0`, 'utf8');
      chunks.push(makeHeader({ name: '././@LongLink', type: 'L', size: data.length }));
      chunks.push(padBlock(data));
    }
    if (entry.gnuLongLink !== undefined) {
      const data = Buffer.from(`${entry.gnuLongLink}\0`, 'utf8');
      chunks.push(makeHeader({ name: '././@LongLink', type: 'K', size: data.length }));
      chunks.push(padBlock(data));
    }
    const content = entry.content === undefined ? Buffer.alloc(0) : Buffer.from(entry.content, 'utf8');
    chunks.push(makeHeader({
      name: entry.name ?? '',
      prefix: entry.prefix ?? '',
      type: entry.type ?? '0',
      mode: entry.mode ?? 0o644,
      size: entry.size ?? content.length,
      linkname: entry.linkname ?? '',
      magic: entry.magic ?? 'ustar\0',
      version: entry.version ?? '00',
    }));
    if (content.length > 0) chunks.push(padBlock(content));
  }
  if (options.terminate !== false) {
    chunks.push(Buffer.alloc((options.trailingZeroBlocks ?? 2) * 512, 0));
  }
  return Buffer.concat(chunks);
}

function writeTgz(directory, name, tarBuffer, gzipOptions = {}) {
  const file = path.join(directory, name);
  fs.writeFileSync(file, gzipSync(tarBuffer, gzipOptions));
  return file;
}

function writeRaw(directory, name, buffer) {
  const file = path.join(directory, name);
  fs.writeFileSync(file, buffer);
  return file;
}

function fileEntries(paths) {
  return paths.map((entryPath) => ({
    path: entryPath,
    size: 0,
    sha256: '0'.repeat(64),
  }));
}

test('inspectTarball: sorted manifest, POSIX normalization, sizes, hashes and directories', (t) => {
  const directory = tempDir(t);
  const entries = [
    { name: 'package/src//b.js', content: 'export const b = 2;\n' },
    { name: 'package/./src/a.js', content: 'export const a = 1;\n' },
    { name: 'package/README.md', content: 'hello\n' },
    { name: 'package/src/', type: '5' },
    { name: 'package/docs/guide.md', content: 'guide' },
  ];
  const file = writeTgz(directory, 'valid.tgz', buildTar(entries));
  const result = inspectTarball(file);
  assert.equal(result.ok, true, JSON.stringify(result.violations));
  assert.deepEqual(result.violations, []);
  assert.deepEqual(result.files.map((entry) => entry.path), ['README.md', 'docs/guide.md', 'src/a.js', 'src/b.js']);
  assert.deepEqual(result.directories, ['src']);
  const readme = result.files.find((entry) => entry.path === 'README.md');
  assert.deepEqual(readme, {
    path: 'README.md',
    size: 6,
    sha256: '5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03',
  });
  const sourceA = result.files.find((entry) => entry.path === 'src/a.js');
  assert.equal(sourceA.size, Buffer.byteLength('export const a = 1;\n'));
  assert.equal(sourceA.sha256, sha256('export const a = 1;\n'));
  const expectedTotal = Buffer.byteLength('export const b = 2;\n')
    + Buffer.byteLength('export const a = 1;\n')
    + Buffer.byteLength('hello\n')
    + Buffer.byteLength('guide');
  assert.equal(result.totalBytes, expectedTotal);
  // Reversing archive order and changing gzip level must not change hashes.
  const other = inspectTarball(writeTgz(directory, 'reversed.tgz', buildTar([...entries].reverse()), { level: 1 }));
  assert.equal(other.ok, true, JSON.stringify(other.violations));
  assert.deepEqual(other.files, result.files);
});

test('inspectTarball: supports ustar prefixes, PAX path/size metadata and GNU long names', (t) => {
  const directory = tempDir(t);
  const paxPath = `package/src/${'p'.repeat(60)}/${'q'.repeat(60)}/pax.js`;
  const paxSizeBody = 'pax size override body';
  const paxTar = buildTar([
    { name: 'package/placeholder.js', content: 'pax path body', pax: { path: paxPath } },
    {
      name: 'package/pax-size.txt',
      content: paxSizeBody,
      size: 0,
      pax: { size: String(Buffer.byteLength(paxSizeBody)) },
    },
    { name: 'prefix-name.js', prefix: 'package/src', content: 'prefix body' },
    { name: 'package/after.txt', content: 'after' },
  ]);
  const paxResult = inspectTarball(writeTgz(directory, 'pax.tgz', paxTar));
  assert.equal(paxResult.ok, true, JSON.stringify(paxResult.violations));
  const paxRelative = `src/${'p'.repeat(60)}/${'q'.repeat(60)}/pax.js`;
  assert.deepEqual(paxResult.files.map((file) => file.path), [
    'after.txt',
    'pax-size.txt',
    paxRelative,
    'src/prefix-name.js',
  ]);
  const paxEntry = paxResult.files.find((file) => file.path === paxRelative);
  assert.equal(paxEntry.sha256, sha256('pax path body'));
  const paxSizeEntry = paxResult.files.find((file) => file.path === 'pax-size.txt');
  assert.equal(paxSizeEntry.size, Buffer.byteLength(paxSizeBody));
  assert.equal(paxSizeEntry.sha256, sha256(paxSizeBody));
  assert.equal(paxResult.files.find((file) => file.path === 'src/prefix-name.js').sha256, sha256('prefix body'));

  const gnuName = `package/src/${'g'.repeat(120)}/gnu-long-file.js`;
  const gnuResult = inspectTarball(writeTgz(directory, 'gnu.tgz', buildTar([
    { name: 'package/placeholder', content: 'gnu body', gnuLongName: gnuName },
    { name: 'package/after-gnu.txt', content: 'after' },
  ])));
  assert.equal(gnuResult.ok, true, JSON.stringify(gnuResult.violations));
  assert.deepEqual(gnuResult.files.map((file) => file.path), [
    'after-gnu.txt',
    `src/${'g'.repeat(120)}/gnu-long-file.js`,
  ]);
  assert.equal(gnuResult.files.find((file) => file.path.includes('gnu-long-file')).sha256, sha256('gnu body'));
});

test('inspectTarball: rejects absolute paths, traversal, backslash tricks and control characters', (t) => {
  const directory = tempDir(t);
  const unsafeNames = [
    '/etc/passwd',
    'C:\\Windows\\win.ini',
    '\\\\server\\share\\file.txt',
    'package/../../outside.txt',
    'package/src/../outside.txt',
    'package/..\\outside.txt',
    'package/line\nbreak.txt',
    'package/C:/Windows/win.ini',
  ];
  const tar = buildTar([
    { name: 'package/src/safe.js', content: 'safe' },
    ...unsafeNames.map((name, index) => ({ name, content: `bad-${index}` })),
  ]);
  const result = inspectTarball(writeTgz(directory, 'unsafe.tgz', tar));
  assert.equal(result.ok, false);
  assert.deepEqual(result.files.map((file) => file.path), ['src/safe.js']);
  const unsafe = result.violations.filter((violation) => violation.code === 'unsafe-path');
  assert.equal(unsafe.length, unsafeNames.length, JSON.stringify(result.violations));
  assert.ok(result.violations.every((violation) => violation.code === 'unsafe-path'));
  assert.ok(result.files.every((file) => !file.path.startsWith('/') && !file.path.includes('..')));
});

test('inspectTarball: treats symlinks, hardlinks, devices and FIFOs as violations', (t) => {
  const directory = tempDir(t);
  const tar = buildTar([
    { name: 'package/src/ok.js', content: 'ok' },
    { name: 'package/symlink', type: '2', linkname: '/etc/passwd' },
    { name: 'package/hardlink', type: '1', linkname: 'package/src/ok.js' },
    { name: 'package/dev-char', type: '3' },
    { name: 'package/dev-block', type: '4' },
    { name: 'package/fifo', type: '6' },
  ]);
  const result = inspectTarball(writeTgz(directory, 'links.tgz', tar));
  assert.equal(result.ok, false);
  assert.deepEqual(result.files.map((file) => file.path), ['src/ok.js']);
  assert.deepEqual(result.directories, []);
  assert.deepEqual(result.violations.map((violation) => `${violation.code}:${violation.path}`), [
    'symlink:symlink',
    'hardlink:hardlink',
    'special-file:dev-char',
    'special-file:dev-block',
    'special-file:fifo',
  ]);
  assert.equal(result.violations[0].target, '/etc/passwd');
  assert.equal(result.violations[1].target, 'package/src/ok.js');
});

test('inspectTarball: rejects duplicate normalized entry paths', (t) => {
  const directory = tempDir(t);
  const tar = buildTar([
    { name: 'package/src/a.txt', content: 'first' },
    { name: 'package/src/./a.txt', content: 'second' },
    { name: 'package/src//b.txt', content: 'b1' },
    { name: 'package/src/b.txt', content: 'b2' },
    { name: 'package/src/dir/', type: '5' },
    { name: 'package/src/dir', type: '5' },
  ]);
  const result = inspectTarball(writeTgz(directory, 'duplicates.tgz', tar));
  assert.equal(result.ok, false);
  assert.deepEqual(result.files.map((file) => file.path), ['src/a.txt', 'src/b.txt']);
  assert.deepEqual(result.directories, ['src/dir']);
  assert.equal(result.files.find((file) => file.path === 'src/a.txt').sha256, sha256('first'));
  assert.equal(result.files.find((file) => file.path === 'src/b.txt').sha256, sha256('b1'));
  assert.deepEqual(result.violations.map((violation) => `${violation.code}:${violation.path}`), [
    'duplicate-path:src/a.txt',
    'duplicate-path:src/b.txt',
    'duplicate-path:src/dir',
  ]);
});

test('inspectTarball: rejects bad tar checksums and malformed PAX records', (t) => {
  const directory = tempDir(t);
  const corrupted = Buffer.from(buildTar([{ name: 'package/a.txt', content: 'a' }]));
  corrupted[148] = corrupted[148] === 0x30 ? 0x31 : 0x30;
  const checksumResult = inspectTarball(writeTgz(directory, 'bad-checksum.tgz', corrupted));
  assert.equal(checksumResult.ok, false);
  assert.equal(checksumResult.violations[0].code, 'bad-checksum');
  assert.deepEqual(checksumResult.files, []);

  const paxData = Buffer.from('not-a-pax-record', 'utf8');
  const malformedPax = Buffer.concat([
    makeHeader({ name: 'PaxHeaders/entry', type: 'x', size: paxData.length }),
    padBlock(paxData),
    makeHeader({ name: 'package/a.txt', size: 1 }),
    padBlock(Buffer.from('a')),
    Buffer.alloc(1024, 0),
  ]);
  const paxResult = inspectTarball(writeTgz(directory, 'bad-pax.tgz', malformedPax));
  assert.equal(paxResult.ok, false);
  assert.equal(paxResult.violations[0].code, 'malformed-pax');
  assert.deepEqual(paxResult.files, []);
});

test('inspectTarball: guards truncated, empty and malformed gzip/tar archives', (t) => {
  const directory = tempDir(t);
  const content = 'x'.repeat(1024);
  const validTar = buildTar([{ name: 'package/src/a.txt', content }]);
  const validGzip = gzipSync(validTar);
  const cases = [
    ['partial-header.tgz', gzipSync(validTar.subarray(0, 300)), 'truncated-archive'],
    ['missing-end.tgz', gzipSync(buildTar([{ name: 'package/src/a.txt', content }], { terminate: false })), 'truncated-archive'],
    ['truncated-data.tgz', gzipSync(validTar.subarray(0, 512 + 100)), 'truncated-archive'],
    ['truncated-gzip.tgz', validGzip.subarray(0, Math.max(2, Math.floor(validGzip.length / 2))), 'malformed-gzip'],
    ['not-gzip.tgz', Buffer.from('this is not gzip', 'utf8'), 'malformed-gzip'],
    ['empty.tgz', gzipSync(Buffer.alloc(1024, 0)), 'empty-archive'],
    ['after-end.tgz', gzipSync(Buffer.concat([
      buildTar([{ name: 'package/a.txt', content: 'a' }]),
      Buffer.from('junk', 'utf8'),
    ])), 'malformed-tar'],
  ];
  for (const [name, buffer, code] of cases) {
    const result = inspectTarball(writeRaw(directory, name, buffer));
    assert.equal(result.ok, false, name);
    assert.ok(result.violations.some((violation) => violation.code === code), `${name}: ${JSON.stringify(result.violations)}`);
  }
});

test('whitelist: accepts declared files and directories, wildcard segments and always-shipped metadata', () => {
  const patterns = [
    'src',
    'cordis.patch.yml',
    'locale/*.json',
    'icon.svg',
    'icon-180.png',
    'README.md',
    'README.zh.md',
    'docs',
    'LICENSE',
    'THIRD_PARTY_NOTICES.md',
    'screenshots.json',
  ];
  const declarations = parseFilesWhitelist(patterns);
  const files = fileEntries([
    'src/host/index.js',
    'cordis.patch.yml',
    'locale/en.json',
    'locale/zh.json',
    'icon.svg',
    'icon-180.png',
    'README.md',
    'README.zh.md',
    'README.de.md',
    'LICENSE',
    'LICENCE',
    'THIRD_PARTY_NOTICES.md',
    'screenshots.json',
    'package.json',
    'docs/README.md',
    'docs/screenshots/action-card-before.png',
  ]);
  const directories = ['src', 'src/host', 'locale', 'docs', 'docs/screenshots'];
  const result = verifyFileList({ files, directories, declarations });
  assert.deepEqual(result.violations, []);
  assert.equal(result.declarations.length, patterns.length);
  assert.ok(result.declarations.every((declaration) => declaration.matches > 0));
});

test('whitelist: rejects unexpected files, directories, literal file descendants and unmatched declarations', () => {
  const declarations = parseFilesWhitelist(['src', 'icon.svg', 'locale/*.json', 'docs']);
  const files = fileEntries(['src/a.js', 'icon.svg', 'locale/en.json', 'docs/guide.md', 'secret.txt', 'icon.svg/evil.js']);
  const directories = ['src', 'docs', 'extra', 'icon.svg'];
  const result = verifyFileList({ files, directories, declarations });
  assert.deepEqual(result.violations.map((violation) => `${violation.code}:${violation.path}`).sort(), [
    'unexpected-directory:extra',
    'unexpected-directory:icon.svg',
    'unexpected-file:icon.svg/evil.js',
    'unexpected-file:secret.txt',
  ].sort());
  assert.ok(result.declarations.every((declaration) => declaration.matches > 0));

  const unmatched = verifyFileList({
    files: fileEntries(['src/a.js']),
    directories: [],
    declarations: parseFilesWhitelist(['src', 'icon.svg', 'locale/*.json', 'docs']),
  });
  assert.deepEqual(unmatched.violations.map((violation) => `${violation.code}:${violation.path}`), [
    'unmatched-declaration:icon.svg',
    'unmatched-declaration:locale/*.json',
    'unmatched-declaration:docs',
  ]);

  const directoryOnly = verifyFileList({
    files: [],
    directories: ['docs', 'docs/verification'],
    declarations: parseFilesWhitelist(['docs']),
  });
  assert.deepEqual(directoryOnly.violations, []);
  assert.deepEqual(directoryOnly.declarations, [{ pattern: 'docs', matches: 2 }]);
});

test('whitelist: fails clearly on unsupported pattern syntax and invalid declarations', (t) => {
  const unsupported = [
    'src/**/*.js',
    'src/*.js?',
    'src/[ab].js',
    '!src/secret',
    '{src,docs}',
    'src\\*.js',
    '/src',
    '../src',
    'src/',
    'src//a',
    'src/./a',
    'src/(a|b)',
    '',
  ];
  for (const pattern of unsupported) {
    assert.throws(
      () => parseFilesWhitelist([pattern]),
      (error) => error instanceof WhitelistError && error.code === 'unsupported-pattern' && error.pattern === pattern,
      pattern,
    );
  }
  assert.throws(
    () => parseFilesWhitelist('src'),
    (error) => error instanceof WhitelistError && error.code === 'invalid-whitelist',
  );
  assert.throws(
    () => parseFilesWhitelist([42]),
    (error) => error instanceof WhitelistError && error.code === 'invalid-whitelist',
  );

  const directory = tempDir(t);
  const tarball = writeTgz(directory, 'unsupported.tgz', buildTar([{ name: 'package/src/a.js', content: 'x' }]));
  const result = verifyTarball(tarball, { files: ['src/**'] });
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((violation) => violation.code === 'unsupported-pattern'));
  assert.deepEqual(result.files.map((file) => file.path), ['src/a.js']);
});

test('always-shipped exceptions stay narrow and root-only', () => {
  assert.deepEqual([...ALWAYS_SHIPPED_PATTERNS], ['package.json', 'README*', 'LICENSE*', 'LICENCE*']);
  for (const name of [
    'package.json',
    'README',
    'README.md',
    'README.zh.md',
    'readme.md',
    'LICENSE',
    'LICENSE.txt',
    'license',
    'LICENCE',
    'licence.md',
  ]) {
    assert.equal(isAlwaysShipped(name), true, name);
  }
  for (const name of [
    'THIRD_PARTY_NOTICES.md',
    'screenshots.json',
    'CHANGELOG.md',
    'COPYING',
    'package.json.bak',
    'docs/README.md',
    'src/package.json',
    'notice.txt',
  ]) {
    assert.equal(isAlwaysShipped(name), false, name);
  }

  const files = fileEntries([
    'src/a.js',
    'package.json',
    'README.md',
    'README.zh.md',
    'LICENSE',
    'LICENCE',
    'readme.md',
    'THIRD_PARTY_NOTICES.md',
    'screenshots.json',
    'CHANGELOG.md',
    'docs/README.md',
  ]);
  const undeclared = verifyFileList({
    files,
    directories: [],
    declarations: parseFilesWhitelist(['src']),
  });
  assert.deepEqual(undeclared.violations.map((violation) => `${violation.code}:${violation.path}`), [
    'unexpected-file:CHANGELOG.md',
    'unexpected-file:THIRD_PARTY_NOTICES.md',
    'unexpected-file:docs/README.md',
    'unexpected-file:screenshots.json',
  ]);

  const declared = verifyFileList({
    files: fileEntries([
      'src/a.js',
      'package.json',
      'README.zh.md',
      'LICENSE',
      'THIRD_PARTY_NOTICES.md',
      'screenshots.json',
      'locale/zh.json',
    ]),
    directories: [],
    declarations: parseFilesWhitelist([
      'src',
      'README.zh.md',
      'LICENSE',
      'THIRD_PARTY_NOTICES.md',
      'screenshots.json',
      'locale/*.json',
    ]),
  });
  assert.deepEqual(declared.violations, []);
});

test('defense-in-depth: denies tools/tests/.tmp/.git/node_modules, tarballs, logs and credentials even when declared', () => {
  const declarations = parseFilesWhitelist([
    'tools',
    'tests',
    '.tmp',
    '.git',
    'src',
    'node_modules',
    'release.tgz',
    'logs',
    'debug.log',
    '.env',
    '.env.local',
    '.npmrc',
    'certs',
    'id_rsa',
    'sub',
  ]);
  const deniedFiles = [
    'tools/pack/verify-pack.mjs',
    'tests/tools-pack.test.mjs',
    '.tmp/out.txt',
    '.git/config',
    'src/node_modules/left-pad/index.js',
    'node_modules/foo/index.js',
    'release.tgz',
    'logs/app.txt',
    'debug.log',
    '.env',
    '.env.local',
    '.npmrc',
    'certs/server.key',
    'certs/cert.pem',
    'id_rsa',
    'src/credentials.json',
    'sub/.ssh/id_ed25519',
    'LICENSE.key',
  ];
  const deniedDirectories = ['tools', 'tests', '.tmp', '.git', 'src/node_modules', 'node_modules', 'logs'];
  const result = verifyFileList({
    files: fileEntries(deniedFiles),
    directories: deniedDirectories,
    declarations,
  });
  assert.deepEqual(
    result.violations.map((violation) => `${violation.code}:${violation.path}`).sort(),
    [
      ...deniedFiles.map((entryPath) => `denied-path:${entryPath}`),
      ...deniedDirectories.map((entryPath) => `denied-path:${entryPath}`),
    ].sort(),
  );
  assert.ok(result.declarations.every((declaration) => declaration.matches > 0));

  const safe = verifyFileList({
    files: fileEntries([
      'package.json',
      'README.md',
      'README.zh.md',
      'LICENSE',
      'THIRD_PARTY_NOTICES.md',
      'screenshots.json',
      'src/host/index.js',
      'src/prompts/README.md',
      'docs/README.md',
      'docs/screenshots/action-card-before.png',
      'locale/zh.json',
      'icon.svg',
      'cordis.patch.yml',
    ]),
    directories: ['src', 'src/host', 'src/prompts', 'docs', 'docs/screenshots', 'locale'],
    declarations: parseFilesWhitelist([
      'src',
      'docs',
      'locale/*.json',
      'icon.svg',
      'README.md',
      'README.zh.md',
      'LICENSE',
      'THIRD_PARTY_NOTICES.md',
      'screenshots.json',
      'cordis.patch.yml',
    ]),
  });
  assert.deepEqual(safe.violations, []);
});

test('packFresh: unique output under .tmp/pack-verify, no lifecycle scripts, exactly one fresh tarball', (t) => {
  const root = tempDir(t, 'bt-pack-fixture-');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'index.js'), 'export const value = 1;\n');
  fs.writeFileSync(path.join(root, 'marker.cjs'), "require('node:fs').writeFileSync(process.argv[2], 'ran');\n");
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'bt-pack-fixture',
    version: '1.0.0',
    files: ['src'],
    scripts: {
      prepack: 'node marker.cjs prepack.marker',
      prepare: 'node marker.cjs prepare.marker',
      postpack: 'node marker.cjs postpack.marker',
    },
  }, null, 2));

  const first = packFresh({ root });
  const second = packFresh({ root });
  assert.notEqual(first.directory, second.directory);
  assert.notEqual(first.tarball, second.tarball);
  const packParent = path.join(root, '.tmp', 'pack-verify');
  assert.equal(path.dirname(first.directory), packParent);
  assert.equal(path.dirname(second.directory), packParent);
  assert.ok(path.basename(first.directory).startsWith('run-'));
  assert.ok(fs.existsSync(first.tarball));
  assert.ok(fs.existsSync(second.tarball));
  assert.ok(first.tarball.endsWith('.tgz'));
  for (const marker of ['prepack.marker', 'prepare.marker', 'postpack.marker']) {
    assert.equal(fs.existsSync(path.join(root, marker)), false, `${marker} must not be created by lifecycle scripts`);
  }
  assert.deepEqual(fs.readdirSync(root).filter((name) => name.endsWith('.tgz')), []);
  assert.equal(typeof first.stdout, 'string');
  assert.equal(typeof first.stderr, 'string');
  const inspected = inspectTarball(first.tarball);
  assert.equal(inspected.ok, true, JSON.stringify(inspected.violations));
  assert.deepEqual(inspected.files.map((file) => file.path), ['package.json', 'src/index.js']);
  const verified = verifyTarball(first.tarball, { root });
  assert.equal(verified.ok, true, JSON.stringify(verified.violations));
});

test('CLI: fresh pack verification prints manifest and summary only, leaves tarball under .tmp, and --tarball re-verifies without packing', (t) => {
  const packRoot = path.join(REPO_ROOT, '.tmp', 'pack-verify');
  const listPackDirectories = () => {
    if (!fs.existsSync(packRoot)) return [];
    return fs.readdirSync(packRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  };
  const directoriesBefore = new Set(listPackDirectories());
  const rootTarballsBefore = fs.readdirSync(REPO_ROOT).filter((name) => name.toLowerCase().endsWith('.tgz')).sort();

  const run = spawnSync(process.execPath, [CLI], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, '');
  const newDirectories = listPackDirectories().filter((name) => !directoriesBefore.has(name));
  t.after(() => {
    for (const name of newDirectories) {
      fs.rmSync(path.join(packRoot, name), { recursive: true, force: true });
    }
  });
  assert.equal(newDirectories.length, 1, `expected one new run directory, got ${newDirectories.join(', ')}`);
  const generatedDirectory = path.join(packRoot, newDirectories[0]);
  const tarballNames = fs.readdirSync(generatedDirectory).filter((name) => name.toLowerCase().endsWith('.tgz'));
  assert.equal(tarballNames.length, 1);
  const tarball = path.join(generatedDirectory, tarballNames[0]);
  assert.deepEqual(
    fs.readdirSync(REPO_ROOT).filter((name) => name.toLowerCase().endsWith('.tgz')).sort(),
    rootTarballsBefore,
    'CLI must not leave a tarball in the repository root',
  );

  const result = verifyTarball(tarball);
  assert.equal(result.ok, true, JSON.stringify(result.violations));
  assert.ok(result.files.length > 0);
  const lines = run.stdout.split(/\r?\n/);
  assert.equal(lines.at(-1), '');
  const summary = lines[lines.length - 2];
  assert.equal(
    summary,
    `verified: ${result.files.length} files, ${result.totalBytes} bytes, ${result.declarations.length} declarations`,
  );
  const manifestLines = lines.slice(0, -2);
  assert.equal(manifestLines.length, result.files.length);
  for (let index = 0; index < manifestLines.length; index += 1) {
    const file = result.files[index];
    assert.equal(manifestLines[index], `${file.sha256}  ${file.path}`);
  }
  assert.match(manifestLines[0], /^[0-9a-f]{64}  /);
  const paths = result.files.map((file) => file.path);
  assert.deepEqual(paths, [...paths].sort());
  for (const expected of [
    'package.json',
    'README.md',
    'README.zh.md',
    'LICENSE',
    'THIRD_PARTY_NOTICES.md',
    'screenshots.json',
    'src/host/index.js',
    'src/client/client.js',
    'docs/usage.md',
    'locale/en.json',
    'icon.svg',
    'cordis.patch.yml',
  ]) {
    assert.ok(paths.includes(expected), `missing ${expected}`);
  }
  for (const forbiddenPrefix of ['tools/', 'tests/', '.tmp/', '.git/']) {
    assert.ok(!paths.some((entryPath) => entryPath.startsWith(forbiddenPrefix)), `unexpected ${forbiddenPrefix}`);
  }
  assert.ok(!paths.some((entryPath) => entryPath.includes('node_modules/')));
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(result.declarations.length, manifest.files.length);
  assert.ok(result.declarations.every((declaration) => declaration.matches > 0));

  // --tarball must inspect only: removing PATH entirely still succeeds and no
  // fresh pack directory is created.
  const noPathEnv = { ...process.env, PATH: '', Path: '', path: '' };
  const explicit = spawnSync(process.execPath, [CLI, '--tarball', tarball], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: noPathEnv,
  });
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(explicit.stderr, '');
  assert.equal(explicit.stdout, run.stdout);
  assert.deepEqual(listPackDirectories().sort(), [...directoriesBefore, ...newDirectories].sort());
});

test('CLI: contract violations exit 1 with empty stdout and structured diagnostics on stderr', (t) => {
  const directory = tempDir(t);
  const badTarball = writeTgz(directory, 'bad.tgz', buildTar([
    { name: 'package/package.json', content: '{}' },
    { name: 'package/escape/../../outside.txt', content: 'x' },
    { name: 'package/link', type: '2', linkname: '/etc/passwd' },
    { name: 'package/tools/leak.mjs', content: 'x' },
  ]));
  const run = spawnSync(process.execPath, [CLI, '--tarball', badTarball], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.stdout, '');
  assert.match(run.stderr, /contract violation/);
  assert.match(run.stderr, /\[unsafe-path\]/);
  assert.match(run.stderr, /\[symlink\]/);
  assert.match(run.stderr, /\[denied-path\]/);
  assert.match(run.stderr, /tools\/leak\.mjs/);

  const unexpected = writeTgz(directory, 'unexpected.tgz', buildTar([
    { name: 'package/package.json', content: '{}' },
    { name: 'package/extra.txt', content: 'x' },
  ]));
  const unexpectedRun = spawnSync(process.execPath, [CLI, '--tarball', unexpected], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(unexpectedRun.status, 1, unexpectedRun.stderr);
  assert.equal(unexpectedRun.stdout, '');
  assert.match(unexpectedRun.stderr, /\[unexpected-file\].*extra\.txt/);

  const notGzip = writeRaw(directory, 'not-gzip.tgz', Buffer.from('not gzip data', 'utf8'));
  const malformedRun = spawnSync(process.execPath, [CLI, '--tarball', notGzip], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(malformedRun.status, 1, malformedRun.stderr);
  assert.equal(malformedRun.stdout, '');
  assert.match(malformedRun.stderr, /\[malformed-gzip\]/);
});

test('CLI: invocation and environment failures exit 2 with diagnostics only on stderr', (t) => {
  const directory = tempDir(t);
  const missing = path.join(directory, 'missing.tgz');
  const cases = [
    ['--bogus'],
    ['extra'],
    ['--tarball'],
    ['--tarball='],
    ['--tarball', missing],
    ['--tarball', 'a.tgz', '--tarball', 'b.tgz'],
    ['--tarball', 'a.tgz', 'extra'],
  ];
  for (const args of cases) {
    const run = spawnSync(process.execPath, [CLI, ...args], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.equal(run.status, 2, `${args.join(' ')} -> ${run.status} ${run.stderr}`);
    assert.equal(run.stdout, '', `${args.join(' ')} wrote to stdout`);
    assert.match(run.stderr, /verify-pack:/, args.join(' '));
  }
  const help = spawnSync(process.execPath, [CLI, '--help'], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /^Usage:/);
  assert.equal(help.stderr, '');
});

test('verifyTarball: uses the repository file/directory type for literal declarations and returns sorted manifest', (t) => {
  const root = tempDir(t, 'bt-pack-root-');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'a.js'), 'export {};\n');
  fs.writeFileSync(path.join(root, 'icon.svg'), '<svg/>');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ files: ['src', 'icon.svg'] }, null, 2));
  const tarball = writeTgz(root, 'fixture.tgz', buildTar([
    { name: 'package/icon.svg', content: '<svg/>' },
    { name: 'package/src/a.js', content: 'export {};\n' },
    { name: 'package/icon.svg/evil.js', content: 'evil' },
    { name: 'package/src/', type: '5' },
  ]));
  const result = verifyTarball(tarball, { root });
  assert.equal(result.ok, false);
  assert.deepEqual(result.files.map((file) => file.path), ['icon.svg', 'icon.svg/evil.js', 'src/a.js']);
  assert.deepEqual(result.directories, ['src']);
  assert.deepEqual(result.violations.map((violation) => `${violation.code}:${violation.path}`), [
    'unexpected-file:icon.svg/evil.js',
  ]);
  assert.deepEqual(result.declarations, [
    { pattern: 'src', matches: 2 },
    { pattern: 'icon.svg', matches: 1 },
  ]);
});

test('packFresh reports the missing-pnpm environment failure as PackError', (t) => {
  const root = tempDir(t, 'bt-pack-nopnpm-');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'bt-pack-nopnpm', version: '1.0.0', files: [] }));
  assert.throws(
    () => packFresh({ root, pnpm: path.join(root, 'missing-pnpm.cmd') }),
    (error) => error instanceof PackError && error.code === 'pnpm-not-found',
  );
});

test('packFresh fails when pnpm exits cleanly without producing exactly one tarball', (t) => {
  const root = tempDir(t, 'bt-pack-empty-');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'bt-pack-empty', version: '1.0.0', files: [] }));
  const bin = tempDir(t, 'bt-pack-bin-');
  let fakePnpm;
  if (process.platform === 'win32') {
    fakePnpm = path.join(bin, 'fake-pnpm.cmd');
    fs.writeFileSync(fakePnpm, '@echo off\r\nexit /b 0\r\n');
  } else {
    fakePnpm = path.join(bin, 'fake-pnpm');
    fs.writeFileSync(fakePnpm, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(fakePnpm, 0o755);
  }
  assert.throws(
    () => packFresh({ root, pnpm: fakePnpm }),
    (error) => error instanceof PackError && error.code === 'unexpected-pack-output',
  );
  const packParent = path.join(root, '.tmp', 'pack-verify');
  assert.ok(fs.readdirSync(packParent).some((name) => name.startsWith('run-')));
});
