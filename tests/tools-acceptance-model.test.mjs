import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import {
  SCRIPTED_API_KEY_ENV,
  SCRIPTED_MODELS,
  SCRIPTED_ROUTE,
  scriptedModelEnv,
  scriptedOverlayYaml,
  scriptedProviderConfig,
  scriptedProviderProfile,
  startScriptedModel,
} from '../tools/acceptance/model/index.mjs';

const TOOLS = [
  {
    name: 'read_file',
    description: 'Read one file.',
    input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'edit_file',
    description: 'Apply edits to one file.',
    input_schema: { type: 'object', properties: {} },
  },
];

const SSE_SEQUENCE = [
  'message_start',
  'content_block_start',
  'content_block_delta',
  'content_block_stop',
  'message_delta',
  'message_stop',
];

function parseSse(text) {
  const events = [];
  for (const frame of text.split(/\r?\n\r?\n/)) {
    if (frame.trim() === '') continue;
    let event = null;
    const data = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith('event: ')) event = line.slice(7);
      else if (line.startsWith('data: ')) data.push(line.slice(6));
    }
    assert.ok(event, 'every SSE frame carries an event name');
    assert.ok(data.length > 0, 'every SSE frame carries a data line');
    const parsed = JSON.parse(data.join('\n'));
    events.push({ event, data: parsed });
  }
  return events;
}

async function postMessages(model, body, headers = {}) {
  const response = await fetch(`${model.baseUrl}/v1/messages?beta=true`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'openai-beta': 'assistants=v2',
      'x-api-key': 'dummy-header-value',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await response.text();
  const contentType = response.headers.get('content-type') ?? '';
  return {
    response,
    text,
    events: contentType.startsWith('text/event-stream') ? parseSse(text) : null,
  };
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition.');
    await delay(10);
  }
}

function assertSseEnvelope(events, expectedModel) {
  assert.deepEqual(events.map(item => item.event), SSE_SEQUENCE);
  for (const item of events) assert.equal(item.data.type, item.event);
  assert.equal(events[0].data.message.type, 'message');
  assert.equal(events[0].data.message.role, 'assistant');
  assert.equal(events[0].data.message.model, expectedModel);
  assert.equal(typeof events[0].data.message.usage, 'object');
  assert.equal(events[0].data.message.usage.output_tokens, 0);
  assert.equal(events[3].data.index, 0);
  assert.equal(typeof events[4].data.usage, 'object');
}

test('serves a text turn as ordered Anthropic SSE and keeps only structural facts', async t => {
  const promptSecret = 'PROMPT_SECRET_MARKER_7f3a';
  const headerSecret = 'HEADER_SECRET_MARKER_9c1d';
  const reply = 'Acceptance scripted reply.';
  let seen = null;
  const model = await startScriptedModel({
    respond: ({ facts, request }) => {
      seen = {
        kind: request.kind,
        model: request.model,
        offeredTools: request.offeredTools,
        toolResults: request.toolResults,
        messageCount: request.messages.length,
        priorFactsMessages: facts.requests.messages,
        factsKeys: Object.keys(facts).sort(),
      };
      return { kind: 'text', text: reply };
    },
  });
  t.after(() => model.close());

  const { response, events } = await postMessages(
    model,
    {
      model: 'acceptance-scripted',
      max_tokens: 64,
      messages: [{ role: 'user', content: promptSecret }],
      tools: TOOLS,
    },
    { authorization: `Bearer ${headerSecret}`, 'x-api-key': headerSecret },
  );
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/);
  assert.equal(response.headers.get('cache-control'), 'no-cache');
  assertSseEnvelope(events, 'acceptance-scripted');
  assert.deepEqual(events[1].data.content_block, { type: 'text', text: '' });
  assert.deepEqual(events[2].data.delta, { type: 'text_delta', text: reply });
  assert.equal(events[4].data.delta.stop_reason, 'end_turn');
  assert.equal(events[5].data.type, 'message_stop');

  assert.equal(seen.kind, 'main');
  assert.equal(seen.model, 'acceptance-scripted');
  assert.deepEqual(seen.offeredTools, ['read_file', 'edit_file']);
  assert.deepEqual(seen.toolResults, []);
  assert.equal(seen.messageCount, 1);
  assert.equal(seen.priorFactsMessages, 0);
  assert.deepEqual(seen.factsKeys, [
    'httpStatuses',
    'messageRequests',
    'models',
    'offeredTools',
    'requests',
    'toolResults',
    'toolUses',
  ]);

  const facts = model.facts();
  assert.deepEqual(facts.requests, {
    total: 1,
    messages: 1,
    catalog: 0,
    other: 0,
    rejected: 0,
    byKind: { main: 1, title: 0, auxiliary: 0 },
  });
  assert.deepEqual(facts.models, ['acceptance-scripted']);
  assert.deepEqual(facts.offeredTools, ['read_file', 'edit_file']);
  assert.deepEqual(facts.messageRequests, [{
    sequence: 1,
    kind: 'main',
    model: 'acceptance-scripted',
    offeredTools: ['read_file', 'edit_file'],
    toolUseIds: [],
    status: 200,
  }]);
  assert.deepEqual(facts.toolUses, []);
  assert.deepEqual(facts.toolResults, []);
  assert.deepEqual(facts.httpStatuses, [200]);

  const serialized = JSON.stringify(facts);
  assert.equal(serialized.includes(promptSecret), false);
  assert.equal(serialized.includes(headerSecret), false);
  assert.equal(serialized.includes(reply), false);
  assert.equal(Object.prototype.hasOwnProperty.call(facts, 'messages'), false);
});

