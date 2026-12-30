// Host-plugin wiring test with a fake Cordis context: tool catalog, routes, action card kind.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { apply, activationName, name as pluginName, inject } from '../src/host/index.js';

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'bt-host-')); }
function makeGitRepo() {
  const src = tmp();
  fs.writeFileSync(path.join(src, 'a.txt'), 'original', 'utf8');
  fs.mkdirSync(path.join(src, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(src, 'tests', 'a.test.js'), 'assert(true)', 'utf8');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: src });
  execFileSync('git', ['config', 'user.name', 't'], { cwd: src });
  execFileSync('git', ['config', 'user.email', 't@t'], { cwd: src });
  execFileSync('git', ['add', '-A'], { cwd: src });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'], { cwd: src });
  return src;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeHost() {
  const stateDir = tmp();
  const repo = makeGitRepo();
  const pool = tmp();
  const disposers = [];
  const tools = new Map();
  const commands = new Map();
  const routes = [];
  const kinds = new Map();
  const records = [];
  const followups = [];
  const events = new Map();
  const guards = [];
  const restricts = [];
  const nameByChild = new Map();
  const latestRunId = () => {
    const raw = JSON.stringify(followups);
    const re = /run_id: (teamwork-[a-z0-9]+)/g;
    let m; let last;
    while ((m = re.exec(raw))) last = m[1];
    return last;
  };
  const agent = { id: 'session-1', session: { header: { cwd: repo, origin: undefined } }, followup(msg) { followups.push(msg); return true; } };
  const agentsMap = new Map([[agent.id, agent]]);
  const subagents = {
    async startActivation(options) {
      const label = options.label;
      const childId = `child-${label}-${Math.random().toString(36).slice(2, 8)}`;
      agentsMap.set(childId, {
        id: childId,
        ctx: { tools: { restrict(opts) { restricts.push(opts); return () => {}; } } },
        session: { header: { origin: 'subagent' } },
      });
      nameByChild.set(childId, options.name);
      const wrap = (obj) => '```bt-report\n' + JSON.stringify(obj) + '\n```';
      const result = (async () => {
        // Let HostAdapter register the dispatch slot before the child calls host tools.
        await new Promise((r) => setImmediate(r));
        let text = 'done';
        if (label === 'teamwork_orchestrator') text = wrap({ milestones: [{ id: 'm1', title: 'core', ownedFiles: ['core.js'], dependsOn: [] }] });
        else if (label === 'teamwork_worker') text = 'done';
        else if (label === 'teamwork_test_writer' || label === 'teamwork_victory_auditor') {
          const cmd = 'echo gate-ok';
          const tool = tools.get('bt_run_command');
          let evidenceId;
          if (tool) {
            const tr = await tool.execute({ run_id: latestRunId(), cmd }, { agent: { id: childId } });
            evidenceId = /evidenceId=(ev-\d+)/.exec(tr.text)?.[1];
          }
          text = wrap({ verdict: 'pass', findings: [], evidence: [{ evidenceId, summary: 'ok', cmd, exitCode: 0 }] });
        } else if (label === 'teamwork_reviewer' || label === 'teamwork_challenger') {
          text = wrap({ verdict: 'pass', findings: [], evidence: [{ summary: 'ok' }] });
        } else if (label === 'teamwork_spec_reviewer') {
          text = wrap({ verdict: 'pass', findings: [], evidence: [{ summary: 'spec checked' }] });
        } else if (label === 'teamwork_spec_miner') {
          text = 'SPEC.md written';
        } else if (label === 'boost_falsifier_worker') {
          text = wrap({ verdict: 'pass', findings: [], evidence: [{ summary: 'ok' }] });
        }
        return { stopReason: 'completed', output: [{ type: 'text', text }] };
      })();
      return { childId, name: options.name, result, dispose: async () => {} };
    },
    namesOf(agent) { const n = nameByChild.get(agent?.id); return n ? { self: n } : undefined; },
  };
  const services = {
    agents: { get: (id) => agentsMap.get(id), list: () => [...agentsMap.values()] },
    workingDirectory: { get: () => repo },
    subagents,
    tools: { restrict(opts) { restricts.push(opts); return () => {}; } },
    webServer: { register: (route) => { routes.push(route); return () => {}; } },
    actionCards: { register: (kind) => { kinds.set(kind.action, kind); return () => {}; }, record: (a, d) => { records.push({ agent: a, decision: d }); } },
  };
  const makeCtx = () => ({
    logger: { info() {}, warn() {} },
    get: (name) => services[name],
    on(event, handler) { events.set(event, handler); return () => events.delete(event); },
    inject(names, cb) {
      const scope = makeCtx();
      return cb(scope);
    },
    effect(fn) {
      const ret = fn();
      if (ret && typeof ret.next === 'function') {
        let r = ret.next();
        while (!r.done) { if (typeof r.value === 'function') disposers.push(r.value); r = ret.next(); }
        if (typeof r.value === 'function') disposers.push(r.value);
      } else if (typeof ret === 'function') disposers.push(ret);
      return () => {};
    },
    tools: {
      register(def) { tools.set(def.name, def); return () => tools.delete(def.name); },
      guard(fn) { guards.push(fn); return () => {}; },
      restrict(opts) { restricts.push(opts); return () => {}; },
    },
    commands: { register(def) { commands.set(def.name, def); return () => commands.delete(def.name); } },
  });
  const ctx = makeCtx();
  apply(ctx, { stateDir, worktreeRoot: pool });
  return { ctx, agent, tools, commands, routes, kinds, records, followups, events, guards, restricts, nameByChild, stateDir, repo, pool, cleanup: () => { for (const d of disposers.splice(0)) { try { d(); } catch { /* ignore */ } } } };
}

