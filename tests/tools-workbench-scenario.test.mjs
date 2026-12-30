// Unit checks for the deterministic workbench UI acceptance scenario definition.
// The real-DSH/browser layer is exercised by:
// `node tools/acceptance/run.mjs --scenario workbench-ui`.
import test from 'node:test';
import assert from 'node:assert/strict';
import scenario from '../tools/acceptance/scenarios/workbench-ui.mjs';

test('workbench scenario declares the deterministic layer, no model and real DSH requirement', () => {
  assert.equal(scenario.id, 'workbench-ui');
  assert.equal(scenario.layer, 'deterministic');
  assert.equal(scenario.model.kind, 'none');
  assert.equal(scenario.requires.dsh, true);
  assert.equal(typeof scenario.run, 'function');
});