test('streams tool arguments and records structural tool results with marker outcomes', async t => {
  const resultSecret = 'RESULT_SECRET_MARKER_2b8e';
  const errorSecret = 'ERROR_SECRET_MARKER_5d0f';
  const input = {
    path: 'src/example.txt',
    edits: [{ oldText: 'old line', newText: 'new line' }],
    options: { create: true, retries: 2, metadata: null, tags: ['a', 'b'] },
  };
  const model = await startScriptedModel({
    respond: ({ request }) => {
      assert.equal(request.kind, 'main');
      if (request.sequence === 1) {
        return {
          kind: 'tool',
          id: 'toolu_edit_1',
          name: 'edit_file',
          input,
          expectResultContains: 'EDIT_APPLIED_MARKER',
        };
      }
      if (request.sequence === 2) {
        const editResult = request.toolResults.find(result => result.toolUseId === 'toolu_edit_1');
        assert.ok(editResult);
        assert.equal(editResult.isError, false);
        assert.equal(editResult.matchedMarker, true);
        assert.equal(editResult.text.includes(resultSecret), true);
        return {
          kind: 'tool',
          id: 'toolu_read_2',
          name: 'read_file',
          input: { path: 'src/example.txt' },
          expectResultContains: 'SHOULD_NOT_APPEAR',
        };
      }
      const readResult = request.toolResults.find(result => result.toolUseId === 'toolu_read_2');
      assert.ok(readResult);
      assert.equal(readResult.isError, true);
      assert.equal(readResult.matchedMarker, false);
      return { kind: 'text', text: 'Recovered after tool results.' };
    },
  });
  t.after(() => model.close());

  const first = await postMessages(model, {
    model: 'acceptance-scripted',
    messages: [{ role: 'user', content: 'edit please' }],
    tools: TOOLS,
  });
  assert.equal(first.response.status, 200);
  assertSseEnvelope(first.events, 'acceptance-scripted');
  assert.deepEqual(first.events[1].data.content_block, {
    type: 'tool_use',
    id: 'toolu_edit_1',
    name: 'edit_file',
    input: {},
  });
  assert.equal(first.events[2].data.delta.type, 'input_json_delta');
  assert.deepEqual(JSON.parse(first.events[2].data.delta.partial_json), input);
  assert.equal(first.events[4].data.delta.stop_reason, 'tool_use');
  let facts = model.facts();
  assert.deepEqual(facts.toolUses, [{ id: 'toolu_edit_1', name: 'edit_file' }]);
  assert.deepEqual(facts.messageRequests[0].toolUseIds, ['toolu_edit_1']);
  assert.deepEqual(facts.toolResults, []);

  const secondBody = {
    model: 'acceptance-scripted',
    messages: [
      { role: 'user', content: 'edit please' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_edit_1', name: 'edit_file', input }],
      },
      {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'toolu_edit_1',
          is_error: false,
          content: [{ type: 'text', text: `prefix ${resultSecret} EDIT_APPLIED_MARKER suffix` }],
        }],
      },
    ],
    tools: TOOLS,
  };
  const second = await postMessages(model, secondBody);
  assert.equal(second.response.status, 200);
  assertSseEnvelope(second.events, 'acceptance-scripted');
  assert.deepEqual(second.events[1].data.content_block, {
    type: 'tool_use',
    id: 'toolu_read_2',
    name: 'read_file',
    input: {},
  });
  assert.deepEqual(JSON.parse(second.events[2].data.delta.partial_json), { path: 'src/example.txt' });
  assert.equal(second.events[4].data.delta.stop_reason, 'tool_use');
  facts = model.facts();
  assert.deepEqual(facts.toolUses, [
    { id: 'toolu_edit_1', name: 'edit_file' },
    { id: 'toolu_read_2', name: 'read_file' },
  ]);
  assert.deepEqual(facts.toolResults, [
    { toolUseId: 'toolu_edit_1', isError: false, matchedMarker: true },
  ]);
  assert.deepEqual(facts.messageRequests.map(request => request.sequence), [1, 2]);
  assert.deepEqual(facts.messageRequests.map(request => request.toolUseIds), [
    ['toolu_edit_1'],
    ['toolu_read_2'],
  ]);

  const thirdBody = {
    model: 'acceptance-scripted',
    messages: [
      ...secondBody.messages,
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_read_2', name: 'read_file', input: { path: 'src/example.txt' } }],
      },
      {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'toolu_read_2',
          is_error: true,
          content: `ENOENT ${errorSecret}`,
        }],
      },
    ],
    tools: TOOLS,
  };
  const third = await postMessages(model, thirdBody);
  assert.equal(third.response.status, 200);
  assertSseEnvelope(third.events, 'acceptance-scripted');
  assert.deepEqual(third.events[2].data.delta, { type: 'text_delta', text: 'Recovered after tool results.' });
  assert.equal(third.events[4].data.delta.stop_reason, 'end_turn');
  facts = model.facts();
  assert.deepEqual(facts.toolResults, [
    { toolUseId: 'toolu_edit_1', isError: false, matchedMarker: true },
    { toolUseId: 'toolu_read_2', isError: true, matchedMarker: false },
  ]);
  assert.deepEqual(facts.messageRequests.map(request => request.status), [200, 200, 200]);
  assert.deepEqual(facts.requests.byKind, { main: 3, title: 0, auxiliary: 0 });
  const serialized = JSON.stringify(facts);
  assert.equal(serialized.includes(resultSecret), false);
  assert.equal(serialized.includes(errorSecret), false);
  assert.equal(serialized.includes('EDIT_APPLIED_MARKER'), false);
  assert.equal(serialized.includes('SHOULD_NOT_APPEAR'), false);
  for (const result of facts.toolResults) {
    assert.deepEqual(Object.keys(result).sort(), ['isError', 'matchedMarker', 'toolUseId']);
  }
});

