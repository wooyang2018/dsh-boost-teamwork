// Run runtime: user-decision service, serial auto driver (AutoRunner), attention
// presentation, key-node summaries and session lifecycle hooks (spec §5.5-5.8).
import { createHash } from 'node:crypto';
import { attentionOf } from '../kernel/attention.js';
import { boostNextAction } from '../kernel/boost.mjs';
import { verifyProtected } from '../kernel/contract.js';
import { createTeamworkWorktree } from './worktree.js';
import { buildRunView, buildRunViews } from './run-view.js';
import { activationName } from './naming.js';

const sha256 = (text) => createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
const TERMINAL = new Set(['completed', 'aborted']);
const MAX_LOOPS = 500;

export class RunRuntime {
  constructor({ ctx, config = {}, engine, adapter, logger }) {
    this.ctx = ctx;
    this.config = config;
    this.engine = engine;
    this.adapter = adapter;
    this.logger = logger || { info() {}, warn() {} };
    this.loops = new Map();
    this.attentionSeen = new Map();
    this.woken = new Map();
    this.disposed = false;
    try { ctx.on('session/event', (session, event) => this.onSessionEvent(session, event)); } catch (e) { this.logger.warn?.(`[boost-teamwork] session/event listener failed: ${e?.message || e}`); }
    try { ctx.on('agent/created', (payload) => this.onAgentCreated(payload)); } catch (e) { this.logger.warn?.(`[boost-teamwork] agent/created listener failed: ${e?.message || e}`); }
  }

  dispose() {
    this.disposed = true;
    this.loops.clear();
  }

  // ---------- lookups ----------
  agentFor(runOrId) {
    const run = typeof runOrId === 'string' ? this.engine.get(runOrId) : runOrId;
    if (!run) return undefined;
    let agents;
    try { agents = this.ctx.get('agents'); } catch { agents = undefined; }
    const agent = agents?.get?.(run.sessionId);
    if (!agent) return undefined;
    if (agent.session?.header?.origin === 'subagent') return undefined;
    return agent;
  }

  isLive(run) { return !!this.agentFor(run); }

  view(runId) {
    const state = this.engine.get(runId);
    if (!state) return undefined;
    const journal = this.engine.journalFor?.(runId);
    return buildRunView(state, journal?.events || [], { live: this.isLive(state) });
  }

  views({ sessionId, runId } = {}) {
    return buildRunViews(this.engine, { sessionId, runId, liveOf: (s) => this.isLive(s) });
  }

  seq(runId) {
    const journal = this.engine.journalFor?.(runId);
    return journal?.events?.length || 0;
  }

  sig(run) {
    return JSON.stringify({
      state: run.state,
      humanReason: run.humanReason || null,
      promptDraftHash: run.promptDraftHash || null,
      protectedOk: run.protectedOk,
      ms: (run.milestones || []).map((m) => [m.id, m.state, m.workerAttempts, m.humanApproved === true]),
      act: run.activations,
      round: run.round,
      imp: run.improvements,
      route: run.route,
      fa: (run.finalAudits || []).length,
      wt: run.worktree?.path || null,
      at: (run.attempts || []).length,
    });
  }

  isAutoRunnable(run) {
    if (!run || TERMINAL.has(run.state)) return false;
    if (attentionOf(run)) return false;
    if (run.mode === 'boost') return ['routed_coder', 'routed_investigator', 'improving'].includes(run.state);
    return ['approved', 'orchestrating'].includes(run.state);
  }

  // ---------- events ----------
  onSessionEvent(session, event) {
    if (!event || event.type !== 'turn/end') return;
    const sid = session?.id;
    if (!sid) return;
    if (session?.header?.origin === 'subagent') return;
    for (const run of this.engine.list()) {
      if (run.sessionId !== sid) continue;
      if (run.mode === 'boost' && run.state === 'routed_solo') {
        try { this.engine.transition(run.id, { type: 'solo_done' }); } catch (e) { this.logger.warn?.(`[boost-teamwork] solo_done failed: ${e?.message || e}`); }
      }
    }
  }