function mockRes() {
  const res = {
    status: 0, headers: null, body: '', chunks: [], ended: false,
    writeHead(status, headers) { this.status = status; this.headers = headers || {}; },
    write(chunk) { this.chunks.push(String(chunk)); },
    end(body) { if (body !== undefined) this.body = String(body); this.ended = true; },
    on() {},
  };
  return res;
}
const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal };
const stranger = { principal: { kind: 'public' }, signal: new AbortController().signal };

function callRoute(host, routePath, { method = 'GET', url, body, peer = owner } = {}) {
  const route = host.routes.find((r) => r.path === routePath);
  assert.ok(route, `route ${routePath} registered`);
  const res = mockRes();
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  req.method = method; req.url = url || routePath; req.headers = { host: '127.0.0.1:6147' };
  return Promise.resolve(route.handler(req, res, peer)).then(() => res);
}

// The full suite runs host and worktree tests in parallel. A loaded Windows
// runner can need more than six seconds for the asynchronous Teamwork loop to
// finish, so allow a bounded wait long enough for load without changing the
// predicate or reporting a false product failure.
async function waitState(host, runId, predicate, ms = 30_000) {
  const start = Date.now();
  let last;
  while (Date.now() - start < ms) {
    const res = await callRoute(host, '/api/boost-teamwork/state', { url: '/api/boost-teamwork/state?sessionId=session-1' });
    const data = JSON.parse(res.body);
    last = data.runs.find((r) => r.id === runId);
    if (last && predicate(last)) return last;
    await sleep(40);
  }
  assert.fail(`run ${runId} did not reach the expected state; last=${JSON.stringify(last && { state: last.state, attention: last.attention })}`);
}

test('host: registers only the six permitted model tools; exposes user-only action card kind with verbs', () => {
  const host = makeHost();
  try {
    assert.equal(pluginName, 'boost-teamwork');
    assert.deepEqual([...host.tools.keys()].sort(), ['bt_boost_triage', 'bt_boost_verify', 'bt_run_command', 'bt_status', 'bt_submit_report', 'bt_teamwork_draft']);
    for (const removed of ['bt_run_action', 'bt_teamwork_approve', 'bt_teamwork_amend', 'bt_teamwork_event']) assert.ok(!host.tools.has(removed), removed);
    const kind = host.kinds.get('boost-teamwork-decision');
    assert.ok(kind, 'action card kind registered');
    assert.equal(kind.details.safeParse({ runId: 'r', decision: 'human-gate' }).success, true);
    assert.equal(kind.details.safeParse({ runId: 'r', decision: 'bogus' }).success, false);
    for (const verb of ['approve', 'continue', 'accept', 'abort', 'retryMilestone']) assert.ok(kind.verbs[verb], verb);
    for (const verb of ['mergeWorktree', 'cleanupWorktree']) assert.ok(kind.verbs[verb], verb);
    assert.equal(kind.verbs.recheckProtected, undefined);
    // routes registered
    for (const p of ['/api/boost-teamwork/state', '/api/boost-teamwork/events', '/api/boost-teamwork/actions']) assert.ok(host.routes.find((r) => r.path === p), p);
  } finally { host.cleanup(); }
});

