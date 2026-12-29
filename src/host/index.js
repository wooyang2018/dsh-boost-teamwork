// Boost + Teamwork — DSH Host plugin entry.
// Registers /boost, /teamwork commands, four model-facing tools, the authenticated
// state/SSE/actions routes, the native Action Card kind, and the serial AutoRunner
// (via RunRuntime). User-decision actions are never exposed as model tools.
import { Orchestrator } from './engine.js';
import { createUserMessage } from './message.js';
import { HostAdapter, READ_ONLY_DENY_TOOLS, isReadOnlyDispatch } from './adapter.js';
import { RunRuntime } from './runtime.js';
import { activationName, freshNonce } from './naming.js';

export { activationName, freshNonce };

export const name = 'boost-teamwork';
export const inject = ['commands', 'tools', 'sessionProjections'];
const OPTIONAL = ['subagents', 'goals', 'systemPrompt', 'agentTeams', 'worktrees', 'storageDomain', 'agentDefaultModel', 'jobs', 'webServer', 'actionCards', 'agents', 'workingDirectory'];
const runtimeState = { ready: {}, ctx: undefined };

const VERSION = '0.1.0';
const CARD_ACTION = 'boost-teamwork-decision';

function textOf(blocks) {
  return (blocks || []).filter((b) => b && b.type === 'text').map((b) => b.text).join('\n');
}

function sendJson(res, status, body) {
  try {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  } catch { /* response already closed */ }
}

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('request body too large')); try { req.destroy?.(); } catch { /* ignore */ } return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function requestAllowed(req, peer) {
  const origin = req.headers?.origin;
  const host = req.headers?.host;
  if (origin && host) {
    try { if (new URL(origin).host !== host) return false; } catch { return false; }
  }
  if (peer !== undefined) {
    const principal = peer?.principal;
    if (!principal || principal.kind !== 'owner') return false;
    if (peer?.signal?.aborted) return false;
  }
  return true;
}

const cardDetailsSchema = {
  safeParse(value) {
    if (!value || typeof value !== 'object') return { success: false };
    const { runId, decision, promptDraftHash } = value;
    if (typeof runId !== 'string' || !runId) return { success: false };
    if (decision !== 'draft-approval' && decision !== 'human-gate') return { success: false };
    if (promptDraftHash !== undefined && typeof promptDraftHash !== 'string') return { success: false };
    return { success: true, data: promptDraftHash === undefined ? { runId, decision } : { runId, decision, promptDraftHash } };
  },
};

