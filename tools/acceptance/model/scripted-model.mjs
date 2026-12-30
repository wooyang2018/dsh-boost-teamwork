// Dependency-free loopback scripted Messages provider for DSH 0.4.0-rc.2.
//
// The server binds 127.0.0.1 on an ephemeral port and speaks the minimal
// Anthropic Messages SSE subset used by DSH's `api: anthropic-messages`
// adapter. Authorization headers, keys, prompts, full bodies, and tool-result
// text are never stored or logged. `facts()` and the facts handed to `respond`
// contain only structural data.
//
// `respond` is scenario code. It receives the current request's messages and
// tool results transiently, so it may inspect request content to choose a reply;
// that content is not persisted in model facts. Tool-less requests (session
// titles and other auxiliary work) run on the auxiliary model and should be
// routed to `{ kind: 'text', text }` by the callback so a caller that offers no
// tools never receives a tool call.

import { createServer } from 'node:http';
import { randomInt } from 'node:crypto';
import {
  SCRIPTED_CONTEXT_WINDOW,
  SCRIPTED_MAX_TOKENS,
  SCRIPTED_MODELS,
  normalizeScriptedModels,
} from './config.mjs';

const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_FACT_RECORDS = 200;
const MAX_FACT_TEXT = 200;
const MAX_MODEL_ID_LENGTH = 256;
const MAX_TOOL_FIELD_LENGTH = 200;
const MAX_MARKER_LENGTH = 4096;

const MESSAGE_PATHS = new Set(['/v1/messages', '/messages']);
const MODEL_PATHS = new Set(['/v1/models', '/models']);

/**
 * Structural facts retained by the scripted endpoint.
 *
 * `toolResults[].matchedMarker` is true when no marker was requested or when
 * the requested `expectResultContains` substring appeared in the transient
 * result text; it is false when a requested marker was absent. Result text is
 * never retained. `messageRequests[].status` is null when the client aborted
 * before a response started.
 *
 * @typedef {object} ScriptedFacts
 * @property {{
 *   total: number,
 *   messages: number,
 *   catalog: number,
 *   other: number,
 *   rejected: number,
 *   byKind: { main: number, title: number, auxiliary: number },
 * }} requests
 * @property {string[]} models
 * @property {string[]} offeredTools
 * @property {{
 *   sequence: number,
 *   kind: 'main' | 'title' | 'auxiliary',
 *   model: string,
 *   offeredTools: string[],
 *   toolUseIds: string[],
 *   status: number | null,
 * }[]} messageRequests
 * @property {{ id: string, name: string }[]} toolUses
 * @property {{ toolUseId: string, isError: boolean, matchedMarker: boolean }[]} toolResults
 * @property {number[]} httpStatuses
 */

/**
 * @typedef {object} ScriptedRequest
 * @property {number} sequence 1-based message request index.
 * @property {'main' | 'title' | 'auxiliary'} kind
 * @property {string} model
 * @property {string[]} offeredTools
 * @property {unknown[]} messages Transient request messages; never persisted.
 * @property {{ toolUseId: string, isError: boolean, text: string, matchedMarker: boolean }[]} toolResults
 */

/**
 * @typedef {{ kind: 'text', text: string }
 *   | { kind: 'tool', id: string, name: string, input: Record<string, unknown>, expectResultContains?: string }
 * } ScriptedDecision
 */

class RequestError extends Error {}
class DecisionError extends Error {}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function clip(value, limit = MAX_FACT_TEXT) {
  return value.length <= limit ? value : value.slice(0, limit);
}

function appendBounded(list, value, limit = MAX_FACT_RECORDS) {
  if (list.length >= limit) list.shift();
  list.push(value);
}

function addDistinct(list, value, limit = MAX_FACT_RECORDS) {
  if (value === '' || list.includes(value) || list.length >= limit) return;
  list.push(value);
}

function routePath(rawUrl) {
  let path = typeof rawUrl === 'string' ? rawUrl : '/';
  const query = path.indexOf('?');
  if (query !== -1) path = path.slice(0, query);
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  return path;
}

function textOfToolResult(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

function extractToolResults(messages) {
  const results = [];
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (!isPlainObject(block) || block.type !== 'tool_result') continue;
      if (typeof block.tool_use_id !== 'string') continue;
      results.push({
        toolUseId: block.tool_use_id,
        isError: block.is_error === true,
        text: textOfToolResult(block.content),
      });
    }
  }
  return results;
}

