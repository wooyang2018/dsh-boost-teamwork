// Boost + Teamwork — DSH Host plugin entry (S0 probe).
// Registers /boost, /teamwork commands and the bt_status tool through real DSH services.
export const name = 'boost-teamwork';
export const inject = ['commands', 'tools', 'sessionProjections'];
const OPTIONAL = ['subagents', 'goals', 'systemPrompt', 'agentTeams', 'worktrees', 'userQuestions', 'storageDomain', 'agentDefaultModel', 'jobs'];
const runtime = { ready: {} };

const VERSION = '0.1.0';

/** Build a user message the same way other host plugins do: role/source/content. */
function userMessage(text, sourceKind) {
  return {
    id: `bt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: sourceKind },
  };
}

export function apply(ctx, config) {
  const state = {
    startedAt: Date.now(),
    version: VERSION,
    runs: [],
  };

  // Optional services are resolved through ctx.inject so the plugin still loads in profiles that omit them.
  const available = runtime.ready;
  for (const svc of OPTIONAL) {
    try {
      if (ctx.get(svc) !== undefined) { available[svc] = true; continue; }
      ctx.inject([svc], () => { available[svc] = true; });
    } catch { /* unavailable in this composition */ }
  }
  runtime.ctx = ctx;
  ctx.logger?.info?.(`[boost-teamwork] loaded v${VERSION}; services: ${JSON.stringify(available)}`);

  // Command: /boost
  ctx.effect(function* () {
      yield ctx.commands.register({
    name: 'boost',
    description: 'Boost deep reasoning: iterative implement / challenge / re-verify pipeline.',
    input: { hint: '<task>' },
    handler(invocation) {
      const text = invocation.rawInput.trim();
      if (!text) return { kind: 'error', text: '用法：/boost <任务描述>' };
      state.runs.push({ mode: 'boost', text, at: Date.now(), sessionId: invocation.agent.id });
      ctx.logger?.info?.(`[boost-teamwork] /boost received from ${invocation.agent.id}: ${text.slice(0, 80)}`);
      return { kind: 'success', text: `Boost 任务已接收（S0 探针）：${text.slice(0, 120)}` };
    },
  });
  });

  // Command: /teamwork
  ctx.effect(function* () {
      yield ctx.commands.register({
    name: 'teamwork',
    description: 'Teamwork: scoping interview then long-horizon multi-milestone agent team.',
    input: { hint: '[mode=development|demo|benchmark] [path=general|focused] <goal>' },
    handler(invocation) {
      const text = invocation.rawInput.trim();
      if (!text) return { kind: 'error', text: '用法：/teamwork <目标描述>' };
      state.runs.push({ mode: 'teamwork', text, at: Date.now(), sessionId: invocation.agent.id });
      ctx.logger?.info?.(`[boost-teamwork] /teamwork received from ${invocation.agent.id}: ${text.slice(0, 80)}`);
      return { kind: 'success', text: `Teamwork 目标已接收（S0 探针）：${text.slice(0, 120)}` };
    },
  });
  });

  // Tool: bt_status (model-facing probe). parameters use ParameterSchemaSpec (property map).
  ctx.effect(() => ctx.tools.register({
    name: 'bt_status',
    description: 'Report Boost + Teamwork orchestration state for the current session.',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string' } } },
      render: (_args, value) => [{ type: 'text', text: String(value.text) }],
    },
    async execute(_args, exec) {
      const agent = exec.agent;
      const lines = [
        `boost-teamwork v${VERSION}`,
        `agent: ${agent ? agent.id : '(none)'}`,
        `runs: ${state.runs.length}`,
        `services: ${JSON.stringify(available)}`,
      ];
      if (agent) {
        try {
          const goal = ctx.get('goals')?.get(agent);
          lines.push(`goal: ${goal ? goal.phase : 'none'}`);
          lines.push(`session seq: ${agent.session.seq}`);
          lines.push(`status: ${agent.status}`);
        } catch (e) {
          lines.push(`probe error: ${e.message}`);
        }
      }
      return { text: lines.join('\n') };
    },
  }));

  // Probe: inject context into the owning agent. inject() is model-facing context for the
  // next pre-step and does not wake an idle agent; followup() wakes it.
  ctx.effect(() => ctx.tools.register({
    name: 'bt_probe_inject',
    description: 'S0 probe: inject a note into the current agent inbox to verify the message shape.',
    parameters: {
      message: { type: 'string', required: true, description: 'Text to inject.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, required: ['queued'], properties: { queued: { type: 'boolean' } } },
      render: (_args, value) => [{ type: 'text', text: value.queued ? 'injected' : 'not injected' }],
    },
    async execute(args, exec) {
      if (!exec.agent) return { queued: false };
      exec.agent.inject(userMessage(String(args.message), 'boost-teamwork'));
      return { queued: true };
    },
  }));

  ctx.logger?.info?.(`[boost-teamwork] commands+tools registered (sessionProjections=${typeof ctx.sessionProjections?.register})`);
}
