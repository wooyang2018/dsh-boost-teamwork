// Boost + Teamwork host engine: run store + journal + state machine driver.
// The engine is host-agnostic except for optional DI hooks (startWorker, notify, fsDir).
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createBoostRun, reduceBoost, boostNextAction, boostIsTerminal } from '../kernel/boost.mjs';
import { createTeamworkRun, reduceTeamwork, teamworkNextAction, teamworkIsTerminal, parseTeamworkFlags } from '../kernel/teamwork.mjs';
import { validateGateReport, recordToolResult } from '../kernel/evidence.js';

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
    fs.mkdirSync(stateDir, { recursive: true });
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
        : { integrityMode: s.integrityMode, executionPath: s.executionPath, generation: s.generation, spawnCount: s.spawnCount, activations: s.activations, milestones: s.milestones.map((m) => ({ id: m.id, title: m.title, state: m.state })), humanReason: s.humanReason },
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
}
