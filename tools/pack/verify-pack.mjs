#!/usr/bin/env node
// Verify a release package tarball without extracting it.
//
// Default: create a fresh pnpm tarball under .tmp/pack-verify/ and verify it.
// --tarball <path>: verify an existing tarball against package.json "files".
//
// Exit codes: 0 clean, 1 contract violation, 2 invocation/environment failure.
//
// verifyTarball() returns:
//   { tarball, files: [{ path, size, sha256 }], directories: [path],
//     violations: [{ code, path, message, target? }], ok, totalBytes,
//     declarations: [{ pattern, matches }] }
// Paths are package-relative POSIX paths (pnpm's "package/" wrapper is
// stripped) sorted by code-unit order. Inspect-only archive defects, safety
// denials and whitelist mismatches are returned as violations; I/O and
// package.json syntax errors throw so the CLI can report exit code 2.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isMain } from '../lib/entry.mjs';
import {
  ALWAYS_SHIPPED_PATTERNS,
  WhitelistError,
  deniedPathReason,
  isAlwaysShipped,
  parseFilesWhitelist,
  verifyFileList,
} from '../lib/files.mjs';
import { PackError, packFresh } from '../lib/pack.mjs';
import { repoRoot } from '../lib/paths.mjs';
import { inspectTarBuffer, inspectTarball, sha256Hex } from '../lib/tar.mjs';

const USAGE = [
  'Usage: node tools/pack/verify-pack.mjs [--tarball <path>]',
  '  Without --tarball, packs the repository with pnpm into .tmp/pack-verify/.',
].join('\n');

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliUsageError';
  }
}

/**
 * Inspect a tarball and verify its file list against package.json "files".
 * Returns sorted files, directories, structured violations, and declaration
 * match counts. Archive defects and whitelist failures are returned as
 * violations; file-system/manifest read errors throw.
 */
export function verifyTarball(tarballPath, options = {}) {
  const root = resolve(options.root ?? repoRoot);
  const inspection = inspectTarball(tarballPath);
  let declarations = null;
  let whitelistViolations = [];
  let checkedDeclarations = [];

  try {
    let patterns = options.files;
    if (patterns === undefined) {
      const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
      if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
        throw new WhitelistError('invalid-whitelist', 'package.json must contain a JSON object with a "files" array');
      }
      patterns = manifest.files;
    }
    declarations = parseFilesWhitelist(patterns);
  } catch (error) {
    if (!(error instanceof WhitelistError)) throw error;
    whitelistViolations = [{
      code: error.code,
      path: error.pattern ?? 'package.json',
      message: error.message,
    }];
  }

  if (declarations !== null) {
    const checked = verifyFileList({
      files: inspection.files,
      directories: inspection.directories,
      declarations,
      root,
    });
    whitelistViolations = checked.violations;
    checkedDeclarations = checked.declarations;
  }

  const violations = [...inspection.violations, ...whitelistViolations];
  return {
    tarball: inspection.tarball,
    files: inspection.files,
    directories: inspection.directories,
    violations,
    ok: violations.length === 0,
    totalBytes: inspection.totalBytes,
    declarations: checkedDeclarations,
  };
}

function parseCli(argv) {
  let tarball;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--help' || token === '-h') return { help: true };
    if (token === '--tarball') {
      if (tarball !== undefined) throw new CliUsageError('--tarball may only be given once');
      const value = argv[index + 1];
      if (value === undefined || value === '' || value.startsWith('--')) {
        throw new CliUsageError('--tarball requires a file path');
      }
      tarball = value;
      index += 1;
      continue;
    }
    if (token.startsWith('--tarball=')) {
      if (tarball !== undefined) throw new CliUsageError('--tarball may only be given once');
      const value = token.slice('--tarball='.length);
      if (value === '') throw new CliUsageError('--tarball requires a file path');
      tarball = value;
      continue;
    }
    throw new CliUsageError(`unknown argument: ${token}`);
  }
  return { help: false, tarball };
}

function formatViolations(result) {
  const plural = result.violations.length === 1 ? '' : 's';
  const lines = [`verify-pack: ${result.violations.length} contract violation${plural}`];
  for (const violation of result.violations) {
    const where = violation.path === null || violation.path === undefined
      ? '(archive)'
      : JSON.stringify(violation.path);
    lines.push(`  [${violation.code}] ${where}: ${violation.message}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Run the CLI. Returns the process exit code and writes diagnostics only to
 * stderr; stdout contains manifest lines plus one summary line only on success.
 */
export function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  let options;
  try {
    options = parseCli(argv);
  } catch (error) {
    io.stderr.write(`verify-pack: ${error.message}\n${USAGE}\n`);
    return 2;
  }
  if (options.help) {
    io.stdout.write(`${USAGE}\n`);
    return 0;
  }
  try {
    const tarballPath = options.tarball === undefined
      ? packFresh({ root: repoRoot }).tarball
      : resolve(options.tarball);
    const result = verifyTarball(tarballPath, { root: repoRoot });
    if (!result.ok) {
      io.stderr.write(formatViolations(result));
      return 1;
    }
    const lines = result.files.map((file) => `${file.sha256}  ${file.path}`);
    lines.push(`verified: ${result.files.length} files, ${result.totalBytes} bytes, ${result.declarations.length} declarations`);
    io.stdout.write(`${lines.join('\n')}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr.write(`verify-pack: ${message}\n`);
    return 2;
  }
}

export {
  ALWAYS_SHIPPED_PATTERNS,
  PackError,
  WhitelistError,
  deniedPathReason,
  inspectTarBuffer,
  inspectTarball,
  isAlwaysShipped,
  packFresh,
  parseFilesWhitelist,
  sha256Hex,
  verifyFileList,
};

if (isMain(import.meta.url)) {
  process.exitCode = main();
}