test('serves the catalog on both roots and classifies tool-less requests by model role', async t => {
  const model = await startScriptedModel({
    respond: ({ request }) => ({
      kind: 'text',
      text: request.kind === 'title' ? 'Scripted title' : `Reply from ${request.kind}`,
    }),
  });
  t.after(() => model.close());

  for (const path of ['/v1/models', '/models', '/v1/models?limit=1000', '/v1/models/']) {
    const response = await fetch(`${model.baseUrl}${path}`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
    const catalog = await response.json();
    assert.deepEqual(catalog.data.map(entry => entry.id), ['acceptance-scripted', 'acceptance-scripted-aux']);
    assert.deepEqual(catalog.data.map(entry => entry.display_name), ['Acceptance Scripted', 'Acceptance Scripted Auxiliary']);
    assert.deepEqual(catalog.data.map(entry => entry.name), ['Acceptance Scripted', 'Acceptance Scripted Auxiliary']);
    assert.ok(catalog.data.every(entry => Number.isInteger(entry.max_input_tokens) && entry.max_input_tokens > 0));
    assert.ok(catalog.data.every(entry => Number.isInteger(entry.max_tokens) && entry.max_tokens > 0));
    assert.equal(catalog.has_more, false);
  }

  const title = await postMessages(model, {
    model: 'acceptance-scripted-aux',
    messages: [{ role: 'user', content: 'Name this session.' }],
  });
  assert.equal(title.response.status, 200);
  assertSseEnvelope(title.events, 'acceptance-scripted-aux');
  assert.equal(title.events[2].data.delta.text, 'Scripted title');

  const auxiliary = await postMessages(model, {
    model: 'acceptance-scripted',
    messages: [{ role: 'user', content: 'Translate this.' }],
  });
  assert.equal(auxiliary.response.status, 200);
  assertSseEnvelope(auxiliary.events, 'acceptance-scripted');
  assert.equal(auxiliary.events[2].data.delta.text, 'Reply from auxiliary');

  const facts = model.facts();
  assert.deepEqual(facts.requests, {
    total: 6,
    messages: 2,
    catalog: 4,
    other: 0,
    rejected: 0,
    byKind: { main: 0, title: 1, auxiliary: 1 },
  });
  assert.deepEqual(facts.messageRequests.map(request => request.kind), ['title', 'auxiliary']);
  assert.deepEqual(facts.messageRequests.map(request => request.offeredTools), [[], []]);
  assert.deepEqual(facts.models, ['acceptance-scripted-aux', 'acceptance-scripted']);
  assert.deepEqual(facts.offeredTools, []);
  assert.deepEqual(facts.httpStatuses, [200, 200, 200, 200, 200, 200]);
});

test('serves a configured custom model list', async t => {
  const model = await startScriptedModel({
    models: ['alpha-model', { id: 'beta-model', name: 'Beta Model' }],
    respond: ({ request }) => ({ kind: 'text', text: request.model }),
  });
  t.after(() => model.close());

  const response = await fetch(`${model.baseUrl}/models`);
  assert.equal(response.status, 200);
  const catalog = await response.json();
  assert.deepEqual(catalog.data.map(entry => entry.id), ['alpha-model', 'beta-model']);
  assert.deepEqual(catalog.data.map(entry => entry.display_name), ['alpha-model', 'Beta Model']);

  const turn = await postMessages(model, {
    model: 'beta-model',
    messages: [{ role: 'user', content: 'use the custom model' }],
  });
  assert.equal(turn.response.status, 200);
  assert.equal(turn.events[2].data.delta.text, 'beta-model');
  const facts = model.facts();
  assert.deepEqual(facts.models, ['beta-model']);
  assert.deepEqual(facts.messageRequests[0].kind, 'auxiliary');
});

test('answers malformed and unknown requests with structured 4xx errors and keeps serving', async t => {
  const model = await startScriptedModel({ respond: () => ({ kind: 'text', text: 'ok' }) });
  t.after(() => model.close());

  const malformed = await postMessages(model, '{"model": "acceptance-scripted",');
  assert.equal(malformed.response.status, 400);
  assert.match(malformed.response.headers.get('content-type') ?? '', /^application\/json/);
  const malformedBody = JSON.parse(malformed.text);
  assert.equal(malformedBody.type, 'error');
  assert.equal(malformedBody.error.type, 'invalid_request_error');
  assert.match(malformedBody.error.message, /valid JSON/);

  const missingMessages = await postMessages(model, { model: 'acceptance-scripted' });
  assert.equal(missingMessages.response.status, 400);
  assert.equal(JSON.parse(missingMessages.text).error.type, 'invalid_request_error');

  const badTools = await postMessages(model, {
    model: 'acceptance-scripted',
    messages: [{ role: 'user', content: 'hello' }],
    tools: 'not-an-array',
  });
  assert.equal(badTools.response.status, 400);
  assert.equal(JSON.parse(badTools.text).error.type, 'invalid_request_error');

  const unknown = await fetch(`${model.baseUrl}/not-a-route`);
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).error.type, 'not_found_error');

  const wrongMethod = await fetch(`${model.baseUrl}/v1/messages`);
  assert.equal(wrongMethod.status, 405);
  assert.equal((await wrongMethod.json()).error.type, 'invalid_request_error');

  const wrongCatalogMethod = await fetch(`${model.baseUrl}/v1/models`, { method: 'POST' });
  assert.equal(wrongCatalogMethod.status, 405);
  assert.equal((await wrongCatalogMethod.json()).error.type, 'invalid_request_error');

  const ok = await postMessages(model, {
    model: 'acceptance-scripted',
    messages: [{ role: 'user', content: 'still alive' }],
    tools: TOOLS,
  });
  assert.equal(ok.response.status, 200);
  assertSseEnvelope(ok.events, 'acceptance-scripted');
  assert.equal(ok.events[2].data.delta.text, 'ok');

  const facts = model.facts();
  assert.deepEqual(facts.requests, {
    total: 7,
    messages: 1,
    catalog: 0,
    other: 6,
    rejected: 6,
    byKind: { main: 1, title: 0, auxiliary: 0 },
  });
  assert.deepEqual(facts.httpStatuses, [400, 400, 400, 404, 405, 405, 200]);
  assert.deepEqual(facts.messageRequests.map(request => request.status), [200]);
});

