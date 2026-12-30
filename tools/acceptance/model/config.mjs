// Configuration, overlay, and environment helpers for the scripted acceptance model.
//
// The profile layout targets DSH 0.4.0-rc.2: pi-ai providers are an object keyed
// by route, and the model rows select a provider/model pair explicitly. The
// acceptance key is only referenced by environment-variable name in generated
// YAML; its dummy value lives in the child environment.

/** Route key used by the scripted acceptance provider. */
export const SCRIPTED_ROUTE = 'acceptance-scripted';

/** Credential reference read by DSH from its environment. */
export const SCRIPTED_API_KEY_ENV = 'DSH_ACCEPTANCE_SCRIPTED_KEY';

/** Model id selected for ordinary agent turns. */
export const SCRIPTED_MODEL_ID = SCRIPTED_ROUTE;

/** Model id selected for tool-less auxiliary work such as session titles. */
export const SCRIPTED_AUX_MODEL_ID = 'acceptance-scripted-aux';

/** Capacity advertised for every scripted model. */
export const SCRIPTED_CONTEXT_WINDOW = 200_000;
export const SCRIPTED_MAX_TOKENS = 8_192;

/** Dummy environment value; deliberately not shaped like a provider credential. */
const DUMMY_API_KEY = 'acceptance-scripted-dummy-not-a-real-credential';

const ROUTE_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const MODEL_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const MODEL_ROLES = new Set(['main', 'title', 'auxiliary']);

const PROVIDER_PROFILE_KEYS = new Set(['port', 'models']);
const PROVIDER_CONFIG_KEYS = new Set(['port', 'models', 'route']);
const OVERLAY_KEYS = new Set(['port', 'workspaceDirectory', 'models', 'route']);

/** Default models: agent turns use the main model; titles use the auxiliary model. */
export const SCRIPTED_MODELS = Object.freeze([
  Object.freeze({ id: SCRIPTED_MODEL_ID, name: 'Acceptance Scripted', role: 'main' }),
  Object.freeze({ id: SCRIPTED_AUX_MODEL_ID, name: 'Acceptance Scripted Auxiliary', role: 'title' }),
]);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertAllowedKeys(value, allowed, label) {
  if (!isPlainObject(value)) throw new TypeError(`${label} must be an object.`);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new TypeError(`${label} has unknown option "${key}".`);
  }
}

function requirePort(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new TypeError('port must be an integer between 1 and 65535.');
  }
  return port;
}

function requireRoute(route) {
  if (typeof route !== 'string' || !ROUTE_PATTERN.test(route)) {
    throw new TypeError(`route must match ${ROUTE_PATTERN}.`);
  }
  return route;
}

/**
 * Validate and normalize the model list shared by the server, the provider
 * profile, and the overlay. Roles only affect request classification; they are
 * never written into the provider profile.
 *
 * @param {unknown} models
 * @returns {readonly { id: string, name: string, role?: 'main' | 'title' | 'auxiliary' }[]}
 */
export function normalizeScriptedModels(models = SCRIPTED_MODELS) {
  if (!Array.isArray(models) || models.length === 0) {
    throw new TypeError('models must be a non-empty array.');
  }
  const seen = new Set();
  return Object.freeze(models.map((entry, index) => {
    const value = typeof entry === 'string' ? { id: entry, name: entry } : entry;
    if (!isPlainObject(value)) {
      throw new TypeError(`models[${index}] must be a model id string or an object.`);
    }
    for (const key of Object.keys(value)) {
      if (key !== 'id' && key !== 'name' && key !== 'role') {
        throw new TypeError(`models[${index}] has unknown field "${key}".`);
      }
    }
    if (typeof value.id !== 'string' || !MODEL_ID_PATTERN.test(value.id)) {
      throw new TypeError(`models[${index}].id must match ${MODEL_ID_PATTERN}.`);
    }
    if (seen.has(value.id)) {
      throw new TypeError(`models[${index}].id duplicates "${value.id}".`);
    }
    seen.add(value.id);
    const name = value.name === undefined ? value.id : value.name;
    if (typeof name !== 'string' || name.length === 0 || name.length > 120) {
      throw new TypeError(`models[${index}].name must be a non-empty string of at most 120 characters.`);
    }
    if (value.role !== undefined && !MODEL_ROLES.has(value.role)) {
      throw new TypeError(`models[${index}].role must be "main", "title", or "auxiliary".`);
    }
    return Object.freeze({
      id: value.id,
      name,
      ...(value.role === undefined ? {} : { role: value.role }),
    });
  }));
}

