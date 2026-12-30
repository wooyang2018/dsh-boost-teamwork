#!/usr/bin/env node
// Seed deterministic host state for browser-only checks (SSE, locale, discovery).
// This is never evidence for a real-model Action Card or completed run.
import path from 'node:path';
import { Orchestrator } from '../../src/host/engine.js';

function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const home = arg('home');
const sessionId = arg('session');
const kind = arg('kind') || 'boost-human-gate';
if (!home || !sessionId) {
  process.stderr.write('usage: node tools/verify/seed-run.mjs --home <DSH_HOME> --session <sessionId> [--kind boost-human-gate]\n');
  process.exit(2);
}
if (kind !== 'boost-human-gate') {
  process.stderr.write(`unsupported seed kind: ${kind}\n`);
  process.exit(2);
}

const engine = new Orchestrator({ stateDir: path.join(home, 'boost-teamwork') });
const run = engine.startBoost({
  task: 'Seeded state for deterministic UI verification (no model call)',
  sessionId,
  policy: {},
});
engine.transition(run.id, { type: 'route', route: 'coder', reasoning: 'seed' });
engine.transition(run.id, { type: 'round0_done', role: 'boost_worker_l0', status: 'completed', summary: 'Seeded round 0 result.' });
engine.transition(run.id, { type: 'improve_done', role: 'boost_improvement_worker', status: 'failed', summary: 'Seeded improvement failure for a human gate.' });
const state = engine.get(run.id);
process.stdout.write(`${JSON.stringify({ id: run.id, sessionId, state: state.state, humanReason: state.humanReason })}\n`);
engine.dispose?.();
