// Diagnostic redaction shared by release checks. Registry URLs, npm headers,
// and bearer tokens must never reach stdout, stderr, or structured results.

const URL_PATTERN = /https?:\/\/[^\s"'<>]+/gi;

/** Truncate text to a bounded diagnostic length. */
export function truncateText(value, max = 800) {
  const text = value === null || value === undefined ? '' : String(value);
  if (text.length <= max) return text;
  return `${text.slice(0, max)}...`;
}

/**
 * Remove tokens, authorization headers, and registry URLs from text. Extra
 * caller-supplied secrets are replaced verbatim before pattern matching.
 */
export function redactSecrets(value, secrets = []) {
  let text = value === null || value === undefined ? '' : String(value);
  if (Array.isArray(secrets)) {
    for (const secret of secrets) {
      if (typeof secret !== 'string' || secret.length < 3) continue;
      text = text.split(secret).join('[redacted]');
    }
  }
  // Never echo a full registry URL: signed URLs may carry credentials in the
  // userinfo, query string, or path.
  text = text.replace(URL_PATTERN, '[redacted-url]');
  text = text.replace(/(authorization\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\r\n]+)/gi, '$1[redacted]');
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]');
  text = text.replace(/\b(?:npm|ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{10,}\b/g, '[redacted]');
  text = text.replace(/((?:_authToken|_auth|password|token|secret|npm_token|node_auth_token)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s&"'<>]+)/gi, '$1[redacted]');
  text = text.replace(/([?&](?:token|auth|access_token|key|signature|sig|secret|password)=)[^&\s"'<>]+/gi, '$1[redacted]');
  return text;
}

/** Recursively redact every string in a JSON-like value. */
export function redactDeep(value, secrets = []) {
  if (typeof value === 'string') return redactSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, secrets));
  if (value !== null && typeof value === 'object') {
    const result = {};
    for (const [key, entry] of Object.entries(value)) result[key] = redactDeep(entry, secrets);
    return result;
  }
  return value;
}