  onAgentCreated(payload) {
    const agent = payload?.agent;
    if (!agent?.id) return;
    for (const run of this.engine.list()) {
      if (run.sessionId !== agent.id) continue;
      if (this.isAutoRunnable(run)) {
        this.kick(run.id).catch((e) => this.logger.warn?.(`[boost-teamwork] resume kick failed ${run.id}: ${e?.message || e}`));
      }
    }
  }

  // ---------- repositories/worktrees ----------
  sourceRepository(run, explicit) {
    if (explicit) return explicit;
    const agent = this.agentFor(run);
    try {
      const wd = this.ctx.get('workingDirectory');
      const p = wd?.get?.(agent?.session);
      if (p) return p;
    } catch { /* service optional */ }
    return agent?.session?.header?.cwd || process.cwd();
  }

  ensureWorktree(run, explicit) {
    if (run.worktree?.path) return { ok: true, worktree: run.worktree };
    if (['requested', 'interviewing', 'awaiting_approval', 'completed', 'aborted'].includes(run.state)) {
      return { ok: false, error: `run ${run.id} is in state ${run.state} and cannot create a worktree yet` };
    }
    try {
      const worktree = createTeamworkWorktree({ repositoryRoot: this.sourceRepository(run, explicit), runId: run.id, poolRoot: this.config.worktreeRoot });
      this.engine.transition(run.id, { type: 'worktree_ready', worktree });
      return { ok: true, worktree };
    } catch (e) {
      return { ok: false, error: e?.message || String(e) };
    }
  }

  // ---------- user decisions ----------
  applyUserDecision(runId, verb, opts = {}) {
    const run = this.engine.get(runId);
    if (!run) return { ok: false, code: 'not-found', message: `unknown run ${runId}` };
    const attention = attentionOf(run);
    if (!attention) return { ok: false, code: 'invalid-state', message: `run ${runId} is not waiting for a user decision` };
    const allowed = attention.actions.some((a) => a.verb === verb);
    if (!allowed) return { ok: false, code: 'invalid-state', message: `action ${verb} is not available in state ${run.state}${run.humanReason ? ` (${run.humanReason})` : ''}` };
    if (!this.isLive(run)) return { ok: false, code: 'session-not-live', message: 'open the source session before acting on this run' };
    const before = this.sig(run);
    try {
      if (verb === 'approve') {
        if (run.mode !== 'teamwork' || run.state !== 'awaiting_approval') return { ok: false, code: 'invalid-state', message: 'approve is only valid for a Teamwork draft awaiting approval' };
        if (!run.promptDraftHash || (opts.via === 'card'
          ? opts.promptDraftHash !== run.promptDraftHash
          : (opts.promptDraftHash !== undefined && opts.promptDraftHash !== run.promptDraftHash))) {
          return { ok: false, code: 'hash-mismatch', message: 'the prompt draft changed; review the latest approval card' };
        }
        if (!run.worktree?.path) {
          let worktree;
          try {
            worktree = createTeamworkWorktree({ repositoryRoot: this.sourceRepository(run), runId: run.id, poolRoot: this.config.worktreeRoot });
          } catch (e) {
            return { ok: false, code: 'worktree-failed', message: e?.message || String(e) };
          }
          this.engine.transition(run.id, { type: 'approve', promptDraftHash: run.promptDraftHash, worktree });
        } else {
          this.engine.transition(run.id, { type: 'approve', promptDraftHash: run.promptDraftHash });
        }
      } else if (verb === 'continue') {
        if (run.mode === 'boost') this.engine.transition(run.id, { type: 'human_resume', decision: 'continue' });
        else this.engine.transition(run.id, { type: 'human_decision', decision: 'continue' });
      } else if (verb === 'accept') {
        if (run.mode === 'boost') this.engine.transition(run.id, { type: 'human_resume', decision: 'accept' });
        else this.engine.transition(run.id, { type: 'human_decision', decision: 'accept' });
      } else if (verb === 'abort') {
        if (run.mode === 'boost') this.engine.transition(run.id, { type: 'human_resume', decision: 'abort' });
        else this.engine.transition(run.id, { type: 'cancel' });
      } else if (verb === 'retryMilestone') {
        if (run.mode !== 'teamwork') return { ok: false, code: 'invalid-state', message: 'retryMilestone is only valid for Teamwork' };
        this.engine.transition(run.id, { type: 'milestone_retry' });
      } else if (verb === 'recheckProtected') {
        if (run.mode !== 'teamwork') return { ok: false, code: 'invalid-state', message: 'recheckProtected is only valid for Teamwork' };
        const check = verifyProtected(run.protectedRoot, { files: run.protectedFiles });
        if (!check.ok) {
          return { ok: false, code: 'protected-violation', message: 'protected test/config files are still modified', violations: check.violations };
        }
        this.engine.transition(run.id, { type: 'protected_recheck_ok' });
      } else {
        return { ok: false, code: 'invalid-state', message: `unknown action ${verb}` };
      }
    } catch (e) {
      return { ok: false, code: 'error', message: e?.message || String(e) };
    }
    const after = this.engine.get(run.id);
    if (!after || this.sig(after) === before) return { ok: false, code: 'invalid-state', message: 'the run state changed; refresh and try again' };
    const view = this.view(run.id);
    this.scheduleKick(run.id);
    return { ok: true, run: view, state: after.state };
  }

