// Redaction helpers for acceptance diagnostics and evidence payloads.
//
// A whitelist-first evidence design cannot be enforced by a pure helper alone:
// these functions are defense in depth, not a proof that text is secret-free.
// Prefer recording only whitelisted fields, and pass known secret values
// (tokens, cookies, passwords) as `knownSecrets` so they are replaced even when
// their shape is otherwise unrecognizable. Redaction is deterministic and never
// logs or returns the original values in diagnostics.

/** Replacement marker used for every redacted value. */
export const REDACTED = '[REDACTED]';

/**
 * Known secret values shorter than this are ignored, so empty or short values
 * cannot destructively replace common text. Whitespace-only values are ignored.
 */
export const MIN_KNOWN_SECRET_LENGTH = 8;

const ALWAYS_SECRET_KEY = /(?:token|secret|password|passwd|passphrase|credential|authorization|cookie)/i;
const DELIMITED_KEY = /(?:^|[-_.\s])keys?(?:$|[-_.\s])/i;
const PREFIXED_KEY = /(?:api|access|private|secret|signing|encryption|client|auth|session|master|public|ssh|pem|tls|ssl|account|service|app|subscription)[-_]?keys?(?:id|value|name|file|path)?$/i;
const DELIMITED_AUTH = /(?:^|[-_.\s])(?:auth|authorization)(?:$|[-_.\s])/i;

