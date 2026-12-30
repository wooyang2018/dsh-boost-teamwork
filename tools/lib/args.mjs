// Shared argv parsing for development tools.
// Adapted from dsh-waypoint/scripts/lib/args.mjs (MIT).
/**
 * Parse `--name value`, `--name=value` and bare `--flag` tokens.
 * Tokens that do not start with `--` are skipped.
 * @param {readonly string[]} argv Arguments after the script name.
 * @returns {Record<string, string | boolean>}
 */
export function parseArgs(argv) {
  const parsed = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined || !token.startsWith('--')) continue;
    const equals = token.indexOf('=');
    if (equals !== -1) {
      parsed[token.slice(2, equals)] = token.slice(equals + 1);
      continue;
    }
    const name = token.slice(2);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      parsed[name] = true;
      continue;
    }
    parsed[name] = next;
    index += 1;
  }
  return parsed;
}

/** A string flag's value, or the fallback when absent or boolean. */
export function stringArg(args, name, fallback) {
  const value = args[name];
  return typeof value === 'string' ? value : fallback;
}