test('rejects invalid respond shapes with a structured 500 and keeps serving', async t => {
  let calls = 0;
  const model = await startScriptedModel({
    respond: () => {
      calls += 1;
      if (calls === 1) return { kind: 'bogus' };
      if (calls === 2) return { kind: 'text', text: 42 };
      if (calls === 3) return { kind: 'tool', id: 'toolu_bad', name: 'edit_file', input: [] };
      if (calls === 4) return { kind: 'tool', id: 'toolu_bad', name: 'edit_file', input: { count: 1n } };
      if (calls === 5) return { kind: 'tool', id: 'toolu_bad', name: 'edit_file', input: { ok: true }, extra: true };
      return { kind: 'text', text: 'valid after bad shapes' };
    },
  });
  t.after(() => model.close());

  const expectations = [
    /kind "text" or "tool"/,
    /string "text"/,
    /"input" must be a JSON object/,
    /JSON values/,
    /unknown field "extra"/,
  ];
  for (const expected of expectations) {
    const result = await postMessages(model, {
      model: 'acceptance-scripted',
      messages: [{ role: 'user', content: 'shape check' }],
    });
    assert.equal(result.response.status, 500);
    const body = JSON.parse(result.text);
    assert.equal(body.type, 'error');
    assert.equal(body.error.type, 'api_error');
    assert.match(body.error.message, expected);
  }

  const valid = await postMessages(model, {
    model: 'acceptance-scripted',
    messages: [{ role: 'user', content: 'valid' }],
  });
  assert.equal(valid.response.status, 200);
  assert.equal(valid.events[2].data.delta.text, 'valid after bad shapes');

  const facts = model.facts();
  assert.equal(facts.requests.messages, 6);
  assert.equal(facts.requests.rejected, 5);
  assert.deepEqual(facts.messageRequests.map(request => request.status), [500, 500, 500, 500, 500, 200]);
  assert.deepEqual(facts.toolUses, []);
  assert.deepEqual(facts.toolResults, []);
});