/**
 * Build one `llm-pi-ai` provider profile for DSH 0.4.0-rc.2.
 *
 * @param {{ port: number, models?: unknown }} options
 * @returns {{
 *   api: 'anthropic-messages',
 *   baseURL: string,
 *   apiKeyEnv: string,
 *   models: { id: string, name: string, contextWindow: number, maxTokens: number }[],
 *   displayName: string,
 *   retryPolicy: { mode: 'normal', maxRetries: 0 },
 * }}
 */
export function scriptedProviderProfile(options = {}) {
  assertAllowedKeys(options, PROVIDER_PROFILE_KEYS, 'scriptedProviderProfile options');
  const port = requirePort(options.port);
  const models = normalizeScriptedModels(options.models === undefined ? SCRIPTED_MODELS : options.models);
  return {
    api: 'anthropic-messages',
    baseURL: `http://127.0.0.1:${port}`,
    apiKeyEnv: SCRIPTED_API_KEY_ENV,
    models: models.map(model => ({
      id: model.id,
      name: model.name,
      contextWindow: SCRIPTED_CONTEXT_WINDOW,
      maxTokens: SCRIPTED_MAX_TOKENS,
    })),
    displayName: 'Acceptance Scripted',
    retryPolicy: { mode: 'normal', maxRetries: 0 },
  };
}

/**
 * Build the rc.2 `llm-pi-ai` provider dictionary: an object keyed by route,
 * not an array.
 *
 * @param {{ port: number, models?: unknown, route?: string }} options
 * @returns {{ providers: Record<string, ReturnType<typeof scriptedProviderProfile>> }}
 */
export function scriptedProviderConfig(options = {}) {
  assertAllowedKeys(options, PROVIDER_CONFIG_KEYS, 'scriptedProviderConfig options');
  const route = requireRoute(options.route === undefined ? SCRIPTED_ROUTE : options.route);
  const profile = scriptedProviderProfile({
    port: options.port,
    ...(options.models === undefined ? {} : { models: options.models }),
  });
  return { providers: { [route]: profile } };
}

/**
 * Render `cordis.patch.yml` rows for an isolated acceptance profile.
 *
 * Every string is emitted as a JSON-compatible YAML double-quoted scalar, and
 * structural identifiers (route, model ids, port) are validated before use, so
 * caller-provided display names or paths cannot inject raw YAML rows.
 *
 * @param {{ port: number, workspaceDirectory?: string, models?: unknown, route?: string }} options
 * @returns {string}
 */
