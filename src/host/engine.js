// Boost + Teamwork host engine: run store + journal + state machine driver.
// The engine is host-agnostic except for optional DI hooks (startWorker, notify, fsDir).
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createBoostRun, reduceBoost, boostNextAction, boostIsTerminal } from '../kernel/boost.mjs';
import { createTeamworkRun, reduceTeamwork, teamworkNextAction, teamworkIsTerminal, parseTeamworkFlags } from '../kernel/teamwork.mjs';
import { recordToolResult } from '../kernel/evidence.js';
import { validateReport, parseStrictReport } from '../kernel/reports.js';

function sha256(text) { return createHash('sha256').update(String(text)).digest('hex'); }

/** Hash-chained append-only journal of transitions for one run (JSONL on disk + memory). */
export function openJournal(file) {
  const events = [];
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const rec = JSON.parse(line);
      events.push(rec);
    }
  }
  return {
    events,
    file,
    append(event) {
      const prev = events.length ? events[events.length - 1].hash : 'genesis';
      const body = { seq: events.length, time: Date.now(), ...event, prev };
      const hash = sha256(JSON.stringify(body));
      const rec = { ...body, hash };
      events.push(rec);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8');
      return rec;
    },
    verify() {
      let prev = 'genesis';
      for (const rec of events) {
        const { hash, ...body } = rec;
        if (hash !== sha256(JSON.stringify(body)) || rec.prev !== prev) return false;
        prev = hash;
      }
      return true;
    },
  };
}

/** Deterministic projection of a journal into run state. */
export function projectRun(mode, meta, events) {
  const state = mode === 'boost'
    ? createBoostRun({ ...meta })
    : createTeamworkRun({ ...meta });
  for (const rec of events) {
    if (rec.type === 'tool_result') {
      recordToolResult(state.toolIndex ?? (state.toolIndex = new Map()), rec.seq, rec.cmd, rec.exitCode, rec.stdout);
      continue;
    }
    if (mode === 'boost') reduceBoost(state, rec);
    else reduceTeamwork(state, rec);
  }
  return state;
}

/** Extract the structured report from a synthetic `parsed` object, host-tool `report`, or strict summary fence. */
export function reportFromAttempt(attempt) {
  if (attempt?.report && typeof attempt.report === 'object') return { ok: true, payload: attempt.report };
  if (attempt?.parsed && typeof attempt.parsed === 'object') return { ok: true, payload: attempt.parsed };
  return parseStrictReport(attempt?.summary);
}

export class Orchestrator {
  constructor({ stateDir, mode = 'live', startWorker = undefined, notify = undefined, toolIndexProvider = undefined }) {
    this.stateDir = stateDir;
    this.mode = mode; // 'live' | 'synthetic'
    this.startWorker = startWorker; // optional host adapter (subagent activation)
    this.notify = notify; // optional host adapter (agent.followup)
    this.runs = new Map();
    this.journals = new Map();
    this.timers = new Set();
    this.toolIndex = new Map();
    this.changeListeners = new Set();
    fs.mkdirSync(stateDir, { recursive: true });
  }

