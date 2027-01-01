#!/usr/bin/env node
// Read-only dsh-market listing/readiness check. It never creates a PR, edits
// files, publishes, or installs anything. Network failures are reported as
// unknown, never as an absent entry.
//
// Exit codes:
//   0 listed with consistent entry, assets, and npm latest
//   1 missing entry or readiness violation (local material or catalog fields)
//   2 invocation or local environment error (bad arguments, unreadable manifest)
//   3 state unknown (network/auth/timeout/malformed catalog or verification)
import { isMain } from '../lib/entry.mjs';
import { repoRoot } from '../lib/paths.mjs';
import { redactSecrets } from './diagnostics.mjs';
import { checkMarket, formatResult } from './market.mjs';
import { isValidVersion } from './semver.mjs';

export const USAGE = [
  'Usage: node tools/release/check-market.mjs [options]',
  '  --version <X.Y.Z>    expected version (default: package.json version)',
  '  --url <url>          public catalog URL (default: https://awesome-dsh-plugin.com/plugins.json)',
  '  --timeout-ms <ms>    per-request timeout for catalog, asset, and npm checks (default: 30000)',
  '  --root <dir>         repository root (default: this checkout)',
  '  --json               print one JSON result object to stdout',
  '  --help, -h           show this help',
  '',
  'Exit codes: 0 listed and ready, 1 missing or readiness violation,',
  '2 invocation/environment error, 3 unknown (network/auth/timeout/malformed catalog or verification).',
].join('\n');

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliUsageError';
  }
}

const VALUE_FLAGS = new Set(['version', 'url', 'timeout-ms', 'root']);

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

function validateCatalogUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new CliUsageError('--url must be a valid http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CliUsageError('--url must be a valid http(s) URL');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new CliUsageError('--url must not embed credentials');
  }
  return value;
}

export { checkMarket, formatResult };

/**
 * Run the CLI. dependencies is injected by tests (for example a fake fetch).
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
    io.stderr.write(`check-market: ${error.message}\n${USAGE}\n`);
    return 2;
  }
  if (options.help) {
    io.stdout.write(`${USAGE}\n`);
    return 0;
  }
  try {
    const root = options.root === undefined ? repoRoot : options.root;
    const request = { ...dependencies, root };
    if (options.version !== undefined) {
      if (!isValidVersion(options.version)) {
        throw new CliUsageError('--version must be a valid SemVer version (X.Y.Z or X.Y.Z-prerelease)');
      }
      request.version = options.version;
    }
    if (options.url !== undefined) request.catalogUrl = validateCatalogUrl(options.url);
    if (options['timeout-ms'] !== undefined) {
      request.timeoutMs = positiveInteger(options['timeout-ms'], 'timeout-ms');
    }

    const result = await checkMarket(request);
    if (options.json) {
      io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      io.stdout.write(formatResult(result));
      if (!result.ok) io.stderr.write(`check-market: ${result.state}: ${result.message}\n`);
    }
    return result.exitCode;
  } catch (error) {
    if (error instanceof CliUsageError) {
      io.stderr.write(`check-market: ${error.message}\n${USAGE}\n`);
    } else {
      io.stderr.write(`check-market: ${redactSecrets(error?.message ?? String(error))}\n`);
    }
    return 2;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await main();
}