test('rejects a throwing respond callback without crashing and serves later requests', async t => {
  let calls = 0;
  const model = await startScriptedModel({
    respond: () => {
      calls += 1;
      if (calls === 1) throw new Error('scenario failure with PROMPT_SECRET');
      return { kind: 'text', text: 'recovered' };
    },
  });
  t.after(() => model.close());

  const failed = await postMessages(model, {
    model: 'acceptance-scripted',
    messages: [{ role: 'user', content: 'PROMPT_SECRET' }],
  });
  assert.equal(failed.response.status, 500);
  const body = JSON.parse(failed.text);
  assert.equal(body.type, 'error');
  assert.equal(body.error.type, 'api_error');
  assert.equal(body.error.message.includes('PROMPT_SECRET'), false);
  assert.equal(body.error.message.includes('scenario failure'), false);

  const recovered = await postMessages(model, {
    model: 'acceptance-scripted',
    messages: [{ role: 'user', content: 'again' }],
  });
  assert.equal(recovered.response.status, 200);
  assert.equal(recovered.events[2].data.delta.text, 'recovered');
  assert.equal(JSON.stringify(model.facts()).includes('PROMPT_SECRET'), false);
});

test('survives a client abort while respond is pending and keeps serving', async t => {
  let release;
  const gate = new Promise(resolve => {
    release = resolve;
  });
  let calls = 0;
  const model = await startScriptedModel({
    respond: async ({ request }) => {
      calls += 1;
      if (calls === 1) {
        await gate;
        return { kind: 'text', text: 'reply after abort' };
      }
      return { kind: 'text', text: `reply ${request.sequence}` };
    },
  });
  t.after(() => model.close());

  const controller = new AbortController();
  const pending = fetch(`${model.baseUrl}/v1/messages?beta=true`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'acceptance-scripted',
      messages: [{ role: 'user', content: 'abort me' }],
      tools: TOOLS,
    }),
    signal: controller.signal,
  });
  await waitFor(() => calls === 1);
  controller.abort();
  await assert.rejects(pending);
  release();
  await waitFor(() => model.facts().requests.messages === 1);

  const next = await postMessages(model, {
    model: 'acceptance-scripted',
    messages: [{ role: 'user', content: 'after abort' }],
    tools: TOOLS,
  });
  assert.equal(next.response.status, 200);
  assertSseEnvelope(next.events, 'acceptance-scripted');
  assert.equal(next.events[2].data.delta.text, 'reply 2');

  const facts = model.facts();
  assert.equal(facts.requests.messages, 2);
  assert.ok([null, 200].includes(facts.messageRequests[0].status));
  assert.equal(facts.messageRequests[1].status, 200);
  assert.equal(facts.httpStatuses.at(-1), 200);
  assert.deepEqual(facts.requests.byKind, { main: 2, title: 0, auxiliary: 0 });
});

