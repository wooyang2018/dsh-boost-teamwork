// Read-only discovery and access for an installed DeepSeek Harness (DSH).
// The install root is never hardcoded: callers pass --dsh-root / --dsh-cli,
// set DSH_ROOT / DSH_CLI / DSH_INSTALL_DIR / DSH_NODE_EXECUTABLE, or rely on a
// `dsh` executable found on PATH. No file in the install is ever written.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { openAsar } from './asar.mjs';
import { parseVersion, SemVerError } from './semver.mjs';

export class CompatEnvironmentError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CompatEnvironmentError';
    this.exitCode = 2;
  }
}

function isFile(path) {
  try { return statSync(path).isFile(); } catch { return false; }
}

function isDirectory(path) {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

function createDirectoryTree(rootDir) {
  const full = (relativePath) => join(rootDir, relativePath);
  return {
    kind: 'directory',
    readFile(relativePath) {
      const path = full(relativePath);
      try {
        if (!statSync(path).isFile()) return undefined;
        return readFileSync(path);
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
        throw new CompatEnvironmentError(`cannot read ${path}: ${error.message}`);
      }
    },
    exists(relativePath) {
      return isFile(full(relativePath));
    },
    readText(relativePath) {
      const buffer = this.readFile(relativePath);
      return buffer === undefined ? undefined : buffer.toString('utf8');
    },
    close() {},
  };
}

function createAsarTree(asarPath, prefix) {
  const asar = openAsar(asarPath);
  const inner = (relativePath) => (prefix ? `${prefix}/${relativePath}` : relativePath);
  return {
    kind: 'asar',
    readFile(relativePath) {
      try {
        return asar.readFile(inner(relativePath));
      } catch (error) {
        throw new CompatEnvironmentError(`cannot read ${asarPath}: ${error.message}`);
      }
    },
    exists(relativePath) {
      try { return asar.exists(inner(relativePath)); } catch { return false; }
    },
    readText(relativePath) {
      const buffer = this.readFile(relativePath);
      return buffer === undefined ? undefined : buffer.toString('utf8');
    },
    close() { asar.close(); },
  };
}

function asarPrefixFor(asarPath) {
  const top = openAsar(asarPath);
  try {
    if (top.exists('dsh/package.json')) return 'dsh';
    if (top.exists('package.json')) return '';
    return undefined;
  } finally {
    top.close();
  }
}

function parseAsarPath(value) {
  const lower = value.toLowerCase();
  const index = lower.indexOf('.asar');
  if (index === -1) return undefined;
  return value.slice(0, index + '.asar'.length);
}

/** Candidate roots derived from a `dsh` executable path (CLI script or shim). */
function fromCliPath(cliPath) {
  const asar = parseAsarPath(cliPath);
  if (asar !== undefined && isFile(asar)) return asar;
  let dir = dirname(resolve(cliPath));
  for (let depth = 0; depth < 12; depth += 1) {
    const resourcesAsar = join(dir, 'resources', 'app.asar');
    if (isFile(resourcesAsar)) return resourcesAsar;
    const appAsar = join(dir, 'app.asar');
    if (isFile(appAsar)) return appAsar;
    const nestedRuntime = join(dir, 'dsh', 'package.json');
    if (isFile(nestedRuntime) && isDirectory(join(dir, 'dsh', 'node_modules'))) return join(dir, 'dsh');
    const packageJson = join(dir, 'package.json');
    if (isFile(packageJson) && isDirectory(join(dir, 'node_modules', '@deepseek-ai', 'dsh'))) {
      try {
        const manifest = JSON.parse(readFileSync(packageJson, 'utf8'));
        if (manifest.name === '@deepseek-ai/dsh-desktop-runtime') return dir;
      } catch { /* keep walking */ }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function findOnPath(env) {
  const pathValue = env.PATH ?? env.Path ?? '';
  const names = process.platform === 'win32' ? ['dsh.cmd', 'dsh.exe', 'dsh'] : ['dsh'];
  for (const entry of pathValue.split(delimiter)) {
    if (!entry) continue;
    for (const name of names) {
      const candidate = join(entry, name);
      if (isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

/**
 * Resolve an install hint without reading DSH code.
 * @param {{ dshRoot?: string, dshCli?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ path: string, source: string } | undefined}
 */
export function discoverDshRoot(options = {}) {
  const env = options.env ?? process.env;
  if (options.dshRoot) return { path: options.dshRoot, source: '--dsh-root' };
  if (env.DSH_ROOT) return { path: env.DSH_ROOT, source: 'DSH_ROOT' };
  if (options.dshCli) {
    const found = fromCliPath(options.dshCli);
    return found === undefined ? { path: options.dshCli, source: '--dsh-cli' } : { path: found, source: '--dsh-cli' };
  }
  if (env.DSH_CLI) {
    const found = fromCliPath(env.DSH_CLI);
    return found === undefined ? { path: env.DSH_CLI, source: 'DSH_CLI' } : { path: found, source: 'DSH_CLI' };
  }
  if (env.DSH_INSTALL_DIR) {
    const asar = parseAsarPath(env.DSH_INSTALL_DIR);
    if (asar !== undefined) return { path: asar, source: 'DSH_INSTALL_DIR' };
    return { path: env.DSH_INSTALL_DIR, source: 'DSH_INSTALL_DIR' };
  }
  if (env.DSH_NODE_EXECUTABLE) {
    const found = fromCliPath(env.DSH_NODE_EXECUTABLE);
    if (found !== undefined) return { path: found, source: 'DSH_NODE_EXECUTABLE' };
  }
  const onPath = findOnPath(env);
  if (onPath !== undefined) {
    const found = fromCliPath(onPath);
    return { path: found ?? onPath, source: 'PATH' };
  }
  return undefined;
}

function readManifestObject(tree, label) {
  const raw = tree.readText('package.json');
  if (raw === undefined) throw new CompatEnvironmentError(`DSH runtime manifest is missing: ${label}`);
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch (error) {
    throw new CompatEnvironmentError(`DSH runtime manifest is not valid JSON: ${label}: ${error.message}`);
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new CompatEnvironmentError(`DSH runtime manifest is not an object: ${label}`);
  }
  const name = typeof manifest.name === 'string' ? manifest.name : '';
  const dependencies = manifest.dependencies && typeof manifest.dependencies === 'object' ? manifest.dependencies : {};
  const looksLikeRuntime = name === '@deepseek-ai/dsh-desktop-runtime'
    || name === '@deepseek-ai/dsh'
    || typeof dependencies['@deepseek-ai/dsh'] === 'string';
  if (!looksLikeRuntime) throw new CompatEnvironmentError(`not a DSH install (unexpected runtime manifest name ${JSON.stringify(name)}): ${label}`);
  if (typeof manifest.version !== 'string') throw new CompatEnvironmentError(`DSH runtime manifest has no version: ${label}`);
  try {
    parseVersion(manifest.version);
  } catch (error) {
    throw new CompatEnvironmentError(`DSH runtime version is invalid: ${error.message}`);
  }
  return manifest;
}

/**
 * Open an installed DSH root, an app.asar, or a directory containing dsh/package.json.
 * @param {{ dshRoot?: string, dshCli?: string, dshVersion?: string, env?: NodeJS.ProcessEnv }} [options]
 */
export function openDshInstall(options = {}) {
  const env = options.env ?? process.env;
  const hint = discoverDshRoot(options);
  if (hint === undefined) {
    throw new CompatEnvironmentError('could not locate an installed DSH; pass --dsh-root <path>, or set DSH_ROOT, DSH_CLI, DSH_INSTALL_DIR or DSH_NODE_EXECUTABLE, or put dsh on PATH');
  }
  const requested = resolve(hint.path);
  if (!existsSync(requested)) {
    throw new CompatEnvironmentError(`DSH install not found (${hint.source}): ${requested}`);
  }
  let tree;
  let layout;
  let rootLabel = requested;
  try {
    if (!isDirectory(requested)) {
      if (!/\.asar$/i.test(requested)) throw new CompatEnvironmentError(`DSH root is neither a directory nor an app.asar file: ${requested}`);
      const prefix = asarPrefixFor(requested);
      if (prefix === undefined) throw new CompatEnvironmentError(`app.asar has no runtime package.json: ${requested}`);
      tree = createAsarTree(requested, prefix);
      layout = 'asar';
    } else if (isFile(join(requested, 'resources', 'app.asar'))) {
      const asarPath = join(requested, 'resources', 'app.asar');
      const prefix = asarPrefixFor(asarPath);
      if (prefix === undefined) throw new CompatEnvironmentError(`app.asar has no runtime package.json: ${asarPath}`);
      tree = createAsarTree(asarPath, prefix);
      layout = 'asar';
      rootLabel = asarPath;
    } else if (isFile(join(requested, 'app.asar'))) {
      const asarPath = join(requested, 'app.asar');
      const prefix = asarPrefixFor(asarPath);
      if (prefix === undefined) throw new CompatEnvironmentError(`app.asar has no runtime package.json: ${asarPath}`);
      tree = createAsarTree(asarPath, prefix);
      layout = 'asar';
      rootLabel = asarPath;
    } else if (isDirectory(join(requested, 'dsh')) && isFile(join(requested, 'dsh', 'package.json'))) {
      tree = createDirectoryTree(join(requested, 'dsh'));
      layout = 'directory';
      rootLabel = join(requested, 'dsh');
    } else if (isFile(join(requested, 'package.json'))) {
      const manifest = readManifestObject(createDirectoryTree(requested), requested);
      if (manifest.name === '@deepseek-ai/dsh' && basename(requested) === 'dsh' && isDirectory(join(requested, '..', '..', '..'))) {
        const runtimeDir = resolve(requested, '..', '..', '..');
        tree = createDirectoryTree(runtimeDir);
        layout = 'directory';
        rootLabel = runtimeDir;
      } else if (manifest.name === '@deepseek-ai/dsh-desktop-runtime' || manifest.name === '@deepseek-ai/dsh') {
        tree = createDirectoryTree(requested);
        layout = 'directory';
      } else {
        throw new CompatEnvironmentError(`not a DSH install (unexpected runtime manifest): ${requested}`);
      }
    } else {
      throw new CompatEnvironmentError(`no DSH runtime manifest found under ${requested}`);
    }

    const runtimeManifest = readManifestObject(tree, rootLabel);
    const installedVersion = runtimeManifest.version;
    const override = options.dshVersion ?? env.DSH_VERSION;
    let version = installedVersion;
    let versionSource = 'runtime-manifest';
    if (override !== undefined && override !== '') {
      try {
        parseVersion(override);
      } catch (error) {
        throw new CompatEnvironmentError(`--dsh-version / DSH_VERSION is invalid: ${error.message}`);
      }
      version = override;
      versionSource = 'override';
    }
    const packageDir = (name) => `node_modules/${name}`;
    const readPackageJson = (name) => {
      const raw = tree.readText(`${packageDir(name)}/package.json`);
      if (raw === undefined) return undefined;
      try {
        return JSON.parse(raw);
      } catch (error) {
        throw new CompatEnvironmentError(`invalid package.json for ${name}: ${error.message}`);
      }
    };
    const readPackageFile = (name, relativePath) => tree.readText(`${packageDir(name)}/${relativePath}`);
    const packageExists = (name) => tree.exists(`${packageDir(name)}/package.json`);
    return {
      root: rootLabel,
      layout,
      version,
      installedVersion,
      versionSource,
      runtimeManifest,
      tree,
      readPackageJson,
      readPackageFile,
      packageExists,
      runtimeDependency(name) {
        const dependencies = runtimeManifest.dependencies;
        return dependencies && typeof dependencies === 'object' && typeof dependencies[name] === 'string' ? dependencies[name] : undefined;
      },
      close() { tree.close(); },
    };
  } catch (error) {
    if (tree !== undefined) {
      try { tree.close(); } catch { /* best effort */ }
    }
    if (error instanceof CompatEnvironmentError) throw error;
    throw new CompatEnvironmentError(`cannot open DSH install ${requested}: ${error.message}`);
  }
}

export { SemVerError };