  /** Subscribe to run state changes (SSE/read-model invalidation). */
  onChange(listener) {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  emitChange(runId, type) {
    for (const fn of [...this.changeListeners]) {
      try { fn(runId, type); } catch { /* listener failures never break a transition */ }
    }
  }

  runDir(id) { return path.join(this.stateDir, 'runs', id); }

  /** Start (or resume) a Boost run. Returns the run state. */
  startBoost({ task, sessionId, policy = {} }) {
    const id = `boost-${randomUUID().slice(0, 8)}`;
    const meta = { id, task, sessionId, policy };
    const journal = openJournal(path.join(this.runDir(id), 'journal.jsonl'));
    const state = createBoostRun(meta);
    state.id = id;
    this.journals.set(id, journal);
    this.runs.set(id, state);
    journal.append({ type: 'run_created', mode: 'boost', task, sessionId, policy, runVersion: 2 });
    this.saveState(state);
    this.emitChange(id, 'run_created');
    return state;
  }

  startTeamwork({ goal, sessionId, policy = {}, mode = 'development', executionPath = 'general', skipInterview = false }) {
    const id = `teamwork-${randomUUID().slice(0, 8)}`;
    const meta = { id, goal, sessionId, policy, mode, path: executionPath };
    const journal = openJournal(path.join(this.runDir(id), 'journal.jsonl'));
    const state = createTeamworkRun(meta);
    state.id = id;
    state.skipInterview = skipInterview;
    this.journals.set(id, journal);
    this.runs.set(id, state);
    journal.append({ type: 'run_created', mode: 'teamwork', goal, sessionId, policy, integrityMode: mode, executionPath, skipInterview, runVersion: 2 });
    this.saveState(state);
    this.emitChange(id, 'run_created');
    return state;
  }

  saveState(state) {
    const dir = this.runDir(state.id);
    fs.mkdirSync(dir, { recursive: true });
    const { toolIndex, ...plain } = state;
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(plain, null, 2), 'utf8');
  }

  /** Apply one transition event; journal it, fold into state, persist. */
  transition(id, event) {
    const state = this.runs.get(id);
    const journal = this.journals.get(id);
    if (!state || !journal) throw new Error(`unknown run ${id}`);
    journal.append(event);
    if (state.mode === 'boost') reduceBoost(state, event);
    else reduceTeamwork(state, event);
    this.saveState(state);
    this.emitChange(id, event.type);
    return state;
  }

  recordToolResultForRun(id, seq, cmd, exitCode, stdout) {
    const journal = this.journals.get(id);
    if (!journal) return;
    const entry = recordToolResult(this.toolIndex, seq, cmd, exitCode, stdout);
    journal.append({ type: 'tool_result', seq, cmd, exitCode, stdout, stdoutSha256: entry.stdoutSha256 });
  }

  /** Reload all run states from journals (restart recovery). */
  recoverAll() {
    const runsDir = path.join(this.stateDir, 'runs');
    if (!fs.existsSync(runsDir)) return [];
    const out = [];
    for (const name of fs.readdirSync(runsDir)) {
      const journalPath = path.join(runsDir, name, 'journal.jsonl');
      if (!fs.existsSync(journalPath)) continue;
      const journal = openJournal(journalPath);
      if (!journal.verify()) { out.push({ id: name, error: 'journal tampered or corrupt' }); continue; }
      const created = journal.events.find((e) => e.type === 'run_created');
      if (!created) continue;
      const meta = created.mode === 'boost'
        ? { id: name, task: created.task, sessionId: created.sessionId, policy: created.policy }
        : { id: name, goal: created.goal, sessionId: created.sessionId, policy: created.policy, mode: created.integrityMode, path: created.executionPath };
      // Rebuild from journal; drop the run_created marker and replay transitions.
      const state = created.mode === 'boost' ? createBoostRun(meta) : createTeamworkRun(meta);
      state.id = name;
      if (created.mode === 'teamwork' && created.skipInterview) state.skipInterview = true;
      for (const rec of journal.events) {
        if (rec.type === 'run_created') continue;
        if (rec.type === 'tool_result') { recordToolResult(this.toolIndex, rec.seq, rec.cmd, rec.exitCode, rec.stdout); continue; }
        if (created.mode === 'boost') reduceBoost(state, rec); else reduceTeamwork(state, rec);
      }
      state.runVersion = created.runVersion ?? 1;
      this.runs.set(name, state);
      this.journals.set(name, journal);
      this.saveState(state);
      out.push({ id: name, state: state.state });
    }
    return out;
  }

  list() { return [...this.runs.values()]; }
  get(id) { return this.runs.get(id); }

