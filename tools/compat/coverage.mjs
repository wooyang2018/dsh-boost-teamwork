// Coverage guard: discovers literal DSH-facing API uses in plugin source and
// manifest fields, and reports any that no site-table entry claims to cover.
// Detection is deliberately literal and heuristic; dynamic uses (for example a
// service name held in a variable) must be listed explicitly in the site table.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative } from 'node:path';

const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);

function walkSourceFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(full, out);
    } else if (entry.isFile() && SOURCE_EXTENSIONS.has(extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

function lineAt(text, index) {
  return text.slice(0, index).split('\n').length;
}

function addToken(list, seen, token, file, line) {
  const key = `${token}\u0000${file}`;
  if (seen.has(key)) return;
  seen.add(key);
  list.push({ token, file, line });
}

function quotedStrings(fragment) {
  const values = [];
  const regex = /['"]([^'"]+)['"]/g;
  let match;
  while ((match = regex.exec(fragment)) !== null) values.push(match[1]);
  return values;
}

const DETECTORS = [
  {
    regex: /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)['"](@deepseek-ai\/[A-Za-z0-9._-]+)(?:\/[^'"]*)?['"]/g,
    tokens: (match) => [`import:${match[1]}`],
  },
  {
    regex: /\b(?:ctx|childCtx|scope)\.inject\(\s*\[([^\]]*)\]/g,
    tokens: (match) => quotedStrings(match[1]).map((name) => `service:${name}`),
  },
  {
    regex: /\b(?:ctx|childCtx|scope|this\.ctx)\.get\(\s*['"]([A-Za-z_$][\w$]*)['"]\s*\)/g,
    tokens: (match) => [`service:${match[1]}`],
  },
  {
    regex: /export\s+const\s+inject\s*=\s*\[([^\]]*)\]/g,
    tokens: (match) => quotedStrings(match[1]).map((name) => `service:${name}`),
  },
  {
    regex: /\binject\s*:\s*\[([^\]]*)\]/g,
    tokens: (match) => quotedStrings(match[1]).map((name) => `service:${name}`),
  },
  {
    regex: /\bctx\.on\(\s*['"]([^'"]+)['"]/g,
    tokens: (match) => [`event:${match[1]}`],
  },
  {
    regex: /\bctx\.commands\.register\(/g,
    tokens: () => ['call:commands.register'],
  },
  {
    regex: /\bctx\.tools\.register\(/g,
    tokens: () => ['call:tools.register'],
  },
  {
    regex: /\bctx\.tools\.guard\(/g,
    tokens: () => ['call:tools.guard'],
  },
  {
    regex: /\.restrict\(\s*\{/g,
    tokens: (_match, text) => (/\btools\b/.test(text) ? ['call:tools.restrict'] : []),
  },
  {
    regex: /\bwebServer\.register\(/g,
    tokens: () => ['call:webServer.register'],
  },
  {
    regex: /\bctx\.slots\.inject\(\s*['"]([^'"]+)['"]/g,
    tokens: (match) => ['call:slots.inject', `slot:${match[1]}`],
  },
  {
    regex: /\bctx\.slots\.register\(\s*\{\s*name:\s*['"]([^'"]+)['"]/g,
    tokens: (match) => ['call:slots.register', `slot:${match[1]}`],
  },
  {
    regex: /\bctx\.locale\.register\(/g,
    tokens: () => ['call:locale.register'],
  },
  {
    regex: /(?:cards|reg|actionCards\??)\.register\(\s*\{\s*action\s*:/g,
    tokens: () => ['call:actionCards.register'],
  },
  {
    regex: /(?:cards|reg|actionCards\??)\.record\(/g,
    tokens: () => ['call:actionCards.record'],
  },
  {
    regex: /\bstartActivation\s*\(/g,
    tokens: () => ['call:subagents.startActivation'],
  },
  {
    regex: /\bnamesOf\s*\??\.?\(/g,
    tokens: () => ['call:subagents.namesOf'],
  },
  {
    regex: /\.followup\s*\(/g,
    tokens: () => ['call:agent.followup'],
  },
  {
    regex: /\b(?:agents|agentRegistry)\??\.get\??\.?\(|get\(\s*['"]agents['"]\s*\)\s*\??\.get\??\.?\(/g,
    tokens: () => ['call:agents.get'],
  },
  {
    regex: /\bctx\.effect\(/g,
    tokens: () => ['call:ctx.effect'],
  },
  {
    regex: /\bctx\.logger\b/g,
    tokens: () => ['call:ctx.logger'],
  },
  {
    regex: /export\s+const\s+name\s*=/g,
    tokens: () => ['export:host.name'],
  },
  {
    regex: /export\s+const\s+inject\s*=/g,
    tokens: () => ['export:host.inject'],
  },
  {
    regex: /export\s+(?:async\s+)?function\s+apply\s*\(/g,
    tokens: () => ['export:host.apply'],
  },
  {
    regex: /(?:window\.)?__ModuleLoader__\.load\s*\(/g,
    tokens: () => ['global:__ModuleLoader__.load'],
  },
  {
    regex: /window\.__DSH_BOOT__/g,
    tokens: () => ['global:__DSH_BOOT__'],
  },
  {
    regex: /\brequire\(\s*['"]([^.'"][^'"]*)['"]\s*\)/g,
    tokens: (match) => [`client:require:${match[1]}`],
  },
  {
    regex: /```action-card\b/g,
    tokens: () => ['contract:action-card-fence'],
  },
];

/**
 * Manifest fields that DSH reads. Tokens must be covered by a site entry too.
 * @param {Record<string, any>} manifest
 * @returns {string[]}
 */
export function collectManifestTokens(manifest) {
  const tokens = [];
  if (!manifest || typeof manifest !== 'object') return tokens;
  if (manifest.engines && typeof manifest.engines === 'object' && Object.hasOwn(manifest.engines, 'dsh')) tokens.push('manifest:engines.dsh');
  if (manifest.exports && typeof manifest.exports === 'object') {
    if (Object.hasOwn(manifest.exports, '.')) tokens.push('manifest:exports.host');
    if (Object.hasOwn(manifest.exports, './client')) tokens.push('manifest:exports.client');
  }
  const dsh = manifest.dsh;
  if (dsh && typeof dsh === 'object') {
    if (Object.hasOwn(dsh, 'manifestVersion')) tokens.push('manifest:dsh.manifestVersion');
    if (dsh.bundle && typeof dsh.bundle === 'object') {
      if (Object.hasOwn(dsh.bundle, 'patch')) tokens.push('manifest:dsh.bundle.patch');
      if (Object.hasOwn(dsh.bundle, 'platforms')) tokens.push('manifest:dsh.bundle.platforms');
      for (const key of Object.keys(dsh.bundle)) {
        if (key !== 'patch' && key !== 'platforms') tokens.push(`manifest:dsh.bundle.${key}`);
      }
    }
    if (dsh.client && typeof dsh.client === 'object') {
      if (Object.hasOwn(dsh.client, 'platform')) tokens.push('manifest:dsh.client.platform');
      if (Object.hasOwn(dsh.client, 'immediately')) tokens.push('manifest:dsh.client.immediately');
      if (Array.isArray(dsh.client.inject)) {
        for (const name of dsh.client.inject) tokens.push(`manifest:dsh.client.inject:${String(name)}`);
        tokens.push('manifest:dsh.client.inject');
      }
      for (const key of Object.keys(dsh.client)) {
        if (key === 'platform' || key === 'immediately' || key === 'inject') continue;
        tokens.push(`manifest:dsh.client.${key}`);
      }
    }
    for (const key of Object.keys(dsh)) {
      if (key === 'bundle' || key === 'client' || key === 'manifestVersion') continue;
      tokens.push(`manifest:dsh.${key}`);
    }
  }
  return tokens;
}

/**
 * @param {{ pluginRoot: string, manifest: Record<string, any>, sites: Array<{ id: string, covers?: string[] }> }} options
 */
export function collectCoverage({ pluginRoot, manifest, sites }) {
  const tokens = [];
  const seen = new Set();
  const srcDir = join(pluginRoot, 'src');
  for (const file of walkSourceFiles(srcDir)) {
    const text = readFileSync(file, 'utf8');
    const relativeFile = relative(pluginRoot, file).replace(/\\/g, '/');
    for (const detector of DETECTORS) {
      detector.regex.lastIndex = 0;
      let match;
      while ((match = detector.regex.exec(text)) !== null) {
        const names = detector.tokens(match, text);
        const line = lineAt(text, match.index);
        for (const token of names) addToken(tokens, seen, token, relativeFile, line);
        if (match[0].length === 0) detector.regex.lastIndex += 1;
      }
    }
  }
  for (const token of collectManifestTokens(manifest)) addToken(tokens, seen, token, 'package.json', 1);

  const covered = new Set();
  for (const site of sites) {
    if (!site || typeof site !== 'object' || !Array.isArray(site.covers)) continue;
    for (const token of site.covers) if (typeof token === 'string') covered.add(token);
  }
  const unknown = tokens.filter(({ token }) => !covered.has(token));
  return {
    ok: unknown.length === 0,
    total: tokens.length,
    unknown,
    tokens,
  };
}