function parseMessageRequest(body) {
  if (!isPlainObject(body)) throw new RequestError('Request body must be a JSON object.');
  if (typeof body.model !== 'string' || body.model.length === 0 || body.model.length > MAX_MODEL_ID_LENGTH) {
    throw new RequestError('model must be a non-empty string of at most 256 characters.');
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new RequestError('messages must be a non-empty array.');
  }
  for (const [index, message] of body.messages.entries()) {
    if (!isPlainObject(message)) throw new RequestError(`messages[${index}] must be an object.`);
    if (typeof message.role !== 'string' || message.role.length === 0) {
      throw new RequestError(`messages[${index}].role must be a non-empty string.`);
    }
    if (typeof message.content !== 'string' && !Array.isArray(message.content)) {
      throw new RequestError(`messages[${index}].content must be a string or an array.`);
    }
  }
  const offeredTools = [];
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) throw new RequestError('tools must be an array when present.');
    for (const [index, tool] of body.tools.entries()) {
      if (!isPlainObject(tool) || typeof tool.name !== 'string' || tool.name.length === 0) {
        throw new RequestError(`tools[${index}] must be an object with a non-empty name.`);
      }
      offeredTools.push(tool.name);
    }
  }
  return {
    model: body.model,
    messages: body.messages,
    offeredTools,
    toolResults: extractToolResults(body.messages),
  };
}

// Requests that offer tools are agent turns. Tool-less requests are identified
// by the configured model role when one is set: the default auxiliary model
// carries role "title", so title calls are labelled "title" without inspecting
// their prompt. Any other tool-less request is "auxiliary".
function classifyRequest(parsed, rolesByModel) {
  if (parsed.offeredTools.length > 0) return 'main';
  const role = rolesByModel.get(parsed.model);
  return role === 'title' || role === 'auxiliary' ? role : 'auxiliary';
}

function validateJsonValue(value, path, seen, depth) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new DecisionError(`${path} must contain only finite numbers.`);
    return;
  }
  if (depth > 64) throw new DecisionError(`${path} is nested too deeply.`);
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new DecisionError(`${path} must not contain circular references.`);
    seen.add(value);
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value)) throw new DecisionError(`${path}[${index}] must not be a sparse array hole.`);
      validateJsonValue(value[index], `${path}[${index}]`, seen, depth + 1);
    }
    seen.delete(value);
    return;
  }
  if (typeof value === 'object') {
    if (!isPlainObject(value)) throw new DecisionError(`${path} must contain only plain objects and arrays.`);
    if (seen.has(value)) throw new DecisionError(`${path} must not contain circular references.`);
    seen.add(value);
    for (const [key, item] of Object.entries(value)) {
      validateJsonValue(item, `${path}.${key}`, seen, depth + 1);
    }
    seen.delete(value);
    return;
  }
  throw new DecisionError(`${path} must contain only JSON values.`);
}

function validateDecision(decision) {
  if (!isPlainObject(decision)) throw new DecisionError('respond must return an object.');
  if (decision.kind === 'text') {
    for (const key of Object.keys(decision)) {
      if (key !== 'kind' && key !== 'text') {
        throw new DecisionError(`text response has unknown field "${key}".`);
      }
    }
    if (typeof decision.text !== 'string') {
      throw new DecisionError('text response requires a string "text" field.');
    }
    return { kind: 'text', text: decision.text };
  }
  if (decision.kind === 'tool') {
    for (const key of Object.keys(decision)) {
      if (key !== 'kind' && key !== 'id' && key !== 'name' && key !== 'input' && key !== 'expectResultContains') {
        throw new DecisionError(`tool response has unknown field "${key}".`);
      }
    }
    for (const field of ['id', 'name']) {
      const value = decision[field];
      if (
        typeof value !== 'string'
        || value.length === 0
        || value.length > MAX_TOOL_FIELD_LENGTH
        || /[\u0000-\u001f\u007f]/.test(value)
      ) {
        throw new DecisionError(
          `tool response requires a non-empty "${field}" string of at most ${MAX_TOOL_FIELD_LENGTH} characters without control characters.`,
        );
      }
    }
    if (!isPlainObject(decision.input)) {
      throw new DecisionError('tool response "input" must be a JSON object.');
    }
    validateJsonValue(decision.input, 'input', new Set(), 0);
    if (decision.expectResultContains !== undefined) {
      if (
        typeof decision.expectResultContains !== 'string'
        || decision.expectResultContains.length === 0
        || decision.expectResultContains.length > MAX_MARKER_LENGTH
      ) {
        throw new DecisionError(
          `tool response "expectResultContains" must be a non-empty string of at most ${MAX_MARKER_LENGTH} characters.`,
        );
      }
    }
    return {
      kind: 'tool',
      id: decision.id,
      name: decision.name,
      input: decision.input,
      ...(decision.expectResultContains === undefined
        ? {}
        : { expectResultContains: decision.expectResultContains }),
    };
  }
  throw new DecisionError('respond must return kind "text" or "tool".');
}

