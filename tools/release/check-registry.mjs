#!/usr/bin/env node
// Check whether the exact package@version exists in the registry and whether
// its dist.tarball is retrievable. Never checks dist-tags alone as a proxy for
// the version, and never publishes or installs anything.
//
// Exit codes:
//   0 absent, or present with a readable tarball
//   1 metadata exists but the tarball is unreadable (not success)
//   2 invocation/environment error (bad arguments, unreadable local manifest)
//   3 registry state unknown (network/DNS/proxy/auth/timeout/malformed output)
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isMain } from '../lib/entry.mjs';
import { repoRoot } from '../lib/paths.mjs';
import { redactSecrets } from './diagnostics.mjs';
import { checkRegistry, isValidPackageName } from './registry.mjs';
import { isValidVersion } from './semver.mjs';

export const USAGE = [
  'Usage: node tools/release/check-registry.mjs [options]',
  '  --version <X.Y.Z>    exact version to check (default: package.json version)',
  '  --package <name>     package name (default: package.json name)',
  '  --npm <path>         npm executable (default: npm on PATH)',
  '  --registry <url>     registry passed to npm view via --registry',
  '  --timeout-ms <ms>    timeout for npm view and tarball download',
  '  --max-bytes <n>      maximum registry tarball download size',
  '  --root <dir>         repository root for defaults (default: this checkout)',
  '  --json               print one JSON result object to stdout',
  '  --help, -h           show this help',
  '',
  'Exit codes: 0 absent or present (tarball readable), 1 metadata present but',
  'tarball unreadable, 2 invocation/environment error, 3 registry state unknown.',
].join('\n');

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliUsageError';
  }
}

const VALUE_FLAGS = new Set(['version', 'package', 'npm', 'registry', 'timeout-ms', 'max-bytes', 'root']);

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

function readDefaults(root, options) {
  let manifest = null;
  if (options.package === undefined || options.version === undefined) {
    try {
      manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    } catch (error) {
      throw new CliUsageError(`unable to read package.json under --root: ${redactSecrets(error?.message ?? String(error))}`);
    }
  }
  return {
    packageName: options.package ?? manifest?.name,
    version: options.version ?? manifest?.version,
  };
}

export function formatResult(result) {
  const lines = [`check-registry: ${result.state} ${result.package ?? '(unknown package)'}@${result.version ?? '(unknown version)'}`];
  if (result.state === 'present') {
    lines.push(`  dist.tarball: readable (${result.tarball.bytes} bytes, sha256 ${result.tarball.sha256})`);
  } else if (result.state === 'unreadable') {
    lines.push(`  dist.tarball: unreadable (${result.tarball.code}: ${result.tarball.message})`);
  } else if (result.state === 'absent') {
    lines.push('  exact version absent from registry (npm E404/404)');
  } else {
    lines.push(`  ${result.message}`);
  }
  if (result.tarball?.integrity) lines.push(`  integrity: ${result.tarball.integrity}`);
  return `${lines.join('\n')}\n`;
}

/**
 * Run the CLI. dependencies is injected by tests (npmRunner, download, etc.).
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
    io.stderr.write(`check-registry: ${error.message}\n${USAGE}\n`);
    return 2;
  }
  if (options.help) {
    io.stdout.write(`${USAGE}\n`);
    return 0;
  }
  try {
    const root = resolve(options.root ?? repoRoot);
    const defaults = readDefaults(root, options);
    const packageName = defaults.packageName;
    const version = defaults.version;
    if (!isValidPackageName(packageName)) throw new CliUsageError('package name must be a valid npm package name');
    if (!isValidVersion(version)) throw new CliUsageError('version must be a valid SemVer version (X.Y.Z or X.Y.Z-prerelease)');

    const request = { ...dependencies, root, packageName, version };
    if (options.npm !== undefined) request.npmExecutable = options.npm;
    if (options.registry !== undefined) request.registry = validateRegistryUrl(options.registry);
    if (options['max-bytes'] !== undefined) request.maxTarballBytes = positiveInteger(options['max-bytes'], 'max-bytes');
    if (options['timeout-ms'] !== undefined) {
      const timeoutMs = positiveInteger(options['timeout-ms'], 'timeout-ms');
      request.viewTimeoutMs = timeoutMs;
      request.tarballTimeoutMs = timeoutMs;
    }

    const result = await checkRegistry(request);
    if (options.json) {
      io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      io.stdout.write(formatResult(result));
      if (!result.ok) io.stderr.write(`check-registry: ${result.state}: ${result.message}\n`);
    }
    return result.exitCode;
  } catch (error) {
    if (error instanceof CliUsageError) {
      io.stderr.write(`check-registry: ${error.message}\n${USAGE}\n`);
    } else {
      io.stderr.write(`check-registry: ${redactSecrets(error?.message ?? String(error))}\n`);
    }
    return 2;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await main();
}