  /** Serialisable status for tools and UI. */
  status(id) {
    const s = this.runs.get(id);
    if (!s) return undefined;
    const next = s.mode === 'boost' ? boostNextAction(s) : teamworkNextAction(s);
    return {
      id: s.id, mode: s.mode, state: s.state, next: next.kind,
      sessionId: s.sessionId,
      detail: s.mode === 'boost'
        ? { route: s.route, round: s.round, improvements: s.improvements, activations: s.activations, humanReason: s.humanReason }
        : {
            integrityMode: s.integrityMode, executionPath: s.executionPath, generation: s.generation, spawnCount: s.spawnCount,
            activations: s.activations, repairRounds: s.repairRounds, finalGatePassed: !!s.finalGatePassed,
            milestones: s.milestones.map((m) => ({ id: m.id, title: m.title, state: m.state })),
            humanReason: s.humanReason, worktree: s.worktree ? { path: s.worktree.path, branch: s.worktree.branch } : null,
          },
      nextAction: next,
    };
  }

  /**
   * Host adapter: drive one Boost run until it needs a model, a human, or is finished.
   */
  async driveBoost(id, deps) {
    const s = this.runs.get(id);
    if (!s || s.mode !== 'boost') throw new Error(`not a boost run: ${id}`);
    const action = boostNextAction(s);
    if (s.state === 'requested') {
      deps.wakeLead?.(s, 'Boost triage required: choose route solo | coder | investigator and call bt_boost_triage.');
      return { kind: 'await_human_or_model', action };
    }
    if (action.kind === 'activate') {
      if (s.activations >= (s.policy.maxActivations ?? 12)) {
        this.transition(id, { type: 'budget_exhausted' });
        deps.notifyHuman?.(s, `Boost run ${s.id}: activation budget exhausted; waiting for a human decision.`);
        return { kind: 'human_gate', reason: 'activation_budget_exhausted', action };
      }
      const attempt = await deps.activate(s, action.role, action.round);
      if (action.role === 'boost_worker_l0') {
        this.transition(id, { type: 'round0_done', role: action.role, activationId: attempt.activationId, status: attempt.status, summary: attempt.summary });
      } else if (action.role === 'boost_improvement_worker' || action.role === 'boost_falsifier_worker') {
        this.transition(id, { type: 'improve_done', role: action.role, activationId: attempt.activationId, status: attempt.status, summary: attempt.summary });
      } else if (action.role === 'boost_investigator_worker') {
        this.transition(id, { type: 'round0_done', role: action.role, activationId: attempt.activationId, status: attempt.status, summary: attempt.summary });
      }
      return { kind: 'activated', role: action.role, state: s.state };
    }
    if (action.kind === 'wake_lead') {
      deps.wakeLead?.(s, `Lead verification required for run ${s.id}. Call bt_boost_verify with pass | revise | reject and evidence.`);
      return { kind: 'await_model', action };
    }
    if (action.kind === 'human_gate') {
      deps.notifyHuman?.(s, `Boost run ${s.id} needs a human decision: ${action.reason}`);
      return { kind: 'human_gate', reason: action.reason };
    }
    return { kind: 'noop', action };
  }

