// Boost + Teamwork — DSH Host plugin entry.
// Registers /boost, /teamwork commands and model-facing tools that drive the persisted
// runs in the orchestrator engine. Host services are bound lazily so the plugin still
// loads in profiles that omit optional services.
import { Orchestrator } from './engine.js';
import { createUserMessage } from './message.js';
import { HostAdapter, READ_ONLY_DENY_TOOLS, isReadOnlyDispatch } from './adapter.js';
import { snapshotProtected } from '../kernel/contract.js';
import { createTeamworkWorktree } from './worktree.js';

export const name = 'boost-teamwork';
export const inject = ['commands', 'tools', 'sessionProjections'];
const OPTIONAL = ['subagents', 'goals', 'systemPrompt', 'agentTeams', 'worktrees', 'storageDomain', 'agentDefaultModel', 'jobs', 'webServer'];
const runtime = { ready: {}, ctx: undefined };

const VERSION = '0.1.0';

function textOf(blocks) {
  return (blocks || []).filter((b) => b && b.type === 'text').map((b) => b.text).join('\n');
}

// DSH child-agent names must be 1-32 chars of lower-case letters, digits and hyphens,
// start with a letter, and never be "lead". Role ids and run ids do not satisfy that
// (underscores, length, the teamwork- prefix), so map them onto a short stable alias.
const ROLE_ALIAS = {
  boost_worker_l0: 'worker',
  boost_improvement_worker: 'improver',
  boost_falsifier_worker: 'falsifier',
  boost_investigator_worker: 'investigator',
  teamwork_orchestrator: 'orchestrator',
  teamwork_worker: 'worker',
  teamwork_explorer: 'explorer',
  teamwork_reviewer: 'reviewer',
  teamwork_challenger: 'challenger',
  teamwork_auditor: 'auditor',
  teamwork_victory_auditor: 'victory-auditor',
};
const PHASE_ALIAS = { plan: 'plan', implement: 'impl', repair: 'repair', handoff: 'handoff', 'plan-successor': 'succ' };

let nonceCounter = 0;
/** Short lowercase base36 nonce so a retried/resumed activation never reuses a name. */
function freshNonce() {
  nonceCounter = (nonceCounter + 1) % 46656; // 36^3
  const time = Date.now().toString(36).slice(-4);
  const seq = nonceCounter.toString(36).padStart(3, '0');
  const salt = Math.random().toString(36).slice(2, 3);
  return (time + seq + salt).toLowerCase();
}

/**
 * Build a valid, unique DSH subagent name for one activation: <role-alias>-<nonce>-<tag>.
 * DSH requires 1-32 chars of lower-case letters, digits and hyphens (starting with a
 * letter, not "lead"), and rejects a name already used by a subagent of the same parent,
 * so every call gets a fresh nonce.
 */
export function activationName(role, tag = '', nonce = freshNonce()) {
  const alias = ROLE_ALIAS[role] || String(role).replace(/_/g, '-');
  const tagShort = PHASE_ALIAS[tag] || String(tag).replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 6);
  const n = String(nonce).replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 8) || freshNonce();
  let name = [alias, n, tagShort].filter(Boolean).join('-');
  name = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
  if (!/^[a-z]/.test(name)) name = `bt-${name}`;
  if (name === 'lead') name = 'bt-lead';
  if (name.length > 32) name = name.slice(0, 32).replace(/-+$/g, '');
  return name;
}

