// Shared path helpers for development tools (dev-only; not shipped with the plugin).
// Adapted from dsh-waypoint/scripts/lib/paths.mjs (MIT).
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';

/** Repository root, resolved from this file rather than from the process cwd. */
export const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const toolsRoot = join(repoRoot, 'tools');
export const tmpRoot = join(repoRoot, '.tmp');

/** Read and parse the repository package.json. */
export function readManifest(root = repoRoot) {
  return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
}
