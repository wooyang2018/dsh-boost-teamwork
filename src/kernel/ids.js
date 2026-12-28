// Canonical hashing + id helpers used by the Boost/Teamwork kernel.
// Pure JS: no Node-only imports so the same module runs in tests and in the host.
import { createHash, randomUUID } from 'node:crypto';

/** Deterministic JSON (sorted object keys) used for hashing evidence and journal links. */
export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}

export function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function newId(prefix) {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}
