// Tell a script's own run apart from a test importing it.
// Adapted from dsh-waypoint/scripts/lib/entry.mjs (MIT).
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Whether this module is the process's entry point. */
export function isMain(metaUrl) {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  return pathToFileURL(resolve(entry)).href === metaUrl;
}