export function apply(ctx, config = {}) {
  const available = runtimeState.ready;
  for (const svc of OPTIONAL) {
    try {
      if (ctx.get(svc) !== undefined) { available[svc] = true; continue; }
      ctx.inject([svc], () => { available[svc] = true; });
    } catch { /* unavailable in this composition */ }
  }
  runtimeState.ctx = ctx;

  const home = process.env.DSH_HOME || `${process.env.USERPROFILE || process.env.HOME || '.'}/.dsh`;
  const stateDir = config.stateDir || `${home}/boost-teamwork`;
  const engine = new Orchestrator({ stateDir });
  const adapter = new HostAdapter(ctx, { provider: config.subagentProvider || 'spawn', roles: config.roles || {} });
  const runtime = new RunRuntime({ ctx, config, engine, adapter, logger: ctx.logger });
  ctx.effect(() => () => { runtime.dispose(); engine.dispose(); });

  // ---------- authenticated HTTP: state / SSE / user actions ----------
  const sse = new Map();
  let broadcastTimer = null;
  const scheduleBroadcast = () => {
    if (broadcastTimer) return;
    broadcastTimer = setTimeout(() => {
      broadcastTimer = null;
      for (const [res, meta] of sse) {
        try {
          const payload = JSON.stringify({ version: VERSION, generatedAt: Date.now(), runs: runtime.views(meta.sessionId ? { sessionId: meta.sessionId } : {}) });
          res.write(`event: snapshot\ndata: ${payload}\n\n`);
        } catch { /* client gone */ }
      }
    }, 120);
    if (typeof broadcastTimer.unref === 'function') broadcastTimer.unref();
  };
  const offChange = engine.onChange(() => scheduleBroadcast());
  ctx.effect(() => () => {
    try { offChange && offChange(); } catch { /* ignore */ }
    if (broadcastTimer) { clearTimeout(broadcastTimer); broadcastTimer = null; }
  });

  try {
    ctx.inject(['webServer'], (childCtx) => {
      const webServer = childCtx.get('webServer');
      childCtx.effect(() => {
        const disposers = [];
        disposers.push(webServer.register({
          kind: 'exact', path: '/api/boost-teamwork/state', auth: 'required',
          handler: (req, res, peer) => {
            if (req.method !== 'GET') { sendJson(res, 405, { ok: false, code: 'method-not-allowed' }); return; }
            if (!requestAllowed(req, peer)) { sendJson(res, 403, { ok: false, code: 'forbidden' }); return; }
            try {
              const url = new URL(req.url || '/api/boost-teamwork/state', 'http://dsh.internal');
              const sessionId = url.searchParams.get('sessionId') || undefined;
              const runId = url.searchParams.get('runId') || undefined;
              sendJson(res, 200, { version: VERSION, generatedAt: Date.now(), runs: runtime.views({ ...(sessionId ? { sessionId } : {}), ...(runId ? { runId } : {}) }) });
            } catch (e) { sendJson(res, 500, { ok: false, code: 'error', message: e?.message || String(e) }); }
          },
        }));
        disposers.push(webServer.register({
          kind: 'exact', path: '/api/boost-teamwork/events', auth: 'required',
          handler: (req, res, peer) => {
            if (req.method !== 'GET') { sendJson(res, 405, { ok: false, code: 'method-not-allowed' }); return; }
            if (!requestAllowed(req, peer)) { sendJson(res, 403, { ok: false, code: 'forbidden' }); return; }
            try {
              const url = new URL(req.url || '/api/boost-teamwork/events', 'http://dsh.internal');
              const sessionId = url.searchParams.get('sessionId') || undefined;
              res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
              res.write('retry: 3000\n\n');
              const payload = JSON.stringify({ version: VERSION, generatedAt: Date.now(), runs: runtime.views(sessionId ? { sessionId } : {}) });
              res.write(`event: snapshot\ndata: ${payload}\n\n`);
              const heartbeat = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* ignore */ } }, 15000);
              if (typeof heartbeat.unref === 'function') heartbeat.unref();
              const meta = { sessionId, heartbeat };
              sse.set(res, meta);
              const cleanup = () => { const cur = sse.get(res); if (cur) { clearInterval(cur.heartbeat); sse.delete(res); } };
              res.on('close', cleanup);
              req.on('close', cleanup);
            } catch (e) { sendJson(res, 500, { ok: false, code: 'error', message: e?.message || String(e) }); }
          },
        }));
        disposers.push(webServer.register({
          kind: 'exact', path: '/api/boost-teamwork/actions', auth: 'required',
          handler: async (req, res, peer) => {
            if (req.method !== 'POST') { sendJson(res, 405, { ok: false, code: 'method-not-allowed' }); return; }
            if (!requestAllowed(req, peer)) { sendJson(res, 403, { ok: false, code: 'forbidden' }); return; }
            let body;
            try { body = JSON.parse(await readBody(req)); } catch (e) { sendJson(res, 400, { ok: false, code: 'bad-request', message: e?.message || 'invalid JSON' }); return; }
            if (!body || typeof body.runId !== 'string' || typeof body.verb !== 'string') { sendJson(res, 400, { ok: false, code: 'bad-request', message: 'runId and verb are required' }); return; }
            const payload = body.payload && typeof body.payload === 'object' ? body.payload : {};
            const result = runtime.applyUserDecision(body.runId, body.verb, payload);
            if (!result.ok) {
              sendJson(res, result.code === 'not-found' ? 404 : 409, { ok: false, code: result.code, message: result.message, ...(result.violations ? { violations: result.violations } : {}) });
              return;
            }
            sendJson(res, 200, { ok: true, run: result.run });
          },
        }));
        return () => {
          for (const d of disposers) { try { d && d(); } catch { /* ignore */ } }
          for (const [res, meta] of sse) { clearInterval(meta.heartbeat); try { res.end(); } catch { /* ignore */ } }
          sse.clear();
        };
      }, 'boost-teamwork: http routes');
    });
  } catch (e) { ctx.logger?.warn?.(`[boost-teamwork] routes not registered: ${e?.message || e}`); }

  // ---------- read-only hard guard (unchanged behaviour) ----------
  try {
    ctx.effect(() => ctx.tools.guard((exec) => {
      if (!READ_ONLY_DENY_TOOLS.has(exec.name) || !exec.agent) return undefined;
      try {
        const names = ctx.get('subagents')?.namesOf?.(exec.agent);
        if (names && isReadOnlyDispatch(names.self)) {
          return { reason: `read-only role ${names.self.split('/').pop()} cannot use ${exec.name}`, info: { code: 'BOOST_TEAMWORK_READ_ONLY', name: 'ReadOnlyRoleError' } };
        }
      } catch { /* namesOf needs a live tree; ignore */ }
      return undefined;
    }));
  } catch (e) { ctx.logger?.warn?.(`[boost-teamwork] read-only guard install failed: ${e?.message || e}`); }

  // ---------- restart recovery ----------
  const recovered = engine.recoverAll();
  ctx.logger?.info?.(`[boost-teamwork] v${VERSION} stateDir=${stateDir} recovered=${JSON.stringify(recovered)}`);
  for (const run of engine.list()) {
    if (runtime.isAutoRunnable(run) && runtime.agentFor(run)) runtime.scheduleKick(run.id);
  }

  const policyOf = (overrides = {}) => ({
    maxImprovementRounds: overrides.improvementRounds ?? config.maxImprovementRounds ?? 1,
    maxImprovementsCap: config.maxImprovementsCap ?? 2,
    maxActivations: config.maxActivations ?? 12,
    maxMilestoneRepairs: config.maxMilestoneRepairs ?? 2,
    maxMilestonesPerRun: config.maxMilestonesPerRun ?? 12,
    maxFinalAudits: config.maxFinalAudits ?? 2,
    successionAfterSpawns: config.successionAfterSpawns ?? 32,
    reviewGate: config.reviewGate ?? 'auto',
    artifactMode: config.artifactMode ?? 'full',
    ...overrides,
  });

  // ---------- Action Card kind (user-only verbs) ----------
  ctx.inject(['actionCards'], (scope) => {
    const cards = (scope.get && scope.get('actionCards')) || scope.actionCards;
    if (!cards || typeof cards.register !== 'function') return;
    scope.effect(() => cards.register({
      action: CARD_ACTION,
      details: cardDetailsSchema,
      verbs: {
        approve: { writes: true }, continue: { writes: true }, accept: {}, abort: {},
        retryMilestone: { writes: true }, recheckProtected: { writes: true },
      },
      statusGuidance: 'Boost/Teamwork decision cards: the recorded phase is the user action applied to the run. The user approves or decides; the model must not claim a decision the user did not make.',
      statusFields: ['runId', 'resultState'],
      act: async (agent, proposal, verb) => {
        const d = (proposal && proposal.details) || {};
        const run = engine.get(d.runId);
        if (!run) return { status: 'refused', reason: 'unknown' };
        if (run.sessionId !== agent?.id) return { status: 'refused', reason: 'forbidden' };
        const live = (ctx.get('agents')?.get?.(agent.id) === agent) && agent?.session?.header?.origin !== 'subagent';
        if (!live) return { status: 'refused', reason: 'not-live-root' };
        if (d.decision === 'draft-approval') {
          if (verb !== 'approve') return { status: 'refused', reason: 'unavailable' };
          if (!d.promptDraftHash || d.promptDraftHash !== run.promptDraftHash) return { status: 'refused', reason: 'hash-mismatch' };
        } else if (d.decision === 'human-gate') {
          if (verb === 'approve') return { status: 'refused', reason: 'unavailable' };
        } else return { status: 'refused', reason: 'unavailable' };
        const res = runtime.applyUserDecision(run.id, verb, { promptDraftHash: d.promptDraftHash, via: 'card' });
        if (!res.ok) return { status: 'refused', reason: res.code || 'unavailable' };
        const decision = { cardId: proposal.cardId, action: CARD_ACTION, phase: verb, data: { runId: run.id, resultState: res.state || '' } };
        try { cards.record(agent, decision); } catch (e) { ctx.logger?.warn?.(`[boost-teamwork] record card decision failed: ${e?.message || e}`); }
        return { status: 'settled', decision };
      },
    }), 'boost-teamwork: action card kind');
  });

  // ---------- commands ----------
  ctx.effect(function* () {
    yield ctx.commands.register({
      name: 'boost',
      description: 'Boost deep reasoning: iterative implement / challenge / re-verify pipeline.',
      input: { hint: '<task>' },
      handler(invocation) {
        const task = invocation.rawInput.trim();
        if (!task) return { kind: 'error', text: '用法：/boost <任务描述>' };
        const run = engine.startBoost({ task, sessionId: invocation.agent.id, policy: policyOf() });
        const wakeText = [
          'Boost run started in this session. Follow the Boost orchestrator protocol:',
          '1) Do not explore or plan before triage. Call bt_boost_triage with run_id, route (solo | coder | investigator) and reasoning.',
          '2) The host drives the pipeline automatically and will wake you when the report is ready for verification; call bt_boost_verify then.',
          '3) Do not call orchestration-control tools; human decisions are made in the UI.',
          `run_id: ${run.id}`,
          `Task (verbatim): ${task}`,
        ].join('\n');
        try {
          invocation.agent.followup(createUserMessage({ content: [{ type: 'text', text: wakeText }], source: { kind: 'user' } }));
        } catch (e) { ctx.logger?.warn?.(`[boost-teamwork] followup after /boost failed: ${e?.message || e}`); }
        return { kind: 'success', text: `Boost 运行已创建：${run.id}。` };
      },
    });
  });

  ctx.effect(function* () {
    yield ctx.commands.register({
      name: 'teamwork',
      description: 'Teamwork: scoping interview then long-horizon multi-milestone agent team.',
      input: { hint: '[skip-interview] [mode=development|demo|benchmark] [path=general|focused] <goal>' },
      handler(invocation) {
        const raw = invocation.rawInput.trim();
        if (!raw) return { kind: 'error', text: '用法：/teamwork <目标描述>' };
        let rest = raw; const flags = { skipInterview: false, mode: undefined, path: undefined }; const errors = [];
        for (;;) {
          const m = /^\[([^\]]+)\]\s*(.*)$/su.exec(rest);
          if (!m) break;
          const token = m[1].trim();
          if (token === 'skip-interview') flags.skipInterview = true;
          else if (token.startsWith('mode=')) flags.mode = token.slice(5);
          else if (token.startsWith('path=')) flags.path = token.slice(5);
          else { errors.push(`unknown flag [${token}]`); break; }
          rest = m[2];
        }
        if (flags.mode && !['development', 'demo', 'benchmark'].includes(flags.mode)) errors.push(`invalid integrity mode "${flags.mode}"`);
        if (flags.path && !['general', 'focused', 'review'].includes(flags.path)) errors.push(`path "${flags.path}" is not supported yet (supported: general, focused)`);
        if (errors.length) return { kind: 'error', text: errors.join('; ') };
        const goal = rest.trim();
        if (!goal) return { kind: 'error', text: '用法：/teamwork <目标描述>' };
        const run = engine.startTeamwork({
          goal, sessionId: invocation.agent.id, policy: policyOf(), mode: flags.mode || 'development',
          executionPath: flags.path || 'general', skipInterview: flags.skipInterview,
        });
        engine.transition(run.id, { type: 'start', skipInterview: flags.skipInterview });
        if (flags.skipInterview) {
          runtime.scheduleKick(run.id);
          return { kind: 'success', text: `Teamwork 运行已创建：${run.id}（跳过访谈，正在自动创建 worktree 并开始）。` };
        }
        const wakeText = [
          `Teamwork run ${run.id} started. Follow the Teamwork Phase 1 scoping interview protocol:`,
          'Ask only the genuinely missing high-impact questions (conversation or structured questions), then call bt_teamwork_draft with run_id and the full promptDraft.',
          'After bt_teamwork_draft returns, end THAT turn with a short summary for the user and exactly ONE fenced action-card block using the returned runId/promptDraftHash (decision "draft-approval").',
          'The user must click Approve; never claim the user approved. Do not spawn workers before approval.',
          `run_id: ${run.id}`,
          `Goal: ${goal}`,
        ].join('\n');
        try {
          invocation.agent.followup(createUserMessage({ content: [{ type: 'text', text: wakeText }], source: { kind: 'user' } }));
        } catch (e) { ctx.logger?.warn?.(`[boost-teamwork] followup after /teamwork failed: ${e?.message || e}`); }
        return { kind: 'success', text: `Teamwork 运行已创建：${run.id}（进入访谈）。` };
      },
    });
  });

  // ---------- model tools (session-owned, only the four permitted tools) ----------
  const textOut = () => ({
    schema: { type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string' } } },
    render: (_args, value) => [{ type: 'text', text: String(value.text) }],
  });
  const ownerRun = (runId, exec) => {
    const run = engine.get(String(runId));
    const sid = exec?.agent?.id;
    if (!run) return { error: `unknown run ${String(runId)}` };
    if (sid && run.sessionId !== sid) return { error: `unknown run ${String(runId)}` };
    return { run };
  };

  ctx.effect(() => ctx.tools.register({
    name: 'bt_status',
    description: 'Report Boost + Teamwork runs started in this session (state, next action, budgets).',
    parameters: { run_id: { type: 'string', description: 'Optional run id; omit to list runs for this session.' } },
    output: textOut(),
    async execute(args, exec) {
      const sid = exec.agent?.id;
      let runs;
      if (args.run_id) {
        const own = ownerRun(args.run_id, exec);
        runs = own.run ? [engine.status(own.run.id)].filter(Boolean) : [];
      } else {
        runs = engine.list().filter((r) => !sid || r.sessionId === sid).map((r) => engine.status(r.id));
      }
      const lines = runs.length === 0 ? ['no runs in this session'] : runs.map((r) => JSON.stringify(r));
      lines.unshift(`boost-teamwork v${VERSION} runs=${runs.length}`);
      return { text: lines.join('\n') };
    },
  }));

  ctx.effect(() => ctx.tools.register({
    name: 'bt_boost_triage',
    description: 'Record the Boost route for a run: solo (trivial/non-engineering), coder (implementation/fix), investigator (read-only root-cause/audit).',
    parameters: {
      run_id: { type: 'string', required: true, description: 'Boost run id.' },
      route: { type: 'string', required: true, enum: ['solo', 'coder', 'investigator'], description: 'Chosen route.' },
      reasoning: { type: 'string', description: 'One line why this route fits.' },
    },
    output: textOut(),
    async execute(args, exec) {
      const own = ownerRun(args.run_id, exec);
      if (own.error) return { text: own.error };
      const res = runtime.recordBoostRoute(String(args.run_id), String(args.route), String(args.reasoning || ''), exec.agent);
      if (!res.ok) return { text: `${res.code}: ${res.message}` };
      const st = res.run;
      const ignored = !res.changed ? ` (ignored: run is in state ${res.prior} or route unchanged)` : '';
      return { text: `route=${st.route} state=${st.state} next=${engine.status(st.id)?.next}${ignored}` };
    },
  }));

  ctx.effect(() => ctx.tools.register({
    name: 'bt_boost_verify',
    description: 'Lead verification verdict for a Boost round: pass | revise | reject, with evidence (recorded command output or checked files).',
    parameters: {
      run_id: { type: 'string', required: true, description: 'Boost run id.' },
      verdict: { type: 'string', required: true, enum: ['pass', 'revise', 'reject'], description: 'pass only when every requirement and test check is verified.' },
      summary: { type: 'string', description: 'Concise one-paragraph verification summary.' },
      evidence: { type: 'string', description: 'Verified facts: commands/exit codes, files checked, gaps found.' },
    },
    output: textOut(),
    async execute(args, exec) {
      const own = ownerRun(args.run_id, exec);
      if (own.error) return { text: own.error };
      const res = runtime.recordBoostVerify(String(args.run_id), String(args.verdict), String(args.summary || ''), [{ summary: String(args.evidence || '') }], exec.agent);
      if (!res.ok) return { text: `${res.code}: ${res.message}` };
      const st = res.run;
      const ignored = !res.changed ? ` (ignored: a verdict is only recorded in state verifying; run is in ${res.prior})` : '';
      const next = engine.status(st.id)?.next;
      return { text: `state=${st.state} humanReason=${st.humanReason || '-'}${ignored}${ignored ? ` next=${next}` : ''}` };
    },
  }));

  ctx.effect(() => ctx.tools.register({
    name: 'bt_teamwork_draft',
    description: 'Submit the Phase 1 prompt draft for approval (Teamwork). No worker can start before the user approves.',
    parameters: {
      run_id: { type: 'string', required: true, description: 'Teamwork run id.' },
      promptDraft: { type: 'string', required: true, description: 'Full prompt draft markdown per the 9-step checklist.' },
    },
    output: textOut(),
    async execute(args, exec) {
      const own = ownerRun(args.run_id, exec);
      if (own.error) return { text: own.error };
      const res = runtime.recordTeamworkDraft(String(args.run_id), String(args.promptDraft), exec.agent);
      if (!res.ok) return { text: `draft ignored: run is in state ${res.prior} (state must be interviewing or awaiting_approval)` };
      const runId = res.run.id;
      const hash = res.hash;
      const lines = [
        `state=${res.run.state} promptDraftHash=${hash}`,
        'Next (required): end this turn now with a short summary of the draft for the user, then exactly ONE fenced action-card block as the final content:',
        '```action-card',
        JSON.stringify({ action: CARD_ACTION, title: '<short title in the user\'s language>', brief: '<one short paragraph in the user\'s language>', details: { runId, decision: 'draft-approval', promptDraftHash: hash } }),
        '```',
        'The user must click Approve. Do not claim the draft is approved and do not call more tools in this turn.',
      ];
      return { text: lines.join('\n') };
    },
  }));

  ctx.logger?.info?.(`[boost-teamwork] commands + 4 tools registered`);
}
