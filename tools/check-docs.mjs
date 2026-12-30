#!/usr/bin/env node
// Documentation gate: local links, anchors, direct index coverage, reachability
// from docs/README.md, heading structure, naming, prose citations and locale
// detail targets. No dependencies.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDocumentation } from './lib/docs.mjs';
import { isMain } from './lib/entry.mjs';

if (isMain(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const { errors, pageCount, linkCount } = checkDocumentation(root);
  if (errors.length) {
    process.stderr.write(errors.join('\n') + '\n');
    process.exit(1);
  }
  process.stdout.write(`docs ok: ${pageCount} pages, ${linkCount} local links, all reachable from docs/README.md\n`);
}