function sseEvents(decision, model, sequence) {
  const events = [
    ['message_start', {
      type: 'message_start',
      message: {
        id: `msg_acceptance_${sequence}`,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    }],
  ];
  if (decision.kind === 'text') {
    events.push(['content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    }]);
    events.push(['content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: decision.text },
    }]);
  } else {
    events.push(['content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: decision.id, name: decision.name, input: {} },
    }]);
    events.push(['content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(decision.input) },
    }]);
  }
  events.push(['content_block_stop', { type: 'content_block_stop', index: 0 }]);
  events.push(['message_delta', {
    type: 'message_delta',
    delta: {
      stop_reason: decision.kind === 'tool' ? 'tool_use' : 'end_turn',
      stop_sequence: null,
    },
    usage: { output_tokens: 1 },
  }]);
  events.push(['message_stop', { type: 'message_stop' }]);
  return events;
}

function errorBody(type, message) {
  return { type: 'error', error: { type, message } };
}

function sendJson(response, status, payload) {
  if (response.destroyed || response.writableEnded) return false;
  try {
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
    response.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(body)),
      'Cache-Control': 'no-store',
      'Connection': 'close',
    });
    response.end(body);
    return true;
  } catch {
    return false;
  }
}

function waitForDrainOrClose(response) {
  return new Promise(resolve => {
    const done = () => {
      response.off('drain', done);
      response.off('close', done);
      response.off('error', done);
      resolve();
    };
    response.once('drain', done);
    response.once('close', done);
    response.once('error', done);
  });
}

async function writeSse(response, events, onStart) {
  if (response.destroyed || response.writableEnded) return false;
  try {
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Connection': 'close',
      'X-Accel-Buffering': 'no',
    });
    onStart();
    for (const [event, fields] of events) {
      if (response.destroyed || response.writableEnded) return false;
      const chunk = `event: ${event}\ndata: ${JSON.stringify(fields)}\n\n`;
      if (!response.write(chunk)) await waitForDrainOrClose(response);
    }
    if (!response.destroyed && !response.writableEnded) response.end();
    return true;
  } catch {
    return false;
  }
}

function readRequestBody(request) {
  return new Promise(resolve => {
    let size = 0;
    let tooLarge = false;
    let settled = false;
    const chunks = [];
    const cleanup = () => {
      request.off('data', onData);
      request.off('end', onEnd);
      request.off('aborted', onAborted);
      request.off('error', onError);
      request.off('close', onClose);
    };
    const finish = result => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const onData = chunk => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      finish({ tooLarge, text: tooLarge ? '' : Buffer.concat(chunks).toString('utf8') });
    };
    const onAborted = () => finish(null);
    const onError = () => finish(null);
    const onClose = () => {
      if (!request.complete) finish(null);
    };
    request.on('data', onData);
    request.once('end', onEnd);
    request.once('aborted', onAborted);
    request.once('error', onError);
    request.once('close', onClose);
  });
}

/**
 * Start the scripted Messages provider on an ephemeral loopback port.
 *
 * `respond({ facts, request })` returns `{ kind: 'text', text }` or
 * `{ kind: 'tool', id, name, input, expectResultContains? }`. The optional
 * marker makes later `toolResults` facts report whether the matching result
 * contained it. `respond` may be synchronous or return a Promise.
 *
 * `facts` passed to `respond` is a snapshot before the current message request
 * is committed to `messageRequests`; `request.sequence` is the index it will
 * receive. New tool results from the current request are already reflected in
 * `facts.toolResults`. Invalid decisions or callback exceptions produce a
 * structured JSON 500 without storing prompt text or the exception message.
 *
 * The returned `baseUrl` is the loopback origin without `/v1` (for the
 * provider profile's `baseURL`); `url` is the full loopback `/v1/messages`
 * endpoint and contains no credentials.
 *
 * @param {{
 *   respond: (input: { facts: ScriptedFacts, request: ScriptedRequest }) => ScriptedDecision | Promise<ScriptedDecision>,
 *   models?: unknown,
 * }} options
 * @returns {Promise<{
 *   port: number,
 *   baseUrl: string,
 *   url: string,
 *   facts: () => ScriptedFacts,
 *   close: () => Promise<void>,
 * }>}
 */