  // ---------- model tool operations (session owned) ----------
  recordBoostRoute(runId, route, reasoning, agent) {
    const run = this.engine.get(runId);
    if (!run || run.mode !== 'boost') return { ok: false, code: 'not-found', message: `unknown boost run ${runId}` };
    if (run.sessionId !== agent?.id) return { ok: false, code: 'forbidden', message: 'run belongs to another session' };
    const before = this.sig(run);
    this.engine.transition(runId, { type: 'route', route, reasoning });
    const after = this.engine.get(runId);
    const changed = this.sig(after) !== before;
    if (changed) this.scheduleKick(runId);
    return { ok: true, run: after, changed, prior: run.state };
  }

  recordBoostVerify(runId, verdict, summary, evidence, agent) {
    const run = this.engine.get(runId);
    if (!run || run.mode !== 'boost') return { ok: false, code: 'not-found', message: `unknown boost run ${runId}` };
    if (run.sessionId !== agent?.id) return { ok: false, code: 'forbidden', message: 'run belongs to another session' };
    const before = this.sig(run);
    this.engine.transition(runId, { type: 'lead_verify', verdict, summary, evidence });
    const after = this.engine.get(runId);
    const changed = this.sig(after) !== before;
    if (changed) this.scheduleKick(runId);
    return { ok: true, run: after, changed, prior: run.state };
  }

  recordTeamworkDraft(runId, promptDraft, agent) {
    const run = this.engine.get(runId);
    if (!run || run.mode !== 'teamwork') return { ok: false, code: 'not-found', message: `unknown teamwork run ${runId}` };
    if (run.sessionId !== agent?.id) return { ok: false, code: 'forbidden', message: 'run belongs to another session' };
    const before = this.sig(run);
    const hash = sha256(promptDraft);
    this.engine.transition(runId, { type: 'draft_ready', promptDraft, promptDraftHash: hash });
    const after = this.engine.get(runId);
    const changed = this.sig(after) !== before;
    return { ok: changed, run: after, hash: after.promptDraftHash, prior: run.state, code: changed ? undefined : 'invalid-state' };
  }

  // ---------- AutoRunner ----------
  scheduleKick(runId) {
    this.kick(runId).catch((e) => this.logger.warn?.(`[boost-teamwork] drive error ${runId}: ${e?.message || e}`));
  }