const API_KEY_PATTERN = /\bsk-[A-Za-z0-9._-]{8,}/g;
const BEARER_PATTERN = /(\bBearer(?:\s+|%20)+)([^\s"',;<>]+)/gi;
// Query parameter names such as `token`, `api_key`, `apikey`, `x-api-key`,
// `session_token`, `password` and `auth` are secret-bearing. Non-secret names
// such as `monkey` do not match because a prefix must end with `_` or `-`.
const QUERY_KEY = '(?:[A-Za-z0-9]+[_-])*(?:token|api[_-]?key|apikey|secret|password|passwd|key|auth|authorization)';
const QUERY_ASSIGNMENT = new RegExp(`([?&](?:${QUERY_KEY})=)([^&#\\s"'<>]*)`, 'gi');
const ENV_NAME = /(?:TOKEN|KEY|SECRET|PASSWORD)/i;
// Assignments must start at a line/string start, whitespace or semicolon, never
// inside a URL query (`?token=`), so query handling stays scoped to its value.
const ENV_QUOTED_ASSIGNMENT = /(^|[\s;])((?:export\s+)?[A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gm;
const ENV_BARE_ASSIGNMENT = /(^|[\s;])((?:export\s+)?[A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)([^\s;]+)/gm;
const JSON_FIELD = /("(?:[^"\\]|\\.)*")(\s*:\s*)("(?:[^"\\]|\\.)*"|[^\s,}\]\[{:"]+)/g;

/**
 * Whether an object key name looks secret-bearing. Matching is intentionally
 * broad for privacy: any name containing token/secret/password/credential/
 * authorization/cookie, a delimited `key`/`auth` word, or a prefixed key such as
 * `apiKey`, `accessKeyId` or `privateKey`.
 */
export function isSensitiveKeyName(name) {
  if (typeof name !== 'string' || name.length === 0) return false;
  return ALWAYS_SECRET_KEY.test(name) || DELIMITED_KEY.test(name) || PREFIXED_KEY.test(name) || DELIMITED_AUTH.test(name);
}

function normalizeKnownSecrets(knownSecrets) {
  if (knownSecrets === undefined || knownSecrets === null) return [];
  if (!Array.isArray(knownSecrets)) throw new TypeError('knownSecrets must be an array of strings');
  const unique = new Set();
  for (const value of knownSecrets) {
    if (typeof value !== 'string') continue;
    if (value.length < MIN_KNOWN_SECRET_LENGTH) continue;
    if (value.trim().length === 0) continue;
    if (value === REDACTED) continue;
    unique.add(value);
  }
  // Replace longer values first so a shorter value that is a substring of a
  // longer one cannot leave a recognizable fragment behind.
  return [...unique].sort((left, right) => right.length - left.length);
}

function applyKnownSecrets(text, secrets) {
  let result = text;
  for (const secret of secrets) result = result.split(secret).join(REDACTED);
  return result;
}

function redactBearerValues(text) {
  return text.replace(BEARER_PATTERN, (match, prefix, value) => (value === REDACTED ? match : `${prefix}${REDACTED}`));
}

function redactQueryAssignments(text) {
  return text.replace(QUERY_ASSIGNMENT, (match, prefix, value) => {
    if (value.length === 0 || value === REDACTED) return match;
    return `${prefix}${REDACTED}`;
  });
}

function redactEnvironmentAssignments(text) {
  let result = text.replace(ENV_QUOTED_ASSIGNMENT, (match, lead, name, equals, value) => {
    if (!ENV_NAME.test(name)) return match;
    if (value.length <= 2) return match;
    const quote = value[0];
    if (value === `${quote}${REDACTED}${quote}`) return match;
    return `${lead}${name}${equals}${quote}${REDACTED}${quote}`;
  });
  result = result.replace(ENV_BARE_ASSIGNMENT, (match, lead, name, equals, value) => {
    if (!ENV_NAME.test(name)) return match;
    if (value === REDACTED || value === `"${REDACTED}"` || value === `'${REDACTED}'`) return match;
    return `${lead}${name}${equals}${REDACTED}`;
  });
  return result;
}

function redactJsonFields(text) {
  return text.replace(JSON_FIELD, (match, keyToken, colon, valueToken) => {
    let keyName;
    try {
      keyName = JSON.parse(keyToken);
    } catch {
      return match;
    }
    if (typeof keyName !== 'string' || !isSensitiveKeyName(keyName)) return match;
    // Booleans are not secrets; keep flags such as `"hasToken": true` readable.
    if (valueToken === 'true' || valueToken === 'false') return match;
    if (valueToken === `"${REDACTED}"`) return match;
    return `${keyToken}${colon}"${REDACTED}"`;
  });
}

/**
 * Redact secrets from a string.
 *
 * Known values (length >= MIN_KNOWN_SECRET_LENGTH) are replaced first, wherever
 * they appear. Then textual patterns replace:
 * - `sk-...` API keys;
 * - `Bearer <value>` credentials (the scheme word is kept);
 * - sensitive URL query assignments such as `?token=...`, `?api_key=...`
 *   (including DSH URLs) up to the next `&`, `#` or delimiter;
 * - environment-style assignments whose name contains TOKEN, KEY, SECRET or
 *   PASSWORD (quotes are preserved);
 * - JSON string fields whose key is secret-named, keeping boolean values.
 *
 * @param {string} input
 * @param {{knownSecrets?: readonly string[]}} [options]
 * @returns {string}
 */
export function redactText(input, options = {}) {
  if (typeof input !== 'string') throw new TypeError('redactText expects a string');
  const secrets = normalizeKnownSecrets(options?.knownSecrets);
  let text = applyKnownSecrets(input, secrets);
  text = text.replace(API_KEY_PATTERN, REDACTED);
  text = redactBearerValues(text);
  text = redactQueryAssignments(text);
  text = redactEnvironmentAssignments(text);
  text = redactJsonFields(text);
  return text;
}

function redactErrorValue(error, secrets) {
  const result = {
    name: redactText(typeof error.name === 'string' ? error.name : 'Error', { knownSecrets: secrets }),
    message: redactText(typeof error.message === 'string' ? error.message : '', { knownSecrets: secrets }),
  };
  if (typeof error.stack === 'string' && error.stack.length > 0) {
    result.stack = redactText(error.stack, { knownSecrets: secrets });
  }
  return result;
}

function redactValue(value, secrets, ancestors) {
  if (value === null) return null;
  const kind = typeof value;
  if (kind === 'string') return redactText(value, { knownSecrets: secrets });
  if (kind === 'number' || kind === 'boolean' || kind === 'undefined' || kind === 'bigint') return value;
  if (kind !== 'object') return REDACTED; // functions and symbols
  if (value instanceof Error) return redactErrorValue(value, secrets);
  if (value instanceof URL) return redactText(value.href, { knownSecrets: secrets });
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  if (ancestors.has(value)) return '[Circular]';
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => redactValue(item, secrets, ancestors));
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const result = {};
      for (const key of Object.keys(value)) {
        const safeKey = redactText(key, { knownSecrets: secrets });
        const child = value[key];
        // Secret-named keys are replaced wholesale, except boolean flags.
        const redactedChild = isSensitiveKeyName(key) && typeof child !== 'boolean'
          ? REDACTED
          : redactValue(child, secrets, ancestors);
        Object.defineProperty(result, safeKey, { value: redactedChild, enumerable: true, writable: true, configurable: true });
      }
      return result;
    }
    // Host objects (Map, Set, Buffer, class instances): redacted string form.
    try {
      return redactText(String(value), { knownSecrets: secrets });
    } catch {
      return REDACTED;
    }
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Deeply redact a JSON-like value without mutating it.
 *
 * - Strings are redacted with `redactText` (known values and patterns).
 * - Arrays and plain objects are traversed; object keys are preserved.
 * - A secret-named key is replaced with REDACTED unless its value is a boolean.
 * - Errors become `{ name, message, stack? }` with every string redacted.
 * - URL and Date instances become their redacted string form.
 * - Cycles become `[Circular]`; shared non-cyclic references are preserved.
 *
 * @template T
 * @param {T} value
 * @param {{knownSecrets?: readonly string[]}} [options]
 * @returns {unknown}
 */
export function redactDeep(value, options = {}) {
  const secrets = normalizeKnownSecrets(options?.knownSecrets);
  return redactValue(value, secrets, new WeakSet());
}

/**
 * Redact an error for diagnostics. Error objects become `{ name, message, stack? }`;
 * any other value is passed through `redactDeep`.
 */
export function redactError(error, options = {}) {
  return redactDeep(error, options);
}