test('host: Teamwork draft tool returns hash; user action card approves -> AutoRunner completes; state/SSE routes work', async () => {
  const host = makeHost();
  try {
    const created = host.commands.get('teamwork').handler({ rawInput: 'build thing', agent: host.agent });
    assert.equal(created.kind, 'success');
    const runId = created.text.match(/teamwork-[0-9a-f-]+/)?.[0];
    assert.ok(runId, created.text);
    assert.equal(host.followups.length, 1);

    const draft = await host.tools.get('bt_teamwork_draft').execute({ run_id: runId, promptDraft: '# Teamwork spec' }, { agent: host.agent });
    assert.match(draft.text, /promptDraftHash=[a-f0-9]{64}/);
    assert.match(draft.text, /"decision":"draft-approval"/);
    const hash = draft.text.match(/promptDraftHash=([a-f0-9]{64})/)[1];

    const pending = await waitState(host, runId, (r) => r.state === 'awaiting_approval');
    assert.equal(pending.attention.reason, 'teamwork-draft-approval');
    assert.equal(pending.attention.actions[0].verb, 'approve');
    assert.equal(pending.attention.actions[0].enabled, true);
    assert.equal(pending.live, true);

    // SSE route sends an initial snapshot
    const sseRes = await callRoute(host, '/api/boost-teamwork/events', { url: '/api/boost-teamwork/events' });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers['content-type'], /text\/event-stream/);
    assert.ok(sseRes.chunks.some((c) => c.includes('event: snapshot')), 'initial snapshot');
    assert.ok(sseRes.chunks.some((c) => c.includes(runId)), 'snapshot contains run');

    // non-owner is refused
    const forbidden = await callRoute(host, '/api/boost-teamwork/actions', { method: 'POST', body: { runId, verb: 'approve', payload: { promptDraftHash: hash } }, peer: stranger });
    assert.equal(forbidden.status, 403);

    // bad hash is refused
    const bad = await callRoute(host, '/api/boost-teamwork/actions', { method: 'POST', body: { runId, verb: 'approve', payload: { promptDraftHash: 'deadbeef' } } });
    assert.equal(bad.status, 409);
    assert.equal(JSON.parse(bad.body).code, 'hash-mismatch');

    // native action card: wrong session refused, then the real session approves
    const kind = host.kinds.get('boost-teamwork-decision');
    const proposal = { cardId: 'card-1', action: 'boost-teamwork-decision', title: 't', brief: 'b', turn: 1, details: { runId, decision: 'draft-approval', promptDraftHash: hash } };
    const refused = await kind.act({ id: 'other-session', session: { header: {} } }, proposal, 'approve', undefined);
    assert.equal(refused.status, 'refused');
    assert.equal(refused.reason, 'forbidden');
    const decided = await kind.act(host.agent, proposal, 'approve', undefined);
    assert.equal(decided.status, 'settled', JSON.stringify(decided));
    assert.equal(decided.decision.phase, 'approve');
    assert.equal(host.records.length, 1);
    assert.equal(host.records[0].decision.data.runId, runId);

    const done = await waitState(host, runId, (r) => r.state === 'completed');
    assert.equal(done.attention.reason, 'teamwork-worktree-merge');
    assert.equal(done.teamwork.milestones[0].state, 'approved');
    assert.ok(done.timeline.some((e) => e.type === 'gate_result'));
    assert.match(done.timeline.find((e) => e.type === 'gate_result').params.verdicts, /teamwork_test_writer:pass/);
    assert.ok(done.teamwork.worktree?.path);
    assert.ok(done.teamwork.commandEvidence.length >= 2, 'milestone and final-tree test writer runs are recorded in the host ledger');
    assert.ok(done.teamwork.commandEvidence.every((e) => e.evidenceId && e.exitCode === 0));

    // explicit user actions: merge the verified branch (no push) then clean up the worktree
    const mergeRes = await callRoute(host, '/api/boost-teamwork/actions', { method: 'POST', body: { runId, verb: 'mergeWorktree' } });
    assert.equal(mergeRes.status, 200, mergeRes.body);
    const afterMerge = JSON.parse(mergeRes.body).run;
    assert.equal(afterMerge.attention.reason, 'teamwork-worktree-cleanup');
    assert.equal(afterMerge.teamwork.worktree.merged, true);
    const wtPath = afterMerge.teamwork.worktree.path;
    const cleanRes = await callRoute(host, '/api/boost-teamwork/actions', { method: 'POST', body: { runId, verb: 'cleanupWorktree' } });
    assert.equal(cleanRes.status, 200, cleanRes.body);
    assert.equal(JSON.parse(cleanRes.body).run.attention, null);
    assert.equal(fs.existsSync(wtPath), false, 'worktree removed after explicit cleanup');

    // the HTTP action route is also the same user-decision service (new run, panel/bar path without hash)
    const created2 = host.commands.get('teamwork').handler({ rawInput: 'second goal', agent: host.agent });
    const run2 = created2.text.match(/teamwork-[0-9a-f-]+/)[0];
    await host.tools.get('bt_teamwork_draft').execute({ run_id: run2, promptDraft: '# spec 2' }, { agent: host.agent });
    await waitState(host, run2, (r) => r.state === 'awaiting_approval');
    const httpApprove = await callRoute(host, '/api/boost-teamwork/actions', { method: 'POST', body: { runId: run2, verb: 'approve' } });
    assert.equal(httpApprove.status, 200, httpApprove.body);
    assert.equal(JSON.parse(httpApprove.body).ok, true);
    await waitState(host, run2, (r) => r.state === 'completed');
  } finally { host.cleanup(); }
});