  kick(runId) {
    if (this.disposed) return Promise.resolve();
    const existing = this.loops.get(runId);
    if (existing) { existing.again = true; return existing.promise || Promise.resolve(); }
    const state = { again: false, promise: null };
    this.loops.set(runId, state);
    state.promise = (async () => {
      try {
        do {
          state.again = false;
          await this._driveLoop(runId);
        } while (state.again && !this.disposed);
      } catch (e) {
        this.logger.warn?.(`[boost-teamwork] drive loop failed ${runId}: ${e?.message || e}`);
      } finally {
        if (this.loops.get(runId) === state) this.loops.delete(runId);
      }
    })();
    return state.promise;
  }

  async _driveLoop(runId) {
    for (let i = 0; i < MAX_LOOPS; i++) {
      if (this.disposed) return;
      const s = this.engine.get(runId);
      if (!s) return;
      if (TERMINAL.has(s.state)) return;
      const attention = attentionOf(s);
      if (attention) {
        if (attention.reason !== 'teamwork-draft-approval') await this.presentAttention(runId, attention);
        return;
      }
      if (s.mode === 'boost') {
        if (s.state === 'requested' || s.state === 'routed_solo') return;
        if (s.state === 'verifying') {
          await this.wakeOnce(runId, `verify:${s.round}:${(s.attempts || []).length}`,
            `[boost-teamwork host notice] Boost run ${s.id} is ready for lead verification. Call bt_boost_verify with run_id ${s.id}, verdict pass | revise | reject, and evidence, then reply to the user briefly.`);
          return;
        }
        const action = boostNextAction(s);
        if (action.kind !== 'activate') return;
        const agent = this.agentFor(s);
        if (!agent) return;
        const beforeSeq = this.seq(runId);
        const beforeAttempts = (s.attempts || []).length;
        await this.engine.driveBoost(runId, this.driveDeps(agent));
        const s2 = this.engine.get(runId);
        if (!s2) return;
        if (this.seq(runId) === beforeSeq) return;
        const att2 = attentionOf(s2);
        if (att2) { if (att2.reason !== 'teamwork-draft-approval') await this.presentAttention(runId, att2); return; }
        if (TERMINAL.has(s2.state)) return;
        if (s2.state === 'improving' && (s2.attempts || []).length > beforeAttempts) {
          const last = s2.attempts[s2.attempts.length - 1];
          await this.summarize(runId, `boost-round0:${s2.attempts.length}`, `Round 0 (${last?.role || 'worker'}) completed; the improvement round is starting.`);
        }
        continue;
      }
      // Teamwork
      if (['requested', 'interviewing', 'awaiting_approval', 'rejected'].includes(s.state)) return;
      const agent = this.agentFor(s);
      if (!agent) return;
      if (s.state === 'approved' && !s.worktree?.path) {
        const wt = this.ensureWorktree(s);
        if (!wt.ok) {
          this.logger.warn?.(`[boost-teamwork] worktree for ${s.id} failed: ${wt.error}`);
          await this.wakeOnce(runId, `worktree-failed:${this.seq(runId)}`,
            `[boost-teamwork host notice] Worktree creation failed for run ${s.id}: ${wt.error}. Tell the user this error and stop; do not retry automatically.`);
          return;
        }
      }
      if (s.state === 'approved' || s.state === 'orchestrating') {
        const beforeSeq = this.seq(runId);
        const res = await this.engine.driveTeamwork(runId, this.driveDeps(agent));
        const s2 = this.engine.get(runId);
        if (!s2) return;
        if (this.seq(runId) === beforeSeq) return;
        const att2 = attentionOf(s2);
        if (att2) { if (att2.reason !== 'teamwork-draft-approval') await this.presentAttention(runId, att2); return; }
        if (TERMINAL.has(s2.state)) {
          if (s2.state === 'completed') await this.summarize(runId, `teamwork-completed:${(s2.finalAudits || []).length}`, 'The team run completed: all milestones passed and the final audit confirmed completion.');
          return;
        }
        if (res.kind === 'plan_errors') return;
        if (res.kind === 'await_plan') {
          await this.wakeOnce(runId, `await-plan:${this.seq(runId)}`,
            `[boost-teamwork host notice] The orchestrator for run ${s2.id} returned no parseable milestone plan. Tell the user the plan could not be parsed and stop; do not invent a plan.`);
          return;
        }
        if (res.kind === 'planned') {
          const ms = s2.milestones || [];
          await this.summarize(runId, `plan:${s2.generation}:${ms.map((m) => m.id).join(',')}`,
            `The milestone plan is ready: ${ms.length} milestone(s) — ${ms.map((m) => `${m.id}: ${m.title}`).join('; ')}.`);
        } else if (res.kind === 'milestone_done') {
          const gates = Array.isArray(res.gates) ? res.gates : [];
          const verdictText = gates.map((g) => `${g.role}:${g.verdict}`).join(', ');
          const text = res.state === 'approved'
            ? `Milestone ${res.milestone} passed its gates (${verdictText}).`
            : `Milestone ${res.milestone} did not pass its gates (${verdictText}) and is entering repair.`;
          await this.summarize(runId, `milestone:${res.milestone}:${res.state}:${this.seq(runId)}`, text);
        } else if (res.kind === 'final_audit') {
          if (s2.state === 'completed') await this.summarize(runId, `final:${(s2.finalAudits || []).length}`, 'The final audit passed: the run is complete.');
        }
        continue;
      }
      return;
    }
    this.logger.warn?.(`[boost-teamwork] drive loop reached ${MAX_LOOPS} iterations for ${runId}`);
  }

