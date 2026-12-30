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

function ctxWithChild({ restrictThrows = false, gate = null } = {}) {
  const spec = { restrictCalls: [], interrupts: 0, starts: 0 };
  const child = {
    id: 'child-1',
    ctx: {
      tools: {
        restrict(opts) {
          if (restrictThrows) throw new Error('restrict failed');
          spec.restrictCalls.push(opts);
          return () => {};
        },
      },
    },
  };
  const childAgents = new Map([['child-1', child]]);
  const ctx = {
    logger: { warn() {} },
    get(name) {
      if (name === 'subagents') {
        return {
          async startActivation(s) {
            spec.starts += 1;
            spec.lastSpec = s;
            return {
              childId: 'child-1', name: s.name,
              result: gate ? gate.promise : Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] }),
              interrupt() { spec.interrupts += 1; },
              dispose: async () => {},
            };
          },
        };
      }
      if (name === 'agents') return { get: (id) => childAgents.get(id) };
      return undefined;
    },
  };
  return { ctx, spec };
}

test('adapter fails closed: restricted roles never start unless the guard is ready', async () => {
  const { ctx, spec } = ctxWithChild();
  const adapter = new HostAdapter(ctx, { provider: 'spawn' });
  const res = await adapter.activate({ role: 'teamwork_reviewer', prompt: 'review', parent: {}, name: 'reviewer-1b8cc192-gate' });
  assert.equal(res.status, 'error');
  assert.match(res.summary, /guard unavailable/);
  assert.equal(spec.starts, 0);
});

test('adapter applies role policy before awaiting the result and aborts when restriction fails', async () => {
  const ok = ctxWithChild();
  const adapter = new HostAdapter(ok.ctx, { provider: 'spawn', guardReady: true });
  let res = await adapter.activate({ role: 'teamwork_test_writer', prompt: 'run tests', parent: {}, name: 'test-writer-1b8cc192-gate' });
  assert.equal(res.status, 'completed');
  assert.equal(ok.spec.restrictCalls.length, 1);
  const deny = ok.spec.restrictCalls[0].deny;
  assert.ok(deny.includes('write'));
  assert.ok(!deny.includes('pwsh'), 'verification roles may execute commands');

  const bad = ctxWithChild({ restrictThrows: true });
  const adapter2 = new HostAdapter(bad.ctx, { provider: 'spawn', guardReady: true });
  res = await adapter2.activate({ role: 'teamwork_reviewer', prompt: 'review', parent: {}, name: 'reviewer-1b8cc192-gate' });
  assert.equal(res.status, 'error');
  assert.match(res.summary, /restriction failed/);
  assert.equal(bad.spec.interrupts, 1, 'child interrupted when restriction fails');
});

test('adapter structured report channel: validates, rejects bad reports and returns the last valid one', async () => {
  let release;
  const promise = new Promise((r) => { release = r; });
  const { ctx } = ctxWithChild({ gate: { promise } });
  const adapter = new HostAdapter(ctx, { provider: 'spawn', guardReady: true });
  const pending = adapter.activate({
    role: 'teamwork_reviewer', prompt: 'review', parent: {}, name: 'reviewer-1b8cc192-gate',
    runId: 'teamwork-1', reportKind: 'gate',
  });
  // wait until the child slot is registered
  for (let i = 0; i < 20 && !adapter.pendingReports.has('child-1'); i++) await new Promise((r) => setImmediate(r));
  assert.equal(adapter.pendingReports.has('child-1'), true);
  assert.equal(adapter.submitReport('child-1', 'teamwork-1', '{not json').ok, false);
  assert.equal(adapter.submitReport('child-1', 'other-run', JSON.stringify({ verdict: 'pass', evidence: [{ summary: 'x' }] })).ok, false);
  assert.equal(adapter.submitReport('child-1', 'teamwork-1', JSON.stringify({ verdict: 'pass', evidence: [] })).ok, false, 'pass without evidence rejected');
  const bad = adapter.submitReport('child-1', 'teamwork-1', JSON.stringify({ verdict: 'revise', findings: [{ severity: 'low', message: 'nit' }] }));
  assert.equal(bad.ok, false, 'revise requires a blocking finding');
  const good = adapter.submitReport('child-1', 'teamwork-1', JSON.stringify({ verdict: 'pass', findings: [], evidence: [{ summary: 'tests pass' }] }));
  assert.equal(good.ok, true, JSON.stringify(good));
  assert.equal(adapter.submitReport('unknown-child', 'teamwork-1', '{}').ok, false);
  release({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] });
  const res = await pending;
  assert.equal(res.status, 'completed');
  assert.equal(res.report.verdict, 'pass');
  assert.equal(adapter.pendingReports.size, 0, 'dispatch slot cleaned up');
});

test('adapter submitReport enforces command evidence for test writer passes when given a ledger', async () => {
  let release;
  const promise = new Promise((r) => { release = r; });
  const { ctx } = ctxWithChild({ gate: { promise } });
  const adapter = new HostAdapter(ctx, { provider: 'spawn', guardReady: true });
  const pending = adapter.activate({
    role: 'teamwork_test_writer', prompt: 'test', parent: {}, name: 'test-writer-1b8cc192-gate',
    runId: 'teamwork-2', reportKind: 'gate', cwd: '/tmp/wt', phase: 'gate', milestone: 'm1',
  });
  for (let i = 0; i < 20 && !adapter.pendingReports.has('child-1'); i++) await new Promise((r) => setImmediate(r));
  const slot = adapter.pendingDispatch('child-1');
  assert.equal(slot.cwd, '/tmp/wt');
  assert.equal(slot.milestone, 'm1');
  const ledger = [{ evidenceId: 'ev-1', cmd: 'npm test', exitCode: 0, timedOut: false, stdoutSha256: 'a'.repeat(64) }];
  const noEvidence = adapter.submitReport('child-1', 'teamwork-2', JSON.stringify({ verdict: 'pass', findings: [], evidence: [{ summary: 'trust me' }] }), { ledger });
  assert.equal(noEvidence.ok, false);
  assert.match(noEvidence.errors.join(';'), /host-recorded successful command/);
  const ok = adapter.submitReport('child-1', 'teamwork-2', JSON.stringify({ verdict: 'pass', findings: [], evidence: [{ evidenceId: 'ev-1', cmd: 'npm test', exitCode: 0 }] }), { ledger });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  release({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] });
  const res = await pending;
  assert.equal(res.report.verdict, 'pass');
});