export async function startScriptedModel(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('startScriptedModel options must be an object.');
  for (const key of Object.keys(options)) {
    if (key !== 'respond' && key !== 'models') {
      throw new TypeError(`startScriptedModel has unknown option "${key}".`);
    }
  }
  if (typeof options.respond !== 'function') throw new TypeError('respond must be a function.');
  const respond = options.respond;
  const models = normalizeScriptedModels(options.models === undefined ? SCRIPTED_MODELS : options.models);
  const rolesByModel = new Map(models.map(model => [model.id, model.role]));

  let totalRequests = 0;
  let messageCount = 0;
  let catalogCount = 0;
  let otherCount = 0;
  let rejectedCount = 0;
  let messageSequence = 0;
  const byKind = { main: 0, title: 0, auxiliary: 0 };
  const modelsSeen = [];
  const offeredToolsSeen = [];
  const messageRequests = [];
  const toolUses = [];
  const toolResults = [];
  const httpStatuses = [];
  const emittedToolIds = new Set();
  const expectedMarkers = new Map();
  const seenResultIds = new Set();

  /** @returns {ScriptedFacts} */
  function snapshotFacts() {
    return {
      requests: {
        total: totalRequests,
        messages: messageCount,
        catalog: catalogCount,
        other: otherCount,
        rejected: rejectedCount,
        byKind: { ...byKind },
      },
      models: [...modelsSeen],
      offeredTools: [...offeredToolsSeen],
      messageRequests: messageRequests.map(entry => ({
        sequence: entry.sequence,
        kind: entry.kind,
        model: entry.model,
        offeredTools: [...entry.offeredTools],
        toolUseIds: [...entry.toolUseIds],
        status: entry.status,
      })),
      toolUses: toolUses.map(use => ({ id: use.id, name: use.name })),
      toolResults: toolResults.map(result => ({
        toolUseId: result.toolUseId,
        isError: result.isError,
        matchedMarker: result.matchedMarker,
      })),
      httpStatuses: [...httpStatuses],
    };
  }

  function recordStatus(status) {
    appendBounded(httpStatuses, status);
    if (status >= 400) rejectedCount += 1;
  }

  function catalogPayload() {
    return {
      data: models.map(model => ({
        id: model.id,
        type: 'model',
        display_name: model.name,
        name: model.name,
        max_input_tokens: SCRIPTED_CONTEXT_WINDOW,
        max_tokens: SCRIPTED_MAX_TOKENS,
      })),
      has_more: false,
      first_id: models[0].id,
      last_id: models[models.length - 1].id,
    };
  }

  function newMessageEntry(sequence, kind, model, offeredTools) {
    return {
      sequence,
      kind,
      model: clip(model),
      offeredTools: offeredTools.map(name => clip(name)),
      toolUseIds: [],
      status: null,
      committed: false,
    };
  }

  function commitEntry(entry) {
    if (entry.committed) return;
    entry.committed = true;
    messageSequence = entry.sequence;
    messageCount += 1;
    byKind[entry.kind] += 1;
    addDistinct(modelsSeen, entry.model);
    for (const name of entry.offeredTools) addDistinct(offeredToolsSeen, name);
    appendBounded(messageRequests, entry);
  }

  async function handleMessages(request, response) {
    const result = await readRequestBody(request);
    if (result === null || response.destroyed) return;
    if (result.tooLarge) {
      otherCount += 1;
      if (sendJson(response, 413, errorBody('request_too_large', `Request body exceeds ${MAX_REQUEST_BYTES} bytes.`))) {
        recordStatus(413);
      }
      return;
    }
    let parsed;
    try {
      let body;
      try {
        body = JSON.parse(result.text);
      } catch {
        throw new RequestError('Request body must be valid JSON.');
      }
      parsed = parseMessageRequest(body);
    } catch (error) {
      if (!(error instanceof RequestError)) throw error;
      otherCount += 1;
      if (sendJson(response, 400, errorBody('invalid_request_error', error.message))) recordStatus(400);
      return;
    }

    const kind = classifyRequest(parsed, rolesByModel);
    const toolResultsForCallback = [];
    for (const resultItem of parsed.toolResults) {
      const expected = expectedMarkers.get(resultItem.toolUseId);
      const matchedMarker = expected === undefined ? true : resultItem.text.includes(expected);
      if (emittedToolIds.has(resultItem.toolUseId) && !seenResultIds.has(resultItem.toolUseId)) {
        seenResultIds.add(resultItem.toolUseId);
        appendBounded(toolResults, {
          toolUseId: clip(resultItem.toolUseId),
          isError: resultItem.isError,
          matchedMarker,
        });
      }
      toolResultsForCallback.push({
        toolUseId: resultItem.toolUseId,
        isError: resultItem.isError,
        text: resultItem.text,
        matchedMarker,
      });
    }

    const sequence = messageSequence + 1;
    const requestInfo = {
      sequence,
      kind,
      model: parsed.model,
      offeredTools: parsed.offeredTools,
      messages: parsed.messages,
      toolResults: toolResultsForCallback,
    };
    const entry = newMessageEntry(sequence, kind, parsed.model, parsed.offeredTools);
    let decision;
    let failure = null;
    try {
      decision = validateDecision(await respond({ facts: snapshotFacts(), request: requestInfo }));
    } catch (error) {
      failure = error instanceof DecisionError
        ? `Scripted respond returned an invalid response: ${error.message}`
        : 'Scripted respond callback failed.';
    }
    if (failure !== null) {
      if (response.destroyed || response.writableEnded) {
        entry.status = null;
        commitEntry(entry);
        return;
      }
      entry.status = 500;
      commitEntry(entry);
      if (sendJson(response, 500, errorBody('api_error', failure))) recordStatus(500);
      return;
    }

    const events = sseEvents(decision, parsed.model, sequence);
    if (response.destroyed || response.writableEnded) {
      entry.status = null;
      commitEntry(entry);
      return;
    }
    await writeSse(response, events, () => {
      entry.status = 200;
      if (decision.kind === 'tool') {
        emittedToolIds.add(decision.id);
        if (decision.expectResultContains !== undefined) {
          expectedMarkers.set(decision.id, decision.expectResultContains);
        }
        const storedId = clip(decision.id);
        appendBounded(toolUses, { id: storedId, name: clip(decision.name) });
        entry.toolUseIds.push(storedId);
      }
      commitEntry(entry);
      recordStatus(200);
    });
    if (entry.status === null) commitEntry(entry);
  }

  async function handleHttpRequest(request, response) {
    totalRequests += 1;
    const method = request.method ?? 'UNKNOWN';
    const path = routePath(request.url);
    if (MODEL_PATHS.has(path)) {
      if (method !== 'GET') {
        otherCount += 1;
        if (sendJson(response, 405, errorBody('invalid_request_error', 'Only GET is supported for the models endpoint.'))) {
          recordStatus(405);
        }
        return;
      }
      catalogCount += 1;
      if (sendJson(response, 200, catalogPayload())) recordStatus(200);
      return;
    }
    if (MESSAGE_PATHS.has(path)) {
      if (method !== 'POST') {
        otherCount += 1;
        if (sendJson(response, 405, errorBody('invalid_request_error', 'Only POST is supported for the messages endpoint.'))) {
          recordStatus(405);
        }
        return;
      }
      await handleMessages(request, response);
      return;
    }
    otherCount += 1;
    if (sendJson(response, 404, errorBody('not_found_error', 'Unsupported route.'))) recordStatus(404);
  }

  const server = createServer((request, response) => {
    response.on('error', () => {});
    request.on('error', () => {});
    handleHttpRequest(request, response).catch(() => {
      if (response.destroyed || response.writableEnded) return;
      if (!response.headersSent) {
        if (sendJson(response, 500, errorBody('api_error', 'Scripted model failed to handle the request.'))) {
          recordStatus(500);
        }
      } else {
        response.destroy();
      }
    });
  });
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
  });
  server.on('clientError', (_error, socket) => {
    if (socket.writable) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    } else {
      socket.destroy();
    }
  });

  // A port in this range is accepted by browsers and fetch. An OS-assigned
  // ephemeral port can land on Chromium's unsafe-port list (for example 5061),
  // which makes a healthy loopback server unreachable from the driver.
  await new Promise((resolveStart, rejectStart) => {
    let attempts = 0;
    const tryListen = () => {
      const onError = error => {
        server.off('listening', onListening);
        if (error?.code === 'EADDRINUSE' && attempts < 20) {
          attempts += 1;
          tryListen();
          return;
        }
        rejectStart(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolveStart();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(30000 + randomInt(0, 15000), '127.0.0.1');
    };
    tryListen();
  });
  server.on('error', () => {});
  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new Error('Scripted model failed to bind a loopback port.');
  }
  const port = address.port;
  const baseUrl = `http://127.0.0.1:${port}`;

  let closePromise = null;
  function close() {
    if (closePromise !== null) return closePromise;
    closePromise = new Promise(resolveClose => {
      server.close(() => resolveClose());
      server.closeIdleConnections?.();
      for (const socket of sockets) socket.destroy();
    });
    return closePromise;
  }

  return {
    port,
    baseUrl,
    url: `${baseUrl}/v1/messages`,
    facts: snapshotFacts,
    close,
  };
}