  driveDeps(agent) {
    return {
      wakeLead: (s, text) => { this.adapter.wakeLead(agent, `${text}\nrun_id: ${s.id}`); },
      notifyHuman: () => {},
      activate: async (run, role, info) => this.activate(agent, run, role, info),
    };
  }

  async activate(agent, run, role, info) {
    const i = (info && typeof info === 'object') ? info : {};
    if (run.mode === 'teamwork') {
      if (!run.worktree?.path) return { activationId: undefined, status: 'error', summary: 'teamwork requires a Git worktree; none exists for this run' };
      const key = role === 'teamwork_victory_auditor' ? 'victoryAuditor'
        : role === 'teamwork_reviewer' ? 'reviewer'
        : role === 'teamwork_challenger' ? 'challenger'
        : role === 'teamwork_auditor' ? 'auditor'
        : role === 'teamwork_worker' ? 'worker'
        : role === 'teamwork_orchestrator' ? 'orchestrator'
        : role === 'teamwork_explorer' ? 'explorer' : role;
      const prompt = this.adapter.promptFor(key) || `Role: ${role}`;
      const full = `${prompt}\n\n---\nGoal (verbatim):\n${run.goal}\n\nRun context:\n${JSON.stringify(i)}`;
      return this.adapter.activate({ role, prompt: full, parent: agent, cwd: run.worktree.path, name: activationName(role, i.phase || 'step') });
    }
    const round = typeof info === 'number' ? info : (i.round ?? 0);
    const key = role === 'boost_worker_l0' ? 'workerL0'
      : role === 'boost_improvement_worker' ? 'improvementWorker'
      : role === 'boost_investigator_worker' ? 'investigatorWorker'
      : role === 'boost_falsifier_worker' ? 'falsifierWorker' : 'workerL0';
    const prompt = this.adapter.promptFor(key) || '';
    const full = `${prompt}\n\n---\nOriginal task (verbatim):\n${run.task}\n\nPrevious round summary (prior_attempt, for improvement roles):\n${JSON.stringify((run.attempts || []).slice(-1)[0] || null)}`;
    return this.adapter.activate({ role, prompt: full, parent: agent, name: activationName(role, String(round)) });
  }

