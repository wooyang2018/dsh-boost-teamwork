// Boost + Teamwork host engine: run store + journal + state machine driver.
// The engine is host-agnostic except for optional DI hooks (startWorker, notify, fsDir).
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createBoostRun, reduceBoost, boostNextAction, boostIsTerminal } from '../kernel/boost.mjs';
import { createTeamworkRun, reduceTeamwork, teamworkNextAction, teamworkIsTerminal, parseTeamworkFlags } from '../kernel/teamwork.mjs';
import { validateGateReport, recordToolResult } from '../kernel/evidence.js';
import { snapshotProtected, verifyProtected, computeVerdict } from '../kernel/contract.js';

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
    journal.append({ type: 'run_created', mode: 'boost', task, sessionId, policy });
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
    journal.append({ type: 'run_created', mode: 'teamwork', goal, sessionId, policy, integrityMode: mode, executionPath, skipInterview });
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
    // Teamwork: snapshot protected test/config files once the spec is approved (or the
    // run's Git worktree is created later, e.g. after a [skip-interview] start), rooted
    // at the run's isolated worktree checkout.
    const acceptsWorktree = state.mode === 'teamwork' && !state.worktree && !state.protectedFiles
      && ((event.type === 'approve' && ['awaiting_approval', 'requested', 'approved'].includes(state.state))
        || (event.type === 'worktree_ready' && !['requested', 'interviewing', 'awaiting_approval', 'completed', 'aborted'].includes(state.state)));
    const snapRoot = !acceptsWorktree ? undefined
      : event.type === 'approve' ? (event.worktree?.path || event.projectRoot) : event.worktree?.path;
    if (snapRoot && !state.protectedFiles) {
      const snap = snapshotProtected(snapRoot);
      journal.append({ type: 'protected_snapshot', files: snap.files, root: snapRoot });
      state.protectedFiles = snap.files;
      state.protectedRoot = snapRoot;
    }
    journal.append(event);
    if (state.mode === 'boost') reduceBoost(state, event);
    else reduceTeamwork(state, event);
    // Teamwork: verify protected files whenever a milestone gate round completes.
    // The protected outcome is folded through kernel events so a restart replays the same state.
    if (state.mode === 'teamwork' && event.type === 'gate_result' && Array.isArray(event.gates)) {
      const allPass = event.gates.length > 0 && event.gates.every((g) => g.verdict === 'pass');
      state.lastVerdict = computeVerdict({
        gates: event.gates,
        protectedOk: state.protectedOk !== false,
      });
      if (allPass && state.protectedFiles) {
        const check = verifyProtected(state.protectedRoot, { files: state.protectedFiles });
        journal.append({ type: 'protected_check', ok: check.ok, violations: check.violations });
        state.protectedOk = check.ok;
        if (!check.ok) {
          const blocked = { type: 'protected_blocked', milestoneId: event.id, violations: check.violations };
          journal.append(blocked);
          reduceTeamwork(state, blocked);
        }
      }
    }
    if (state.mode === 'teamwork' && event.type === 'final_audit' && event.audit) {
      state.lastVerdict = state.protectedOk === false ? 'refuted' : (event.audit.verdict === 'pass' && computeVerdict({ gates: event.audit.gates || [], protectedOk: true }) === 'verified' ? 'verified' : (event.audit.verdict === 'pass' ? 'unverified' : 'refuted'));
    }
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
        if (rec.type === 'protected_snapshot') { state.protectedFiles = rec.files; state.protectedRoot = rec.root; continue; }
        if (rec.type === 'protected_check') { state.protectedOk = rec.ok; continue; }
        if (created.mode === 'boost') reduceBoost(state, rec); else reduceTeamwork(state, rec);
      }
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
        : { integrityMode: s.integrityMode, executionPath: s.executionPath, generation: s.generation, spawnCount: s.spawnCount, activations: s.activations, milestones: s.milestones.map((m) => ({ id: m.id, title: m.title, state: m.state })), humanReason: s.humanReason, worktree: s.worktree ? { path: s.worktree.path, branch: s.worktree.branch } : null },
      nextAction: next,
    };
  }

  /**
   * Host adapter: drive one Boost run until it needs a model, a human, or is finished.
   * `deps` = { wakeLead(run, promptText), activate(run, role, promptText) -> Promise<{activationId, status, summary}>, log }.
   * Safe to call repeatedly: a run in `verifying`/`awaiting_human`/terminal produces no activation.
   */
  async driveBoost(id, deps) {
    const s = this.runs.get(id);
    if (!s || s.mode !== 'boost') throw new Error(`not a boost run: ${id}`);
    const action = boostNextAction(s);
    if (s.state === 'requested') {
      // Triage is done by the lead model via bt_boost_triage; the driver only reminds.
      deps.wakeLead?.(s, 'Boost triage required: choose route solo | coder | investigator and call bt_boost_triage.');
      return { kind: 'await_human_or_model', action };
    }
    if (action.kind === 'activate') {
      if (s.activations >= (s.policy.maxActivations || 12)) {
        this.transition(id, { type: 'cancel' });
        return { kind: 'budget', action };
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
   *   activate(run, role, context) -> Promise<{activationId?, status, summary, parsed?}>,
   *   wakeLead(run, text), notifyHuman(run, text),
   * }
   * `activate` may return `parsed` (structured object) or the driver parses the summary JSON.
   * Returns { kind, ... } describing what happened or what the run now waits for.
   */
  async driveTeamwork(id, deps) {
    const s = this.runs.get(id);
    if (!s || s.mode !== 'teamwork') throw new Error(`not a teamwork run: ${id}`);
    if (s.state === 'completed' || s.state === 'aborted') return { kind: 'terminal', state: s.state };
    if (s.state === 'awaiting_human' || s.state === 'rejected') {
      deps.notifyHuman?.(s, `Teamwork run ${s.id} needs a human decision: ${s.humanReason || 'rejected'}`);
      return { kind: 'human_gate', reason: s.humanReason || 'rejected' };
    }
    if (s.state === 'requested' || s.state === 'interviewing') {
      deps.wakeLead?.(s, `Teamwork run ${s.id}: continue the scoping interview and submit the prompt draft with bt_teamwork_draft.`);
      return { kind: 'await_interview', state: s.state };
    }
    if (s.state === 'awaiting_approval') {
      deps.notifyHuman?.(s, `Teamwork run ${s.id}: prompt draft is ready and needs explicit approval before any worker starts.`);
      return { kind: 'await_approval' };
    }
    if (s.activations >= (s.policy.maxActivationsPerRun || 40)) {
      this.transition(id, { type: 'human_decision', decision: 'abort', reason: 'activation_budget_exhausted' });
      return { kind: 'budget' };
    }

    if (s.state === 'approved' || (s.state === 'orchestrating' && s.milestones.length === 0 && s.generation === 0)) {
      const attempt = await deps.activate(s, 'teamwork_orchestrator', { phase: 'plan' });
      const parsed = attempt.parsed || parseJsonFromSummary(attempt.summary);
      this.transition(id, { type: 'orchestrator_started', childId: attempt.activationId || `gen-${s.generation + 1}` });
      if (parsed && Array.isArray(parsed.milestones)) {
        this.transition(id, { type: 'plan', milestones: parsed.milestones });
        if (s.planErrors && s.planErrors.length) {
          deps.wakeLead?.(s, `Teamwork plan rejected: ${s.planErrors.join('; ')}. Ask the orchestrator for a corrected plan.`);
          return { kind: 'plan_errors', errors: s.planErrors };
        }
        return { kind: 'planned', milestones: s.milestones.map((m) => m.id) };
      }
      return { kind: 'await_plan', summary: attempt.summary };
    }

    if (s.state === 'orchestrating') {
      const action = teamworkNextAction(s);
      if (action.kind === 'successor') {
        const note = `Write the successor handoff (handoff.md): completed milestones, exact repo state, baselines, next milestone. Then stop; a fresh orchestrator will continue.`;
        const old = await deps.activate(s, 'teamwork_orchestrator', { phase: 'handoff', note });
        const attempt = await deps.activate(s, 'teamwork_orchestrator', { phase: 'plan-successor', handoff: old.summary, previousPlan: s.milestones });
        const parsed = attempt.parsed || parseJsonFromSummary(attempt.summary);
        this.transition(id, { type: 'successor_started', childId: attempt.activationId || `gen-${s.generation + 1}` });
        if (parsed && Array.isArray(parsed.milestones)) {
          // successor returns remaining milestones; append only new ones
          const existing = new Set(s.milestones.map((m) => m.id));
          const merged = [...s.milestones, ...parsed.milestones.filter((m) => !existing.has(m.id))];
          this.transition(id, { type: 'plan', milestones: merged.map((m) => m.state === 'approved' ? { ...m, dependsOn: m.dependsOn || [] } : m) });
          // plan() resets milestone states; restore approved ones for already-done milestones
          for (const m of s.milestones) { const prev = parsed.milestones.find((x) => x.id === m.id); if (prev?.state === 'approved') m.state = 'approved'; }
          this.saveState(s);
        }
        return { kind: 'successor', generation: s.generation, milestones: s.milestones.map((m) => ({ id: m.id, state: m.state })) };
      }
      if (action.kind === 'activate' && (action.role === 'teamwork_worker')) {
        const milestone = s.milestones.find((m) => m.id === action.milestone);
        const repair = milestone.state === 'needs_revision';
        if (repair) this.transition(id, { type: 'milestone_repair_started', id: milestone.id });
        else this.transition(id, { type: 'milestone_started', id: milestone.id });
        const attempt = await deps.activate(s, 'teamwork_worker', { phase: repair ? 'repair' : 'implement', milestone: milestone.id, title: milestone.title, ownedFiles: milestone.ownedFiles, previousFindings: milestone.gates.slice(-1)[0] || null });
        if (attempt.status !== 'completed') {
          s.humanReason = 'worker_failed'; s.state = 'awaiting_human';
          this.journalFor(id).append({ type: 'worker_failed', milestone: milestone.id, summary: String(attempt.summary || '').slice(0, 2000) });
          this.saveState(s);
          this.emitChange(id, 'worker_failed');
          deps.notifyHuman?.(s, `Teamwork run ${s.id}: worker failed on milestone ${milestone.id}.`);
          return { kind: 'worker_failed', milestone: milestone.id };
        }
        this.transition(id, { type: 'milestone_review', id: milestone.id });
        // run gate specialists in parallel
        const roles = rolesForGate(s.executionPath, s.integrityMode);
        const gateResults = await Promise.all(roles.map(async (role) => {
          const g = await deps.activate(s, role, { phase: 'gate', milestone: milestone.id, title: milestone.title, ownedFiles: milestone.ownedFiles, workerSummary: attempt.summary });
          const parsed = g.parsed || parseJsonFromSummary(g.summary) || {};
          return { role, verdict: parsed.verdict || (g.status === 'completed' ? 'pass' : 'revise'), findings: parsed.findings || [], evidence: parsed.evidence || [] };
        }));
        this.transition(id, { type: 'gate_result', id: milestone.id, gates: gateResults });
        if (s.state === 'awaiting_human') {
          deps.notifyHuman?.(s, `Teamwork run ${s.id}: ${s.humanReason}`);
          return { kind: 'human_gate', reason: s.humanReason };
        }
        if (milestone.state === 'approved' && s.policy.reviewGate === 'human') {
          this.transition(id, { type: 'milestone_human_gate', id: milestone.id });
          deps.notifyHuman?.(s, `Teamwork run ${s.id}: milestone ${milestone.id} approved by gates; human review required.`);
          return { kind: 'human_gate', reason: 'milestone_gate' };
        }
        return { kind: 'milestone_done', milestone: milestone.id, state: milestone.state, gates: gateResults.map((g) => ({ role: g.role, verdict: g.verdict })) };
      }
      if (action.kind === 'activate' && action.role === 'teamwork_victory_auditor') {
        const g = await deps.activate(s, 'teamwork_victory_auditor', { phase: 'final_audit', milestones: s.milestones.map((m) => ({ id: m.id, state: m.state })) });
        const parsed = g.parsed || parseJsonFromSummary(g.summary) || {};
        const audit = { verdict: parsed.verdict || (g.status === 'completed' ? 'pass' : 'fail'), findings: parsed.findings || [], evidence: parsed.evidence || [], summary: String(g.summary || '').slice(0, 4000) };
        this.transition(id, { type: 'final_audit', audit });
        if (s.state === 'rejected') { deps.notifyHuman?.(s, `Victory audit rejected; repair and re-audit.`); }
        if (s.state === 'awaiting_human') { deps.notifyHuman?.(s, `Teamwork run ${s.id}: ${s.humanReason}`); }
        return { kind: 'final_audit', state: s.state, verdict: s.lastVerdict };
      }
      return { kind: 'noop', action };
    }
    return { kind: 'noop', state: s.state };
  }

  journalFor(id) { return this.journals.get(id); }
}

/** Extract a JSON object from a model summary (fenced or inline). */
export function parseJsonFromSummary(text) {
  if (!text) return undefined;
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = fence ? fence[1] : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(candidate.slice(start, end + 1)); } catch { /* ignore */ }
  }
  return undefined;
}

/** Gate role lineup by execution path and integrity mode. */
export function rolesForGate(path, integrityMode) {
  const reviewer = 'teamwork_reviewer';
  const challenger = 'teamwork_challenger';
  const auditor = 'teamwork_auditor';
  if (path === 'focused') return [reviewer, challenger, auditor];
  if (integrityMode === 'benchmark') return ['teamwork_reviewer', 'teamwork_challenger', auditor, 'teamwork_auditor'];
  return ['teamwork_reviewer', 'teamwork_challenger', auditor];
}