export function scriptedOverlayYaml(options = {}) {
  assertAllowedKeys(options, OVERLAY_KEYS, 'scriptedOverlayYaml options');
  const port = requirePort(options.port);
  const route = requireRoute(options.route === undefined ? SCRIPTED_ROUTE : options.route);
  const models = normalizeScriptedModels(options.models === undefined ? SCRIPTED_MODELS : options.models);
  const workspaceDirectory = options.workspaceDirectory;
  if (workspaceDirectory !== undefined) {
    if (
      typeof workspaceDirectory !== 'string'
      || workspaceDirectory.length === 0
      || workspaceDirectory.length > 4096
      || /[\u0000\r\n]/.test(workspaceDirectory)
    ) {
      throw new TypeError('workspaceDirectory must be a single-line path string of at most 4096 characters.');
    }
  }
  const mainModel = models.find(model => model.role === 'main') ?? models[0];
  const auxiliaryModel = models.find(model => model.role === 'title')
    ?? models.find(model => model.role === 'auxiliary')
    ?? mainModel;
  const profile = scriptedProviderProfile({ port, models });
  const lines = [];
  lines.push('- id: "llm-pi-ai"');
  lines.push('  config:');
  lines.push('    providers:');
  lines.push(`      ${JSON.stringify(route)}:`);
  lines.push(`        api: ${JSON.stringify(profile.api)}`);
  lines.push(`        baseURL: ${JSON.stringify(profile.baseURL)}`);
  lines.push(`        apiKeyEnv: ${JSON.stringify(profile.apiKeyEnv)}`);
  lines.push(`        displayName: ${JSON.stringify(profile.displayName)}`);
  lines.push('        retryPolicy:');
  lines.push(`          mode: ${JSON.stringify(profile.retryPolicy.mode)}`);
  lines.push(`          maxRetries: ${profile.retryPolicy.maxRetries}`);
  lines.push('        models:');
  for (const model of profile.models) {
    lines.push(`          - id: ${JSON.stringify(model.id)}`);
    lines.push(`            name: ${JSON.stringify(model.name)}`);
    lines.push(`            contextWindow: ${model.contextWindow}`);
    lines.push(`            maxTokens: ${model.maxTokens}`);
  }
  lines.push('- id: "agent-default-model"');
  lines.push('  config:');
  lines.push(`    provider: ${JSON.stringify(route)}`);
  lines.push(`    model: ${JSON.stringify(mainModel.id)}`);
  lines.push('- id: "auxiliary-model"');
  lines.push('  config:');
  lines.push('    model:');
  lines.push(`      provider: ${JSON.stringify(route)}`);
  lines.push(`      model: ${JSON.stringify(auxiliaryModel.id)}`);
  if (workspaceDirectory !== undefined) {
    lines.push('- id: "workspace-controller"');
    lines.push('  config:');
    lines.push(`    documentsDirectory: ${JSON.stringify(workspaceDirectory)}`);
  }
  return `${lines.join('\n')}\n`;
}

const REAL_PROVIDER_KEY_ENV = new Set([
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_BEARER_TOKEN_BEDROCK',
  'AZURE_OPENAI_AD_TOKEN',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'HF_TOKEN',
  'COPILOT_GITHUB_TOKEN',
  'DEEPSEEK_ACCOUNT_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
]);

const REAL_PROVIDER_KEY_PATTERN = /^(?:(?:OPENAI|ANTHROPIC|DEEPSEEK|GEMINI|GOOGLE|AZURE|MISTRAL|GROQ|XAI|OPENROUTER|TOGETHER|COHERE|MOONSHOT|KIMI|ZAI|ZHIPU|DASHSCOPE|QWEN|SILICONFLOW|FIREWORKS|PERPLEXITY|CEREBRAS|DEEPINFRA|NOVITA|HYPERBOLIC|VENICE|MINIMAX|NVIDIA|META|XIAOMI|OPENCODE|RADIUS|BASETEN|CLOUDFLARE|AI_GATEWAY|ANT_LING|TYPESAFE)(?:_[A-Z0-9]+)*_(?:API_KEY|API_TOKEN|AUTH_TOKEN|OAUTH_TOKEN|ACCESS_TOKEN|TOKEN|KEY))$/;

function isRealProviderKeyEnv(name) {
  const upper = name.toUpperCase();
  return REAL_PROVIDER_KEY_ENV.has(upper) || REAL_PROVIDER_KEY_PATTERN.test(upper);
}

/**
 * Return the dummy credential mapping and a scrubber for child-process envs.
 *
 * `scrub` copies its input, removes common real provider credential variables,
 * and preserves unrelated values and the scripted dummy key. It never mutates
 * the caller's environment object.
 *
 * @returns {{
 *   env: Readonly<Record<string, string>>,
 *   scrub: (source?: Record<string, string | undefined>) => Record<string, string | undefined>,
 * }}
 */
export function scriptedModelEnv() {
  const env = Object.freeze({ [SCRIPTED_API_KEY_ENV]: DUMMY_API_KEY });
  return {
    env,
    scrub(source = process.env) {
      if (source === null || typeof source !== 'object') {
        throw new TypeError('environment source must be an object.');
      }
      /** @type {Record<string, string | undefined>} */
      const copy = {};
      for (const [name, value] of Object.entries(source)) {
        if (name !== SCRIPTED_API_KEY_ENV && isRealProviderKeyEnv(name)) continue;
        copy[name] = value;
      }
      return copy;
    },
  };
}
