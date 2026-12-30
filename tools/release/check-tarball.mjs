#!/usr/bin/env node
// Verify the published registry tarball for package@version against a fresh
// local pack. Nothing is extracted, installed, or published.
//
// Exit codes:
//   0 content matches locally (resumable: skip npm publish; tarball available)
//   1 contract/content failure: version mismatch, local invalid, registry absent,
//     tarball unreadable, invalid remote archive, integrity mismatch, or content mismatch
//   2 invocation/environment error
//   3 registry state unknown (network/DNS/proxy/auth/timeout/malformed output)
import { isMain } from '../lib/entry.mjs';
import { resolve } from 'node:path';
import { repoRoot } from '../lib/paths.mjs';
import { redactSecrets } from './diagnostics.mjs';
import { isValidVersion } from './semver.mjs';
import { verifyPublishedTarball } from './tarball.mjs';

export const USAGE = [
  'Usage: node tools/release/check-tarball.mjs [options]',
  '  --version <X.Y.Z>    exact published version to verify (default: package.json version)',
  '  --tag <vX.Y.Z>       optional release tag; must match the package version',
  '  --npm <path>         npm executable (default: npm on PATH)',
  '  --registry <url>     registry passed to npm view via --registry',
  '  --timeout-ms <ms>    timeout for npm view and tarball download',
  '  --max-bytes <n>      maximum registry tarball download size',
  '  --root <dir>         repository root for the fresh local package (default: this checkout)',
  '  --json               print one JSON result object to stdout',
  '  --help, -h           show this help',
  '',
  'Exit codes: 0 match (content equals local; resumable), 1 contract/content',
  'failure or absent/unreadable tarball, 2 invocation/environment error,',
  '3 registry state unknown. A mismatched registry tarball is never a license',
  'to republish.',
  'Note: file bytes are compared exactly (no line-ending normalization);',
  'package.json JSON is canonicalized because packers may reformat it.',
].join('\n');

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliUsageError';
  }
}

const VALUE_FLAGS = new Set(['version', 'tag', 'npm', 'registry', 'timeout-ms', 'max-bytes', 'root']);

function parseCli(argv) {
  const options = { json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--help' || token === '-h') {
      options.help = true;
      continue;
    }
    if (!token.startsWith('--')) throw new CliUsageError(`unknown argument: ${token}`);
    const equals = token.indexOf('=');
    const name = equals === -1 ? token.slice(2) : token.slice(2, equals);
    if (name === 'json') {
      if (equals !== -1) throw new CliUsageError('--json does not take a value');
      if (options.json) throw new CliUsageError('--json may only be given once');
      options.json = true;
      continue;
    }
    if (!VALUE_FLAGS.has(name)) throw new CliUsageError(`unknown argument: ${token}`);
    let value;
    if (equals !== -1) {
      value = token.slice(equals + 1);
    } else {
      value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new CliUsageError(`--${name} requires a value`);
      index += 1;
    }
    if (value === '') throw new CliUsageError(`--${name} requires a value`);
    if (options[name] !== undefined) throw new CliUsageError(`--${name} may only be given once`);
    options[name] = value;
  }
  return options;
}

function positiveInteger(value, flag) {
  if (!/^[0-9]+$/.test(value)) throw new CliUsageError(`--${flag} must be a positive integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new CliUsageError(`--${flag} must be a positive integer`);
  return parsed;
}

function validateRegistryUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new CliUsageError('--registry must be a valid http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CliUsageError('--registry must be a valid http(s) URL');
  }
  return value;
}

export function formatResult(result) {
  const lines = [`check-tarball: ${result.state} ${result.package ?? '(unknown package)'}@${result.version ?? '(unknown version)'}`];
  if (result.message) lines.push(`  ${result.message}`);
  if (result.tarball?.state === 'available') {
    lines.push(`  tarball: available (${result.tarball.bytes} bytes, sha256 ${result.tarball.sha256})`);
    lines.push(`  content digest: ${result.tarball.contentDigest}`);
  } else if (result.tarball?.state === 'unreadable') {
    lines.push(`  tarball: unreadable (${result.tarball.code}: ${result.tarball.message})`);
  }
  if (result.local?.tarballSha256 && result.remote?.tarballSha256) {
    lines.push(`  local tarball sha256: ${result.local.tarballSha256}`);
    lines.push(`  registry tarball sha256: ${result.remote.tarballSha256}`);
  }
  for (const check of result.checks ?? []) {
    lines.push(`  [${check.status}] ${check.label}: ${check.message}`);
  }
  if (result.comparison && !result.comparison.ok) {
    for (const difference of result.comparison.differences.slice(0, 10)) {
      lines.push(`  difference: ${difference.kind} ${difference.path}`);
    }
  }
  if (result.resumable === true) lines.push('  resumable: true (skip npm publish; tarball availability confirmed)');
  if (result.mustNotRepublish === true) lines.push('  mustNotRepublish: true');
  return `${lines.join('\n')}\n`;
}

/**
 * Run the CLI. dependencies is injected by tests (pack, npmRunner, download...).
 */
export async function main(
  argv = process.argv.slice(2),
  io = { stdout: process.stdout, stderr: process.stderr },
  dependencies = {},
) {
  let options;
  try {
    options = parseCli(argv);
  } catch (error) {
    io.stderr.write(`check-tarball: ${error.message}\n${USAGE}\n`);
    return 2;
  }
  if (options.help) {
    io.stdout.write(`${USAGE}\n`);
    return 0;
  }
  try {
    const root = options.root === undefined ? repoRoot : resolve(options.root);
    const request = { ...dependencies, root };
    if (options.version !== undefined) {
      if (!isValidVersion(options.version)) {
        throw new CliUsageError('--version must be a plain SemVer version (X.Y.Z or X.Y.Z-prerelease)');
      }
      request.version = options.version;
    }
    if (options.tag !== undefined) request.tag = options.tag;
    if (options.npm !== undefined) request.npmExecutable = options.npm;
    if (options.registry !== undefined) request.registry = validateRegistryUrl(options.registry);
    if (options['max-bytes'] !== undefined) request.maxTarballBytes = positiveInteger(options['max-bytes'], 'max-bytes');
    if (options['timeout-ms'] !== undefined) {
      const timeoutMs = positiveInteger(options['timeout-ms'], 'timeout-ms');
      request.viewTimeoutMs = timeoutMs;
      request.tarballTimeoutMs = timeoutMs;
    }

    const result = await verifyPublishedTarball(request);
    if (options.json) {
      io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      io.stdout.write(formatResult(result));
      if (!result.ok) io.stderr.write(`check-tarball: ${result.state}: ${result.message}\n`);
    }
    return result.exitCode;
  } catch (error) {
    if (error instanceof CliUsageError) {
      io.stderr.write(`check-tarball: ${error.message}\n${USAGE}\n`);
    } else {
      io.stderr.write(`check-tarball: ${redactSecrets(error?.message ?? String(error))}\n`);
    }
    return 2;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await main();
}