  dispose() {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  /**
   * Teamwork driver: advance one run through its phases using host-supplied IO.
   * deps = {
   *   activate(run, role, context) -> Promise<{activationId?, status, summary, report?, parsed?}>,
   *   wakeLead(run, text), notifyHuman(run, text),
   * }
   * Contract failures (missing/invalid structured reports) are retried a bounded
   * number of times and then escalated to a human; they never count as a pass.
   */
  async driveTeamwork(id, deps) {
    const s = this.runs.get(id);
    if (!s || s.mode !== 'teamwork') throw new Error(`not a teamwork run: ${id}`);
    if (s.state === 'completed' || s.state === 'aborted') return { kind: 'terminal', state: s.state };
    if (s.state === 'awaiting_human') {
      deps.notifyHuman?.(s, `Teamwork run ${s.id} needs a human decision: ${s.humanReason || 'awaiting_human'}`);
      return { kind: 'human_gate', reason: s.humanReason || 'awaiting_human' };
    }
    if (s.state === 'requested' || s.state === 'interviewing') {
      deps.wakeLead?.(s, `Teamwork run ${s.id}: continue the scoping interview and submit the prompt draft with bt_teamwork_draft.`);
      return { kind: 'await_interview', state: s.state };
    }
    if (s.state === 'awaiting_approval') {
      deps.notifyHuman?.(s, `Teamwork run ${s.id}: prompt draft is ready and needs explicit approval before any worker starts.`);
      return { kind: 'await_approval' };
    }
    if ((s.activations || 0) >= (s.policy.maxActivationsPerRun ?? 400)) {
      this.transition(id, { type: 'budget_exhausted' });
      deps.notifyHuman?.(s, `Teamwork run ${s.id}: activation budget exhausted; waiting for a human decision.`);
      return { kind: 'human_gate', reason: 'activation_budget_exhausted' };
    }

    const planFrom = (attempt) => {
      const raw = reportFromAttempt(attempt);
      if (!raw.ok) return { ok: false, errors: raw.errors || ['missing structured plan report'] };
      return validateReport({ kind: 'plan', payload: raw.payload ?? raw.value });
    };

    const handlePlan = async (phase) => {
      const context = { phase };
      if (s.planErrors && s.planErrors.length) context.planErrors = s.planErrors;
      if (phase === 'plan-successor') context.previousPlan = s.milestones.map((m) => ({ id: m.id, title: m.title, state: m.state, ownedFiles: m.ownedFiles, dependsOn: m.dependsOn }));
      if (phase === 'replan') {
        const tw = s.worktree?.tw || (s.worktree ? path.join(s.worktree.path, '.agents', 'teamwork') : null);
        if (tw) context.specPath = path.join(tw, 'SPEC.md');
        context.currentPlan = s.milestones.map((m) => ({ id: m.id, title: m.title, ownedFiles: m.ownedFiles, dependsOn: m.dependsOn }));
      }
      const attempt = await deps.activate(s, 'teamwork_orchestrator', context);
      if (phase === 'plan') this.transition(id, { type: 'orchestrator_started', childId: attempt.activationId || `gen-${s.generation + 1}` });
      let parsed;
      if (attempt.status !== 'completed') {
        parsed = { ok: false, errors: [`orchestrator activation ${attempt.stopReason || attempt.status || 'error'}`] };
      } else if (phase === 'plan' || phase === 'replan') {
        parsed = planFrom(attempt);
      } else {
        // Successor plans may depend on already-planned milestones, so dependency/ownership
        // validation happens in the reducer on the merged plan rather than standalone here.
        const raw = reportFromAttempt(attempt);
        if (!raw.ok) parsed = { ok: false, errors: raw.errors || ['missing structured plan report'] };
        else {
          const payload = raw.payload ?? raw.value;
          parsed = payload && typeof payload === 'object' && Array.isArray(payload.milestones)
            ? { ok: true, report: { milestones: payload.milestones } }
            : { ok: false, errors: ['plan report must be an object with a milestones array'] };
        }
      }
      if (!parsed.ok) {
        this.transition(id, { type: 'plan_invalid', errors: parsed.errors });
        return { kind: 'plan_invalid', errors: parsed.errors, state: s.state };
      }
      if (phase === 'plan') this.transition(id, { type: 'plan', milestones: parsed.report.milestones });
      else if (phase === 'plan-successor') this.transition(id, { type: 'plan_successor', milestones: parsed.report.milestones });
      else this.transition(id, { type: 'plan_revalidated', milestones: parsed.report.milestones });
      if (s.planErrors && s.planErrors.length) {
        const errors = s.planErrors;
        this.transition(id, { type: 'plan_invalid', errors });
        return { kind: 'plan_invalid', errors, state: s.state };
      }
      const kind = phase === 'plan' ? 'planned' : phase === 'plan-successor' ? 'planned_successor' : 'plan_revalidated';
      return { kind, milestones: s.milestones.map((m) => m.id), state: s.state };
    };

    const runGates = async (milestone, finalPhase) => {
      const roles = rolesForGate(s.executionPath, s.integrityMode);
      const allOwned = [...new Set(s.milestones.flatMap((m) => m.ownedFiles || []))];
      const context = finalPhase
        ? {
            phase: 'final', milestone: 'FINAL', title: 'final verification on the final tree',
            ownedFiles: allOwned,
            workerSummary: s.milestones.map((m) => `${m.id} (${m.title}) worker summary:\n${m.workerSummary || ''}`).join('\n\n').slice(0, 20000),
          }
        : { phase: 'gate', milestone: milestone.id, title: milestone.title, ownedFiles: milestone.ownedFiles, workerSummary: milestone.workerSummary || '' };
      return Promise.all(roles.map(async (role, shard) => {
        let g;
        try {
          g = await deps.activate(s, role, context);
        } catch (e) {
          return { role, shard, valid: false, errors: [`activation error: ${e?.message || e}`] };
        }
        if (!g || g.status !== 'completed') {
          const why = g?.reason ? ` (${g.reason})` : '';
          return { role, shard, valid: false, errors: [`activation ${g?.stopReason || g?.status || 'error'}${why}`] };
        }
        const raw = reportFromAttempt(g);
        if (!raw.ok) return { role, shard, valid: false, errors: raw.errors || ['missing structured report'] };
        const requireCommandEvidence = role === 'teamwork_test_writer' || role === 'teamwork_victory_auditor';
        const v = validateReport({
          kind: 'gate', role, payload: raw.payload ?? raw.value,
          ledger: s.commandEvidence || [], requireCommandEvidence,
        });
        if (!v.ok) return { role, shard, valid: false, errors: v.errors };
        return { role, shard, valid: true, report: { ...v.report, role, shard } };
      }));
    };

    const recordGateOutcome = (milestoneId, results, finalPhase) => {
      const valid = results.every((r) => r.valid);
      if (valid) {
        const gates = results.map((r) => r.report);
        if (finalPhase) this.transition(id, { type: 'final_gate_result', gates });
        else this.transition(id, { type: 'gate_result', id: milestoneId, gates });
        return { ok: true, gates };
      }
      const failures = results.filter((r) => !r.valid).map((r) => ({ role: r.role, shard: r.shard, errors: r.errors }));
      const errors = failures.flatMap((f) => f.errors);
      if (finalPhase) this.transition(id, { type: 'final_gate_invalid', failures, errors });
      else this.transition(id, { type: 'gate_invalid', id: milestoneId, failures, errors });
      return { ok: false, failures };
    };

    const markWorkerFailure = (milestoneId, summary) => {
      this.transition(id, { type: 'worker_failed', milestone: milestoneId, summary: String(summary || '').slice(0, 2000) });
      deps.notifyHuman?.(s, `Teamwork run ${s.id}: worker failed on milestone ${milestoneId}.`);
      return { kind: 'worker_failed', milestone: milestoneId };
    };

    const action = teamworkNextAction(s);

    const tw = s.worktree?.tw || (s.worktree ? path.join(s.worktree.path, '.agents', 'teamwork') : null);
    const originalRequestPath = tw ? path.join(tw, 'ORIGINAL_REQUEST.md') : null;
    const specPath = tw ? path.join(tw, 'SPEC.md') : null;

    if (action.kind === 'spec_mining') {
      const attempt = await deps.activate(s, 'teamwork_spec_miner', {
        phase: action.revise ? 'spec-revise' : 'spec', round: action.round,
        specPath, originalRequestPath, previousFindings: s.specFindings || [],
      });
      if (!attempt || attempt.status !== 'completed') {
        const errors = [`spec miner activation ${attempt?.stopReason || attempt?.status || 'error'}`];
        this.transition(id, { type: 'spec_invalid', stage: 'miner', errors });
        return { kind: 'spec_invalid', errors, state: s.state };
      }
      this.transition(id, { type: 'spec_drafted', round: action.round });
      return { kind: 'spec_drafted', round: action.round };
    }

    if (action.kind === 'spec_review') {
      const g = await deps.activate(s, 'teamwork_spec_reviewer', {
        phase: 'spec-review', specPath, originalRequestPath,
      });
      const fail = (errors) => {
        this.transition(id, { type: 'spec_invalid', stage: 'reviewer', errors });
        return { kind: 'spec_invalid', errors, state: s.state };
      };
      if (!g || g.status !== 'completed') return fail([`spec reviewer activation ${g?.stopReason || g?.status || 'error'}`]);
      const raw = reportFromAttempt(g);
      if (!raw.ok) return fail(raw.errors || ['missing structured spec review report']);
      const v = validateReport({ kind: 'gate', role: 'teamwork_spec_reviewer', payload: raw.payload ?? raw.value, ledger: s.commandEvidence || [] });
      if (!v.ok) return fail(v.errors);
      this.transition(id, { type: 'spec_review_result', verdict: v.report.verdict, findings: v.report.findings || [] });
      return { kind: 'spec_review_done', approved: !!s.specApproved, verdict: v.report.verdict };
    }

    if (action.kind === 'plan_revalidate') return handlePlan('replan');

    if (action.kind === 'victory_audit') {
      const attempt = await deps.activate(s, 'teamwork_victory_auditor', {
        phase: 'victory_audit', integrityMode: s.integrityMode,
        specPath, originalRequestPath,
        forbiddenActions: s.integrityMode === 'development' ? [] : ['follow the Integrity mode and any forbidden actions recorded in ORIGINAL_REQUEST.md'],
      });
      const invalid = (errors) => {
        this.transition(id, {
          type: 'victory_audit_invalid',
          failures: [{ role: 'teamwork_victory_auditor', errors }], errors,
        });
        return { kind: 'victory_contract_invalid', errors, state: s.state };
      };
      if (!attempt || attempt.status !== 'completed') return invalid([`victory auditor activation ${attempt?.stopReason || attempt?.status || 'error'}`]);
      const raw = reportFromAttempt(attempt);
      if (!raw.ok) return invalid(raw.errors || ['missing structured victory audit report']);
      const v = validateReport({
        kind: 'gate', role: 'teamwork_victory_auditor', payload: raw.payload ?? raw.value,
        ledger: s.commandEvidence || [], requireCommandEvidence: true,
      });
      if (!v.ok) return invalid(v.errors);
      this.transition(id, { type: 'victory_audit_result', verdict: v.report.verdict, findings: v.report.findings || [], evidence: v.report.evidence || [] });
      return { kind: 'victory_audit_done', passed: !!s.victoryPassed, verdict: v.report.verdict };
    }

    if (action.kind === 'plan') return handlePlan('plan');
    if (action.kind === 'plan_successor') return handlePlan('plan-successor');

    if (action.kind === 'successor') {
      const note = `Write the successor handoff (handoff.md): completed milestones, exact repo state, baselines, next milestone. Then stop; a fresh orchestrator will continue.`;
      const handoff = await deps.activate(s, 'teamwork_orchestrator', { phase: 'handoff', note });
      this.transition(id, { type: 'successor_started', childId: handoff?.activationId || `gen-${s.generation + 1}` });
      return { kind: 'successor', generation: s.generation, milestones: s.milestones.map((m) => ({ id: m.id, state: m.state })) };
    }

    if (action.kind === 'activate' && action.role === 'teamwork_worker') {
      const milestone = s.milestones.find((m) => m.id === action.milestone);
      if (!milestone) {
        this.transition(id, { type: 'stalled' });
        return { kind: 'human_gate', reason: 'orchestrator_stalled' };
      }
      const repair = !!action.repair || milestone.state === 'needs_revision';
      if (repair) this.transition(id, { type: 'milestone_repair_started', id: milestone.id });
      else this.transition(id, { type: 'milestone_started', id: milestone.id });
      const attempt = await deps.activate(s, 'teamwork_worker', {
        phase: repair ? 'repair' : 'implement', milestone: milestone.id, title: milestone.title,
        ownedFiles: milestone.ownedFiles, previousFindings: milestone.gates.slice(-1)[0] || null,
      });
      if (attempt?.status !== 'completed') return markWorkerFailure(milestone.id, attempt?.summary);
      this.transition(id, { type: 'milestone_review', id: milestone.id, summary: attempt.summary });
      const results = await runGates(milestone, false);
      recordGateOutcome(milestone.id, results, false);
      return {
        kind: 'milestone_done', milestone: milestone.id, state: milestone.state,
        gates: results.map((r) => ({ role: r.role, shard: r.shard, verdict: r.valid ? r.report.verdict : 'invalid' })),
      };
    }

    if (action.kind === 'await_gates') {
      const milestone = s.milestones.find((m) => m.id === action.milestone);
      if (!milestone) {
        this.transition(id, { type: 'stalled' });
        return { kind: 'human_gate', reason: 'orchestrator_stalled' };
      }
      const results = await runGates(milestone, false);
      recordGateOutcome(milestone.id, results, false);
      return {
        kind: 'milestone_done', milestone: milestone.id, state: milestone.state,
        gates: results.map((r) => ({ role: r.role, shard: r.shard, verdict: r.valid ? r.report.verdict : 'invalid' })),
      };
    }

    if (action.kind === 'final_gate') {
      const results = await runGates(null, true);
      recordGateOutcome('FINAL', results, true);
      return {
        kind: 'final_gate_done', state: s.state, passed: !!s.finalGatePassed,
        gates: results.map((r) => ({ role: r.role, shard: r.shard, verdict: r.valid ? r.report.verdict : 'invalid' })),
      };
    }

    if (action.kind === 'final_repair') {
      const findings = (s.victoryFindings && s.victoryFindings.length) ? s.victoryFindings : (s.finalGateFailures || []);
      this.transition(id, { type: 'final_repair_started', findings });
      const allOwned = [...new Set(s.milestones.flatMap((m) => m.ownedFiles || []))];
      const attempt = await deps.activate(s, 'teamwork_worker', {
        phase: 'final_repair', milestone: 'FINAL', title: 'repair failures found by the final-tree gates',
        ownedFiles: allOwned, previousFindings: findings,
      });
      if (attempt?.status !== 'completed') return markWorkerFailure('FINAL', attempt?.summary);
      this.transition(id, { type: 'final_repair_done' });
      return { kind: 'final_repair_done', state: s.state };
    }

    if (action.kind === 'finalize') {
      this.transition(id, { type: 'finalize' });
      return { kind: 'completed', state: s.state };
    }

    // Anything else is an unexpected/unsupported combination: never stall silently.
    this.transition(id, { type: 'stalled' });
    deps.notifyHuman?.(s, `Teamwork run ${s.id}: no valid next action in state ${s.state}; waiting for a human decision.`);
    return { kind: 'human_gate', reason: 'orchestrator_stalled' };
  }

  journalFor(id) { return this.journals.get(id); }
}

/** Gate role lineup by execution path and integrity mode. */
export function rolesForGate(path, integrityMode) {
  const testWriter = 'teamwork_test_writer';
  const reviewer = 'teamwork_reviewer';
  const challenger = 'teamwork_challenger';
  // Gate 1 = test writer runs the canonical build/test/benchmark;
  // Gate 2 = reviewer shards (one per ~500KB of reviewed code) plus challenger
  // shards at about half that ratio, at least one. The host runs them in parallel.
  if (integrityMode === 'benchmark') return [testWriter, reviewer, reviewer, challenger];
  return [testWriter, reviewer, challenger];
}