test('host: tools are session-owned; removed human-decision tools cannot be called', async () => {
  const host = makeHost();
  try {
    const created = host.commands.get('boost').handler({ rawInput: 'fix the bug', agent: host.agent });
    const runId = created.text.match(/boost-[0-9a-f-]+/)[0];
    const other = { id: 'session-2', session: { header: { cwd: host.repo } } };
    const foreign = await host.tools.get('bt_boost_triage').execute({ run_id: runId, route: 'solo' }, { agent: other });
    assert.match(foreign.text, /unknown run/);
    const own = await host.tools.get('bt_boost_triage').execute({ run_id: runId, route: 'solo', reasoning: 'trivial' }, { agent: host.agent });
    assert.match(own.text, /state=routed_solo/);
    // turn/end completes the solo run via the session/event listener
    const turnEnd = host.events.get('session/event');
    assert.equal(typeof turnEnd, 'function');
    turnEnd({ id: 'session-1', header: {} }, { type: 'turn/end' });
    const done = await waitState(host, runId, (r) => r.state === 'completed');
    assert.equal(done.attention, null);
  } finally { host.cleanup(); }
});

test('host: the synchronous guard enforces role-class tool policy', () => {
  const host = makeHost();
  try {
    assert.equal(typeof host.guards[0], 'function');
    const guard = host.guards[0];
    host.nameByChild.set('c-tw', 'test-writer-abcd1234-gate');
    host.nameByChild.set('c-rv', 'reviewer-abcd1234-gate');
    host.nameByChild.set('c-wk', 'worker-abcd1234-impl');
    // verification role: may execute, may not write
    assert.ok(guard({ name: 'write', agent: { id: 'c-tw' } })?.reason.includes('cannot use write'));
    assert.equal(guard({ name: 'pwsh', agent: { id: 'c-tw' } }), undefined);
    assert.equal(guard({ name: 'bt_submit_report', agent: { id: 'c-tw' } }), undefined);
    // pure review role: may not execute either
    assert.ok(guard({ name: 'pwsh', agent: { id: 'c-rv' } })?.reason.includes('cannot use pwsh'));
    assert.equal(guard({ name: 'read', agent: { id: 'c-rv' } }), undefined);
    // unrestricted worker
    assert.equal(guard({ name: 'write', agent: { id: 'c-wk' } }), undefined);
  } finally { host.cleanup(); }
});

test('host: bt_submit_report rejects calls from agents that are not active orchestration dispatches', async () => {
  const host = makeHost();
  try {
    const res = await host.tools.get('bt_submit_report').execute(
      { run_id: 'teamwork-any', json: '{"verdict":"pass","evidence":[{"summary":"x"}]}' },
      { agent: { id: 'not-a-dispatch' } },
    );
    assert.match(res.text, /report rejected: not an active orchestration dispatch/);
    const cmd = await host.tools.get('bt_run_command').execute(
      { run_id: 'teamwork-any', cmd: 'echo nope' },
      { agent: { id: 'not-a-dispatch' } },
    );
    assert.match(cmd.text, /command rejected:/);
  } finally { host.cleanup(); }
});