  // ---------- notifications ----------
  wakeOnce(runId, key, text) {
    const run = this.engine.get(runId);
    if (!run) return;
    const seen = this.woken.get(runId) || new Set();
    if (seen.has(key)) return;
    seen.add(key);
    this.woken.set(runId, seen);
    const agent = this.agentFor(run);
    if (!agent) return;
    try { this.adapter.wakeLead(agent, text); } catch (e) { this.logger.warn?.(`[boost-teamwork] wake failed ${runId}: ${e?.message || e}`); }
  }

  async summarize(runId, key, fact) {
    const run = this.engine.get(runId);
    if (!run) return;
    this.wakeOnce(runId, `summary:${key}`,
      `[boost-teamwork host notice] Progress update for run ${run.id}: ${fact}\nWrite one short progress sentence to the user (at most 2 sentences) in the user's language. Do not call tools.`);
  }

  async presentAttention(runId, attention) {
    const run = this.engine.get(runId);
    if (!run) return;
    const att = attention || attentionOf(run);
    if (!att) return;
    if (att.reason === 'teamwork-draft-approval') return;
    const agent = this.agentFor(run);
    if (!agent) return;
    const sig = `${att.reason}|${JSON.stringify(att.params || {})}|${this.seq(runId)}`;
    if (this.attentionSeen.get(runId) === sig) return;
    this.attentionSeen.set(runId, sig);
    try { this.adapter.wakeLead(agent, this.buildCardPrompt(run, att)); } catch (e) { this.logger.warn?.(`[boost-teamwork] presentAttention failed ${runId}: ${e?.message || e}`); }
  }

  buildCardPrompt(run, att) {
    const facts = { runId: run.id, mode: run.mode, state: run.state, reason: att.reason, reasonParams: att.params || {} };
    if (run.mode === 'teamwork') {
      if (run.humanReason) facts.humanReason = run.humanReason;
      facts.milestones = (run.milestones || []).map((m) => ({ id: m.id, title: m.title, state: m.state, attempts: m.workerAttempts }));
      if (att.reason === 'teamwork-milestone-gate') {
        const m = (run.milestones || []).find((x) => x.id === run.awaitingMilestone);
        const last = m?.gates?.slice(-1)[0]?.gates || [];
        facts.milestone = m ? { id: m.id, title: m.title, attempts: m.workerAttempts } : null;
        facts.gates = last.map((g) => ({ role: g.role, verdict: g.verdict, findings: (g.findings || []).slice(0, 3).map((f) => ({ severity: f.severity, message: String(f.message || '').slice(0, 160) })) }));
      }
      if (att.reason === 'teamwork-milestone-rejected') {
        const m = (run.milestones || []).find((x) => x.id === att.params?.milestoneId);
        facts.milestone = m ? { id: m.id, title: m.title, attempts: m.workerAttempts } : null;
      }
      if (att.reason === 'teamwork-victory-rejected') {
        const a = (run.finalAudits || []).slice(-1)[0];
        facts.lastAudit = a ? { verdict: a.verdict, summary: String(a.summary || '').slice(0, 300) } : null;
      }
      if (att.reason === 'teamwork-protected-tests-changed') facts.violations = (run.protectedViolations || []).slice(0, 5);
    } else {
      facts.boost = { route: run.route, round: run.round, improvements: run.improvements, humanReason: run.humanReason };
    }
    return [
      '[boost-teamwork host notice] A run is waiting for an explicit user decision before it continues.',
      `facts: ${JSON.stringify(facts)}`,
      "Write a brief explanation in the user's language (what happened and what the user is deciding, 2-4 short sentences), then end this turn with exactly ONE fenced action-card block as the final content:",
      '```action-card',
      JSON.stringify({ action: 'boost-teamwork-decision', title: '<short title in the user\'s language>', brief: '<one short paragraph in the user\'s language>', details: { runId: run.id, decision: 'human-gate' } }),
      '```',
      'Do not call any tools. Do not say the user has approved anything. Never invent buttons; the card renders its actions from the host.',
    ].join('\n');
  }
}
