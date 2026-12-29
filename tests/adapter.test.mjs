import test from 'node:test';
import assert from 'node:assert/strict';
import { HostAdapter } from '../src/host/adapter.js';

function fakeCtx(specs) {
  return {
    logger: { warn() {} },
    get(name) {
      if (name !== 'subagents') return undefined;
      return {
        async startActivation(spec) {
          specs.push(spec);
          return {
            childId: 'child-1',
            name: spec.name,
            result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] }),
            dispose: async () => {},
          };
        },
      };
    },
  };
}

test('adapter omits maxDepth by default so a depth-1 activation is allowed', async () => {
  const specs = [];
  const adapter = new HostAdapter(fakeCtx(specs), { provider: 'spawn' });
  const res = await adapter.activate({ role: 'teamwork_worker', prompt: 'do it', parent: {}, name: 'worker-1b8cc192-impl' });
  assert.equal(res.status, 'completed');
  assert.equal(res.activationId, 'child-1');
  assert.equal(res.summary, 'done');
  assert.equal('maxDepth' in specs[0], false);
  assert.equal(specs[0].provider, 'spawn');
  assert.equal(specs[0].name, 'worker-1b8cc192-impl');
});

test('adapter forwards an explicit maxDepth cap', async () => {
  const specs = [];
  const adapter = new HostAdapter(fakeCtx(specs), { provider: 'spawn' });
  await adapter.activate({ role: 'teamwork_worker', prompt: 'do it', parent: {}, name: 'worker-1b8cc192-impl', maxDepth: 2 });
  assert.equal(specs[0].maxDepth, 2);
});

test('adapter passes role model/reasoning overrides as agentOptions', async () => {
  const specs = [];
  const adapter = new HostAdapter(fakeCtx(specs), { provider: 'spawn', roles: { teamwork_worker: { model: 'deepseek-v4.1-flash', reasoningEffort: 'high' } } });
  await adapter.activate({ role: 'teamwork_worker', prompt: 'do it', parent: {}, name: 'worker-1b8cc192-impl' });
  assert.deepEqual(specs[0].agentOptions, { model: 'deepseek-v4.1-flash', reasoningEffort: 'high' });
});