export function apply(ctx, config = {}) {
  const available = runtime.ready;
  for (const svc of OPTIONAL) {
    try {
      if (ctx.get(svc) !== undefined) { available[svc] = true; continue; }
      ctx.inject([svc], () => { available[svc] = true; });
    } catch { /* unavailable in this composition */ }
  }
  runtime.ctx = ctx;

  // State dir: $DSH_HOME/boost-teamwork or a plugin-config override.
  const home = process.env.DSH_HOME || `${process.env.USERPROFILE || process.env.HOME || '.'}/.dsh`;
  const stateDir = config.stateDir || `${home}/boost-teamwork`;
  const engine = new Orchestrator({ stateDir });
  const adapter = new HostAdapter(ctx, { provider: config.subagentProvider || 'spawn', roles: config.roles || {} });
  ctx.effect(() => () => engine.dispose());

  // Source Git repository for a Teamwork run's worktree: explicit tool argument,
  // else the calling agent's current working directory, else the Host process cwd.
  const sourceRepository = (agent, explicit) => {
    if (explicit) return explicit;
    try {
      const wd = ctx.get('workingDirectory');
      const p = wd?.get?.(agent?.session);
      if (p) return p;
    } catch { /* service unavailable */ }
    return agent?.session?.header?.cwd || process.cwd();
  };
  // Lazily create the run's Git worktree (used by the [skip-interview] path, where the
  // run starts already approved). Returns undefined on success, or an error message.
  const ensureTeamworkWorktree = (run, agent, explicitRepo) => {
    if (run.worktree?.path) return undefined;
    if (['requested', 'interviewing', 'awaiting_approval', 'completed', 'aborted'].includes(run.state)) return undefined;
    try {
      const worktree = createTeamworkWorktree({
        repositoryRoot: sourceRepository(agent, explicitRepo),
        runId: run.id,
        poolRoot: config.worktreeRoot,
      });
      engine.transition(run.id, { type: 'worktree_ready', worktree });
      return undefined;
    } catch (e) {
      return e?.message || String(e);
    }
  };
  // Authenticated read-only state route for the browser half (same-origin cookie session).
  try {
    ctx.inject(['webServer'], (childCtx) => {
      const webServer = childCtx.get('webServer');
      childCtx.effect(() => webServer.register({
      kind: 'exact', path: '/api/boost-teamwork/state',
      handler: (request, response) => {
        if (request.method !== 'GET') { response.writeHead(405, { allow: 'GET' }); response.end(); return; }
        const origin = request.headers.origin;
        const host = request.headers.host;
        if (origin && host) {
          try { const o = new URL(origin); if (o.host !== host) { response.writeHead(403, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: 'untrusted origin' })); return; } } catch { response.writeHead(403); response.end(); return; }
        }
        const body = JSON.stringify({ version: VERSION, runs: engine.list().map((r) => engine.status(r.id)) });
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        response.end(body);
      },
      }));
    });
  } catch (e) {
    ctx.logger?.warn?.(`[boost-teamwork] state route not registered: ${e?.message || e}`);
  }
  // Read-only hard guard: children dispatched for read-only roles never get write/exec/delegation tools.
  // The subagent catalog exposes the child's name; the role prefix identifies read-only dispatches.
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
  } catch (e) {
    ctx.logger?.warn?.(`[boost-teamwork] read-only guard install failed: ${e?.message || e}`);
  }
  // Restart recovery from journals (tampered journals are skipped, never replayed).
  const recovered = engine.recoverAll();
  ctx.logger?.info?.(`[boost-teamwork] v${VERSION} stateDir=${stateDir} recovered=${JSON.stringify(recovered)}`);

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
          '1) Route the task first (solo | coder | investigator) by calling bt_boost_triage with run_id, route and reasoning. Do not explore or plan before triage.',
          '2) The host will dispatch the pipeline coordinator and workers; you will be woken to verify each round.',
          `run_id: ${run.id}`,
          `Task (verbatim): ${task}`,
        ].join('\n');
        try {
          invocation.agent.followup(createUserMessage({ content: [{ type: 'text', text: wakeText }], source: { kind: 'user' } }));
        } catch (e) {
          ctx.logger?.warn?.(`[boost-teamwork] followup after /boost failed: ${e?.message || e}`);
        }
        return { kind: 'success', text: `Boost 运行已创建：${run.id}。请告诉我是否继续（路由与派发由插件驱动）。` };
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
        // Parse flags here without importing the kernel's ESM-only helpers twice.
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
        const wakeText = flags.skipInterview
          ? `Teamwork run ${run.id} started with [skip-interview]. Goal: ${goal}\nCall bt_status with run_id ${run.id} for the next action, then bt_run_action with action=drive to create the Git worktree and start the orchestrator. The interview is skipped; work starts only inside the run's worktree.`
          : `Teamwork run ${run.id} started. Goal: ${goal}\nFollow the Teamwork Sentinel protocol: conduct the scoping interview (9-step checklist) and write the prompt draft with bt_teamwork_draft; do not spawn any worker before explicit user approval.`;
        try {
          invocation.agent.followup(createUserMessage({ content: [{ type: 'text', text: wakeText }], source: { kind: 'user' } }));
        } catch (e) {
          ctx.logger?.warn?.(`[boost-teamwork] followup after /teamwork failed: ${e?.message || e}`);
        }
        return { kind: 'success', text: `Teamwork 运行已创建：${run.id}（${flags.skipInterview ? '跳过访谈' : '进入访谈'}）。` };
      },
    });
  });

  // ---------- tools ----------
  const textOut = (label) => ({
    schema: { type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string' } } },
    render: (_args, value) => [{ type: 'text', text: String(value.text) }],
  });

  ctx.effect(() => ctx.tools.register({
    name: 'bt_status',
    description: 'Report Boost + Teamwork runs started in this session (state, next action, budgets).',
    parameters: { run_id: { type: 'string', description: 'Optional run id; omit to list runs for this session.' } },
    output: { ...textOut(), schema: { type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string' } } } },
    async execute(args, exec) {
      const sid = exec.agent?.id;
      let runs;
      if (args.run_id) runs = [engine.status(args.run_id)].filter(Boolean);
      else runs = engine.list().filter((r) => !sid || r.sessionId === sid).map((r) => engine.status(r.id));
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
      const run = engine.get(String(args.run_id));
      if (!run) return { text: `unknown run ${String(args.run_id)}` };
      const prior = run.state;
      const st = engine.transition(String(args.run_id), { type: 'route', route: String(args.route), reasoning: String(args.reasoning || '') });
      const ignored = prior !== 'requested' ? ` (ignored: run is already in state ${prior})` : '';
      return { text: `route=${st.route} state=${st.state} next=${engine.status(st.id).next}${ignored}` };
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
      const run = engine.get(String(args.run_id));
      if (!run) return { text: `unknown run ${String(args.run_id)}` };
      const prior = run.state;
      const st = engine.transition(String(args.run_id), { type: 'lead_verify', verdict: String(args.verdict), summary: String(args.summary || ''), evidence: [{ summary: String(args.evidence || '') }] });
      const ignored = prior !== 'verifying' ? ` (ignored: a verdict is only recorded in state verifying; run is in ${prior})` : '';
      const next = engine.status(st.id).next;
      return { text: `state=${st.state} humanReason=${st.humanReason || '-'}${ignored}${ignored ? ` next=${next}` : ''}` };
    },
  }));

  ctx.effect(() => ctx.tools.register({
    name: 'bt_run_action',
    description: 'Control a run: pause (human gate decision continue/abort/accept), or drive the next step.',
    parameters: {
      run_id: { type: 'string', required: true, description: 'Run id.' },
      action: { type: 'string', required: true, enum: ['continue', 'abort', 'accept', 'status', 'drive'], description: 'Decision or query.' },
      project_root: { type: 'string', description: 'Source Git repository root used to create the run worktree if it does not exist yet (optional; defaults to the calling agent workspace).' },
    },
    output: textOut(),
    async execute(args, exec) {
      const id = String(args.run_id); const st0 = engine.get(id);
      if (!st0) return { text: `unknown run ${id}` };
      if (args.action === 'status') return { text: JSON.stringify(engine.status(id)) };
      if (args.action === 'drive') {
        const agent = exec.agent;
        if (st0.mode === 'teamwork') {
          const wtError = ensureTeamworkWorktree(st0, agent, args.project_root);
          if (wtError) return { text: `drive failed: Teamwork requires a Git worktree and none could be created: ${wtError}` };
          const r = await engine.driveTeamwork(id, {
            wakeLead: (s, text) => adapter.wakeLead(agent, `${text}\nrun_id: ${s.id}`),
            notifyHuman: (s, text) => adapter.notifyHuman(agent, `${text}\nrun_id: ${s.id}`),
            activate: async (s, role, ctxInfo = {}) => {
              if (!s.worktree?.path) return { activationId: undefined, status: 'error', summary: 'teamwork requires a Git worktree; none exists for this run' };
              const key = role === 'teamwork_victory_auditor' ? 'victoryAuditor'
                : role === 'teamwork_reviewer' ? 'reviewer'
                : role === 'teamwork_challenger' ? 'challenger'
                : role === 'teamwork_auditor' ? 'auditor'
                : role === 'teamwork_worker' ? 'worker'
                : role === 'teamwork_orchestrator' ? 'orchestrator'
                : role === 'teamwork_explorer' ? 'explorer' : role;
              const prompt = adapter.promptFor(key) || `Role: ${role}`;
              const full = `${prompt}\n\n---\nGoal (verbatim):\n${s.goal}\n\nRun context:\n${JSON.stringify(ctxInfo)}`;
              return adapter.activate({ role, prompt: full, parent: agent, cwd: s.worktree.path, name: activationName(role, ctxInfo.phase || 'step') });
            },
          });
          return { text: JSON.stringify(r) };
        }
        const r = await engine.driveBoost(id, {
          wakeLead: (s, text) => adapter.wakeLead(agent, `${text}\nrun_id: ${s.id}`),
          notifyHuman: (s, text) => adapter.notifyHuman(agent, `${text}\nrun_id: ${s.id}`),
          activate: async (s, role, round) => {
            const prompt = adapter.promptFor(role === 'boost_worker_l0' ? 'workerL0' : role === 'boost_improvement_worker' ? 'improvementWorker' : role === 'boost_investigator_worker' ? 'investigatorWorker' : role === 'boost_falsifier_worker' ? 'falsifierWorker' : 'workerL0') || '';
            const full = `${prompt}\n\n---\nOriginal task (verbatim):\n${s.task}\n\nPrevious round summary (prior_attempt, for improvement roles):\n${JSON.stringify(s.attempts.slice(-1)[0] || null)}`;
            return adapter.activate({ role, prompt: full, parent: agent, name: activationName(role, String(round)) });
          },
        });
        return { text: JSON.stringify(r) };
      }
      // human decisions for both modes
      const prior = st0.state;
      const event = st0.mode === 'boost' ? { type: args.action === 'continue' ? 'human_resume' : 'human_resume', decision: String(args.action) } : { type: 'human_decision', decision: String(args.action) };
      if (st0.mode === 'boost' && args.action === 'abort') event.type = 'human_resume';
      const st = engine.transition(id, event);
      const ignored = prior !== 'awaiting_human' ? ` (ignored: run is in state ${prior}, not awaiting_human)` : '';
      return { text: `state=${st.state}${ignored}` };
    },
  }));

  ctx.effect(() => ctx.tools.register({
    name: 'bt_teamwork_draft',
    description: 'Submit the Phase 1 prompt draft for approval (Teamwork). No worker can start before approval.',
    parameters: {
      run_id: { type: 'string', required: true, description: 'Teamwork run id.' },
      promptDraft: { type: 'string', required: true, description: 'Full prompt draft markdown per the 9-step checklist.' },
    },
    output: textOut(),
    async execute(args) {
      const st = engine.transition(String(args.run_id), { type: 'draft_ready', promptDraft: String(args.promptDraft) });
      return { text: `state=${st.state}` };
    },
  }));

  ctx.effect(() => ctx.tools.register({
    name: 'bt_teamwork_approve',
    description: 'Approve a Teamwork prompt draft (explicit user approval required), create the run Git worktree (no copy fallback), and start the project orchestrator.',
    parameters: {
      run_id: { type: 'string', required: true, description: 'Teamwork run id.' },
      promptDraft: { type: 'string', description: 'Final spec (optional).' },
      mode: { type: 'string', enum: ['development', 'demo', 'benchmark'], description: 'Integrity mode override.' },
      projectRoot: { type: 'string', description: 'Source Git repository root used to create the run worktree (optional; defaults to the calling agent workspace).' },
    },
    output: textOut(),
    async execute(args, exec) {
      const id = String(args.run_id);
      const run = engine.get(id);
      if (!run) return { text: `unknown run ${id}` };
      if (run.mode !== 'teamwork') return { text: `not a teamwork run: ${id}` };
      if (!['awaiting_approval', 'requested'].includes(run.state)) {
        return { text: `approve ignored: run is in state ${run.state}, not awaiting_approval` };
      }
      let worktree = run.worktree;
      if (!worktree) {
        try {
          worktree = createTeamworkWorktree({
            repositoryRoot: sourceRepository(exec?.agent, args.projectRoot),
            runId: id,
            poolRoot: config.worktreeRoot,
          });
        } catch (e) {
          return { text: `approve failed: Teamwork requires a Git worktree and none could be created: ${e?.message || e}` };
        }
      }
      const st = engine.transition(id, { type: 'approve', promptDraft: args.promptDraft, mode: args.mode, projectRoot: worktree.path, worktree });
      return { text: `state=${st.state} worktree=${worktree.path} branch=${worktree.branch}${st.protectedFiles ? ` protected=${Object.keys(st.protectedFiles).length}` : ''}` };
    },
  }));

  ctx.effect(() => ctx.tools.register({
    name: 'bt_teamwork_amend',
    description: 'Amend the frozen Teamwork specification with a reason. Records the previous draft/hash for audit.',
    parameters: {
      run_id: { type: 'string', required: true, description: 'Teamwork run id.' },
      reason: { type: 'string', required: true, description: 'Why the specification changes (required, non-empty).' },
      promptDraft: { type: 'string', description: 'New full specification markdown.' },
      promptDraftHash: { type: 'string', description: 'Or a hash of the new specification.' },
      affectedMilestones: { type: 'string', description: 'Comma-separated milestone ids affected by the change (optional).' },
    },
    output: textOut(),
    async execute(args) {
      const affected = typeof args.affectedMilestones === 'string' && args.affectedMilestones.trim()
        ? args.affectedMilestones.split(',').map((x) => x.trim()).filter(Boolean) : undefined;
      const st = engine.transition(String(args.run_id), {
        type: 'amend', reason: String(args.reason), promptDraft: args.promptDraft, promptDraftHash: args.promptDraftHash,
        ...(affected ? { affectedMilestones: affected } : {}),
      });
      return { text: st.amendError ? `amend rejected: ${st.amendError}` : `amended at ${st.revisedAt} count=${(st.amendments || []).length}` };
    },
  }));

  ctx.effect(() => ctx.tools.register({
    name: 'bt_teamwork_event',
    description: 'Advance a Teamwork run: orchestrator_started, plan, milestone_started, milestone_review, gate_result, milestone_repair_started, successor_started, final_audit.',
    parameters: {
      run_id: { type: 'string', required: true, description: 'Teamwork run id.' },
      event: { type: 'string', required: true, description: 'Event name.' },
      payload: { type: 'string', description: 'JSON payload for the event (e.g. {"milestones":[...]}).' },
    },
    output: textOut(),
    async execute(args) {
      let payload = {};
      try { payload = args.payload ? JSON.parse(String(args.payload)) : {}; } catch (e) { return { text: `invalid payload JSON: ${e.message}` }; }
      const st = engine.transition(String(args.run_id), { ...payload, type: String(args.event) });
      return { text: JSON.stringify({ state: st.state, planErrors: st.planErrors, milestone: st.milestones?.find((m) => m.id === payload.id)?.state }) };
    },
  }));

  ctx.logger?.info?.(`[boost-teamwork] commands+tools registered`);
}