test('close is idempotent and stops the loopback listener', async () => {
  const model = await startScriptedModel({ respond: () => ({ kind: 'text', text: 'bye' }) });
  assert.equal(model.url, `${model.baseUrl}/v1/messages`);
  assert.match(model.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(model.baseUrl.includes('/v1'), false);
  assert.equal(model.port, Number(new URL(model.baseUrl).port));

  const first = model.close();
  const second = model.close();
  assert.equal(first, second);
  await Promise.all([first, second]);
  await model.close();
  await assert.rejects(() => fetch(`${model.baseUrl}/v1/models`));
});

test('builds the rc.2 provider profile and route-keyed provider config', () => {
  const profile = scriptedProviderProfile({ port: 43123 });
  assert.equal(profile.api, 'anthropic-messages');
  assert.equal(profile.baseURL, 'http://127.0.0.1:43123');
  assert.equal(profile.baseURL.endsWith('/v1'), false);
  assert.equal(profile.apiKeyEnv, SCRIPTED_API_KEY_ENV);
  assert.equal(profile.displayName, 'Acceptance Scripted');
  assert.deepEqual(profile.retryPolicy, { mode: 'normal', maxRetries: 0 });
  assert.deepEqual(profile.models.map(model => model.id), SCRIPTED_MODELS.map(model => model.id));
  for (const model of profile.models) {
    assert.equal(typeof model.name, 'string');
    assert.ok(Number.isInteger(model.contextWindow) && model.contextWindow > 0);
    assert.ok(Number.isInteger(model.maxTokens) && model.maxTokens > 0);
  }

  const config = scriptedProviderConfig({ port: 43123 });
  assert.equal(Array.isArray(config.providers), false);
  assert.deepEqual(Object.keys(config.providers), [SCRIPTED_ROUTE]);
  assert.deepEqual(config.providers[SCRIPTED_ROUTE], profile);

  const custom = scriptedProviderConfig({
    port: 43123,
    route: 'acceptance-custom',
    models: [{ id: 'alpha-model', name: 'Alpha Model' }],
  });
  assert.deepEqual(Object.keys(custom.providers), ['acceptance-custom']);
  assert.deepEqual(custom.providers['acceptance-custom'].models, [{
    id: 'alpha-model',
    name: 'Alpha Model',
    contextWindow: 200_000,
    maxTokens: 8_192,
  }]);

  assert.throws(() => scriptedProviderProfile({ port: 0 }), /port/);
  assert.throws(() => scriptedProviderProfile({ port: 65536 }), /port/);
  assert.throws(() => scriptedProviderProfile({ port: 43123, extra: true }), /unknown option/);
  assert.throws(() => scriptedProviderConfig({ port: 43123, route: 'bad route\n' }), /route/);
  assert.throws(() => scriptedProviderConfig({ port: 43123, models: [{ id: 'bad id' }] }), /models\[0\]\.id/);
  assert.throws(() => scriptedProviderProfile({ port: 43123, models: [] }), /models/);
});

test('renders safe overlay YAML with pinned models and only the credential reference', () => {
  const { env, scrub } = scriptedModelEnv();
  const dummy = env[SCRIPTED_API_KEY_ENV];
  assert.equal(typeof dummy, 'string');
  assert.ok(dummy.length > 0);
  assert.equal(/sk-ant-oat/.test(dummy), false);
  assert.equal(Object.isFrozen(env), true);

  const directory = 'C:\\acceptance\\Documents';
  const yaml = scriptedOverlayYaml({ port: 43123, workspaceDirectory: directory });
  assert.equal(yaml.includes(dummy), false);
  assert.equal(yaml.includes('sk-ant-oat'), false);
  assert.equal(yaml.includes('"acceptance-scripted":\n'), true);
  assert.equal(yaml.includes('api: "anthropic-messages"'), true);
  assert.equal(yaml.includes('baseURL: "http://127.0.0.1:43123"'), true);
  assert.equal(yaml.includes('apiKeyEnv: "DSH_ACCEPTANCE_SCRIPTED_KEY"'), true);
  assert.equal(yaml.includes('displayName: "Acceptance Scripted"'), true);
  assert.equal(yaml.includes('mode: "normal"'), true);
  assert.equal(yaml.includes('maxRetries: 0'), true);
  assert.equal(yaml.includes('provider: "acceptance-scripted"'), true);
  assert.equal(yaml.includes('model: "acceptance-scripted"'), true);
  assert.equal(yaml.includes('model: "acceptance-scripted-aux"'), true);
  assert.equal(yaml.includes('documentsDirectory: "C:\\\\acceptance\\\\Documents"'), true);
  assert.deepEqual(
    yaml.split('\n').filter(line => line.startsWith('- id:')),
    ['- id: "llm-pi-ai"', '- id: "agent-default-model"', '- id: "auxiliary-model"', '- id: "workspace-controller"'],
  );

  const withoutDirectory = scriptedOverlayYaml({ port: 43123 });
  assert.deepEqual(
    withoutDirectory.split('\n').filter(line => line.startsWith('- id:')),
    ['- id: "llm-pi-ai"', '- id: "agent-default-model"', '- id: "auxiliary-model"'],
  );

  const hostile = scriptedOverlayYaml({
    port: 43123,
    workspaceDirectory: 'C:\\docs with "quotes" and \\backslashes',
    models: [{ id: 'safe-model', name: 'Name"\n- id: "evil2"\n' }],
  });
  assert.deepEqual(
    hostile.split('\n').filter(line => line.startsWith('- id:')),
    ['- id: "llm-pi-ai"', '- id: "agent-default-model"', '- id: "auxiliary-model"', '- id: "workspace-controller"'],
  );
  assert.equal(hostile.includes('\n- id: "evil2"'), false);
  const directoryLine = hostile.split('\n').find(line => line.trimStart().startsWith('documentsDirectory:'));
  assert.ok(directoryLine);
  assert.equal(directoryLine.trimEnd().endsWith('"'), true);

  assert.throws(() => scriptedOverlayYaml({ port: 0 }), /port/);
  assert.throws(() => scriptedOverlayYaml({ port: 43123, workspaceDirectory: 'a\nb' }), /workspaceDirectory/);
  assert.throws(
    () => scriptedOverlayYaml({
      port: 43123,
      workspaceDirectory: 'C:\\docs"\n- id: "evil"\n  config: {x: !!js process.exit()}',
    }),
    /workspaceDirectory/,
  );
  assert.throws(() => scriptedOverlayYaml({ port: 43123, route: 'Bad Route' }), /route/);
  assert.throws(() => scriptedOverlayYaml({ port: 43123, raw: 'injected' }), /unknown option/);

  const source = {
    PATH: '/usr/bin',
    KEEP_ME: 'unrelated',
    [SCRIPTED_API_KEY_ENV]: dummy,
    OPENAI_API_KEY: 'real-openai',
    ANTHROPIC_AUTH_TOKEN: 'real-anthropic',
    DEEPSEEK_API_KEY: 'real-deepseek',
    AZURE_OPENAI_API_KEY: 'real-azure',
    QWEN_TOKEN_PLAN_TEAM_CN_API_KEY: 'real-qwen',
    AWS_SECRET_ACCESS_KEY: 'real-aws',
    GOOGLE_APPLICATION_CREDENTIALS: '/secret/creds.json',
    HF_TOKEN: 'real-hf',
    GITHUB_TOKEN: 'real-github',
  };
  const snapshot = { ...source };
  const scrubbed = scrub(source);
  assert.notEqual(scrubbed, source);
  assert.deepEqual(source, snapshot);
  assert.deepEqual(scrubbed, {
    PATH: '/usr/bin',
    KEEP_ME: 'unrelated',
    [SCRIPTED_API_KEY_ENV]: dummy,
  });
  assert.throws(() => scrub(null), /environment/);
});
