// Boost + Teamwork — DSH Client module.
// Registers: (1) a session-scoped run bar above the composer; (2) an action-card body for
// user-only decisions; (3) a command row for /boost and /teamwork that wakes the live store;
// (4) the sidebar orchestration panel with overview + detail; (5) zh/en locale dictionaries.
// The client only reads RunView snapshots from /api/boost-teamwork/state and SSE /events;
// user actions post to /api/boost-teamwork/actions or use the native action-card act().
window.__ModuleLoader__.load({
  id: 'dsh-boost-teamwork',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const PANEL_ID = 'boost-teamwork';
    const NS = 'boost-teamwork';
    const ACTION = 'boost-teamwork-decision';
    const TERMINAL = { completed: true, aborted: true };

    const ZH = {
      'mode.boost': 'Boost', 'mode.teamwork': 'Teamwork',
      'panel.title': 'Boost + Teamwork 编排', 'panel.subtitle': '等待我处理的运行置顶，状态实时更新',
      'panel.empty': '暂无运行。在对话中发送 /boost <任务> 或 /teamwork <目标> 开始。',
      'panel.error': '读取运行状态失败：{message}', 'panel.refresh': '刷新', 'panel.retrying': '重新连接中…',
      'panel.section.waiting': '等待我处理', 'panel.section.running': '进行中', 'panel.section.ended': '已结束',
      'panel.open': '查看详情', 'panel.back': '返回列表', 'panel.session': '会话', 'panel.worktree': '工作区',
      'panel.none': '暂无', 'panel.created': '创建于', 'panel.updated': '更新于', 'panel.detail': '运行详情',
      'panel.openSession': '打开会话',
      'panel.timeline': '时间线', 'panel.timeline.empty': '暂无记录', 'panel.timeline.more': '展开全部 {count} 条', 'panel.timeline.less': '收起',
      'panel.milestones': '里程碑', 'panel.milestones.none': '尚未生成计划', 'panel.milestone.attempts': '尝试 {attempts} 次',
      'panel.milestone.gates': '门禁 {rounds} 轮', 'panel.milestone.deps': '依赖：{deps}', 'panel.milestone.files': '文件：{files}',
      'panel.gates': '门禁记录', 'panel.gates.none': '暂无门禁结果', 'panel.gate.round': '第 {round} 轮',
      'panel.findings': '发现', 'panel.evidence': '证据', 'panel.evidence.cmd': '命令：{cmd}', 'panel.evidence.exit': '退出码 {exitCode}',
      'panel.evidence.hash': 'stdout SHA-256：{hash}…', 'panel.boost': 'Boost 详情', 'panel.boost.route': '路由：{route}',
      'panel.boost.round': '轮次：{round} · 改进 {imps}/{max}', 'panel.boost.attempts': '尝试记录', 'panel.boost.verdicts': 'Lead 验证',
      'panel.teamwork': 'Teamwork 详情', 'panel.teamwork.mode': '完整性模式：{mode}', 'panel.teamwork.path': '执行路径：{path}',
      'panel.teamwork.gen': '第 {gen} 代编排', 'panel.teamwork.protected': '受保护文件：{text}', 'panel.teamwork.ok': '未被修改',
      'panel.teamwork.bad': '检测到改动（{count} 项）', 'panel.prompt': '规格草案', 'panel.prompt.empty': '尚未提交草案',
      'panel.budget': '预算', 'panel.budget.activations': '激活 {used}/{total}', 'panel.budget.repairs': '每里程碑返工上限 {max} 次',
      'panel.budget.audits': '终审 {used}/{total}', 'panel.endedMore': '仅显示最近 50 条已结束运行',
      'progress.boost.requested': '等待路由', 'progress.boost.solo': '直接回答', 'progress.boost.round0': '第 0 轮 · {route}',
      'progress.boost.improving': '改进轮 {round}/{total}', 'progress.boost.verifying': '验证中 · 第 {round} 轮',
      'progress.boost.completed': '已完成', 'progress.boost.awaiting': '等待你的决定', 'progress.boost.aborted': '已终止', 'progress.boost.state': '{state}',
      'progress.teamwork.requested': '已创建', 'progress.teamwork.interviewing': '访谈中', 'progress.teamwork.awaiting-approval': '草案待你批准',
      'progress.teamwork.approved': '即将开始', 'progress.teamwork.planning': '规划中', 'progress.teamwork.milestone-active': '里程碑 {index}/{total} · {title}',
      'progress.teamwork.milestone-review': '里程碑 {index}/{total} · 门禁评审中', 'progress.teamwork.milestone-needs-revision': '里程碑 {index}/{total} · 待返工',
      'progress.teamwork.milestone-rejected': '里程碑 {index}/{total} · 返工耗尽', 'progress.teamwork.final-audit': '终审中',
      'progress.teamwork.orchestrating': '里程碑 {approved}/{total} 已通过', 'progress.teamwork.awaiting': '等待你的决定',
      'progress.teamwork.victory-rejected': '终审被拒', 'progress.teamwork.completed': '已完成', 'progress.teamwork.aborted': '已终止', 'progress.teamwork.state': '{state}',
      'attention.teamwork-draft-approval.title': '规格草案待你批准',
      'attention.teamwork-draft-approval.desc': '审阅上面的规格草案；批准后将创建独立 worktree 并开始团队执行。',
      'attention.teamwork-milestone-gate.title': '里程碑 {milestoneId} 已通过门禁',
      'attention.teamwork-milestone-gate.desc': '该里程碑已通过全部门禁。通过后运行将继续下一个里程碑。',
      'attention.teamwork-worker-failed.title': '里程碑 {milestoneId} 执行失败',
      'attention.teamwork-worker-failed.desc': 'worker 未能完成。可重试该里程碑或终止运行。',
      'attention.teamwork-protected-tests-changed.title': '受保护测试/配置被修改',
      'attention.teamwork-protected-tests-changed.desc': '检测到 {violations} 项受保护文件改动。恢复文件后重新校验，或终止运行。',
      'attention.teamwork-final-audit-budget-exhausted.title': '终审次数已用尽',
      'attention.teamwork-final-audit-budget-exhausted.desc': '可追加一次终审、接受当前结果或终止运行。',
      'attention.teamwork-milestone-rejected.title': '里程碑 {milestoneId} 返工次数已用尽',
      'attention.teamwork-milestone-rejected.desc': '已尝试 {attempts} 次。可再给它一次返工机会，或终止运行。',
      'attention.teamwork-victory-rejected.title': '终审未通过', 'attention.teamwork-victory-rejected.desc': '可继续修复未通过的部分，或终止运行。',
      'attention.teamwork-awaiting-human.title': '运行等待你的决定', 'attention.teamwork-awaiting-human.desc': '原因：{humanReason}',
      'attention.boost-round0-failed.title': '初始轮失败', 'attention.boost-round0-failed.desc': '第 0 轮未能完成。可重试或终止运行。',
      'attention.boost-improve-failed.title': '改进轮失败', 'attention.boost-improve-failed.desc': '改进轮未能完成。可继续改进、接受当前结果或终止。',
      'attention.boost-lead-rejected.title': 'Lead 验证未通过', 'attention.boost-lead-rejected.desc': '验证被拒绝。可继续改进、接受当前结果或终止。',
      'attention.boost-budget-exhausted.title': '改进预算已用尽', 'attention.boost-budget-exhausted.desc': '可再继续一轮改进、接受当前结果或终止。',
      'attention.boost-awaiting-human.title': 'Boost 等待你的决定', 'attention.boost-awaiting-human.desc': '原因：{humanReason}',
      'action.approve': '批准并开始', 'action.accept': '接受当前结果', 'action.abort': '终止运行', 'action.continue': '继续',
      'action.continueGate': '通过并继续', 'action.continueRepair': '继续修复', 'action.continueAudit': '追加终审',
      'action.continueBoost': '继续改进', 'action.retryBoost': '重试', 'action.retryMilestone': '重试该里程碑',
      'action.retryRepair': '再次返工', 'action.recheckProtected': '我已恢复文件，重新校验',
      'disabled.session-not-live': '请先打开来源会话',
      'card.loading': '正在读取运行状态…', 'card.missing': '找不到对应的运行，可能已被清理。', 'card.stale': '运行状态已更新，请以最新卡片或运行面板为准。',
      'card.updated': '草案已更新，请以最新的批准卡片为准。', 'card.waiting': '正在提交…', 'card.error': '操作未生效：{reason}',
      'card.phase.approve': '已批准', 'card.phase.continue': '已继续', 'card.phase.accept': '已接受', 'card.phase.abort': '已终止',
      'card.phase.retryMilestone': '已重试', 'card.phase.recheckProtected': '已重新校验', 'card.hint': '当前动作由运行状态决定；完成操作后此卡片会更新。',
      'refusal.invalid-state': '状态已变化或动作不可用', 'refusal.hash-mismatch': '草案已更新，请查看最新卡片', 'refusal.session-not-live': '请先打开来源会话',
      'refusal.worktree-failed': '创建 worktree 失败', 'refusal.protected-violation': '受保护文件仍被修改', 'refusal.not-found': '运行不存在',
      'refusal.forbidden': '无权操作该运行', 'refusal.unknown': '未知的卡片', 'refusal.unavailable': '当前不可用', 'refusal.not-live-root': '会话不可用',
      'refusal.access-denied': '无访问权限', 'refusal.read-only': '当前会话为只读', 'refusal.closing': '插件正在卸载', 'refusal.transport': '网络请求失败', 'refusal.error': '操作失败',
      'bar.expand': '展开', 'bar.collapse': '收起', 'bar.panel': '在面板中查看', 'bar.working': '处理中…',
      'timeline.start': '开始', 'timeline.draft_ready': '草案已提交', 'timeline.approve': '已批准', 'timeline.worktree_ready': '工作区已创建 {branch}',
      'timeline.orchestrator_started': '编排者已启动', 'timeline.plan': '里程碑计划已生成（{count} 个）', 'timeline.milestone_started': '里程碑 {id} 开始',
      'timeline.milestone_review': '里程碑 {id} 进入门禁评审', 'timeline.gate_result': '里程碑 {id} 门禁：{verdicts}',
      'timeline.milestone_repair_started': '里程碑 {id} 开始返工', 'timeline.milestone_human_gate': '里程碑 {id} 等待你确认',
      'timeline.milestone_human_approved': '里程碑已确认', 'timeline.successor_started': '继任编排者已启动', 'timeline.final_audit': '终审：{verdict}',
      'timeline.human_decision': '用户决定：{decision}', 'timeline.human_resume': '用户决定：{decision}', 'timeline.milestone_retry': '里程碑已重试',
      'timeline.protected_blocked': '受保护文件被修改（{count} 项）', 'timeline.protected_recheck_ok': '受保护文件已重新校验',
      'timeline.worker_failed': 'worker 执行失败（{milestoneId}）', 'timeline.cancel': '运行已终止', 'timeline.solo_done': '直接回答完成',
      'timeline.route': '路由：{route}', 'timeline.round0_done': '第 0 轮完成（{role}，{status}）', 'timeline.improve_done': '改进轮完成（{role}，{status}）',
      'timeline.lead_verify': 'Lead 验证：{verdict}',
      'command.boost': 'Boost 任务', 'command.teamwork': 'Teamwork 目标', 'command.running': '执行中…',
    };
    const EN = {
      'mode.boost': 'Boost', 'mode.teamwork': 'Teamwork',
      'panel.title': 'Boost + Teamwork Orchestration', 'panel.subtitle': 'Runs waiting for you come first; state updates live',
      'panel.empty': 'No runs yet. Send /boost <task> or /teamwork <goal> in a conversation to start one.',
      'panel.error': 'Failed to read run state: {message}', 'panel.refresh': 'Refresh', 'panel.retrying': 'Reconnecting…',
      'panel.section.waiting': 'Waiting for you', 'panel.section.running': 'Running', 'panel.section.ended': 'Finished',
      'panel.open': 'Details', 'panel.back': 'Back', 'panel.session': 'Session', 'panel.worktree': 'Worktree',
      'panel.none': 'None', 'panel.created': 'Created', 'panel.updated': 'Updated', 'panel.detail': 'Run details',
      'panel.openSession': 'Open session',
      'panel.timeline': 'Timeline', 'panel.timeline.empty': 'No events', 'panel.timeline.more': 'Show all {count}', 'panel.timeline.less': 'Collapse',
      'panel.milestones': 'Milestones', 'panel.milestones.none': 'No plan yet', 'panel.milestone.attempts': '{attempts} attempts',
      'panel.milestone.gates': '{rounds} gate rounds', 'panel.milestone.deps': 'Depends on: {deps}', 'panel.milestone.files': 'Files: {files}',
      'panel.gates': 'Gate results', 'panel.gates.none': 'No gate results yet', 'panel.gate.round': 'Round {round}',
      'panel.findings': 'Findings', 'panel.evidence': 'Evidence', 'panel.evidence.cmd': 'Command: {cmd}', 'panel.evidence.exit': 'Exit code {exitCode}',
      'panel.evidence.hash': 'stdout SHA-256: {hash}…', 'panel.boost': 'Boost details', 'panel.boost.route': 'Route: {route}',
      'panel.boost.round': 'Round {round} · improvements {imps}/{max}', 'panel.boost.attempts': 'Attempts', 'panel.boost.verdicts': 'Lead verdicts',
      'panel.teamwork': 'Teamwork details', 'panel.teamwork.mode': 'Integrity mode: {mode}', 'panel.teamwork.path': 'Execution path: {path}',
      'panel.teamwork.gen': 'Orchestrator generation {gen}', 'panel.teamwork.protected': 'Protected files: {text}', 'panel.teamwork.ok': 'unchanged',
      'panel.teamwork.bad': '{count} change(s) detected', 'panel.prompt': 'Prompt draft', 'panel.prompt.empty': 'No draft submitted yet',
      'panel.budget': 'Budgets', 'panel.budget.activations': 'Activations {used}/{total}', 'panel.budget.repairs': 'Repairs per milestone ≤ {max}',
      'panel.budget.audits': 'Final audits {used}/{total}', 'panel.endedMore': 'Showing the latest 50 finished runs',
      'progress.boost.requested': 'Routing', 'progress.boost.solo': 'Direct answer', 'progress.boost.round0': 'Round 0 · {route}',
      'progress.boost.improving': 'Improvement {round}/{total}', 'progress.boost.verifying': 'Verifying · round {round}',
      'progress.boost.completed': 'Completed', 'progress.boost.awaiting': 'Waiting for you', 'progress.boost.aborted': 'Stopped', 'progress.boost.state': '{state}',
      'progress.teamwork.requested': 'Created', 'progress.teamwork.interviewing': 'Scoping interview', 'progress.teamwork.awaiting-approval': 'Draft awaiting approval',
      'progress.teamwork.approved': 'Starting', 'progress.teamwork.planning': 'Planning', 'progress.teamwork.milestone-active': 'Milestone {index}/{total} · {title}',
      'progress.teamwork.milestone-review': 'Milestone {index}/{total} · gate review', 'progress.teamwork.milestone-needs-revision': 'Milestone {index}/{total} · needs revision',
      'progress.teamwork.milestone-rejected': 'Milestone {index}/{total} · rejected', 'progress.teamwork.final-audit': 'Final audit',
      'progress.teamwork.orchestrating': '{approved}/{total} milestones approved', 'progress.teamwork.awaiting': 'Waiting for you',
      'progress.teamwork.victory-rejected': 'Final audit rejected', 'progress.teamwork.completed': 'Completed', 'progress.teamwork.aborted': 'Stopped', 'progress.teamwork.state': '{state}',
      'attention.teamwork-draft-approval.title': 'Prompt draft awaiting your approval',
      'attention.teamwork-draft-approval.desc': 'Review the prompt draft above. Approving creates an isolated worktree and starts the team.',
      'attention.teamwork-milestone-gate.title': 'Milestone {milestoneId} passed its gates',
      'attention.teamwork-milestone-gate.desc': 'All gates passed for this milestone. Approve to continue to the next milestone.',
      'attention.teamwork-worker-failed.title': 'Milestone {milestoneId} failed',
      'attention.teamwork-worker-failed.desc': 'The worker did not complete. Retry the milestone or stop the run.',
      'attention.teamwork-protected-tests-changed.title': 'Protected tests/config changed',
      'attention.teamwork-protected-tests-changed.desc': '{violations} protected file change(s) detected. Restore the files and recheck, or stop the run.',
      'attention.teamwork-final-audit-budget-exhausted.title': 'Final-audit budget exhausted',
      'attention.teamwork-final-audit-budget-exhausted.desc': 'Run one more audit, accept the current result, or stop the run.',
      'attention.teamwork-milestone-rejected.title': 'Milestone {milestoneId} exhausted repairs',
      'attention.teamwork-milestone-rejected.desc': 'After {attempts} attempts you can grant one more repair round or stop the run.',
      'attention.teamwork-victory-rejected.title': 'Final audit rejected', 'attention.teamwork-victory-rejected.desc': 'Continue repairing the failed parts, or stop the run.',
      'attention.teamwork-awaiting-human.title': 'Run waiting for you', 'attention.teamwork-awaiting-human.desc': 'Reason: {humanReason}',
      'attention.boost-round0-failed.title': 'Round 0 failed', 'attention.boost-round0-failed.desc': 'The first round did not complete. Retry or stop.',
      'attention.boost-improve-failed.title': 'Improvement round failed', 'attention.boost-improve-failed.desc': 'The improvement round did not complete. Continue, accept, or stop.',
      'attention.boost-lead-rejected.title': 'Lead verification rejected', 'attention.boost-lead-rejected.desc': 'Continue improving, accept the current result, or stop.',
      'attention.boost-budget-exhausted.title': 'Improvement budget exhausted', 'attention.boost-budget-exhausted.desc': 'Continue one more improvement round, accept, or stop.',
      'attention.boost-awaiting-human.title': 'Boost waiting for you', 'attention.boost-awaiting-human.desc': 'Reason: {humanReason}',
      'action.approve': 'Approve & start', 'action.accept': 'Accept result', 'action.abort': 'Stop run', 'action.continue': 'Continue',
      'action.continueGate': 'Approve & continue', 'action.continueRepair': 'Continue repair', 'action.continueAudit': 'Run another audit',
      'action.continueBoost': 'Continue improving', 'action.retryBoost': 'Retry', 'action.retryMilestone': 'Retry milestone',
      'action.retryRepair': 'Repair again', 'action.recheckProtected': 'Files restored, recheck',
      'disabled.session-not-live': 'Open the source session first',
      'card.loading': 'Loading run state…', 'card.missing': 'This run no longer exists.', 'card.stale': 'The run state changed; use the latest card or the run panel.',
      'card.updated': 'The draft changed; use the latest approval card.', 'card.waiting': 'Submitting…', 'card.error': 'Action not applied: {reason}',
      'card.phase.approve': 'Approved', 'card.phase.continue': 'Continued', 'card.phase.accept': 'Accepted', 'card.phase.abort': 'Stopped',
      'card.phase.retryMilestone': 'Retried', 'card.phase.recheckProtected': 'Rechecked', 'card.hint': 'Actions come from the current run state; this card updates after an action.',
      'refusal.invalid-state': 'State changed or action unavailable', 'refusal.hash-mismatch': 'The draft changed; review the latest card', 'refusal.session-not-live': 'Open the source session first',
      'refusal.worktree-failed': 'Could not create the worktree', 'refusal.protected-violation': 'Protected files are still modified', 'refusal.not-found': 'Run not found',
      'refusal.forbidden': 'Not allowed for this run', 'refusal.unknown': 'Unknown card', 'refusal.unavailable': 'Unavailable', 'refusal.not-live-root': 'Session unavailable',
      'refusal.access-denied': 'Access denied', 'refusal.read-only': 'The session is read-only', 'refusal.closing': 'Plugin unloading', 'refusal.transport': 'Network request failed', 'refusal.error': 'Action failed',
      'bar.expand': 'Expand', 'bar.collapse': 'Collapse', 'bar.panel': 'Open in panel', 'bar.working': 'Working…',
      'timeline.start': 'Started', 'timeline.draft_ready': 'Draft submitted', 'timeline.approve': 'Approved', 'timeline.worktree_ready': 'Worktree created {branch}',
      'timeline.orchestrator_started': 'Orchestrator started', 'timeline.plan': 'Milestone plan created ({count})', 'timeline.milestone_started': 'Milestone {id} started',
      'timeline.milestone_review': 'Milestone {id} in gate review', 'timeline.gate_result': 'Milestone {id} gates: {verdicts}',
      'timeline.milestone_repair_started': 'Milestone {id} repair started', 'timeline.milestone_human_gate': 'Milestone {id} awaits your confirmation',
      'timeline.milestone_human_approved': 'Milestone confirmed', 'timeline.successor_started': 'Successor orchestrator started', 'timeline.final_audit': 'Final audit: {verdict}',
      'timeline.human_decision': 'User decision: {decision}', 'timeline.human_resume': 'User decision: {decision}', 'timeline.milestone_retry': 'Milestone retried',
      'timeline.protected_blocked': 'Protected files changed ({count})', 'timeline.protected_recheck_ok': 'Protected files rechecked',
      'timeline.worker_failed': 'Worker failed ({milestoneId})', 'timeline.cancel': 'Run stopped', 'timeline.solo_done': 'Direct answer done',
      'timeline.route': 'Route: {route}', 'timeline.round0_done': 'Round 0 done ({role}, {status})', 'timeline.improve_done': 'Improvement done ({role}, {status})',
      'timeline.lead_verify': 'Lead verdict: {verdict}',
      'command.boost': 'Boost task', 'command.teamwork': 'Teamwork goal', 'command.running': 'Running…',
    };

    // ---------- styles (host tokens) ----------
    const C = {
      text: 'var(--dsw-alias-label-primary, #222)',
      sub: 'var(--dsw-alias-label-secondary, #888)',
      border: 'var(--dsw-alias-border-primary, #ddd)',
      panel: 'var(--dsw-alias-bg-panel, transparent)',
      panel2: 'var(--dsw-alias-bg-secondary, #f4f4f4)',
      danger: 'var(--dsw-alias-status-danger, #d33)',
      success: 'var(--dsw-alias-status-success, #2a8)',
      warning: 'var(--dsw-alias-status-warning, #c80)',
      mono: 'var(--dsw-alias-font-mono, monospace)',
    };
    const S = {
      page: { height: '100%', overflow: 'auto', padding: '16px 20px', color: C.text, fontSize: '13px', lineHeight: 1.5 },
      title: { fontSize: '16px', fontWeight: 600, margin: '0 0 4px' },
      sub: { color: C.sub, margin: '0 0 12px', fontSize: '12px' },
      row: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      card: { border: `1px solid ${C.border}`, borderRadius: '10px', padding: '10px 12px', marginBottom: '10px', background: C.panel },
      badge: { fontSize: '11px', padding: '1px 8px', borderRadius: '999px', background: C.panel2, color: C.sub, whiteSpace: 'nowrap' },
      btn: { fontSize: '12px', padding: '3px 10px', borderRadius: '7px', border: `1px solid ${C.border}`, background: 'transparent', color: C.text, cursor: 'pointer' },
      btnPrimary: { fontSize: '12px', padding: '3px 10px', borderRadius: '7px', border: `1px solid ${C.border}`, background: C.panel2, color: C.text, cursor: 'pointer', fontWeight: 600 },
      btnDanger: { fontSize: '12px', padding: '3px 10px', borderRadius: '7px', border: `1px solid ${C.border}`, background: 'transparent', color: C.danger, cursor: 'pointer' },
      btnDisabled: { fontSize: '12px', padding: '3px 10px', borderRadius: '7px', border: `1px solid ${C.border}`, background: 'transparent', color: C.sub, cursor: 'not-allowed', opacity: 0.6 },
      mono: { fontFamily: C.mono, fontSize: '12px' },
      chip: { fontSize: '11px', padding: '1px 7px', borderRadius: '999px', border: `1px solid ${C.border}`, color: C.sub },
      section: { fontSize: '12px', fontWeight: 600, color: C.sub, margin: '14px 0 6px', textTransform: 'uppercase', letterSpacing: '0.04em' },
      pre: { margin: '6px 0 0', padding: '8px', background: C.panel2, borderRadius: '8px', whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: C.mono, fontSize: '12px', maxHeight: '260px', overflow: 'auto' },
      err: { color: C.danger, fontSize: '12px', marginTop: '6px' },
      meta: { color: C.sub, fontSize: '12px' },
      dot: (tone) => ({ width: '8px', height: '8px', borderRadius: '50%', display: 'inline-block', flex: '0 0 auto', background: tone === 'danger' ? C.danger : tone === 'success' ? C.success : C.warning }),
    };
    const btnFor = (tone) => (tone === 'primary' ? S.btnPrimary : tone === 'danger' ? S.btnDanger : S.btn);

    // ---------- client store (one SSE stream per tab, opened only when needed) ----------
    function createRunStore() {
      let snapshot = { runs: [], connection: 'idle', error: null };
      const listeners = new Set();
      let es = null;
      let pollTimer = null;
      let panelOpen = false;
      const emit = () => { for (const fn of [...listeners]) { try { fn(); } catch { /* ignore */ } } };
      const set = (patch) => { snapshot = { ...snapshot, ...patch }; emit(); };
      const anyUnfinished = (runs) => (runs || []).some((r) => !TERMINAL[r.state]);
      async function fetchJson(url, init) {
        const res = await fetch(url, { credentials: 'same-origin', ...(init || {}) });
        let body = null;
        try { body = await res.json(); } catch { body = null; }
        if (!res.ok || (body && body.ok === false)) {
          const err = new Error((body && body.message) || `HTTP ${res.status}`);
          err.code = body && body.code; err.status = res.status;
          throw err;
        }
        return body;
      }
      function applySnapshot(data) {
        snapshot = { ...snapshot, runs: Array.isArray(data?.runs) ? data.runs : [], connection: es ? 'live' : snapshot.connection, error: null };
        emit();
      }
      function stopPoll() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }
      function startPoll() {
        if (pollTimer) return;
        pollTimer = setInterval(async () => {
          if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
          if (!anyUnfinished(snapshot.runs)) { stopPoll(); return; }
          try {
            const data = await fetchJson('/api/boost-teamwork/state');
            applySnapshot(data);
          } catch (e) {
            set({ error: String((e && e.message) || e) });
          }
        }, 5000);
      }
      function closeSSE() {
        if (es) { try { es.close(); } catch { /* ignore */ } es = null; }
        stopPoll();
        if (snapshot.connection === 'live' || snapshot.connection === 'reconnecting') set({ connection: 'idle' });
      }
      function openSSE() {
        if (es || typeof EventSource === 'undefined') return;
        try {
          const source = new EventSource('/api/boost-teamwork/events');
          es = source;
          source.addEventListener('snapshot', (ev) => {
            try { applySnapshot(JSON.parse(ev.data)); } catch { /* ignore malformed */ }
            if (!anyUnfinished(snapshot.runs) && !panelOpen) closeSSE();
          });
          source.onopen = () => { stopPoll(); set({ connection: 'live', error: null }); };
          source.onerror = () => {
            if (es !== source) return;
            set({ connection: 'reconnecting' });
            if (anyUnfinished(snapshot.runs) || panelOpen) startPoll();
          };
        } catch (e) {
          set({ connection: 'reconnecting', error: String((e && e.message) || e) });
          startPoll();
        }
      }
      async function ensure() {
        try {
          const data = await fetchJson('/api/boost-teamwork/state');
          applySnapshot(data);
          if (anyUnfinished(snapshot.runs) || panelOpen) openSSE();
          else if (!es) stopPoll();
          return snapshot;
        } catch (e) {
          set({ error: String((e && e.message) || e) });
          if (anyUnfinished(snapshot.runs)) startPoll();
          return snapshot;
        }
      }
      function setPanelOpen(open) {
        panelOpen = !!open;
        if (panelOpen) { openSSE(); ensure(); }
        else if (!anyUnfinished(snapshot.runs)) closeSSE();
      }
      async function act(runId, verb, payload) {
        let data;
        try {
          data = await fetchJson('/api/boost-teamwork/actions', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ runId, verb, ...(payload ? { payload } : {}) }),
          });
        } catch (e) { throw e; }
        ensure();
        return data;
      }
      function subscribe(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; }
      function getSnapshot() { return snapshot; }
      return { subscribe, getSnapshot, ensure, act, setPanelOpen, openSSE };
    }
    const store = createRunStore();
    const services = { openPanel: null, openSession: null };

    function useRuns() {
      const snap = React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
      return snap;
    }

    // ---------- helpers ----------
    function ended(v) { return v && !!TERMINAL[v.state]; }
    function progressText(t, v) {
      const p = v.progress || {};
      return p.key ? t(`progress.${p.key}`, p.params || {}) : String(v.state || '');
    }
    function attentionInfo(t, att) {
      if (!att) return null;
      const p = att.params || {};
      return { title: t(`attention.${att.reason}.title`, p), desc: t(`attention.${att.reason}.desc`, p) };
    }
    function actionLabel(t, att, verb) {
      const reason = att && att.reason;
      if (verb === 'approve') return t('action.approve');
      if (verb === 'accept') return t('action.accept');
      if (verb === 'abort') return t('action.abort');
      if (verb === 'retryMilestone') return t(reason === 'teamwork-milestone-rejected' ? 'action.retryRepair' : 'action.retryMilestone');
      if (verb === 'recheckProtected') return t('action.recheckProtected');
      if (verb === 'continue') {
        if (reason === 'teamwork-milestone-gate') return t('action.continueGate');
        if (reason === 'teamwork-victory-rejected') return t('action.continueRepair');
        if (reason === 'teamwork-final-audit-budget-exhausted') return t('action.continueAudit');
        if (reason === 'boost-round0-failed') return t('action.retryBoost');
        if (reason && reason.startsWith('boost')) return t('action.continueBoost');
        return t('action.continue');
      }
      return String(verb);
    }
    function fmtTime(ts) {
      if (!ts) return '-';
      try { return new Date(ts).toLocaleString(); } catch { return String(ts); }
    }
    function shortHash(hash) { return typeof hash === 'string' ? `${hash.slice(0, 8)}…` : ''; }
    function errorText(t, e) {
      const code = e && e.code;
      if (code && t(`refusal.${code}`) !== `refusal.${code}`) return t(`refusal.${code}`);
      return String((e && e.message) || e || t('refusal.error'));
    }

    // ---------- shared children ----------
    function ActionButtons({ view, t, onAction, pending, style }) {
      const att = view.attention;
      if (!att || !Array.isArray(att.actions) || att.actions.length === 0) return null;
      return h('div', { style: { ...S.row, gap: '6px', ...(style || {}) } },
        att.actions.map((a) => {
          const disabled = !a.enabled || !!pending;
          const label = pending === a.verb ? t('bar.working') : actionLabel(t, att, a.verb);
          return h('button', {
            key: a.verb, type: 'button',
            style: disabled ? S.btnDisabled : btnFor(a.tone),
            disabled,
            title: a.enabled ? undefined : (a.disabledReason ? t(`disabled.${a.disabledReason}`) : undefined),
            'aria-label': label,
            onClick: (ev) => { ev.stopPropagation(); if (!disabled) onAction(a.verb); },
          }, label);
        }),
      );
    }

    function Timeline({ t, timeline, limit }) {
      const items = Array.isArray(timeline) ? timeline : [];
      const [open, setOpen] = React.useState(false);
      if (items.length === 0) return h('div', { style: S.meta }, t('panel.timeline.empty'));
      const max = limit || 20;
      const shown = open ? items : items.slice(-max);
      return h('div', null,
        h('ol', { style: { margin: 0, paddingLeft: '18px' } },
          shown.map((ev) => h('li', { key: ev.seq, style: { fontSize: '12px', marginBottom: '2px' } },
            h('span', { style: { color: C.sub, fontFamily: C.mono, marginRight: '6px' } }, fmtTime(ev.time)),
            h('span', null, t(`timeline.${ev.type}`, ev.params || {})),
          )),
        ),
        items.length > max ? h('button', { type: 'button', style: { ...S.btn, marginTop: '4px' }, onClick: () => setOpen((v) => !v) },
          open ? t('panel.timeline.less') : t('panel.timeline.more', { count: items.length })) : null,
      );
    }

    function FindingsList({ t, findings }) {
      if (!Array.isArray(findings) || findings.length === 0) return null;
      return h('div', { style: { marginTop: '3px' } },
        findings.map((f, i) => h('div', { key: i, style: { fontSize: '12px', color: f.severity === 'critical' || f.severity === 'high' ? C.danger : C.text } },
          `[${f.severity}] ${f.message}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : ''}`)),
      );
    }
    function EvidenceList({ t, evidence }) {
      if (!Array.isArray(evidence) || evidence.length === 0) return null;
      return h('div', { style: { marginTop: '3px' } },
        evidence.map((e, i) => h('div', { key: i, style: { fontSize: '12px', color: C.sub, fontFamily: C.mono } },
          [e.cmd ? t('panel.evidence.cmd', { cmd: e.cmd }) : '', Number.isInteger(e.exitCode) ? t('panel.evidence.exit', { exitCode: e.exitCode }) : '', e.stdoutSha256 ? t('panel.evidence.hash', { hash: e.stdoutSha256 }) : '', e.summary || ''].filter(Boolean).join(' · '))),
      );
    }

    // ---------- run bar (conversation.input.dock) ----------
    function RunBar({ sessionId, t }) {
      const snap = useRuns();
      const [expanded, setExpanded] = React.useState(null);
      const [pending, setPending] = React.useState(null);
      const [err, setErr] = React.useState(null);
      const all = snap.runs || [];
      const runs = all.filter((v) => v.sessionId === sessionId && !ended(v))
        .sort((a, b) => (a.attention ? 0 : 1) - (b.attention ? 0 : 1) || (b.updatedAt || 0) - (a.updatedAt || 0));
      if (runs.length === 0) return null;
      const runAction = async (runId, verb) => {
        setPending(`${runId}:${verb}`); setErr(null);
        try { await store.act(runId, verb); } catch (e) { setErr(errorText(t, e)); } finally { setPending(null); }
      };
      return h('div', { 'data-boost-teamwork': 'runbar', style: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '4px 6px 2px' } },
        runs.map((v) => {
          const info = attentionInfo(t, v.attention);
          const isOpen = expanded === v.id;
          return h('div', { key: v.id, style: { border: `1px solid ${v.attention ? C.warning : C.border}`, borderRadius: '10px', background: C.panel, padding: '6px 10px' } },
            h('div', { style: S.row },
              h('span', { style: S.badge }, t(`mode.${v.mode}`)),
              h('span', { style: { fontSize: '12px', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '420px' }, title: v.title }, v.title),
              h('span', { style: { ...S.meta, color: v.attention ? C.warning : C.sub } }, progressText(t, v)),
              h('span', { style: { flex: '1 1 auto' } }),
              h(ActionButtons, { view: v, t, pending: pending && pending.startsWith(v.id) ? pending.slice(v.id.length + 1) : null, onAction: (verb) => runAction(v.id, verb) }),
              h('button', { type: 'button', style: S.btn, 'aria-expanded': isOpen, onClick: () => setExpanded(isOpen ? null : v.id) }, isOpen ? t('bar.collapse') : t('bar.expand')),
              services.openPanel ? h('button', { type: 'button', style: S.btn, onClick: () => services.openPanel() }, t('bar.panel')) : null,
            ),
            info ? h('div', { style: { fontSize: '12px', color: C.sub, marginTop: '3px' } }, `${info.title} — ${info.desc}`) : null,
            v.attention && !v.live ? h('div', { style: { fontSize: '12px', color: C.warning, marginTop: '2px' } }, t('disabled.session-not-live')) : null,
            isOpen ? h('div', { style: { marginTop: '6px' } },
              h('div', { style: S.meta }, fmtTime(v.updatedAt)),
              h('div', { style: { marginTop: '4px', maxHeight: '160px', overflow: 'auto' } }, h(Timeline, { t, timeline: v.timeline, limit: 8 })),
            ) : null,
          );
        }),
        err ? h('div', { role: 'alert', style: S.err }, err) : null,
      );
    }

    // ---------- command row (/boost, /teamwork) ----------
    function CommandRow({ node, t }) {
      React.useEffect(() => { store.ensure(); }, []);
      if (!node) return null;
      const mode = node.name === 'teamwork' ? 'teamwork' : 'boost';
      const args = String(node.args || '').trim();
      const outcome = node.outcome;
      return h('div', { 'data-boost-teamwork': 'command-row', style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', padding: '6px 10px', border: `1px solid ${C.border}`, borderRadius: '10px', fontSize: '12px' } },
        h('span', { style: { ...S.badge, fontWeight: 600 } }, t(mode === 'teamwork' ? 'command.teamwork' : 'command.boost')),
        args ? h('span', { style: { color: C.text, fontFamily: C.mono, whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, args) : null,
        !outcome ? h('span', { style: S.meta }, t('command.running')) : (outcome.text ? h('span', { style: { color: outcome.kind === 'error' ? C.danger : C.sub } }, outcome.text) : null),
      );
    }

    // ---------- panel ----------
    function RunListItem({ v, t, onOpen, onAction, pending }) {
      const info = attentionInfo(t, v.attention);
      return h('div', { style: S.card },
        h('div', { style: S.row },
          h('span', { style: S.badge }, t(`mode.${v.mode}`)),
          h('strong', { style: { fontSize: '13px', flex: '1 1 200px', minWidth: 0 }, title: v.title }, v.title),
          h('span', { style: { ...S.chip, color: v.attention ? C.warning : C.sub } }, progressText(t, v)),
          h('span', { style: S.meta }, fmtTime(v.updatedAt)),
        ),
        info ? h('div', { style: { fontSize: '12px', color: C.warning, marginTop: '4px' } }, info.title) : null,
        h('div', { style: { ...S.row, marginTop: '6px' } },
          h(ActionButtons, { view: v, t, pending: pending && pending.startsWith(v.id) ? pending.slice(v.id.length + 1) : null, onAction: (verb) => onAction(v.id, verb) }),
          h('span', { style: { flex: '1 1 auto' } }),
          h('button', { type: 'button', style: S.btn, onClick: () => onOpen(v.id) }, t('panel.open')),
        ),
      );
    }

    function RunDetail({ v, t, onBack, onAction, pending }) {
      const [draftOpen, setDraftOpen] = React.useState(false);
      const info = attentionInfo(t, v.attention);
      const b = v.boost || {};
      const tw = v.teamwork || {};
      const metaRows = [
        [t('panel.session'), v.sessionId],
        [t('panel.created'), fmtTime(v.createdAt)],
        [t('panel.updated'), fmtTime(v.updatedAt)],
        [t('panel.worktree'), v.mode === 'teamwork' ? (tw.worktree ? `${tw.worktree.branch} @ ${tw.worktree.path}` : t('panel.none')) : t('panel.none')],
      ];
      return h('div', { 'data-boost-teamwork': 'run-detail' },
        h('div', { style: { ...S.row, marginBottom: '8px' } },
          h('button', { type: 'button', style: S.btn, onClick: onBack }, `← ${t('panel.back')}`),
          h('span', { style: S.badge }, t(`mode.${v.mode}`)),
          h('strong', { style: { fontSize: '14px' } }, v.title),
          h('span', { style: { ...S.chip, color: v.attention ? C.warning : C.sub } }, progressText(t, v)),
        ),
        info ? h('div', { style: { ...S.card, borderColor: C.warning } },
          h('div', { style: { fontWeight: 600, fontSize: '13px' } }, info.title),
          h('div', { style: { fontSize: '12px', color: C.sub, marginTop: '2px' } }, info.desc),
          h(ActionButtons, { view: v, t, pending: pending && pending.startsWith(v.id) ? pending.slice(v.id.length + 1) : null, onAction: (verb) => onAction(v.id, verb), style: { marginTop: '8px' } }),
        ) : null,
        h('div', { style: { ...S.card, display: 'grid', gridTemplateColumns: '120px 1fr', gap: '4px 10px' } },
          metaRows.map(([k, val]) => h(React.Fragment, { key: k },
            h('div', { style: S.meta }, k),
            h('div', { style: { fontSize: '12px', fontFamily: C.mono, wordBreak: 'break-all' } }, String(val ?? ''),
              k === t('panel.session') && services.openSession && v.sessionId ? h('button', {
                type: 'button', style: { ...S.btn, marginLeft: '8px', fontFamily: 'inherit' }, onClick: () => services.openSession(v.sessionId),
              }, t('panel.openSession')) : null),
          )),
        ),
        h('div', { style: S.section }, t('panel.timeline')),
        h('div', { style: S.card }, h(Timeline, { t, timeline: v.timeline, limit: 20 })),
        v.mode === 'boost' ? h('div', null,
          h('div', { style: S.section }, t('panel.boost')),
          h('div', { style: S.card },
            h('div', { style: S.meta }, t('panel.boost.route', { route: b.route || '-' })),
            h('div', { style: S.meta }, t('panel.boost.round', { round: b.round || 0, imps: b.improvements || 0, max: b.maxImprovements || 0 })),
            h('div', { style: S.meta }, t('panel.budget.activations', { used: b.activations || 0, total: b.maxActivations || 0 })),
            h('div', { style: { ...S.section, marginTop: '10px' } }, t('panel.boost.attempts')),
            (b.attempts || []).length === 0 ? h('div', { style: S.meta }, t('panel.none')) : (b.attempts || []).map((a, i) => h('div', { key: i, style: { fontSize: '12px', marginBottom: '4px' } },
              h('span', { style: S.mono }, `#${i + 1} ${a.role} · round ${a.round} · ${a.status}`),
              a.summary ? h('div', { style: { color: C.sub, whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, a.summary) : null,
            )),
            h('div', { style: { ...S.section, marginTop: '10px' } }, t('panel.boost.verdicts')),
            (b.verdicts || []).length === 0 ? h('div', { style: S.meta }, t('panel.none')) : (b.verdicts || []).map((vd, i) => h('div', { key: i, style: { fontSize: '12px' } },
              h('span', { style: S.mono }, `round ${vd.round} · ${vd.verdict}`), vd.summary ? h('span', { style: { color: C.sub } }, ` — ${vd.summary}`) : null)),
          ),
        ) : h('div', null,
          h('div', { style: S.section }, t('panel.teamwork')),
          h('div', { style: S.card },
            h('div', { style: S.row },
              h('span', { style: S.chip }, t('panel.teamwork.mode', { mode: tw.integrityMode || '' })),
              h('span', { style: S.chip }, t('panel.teamwork.path', { path: tw.executionPath || '' })),
              h('span', { style: S.chip }, t('panel.teamwork.gen', { gen: tw.generation || 0 })),
              h('span', { style: S.chip }, t('panel.teamwork.protected', { text: tw.protectedOk === false ? t('panel.teamwork.bad', { count: (tw.protectedViolations || []).length }) : t('panel.teamwork.ok') })),
            ),
            h('div', { style: { ...S.meta, marginTop: '6px' } },
              t('panel.budget.activations', { used: tw.activations || 0, total: tw.maxActivations || 0 }) + ' · ' +
              t('panel.budget.repairs', { max: tw.maxMilestoneRepairs || 0 }) + ' · ' +
              t('panel.budget.audits', { used: (tw.finalAudits || []).length, total: tw.maxFinalAudits || 0 }),
            ),
            h('div', { style: { ...S.section, marginTop: '10px' } }, t('panel.milestones')),
            (tw.milestones || []).length === 0 ? h('div', { style: S.meta }, t('panel.milestones.none')) : (tw.milestones || []).map((m) => h('div', { key: m.id, style: { borderTop: `1px solid ${C.border}`, paddingTop: '8px', marginTop: '8px' } },
              h('div', { style: S.row },
                h('span', { style: S.mono }, m.id),
                h('strong', { style: { fontSize: '12px' } }, m.title),
                h('span', { style: { ...S.chip, color: m.state === 'approved' ? C.success : m.state === 'rejected' ? C.danger : C.sub } }, m.state),
                h('span', { style: S.meta }, t('panel.milestone.attempts', { attempts: m.workerAttempts })),
                h('span', { style: S.meta }, t('panel.milestone.gates', { rounds: m.gateRounds })),
              ),
              (m.dependsOn || []).length > 0 ? h('div', { style: S.meta }, t('panel.milestone.deps', { deps: m.dependsOn.join(', ') })) : null,
              (m.ownedFiles || []).length > 0 ? h('div', { style: S.meta }, t('panel.milestone.files', { files: m.ownedFiles.join(', ') })) : null,
              (m.gates || []).map((round) => h('div', { key: round.round, style: { marginTop: '6px', paddingLeft: '10px', borderLeft: `2px solid ${C.border}` } },
                h('div', { style: { ...S.meta, fontWeight: 600 } }, t('panel.gate.round', { round: round.round })),
                (round.items || []).map((g, gi) => h('div', { key: gi, style: { marginTop: '3px' } },
                  h('span', { style: { fontSize: '12px', fontWeight: 600, color: g.verdict === 'pass' ? C.success : (g.verdict === 'revise' || g.verdict === 'reject') ? C.danger : C.text } }, `${g.role} · ${g.verdict}`),
                  h('div', { style: S.meta }, t('panel.findings')),
                  h(FindingsList, { t, findings: g.findings }),
                  h('div', { style: S.meta }, t('panel.evidence')),
                  h(EvidenceList, { t, evidence: g.evidence }),
                )),
              )),
            )),
            h('div', { style: { ...S.section, marginTop: '10px' } }, t('panel.prompt')),
            tw.promptDraft ? (draftOpen
              ? h('div', null, h('pre', { style: S.pre }, tw.promptDraft), h('button', { type: 'button', style: { ...S.btn, marginTop: '4px' }, onClick: () => setDraftOpen(false) }, t('panel.timeline.less')))
              : h('button', { type: 'button', style: S.btn, onClick: () => setDraftOpen(true) }, `${t('panel.prompt')} · ${shortHash(tw.promptDraftHash)}`)) : h('div', { style: S.meta }, t('panel.prompt.empty')),
          ),
        ),
      );
    }

    function OrchestrationPanel({ t }) {
      const snap = useRuns();
      const [selectedId, setSelectedId] = React.useState(null);
      const [pending, setPending] = React.useState(null);
      const [err, setErr] = React.useState(null);
      React.useEffect(() => {
        store.setPanelOpen(true);
        return () => store.setPanelOpen(false);
      }, []);
      const runs = snap.runs || [];
      const waiting = runs.filter((v) => !!v.attention);
      const running = runs.filter((v) => !v.attention && !ended(v));
      const finished = runs.filter((v) => ended(v));
      const selected = selectedId ? runs.find((v) => v.id === selectedId) : null;
      const runAction = async (runId, verb) => {
        setPending(`${runId}:${verb}`); setErr(null);
        try { await store.act(runId, verb); } catch (e) { setErr(errorText(t, e)); } finally { setPending(null); }
      };
      const renderSection = (key, items) => {
        if (items.length === 0) return null;
        return h('div', { key },
          h('div', { style: S.section }, `${t(key)} · ${items.length}`),
          items.map((v) => h(RunListItem, { key: v.id, v, t, onOpen: setSelectedId, onAction: runAction, pending })),
        );
      };
      return h('div', { 'data-boost-teamwork': 'panel', style: S.page },
        h('div', { style: { ...S.row, alignItems: 'flex-start', marginBottom: '8px' } },
          h('div', { style: { flex: '1 1 auto' } },
            h('h2', { style: S.title }, t('panel.title')),
            h('p', { style: S.sub }, t('panel.subtitle')),
          ),
          h('button', { type: 'button', style: S.btn, onClick: () => { store.ensure(); } }, t('panel.refresh')),
        ),
        snap.connection === 'reconnecting' ? h('div', { style: { ...S.meta, marginBottom: '8px' } }, t('panel.retrying')) : null,
        snap.error ? h('div', { role: 'alert', style: S.err }, t('panel.error', { message: snap.error })) : null,
        err ? h('div', { role: 'alert', style: S.err }, err) : null,
        selected ? h(RunDetail, { v: selected, t, onBack: () => setSelectedId(null), onAction: runAction, pending }) : (
          runs.length === 0
            ? h('div', { style: { ...S.card, color: C.sub } }, t('panel.empty'))
            : h('div', null,
                renderSection('panel.section.waiting', waiting),
                renderSection('panel.section.running', running),
                renderSection('panel.section.ended', finished.slice(0, 50)),
                finished.length > 50 ? h('div', { style: S.meta }, t('panel.endedMore')) : null,
              )
        ),
      );
    }

    // ---------- action card body ----------
    function parseDetails(value) {
      if (!value || typeof value !== 'object') return null;
      const { runId, decision, promptDraftHash } = value;
      if (typeof runId !== 'string' || !runId) return null;
      if (decision !== 'draft-approval' && decision !== 'human-gate') return null;
      if (promptDraftHash !== undefined && typeof promptDraftHash !== 'string') return null;
      return { runId, decision, promptDraftHash };
    }
    function DecisionCardBody({ proposal, decision, summary, fallback, act, t }) {
      const snap = useRuns();
      const [pending, setPending] = React.useState(null);
      const [err, setErr] = React.useState(null);
      React.useEffect(() => { store.ensure(); }, []);
      const details = parseDetails(proposal && proposal.details);
      if (!details) return fallback;
      const view = (snap.runs || []).find((r) => r.id === details.runId);
      const runAction = async (verb) => {
        setPending(verb); setErr(null);
        try {
          const res = await act(verb);
          if (!res) setErr(t('refusal.transport'));
          else if (res.status === 'refused') setErr(t(`refusal.${res.reason}`, {}));
          else if (res.status === 'unconfirmed') setErr(t('refusal.transport'));
          await store.ensure();
        } catch (e) { setErr(errorText(t, e)); } finally { setPending(null); }
      };
      let body;
      if (!view) {
        body = h('div', { style: S.meta }, t('card.missing'));
      } else if (!view.attention) {
        body = h('div', { style: S.meta }, decision ? t('card.processed', { phase: t(`card.phase.${decision.phase}`, {}) || decision.phase }) : t('card.stale'));
      } else if (details.decision === 'draft-approval' && view.attention.reason !== 'teamwork-draft-approval') {
        body = h('div', { style: S.meta }, t('card.stale'));
      } else if (details.decision === 'human-gate' && view.attention.reason === 'teamwork-draft-approval') {
        body = h('div', { style: S.meta }, t('card.stale'));
      } else if (details.decision === 'draft-approval' && details.promptDraftHash !== view.teamwork?.promptDraftHash) {
        body = h('div', { style: { ...S.meta, color: C.warning } }, t('card.updated'));
      } else {
        const info = attentionInfo(t, view.attention);
        body = h('div', null,
          info ? h('div', { style: { fontSize: '12px', color: C.sub, margin: '4px 0 8px' } }, `${info.title} — ${info.desc}`) : null,
          h(ActionButtons, { view, t, onAction: runAction, pending }),
          decision && decision.phase ? h('div', { style: { ...S.meta, marginTop: '6px' } }, t('card.processed', { phase: t(`card.phase.${decision.phase}`, {}) || decision.phase })) : null,
        );
      }
      return h('div', { 'data-boost-teamwork': 'decision-card', 'data-turn-card': '', style: { fontSize: '13px' } },
        summary,
        body,
        err ? h('div', { role: 'alert', style: S.err }, t('card.error', { reason: err })) : null,
        h('div', { style: { ...S.meta, marginTop: '6px', fontSize: '11px' } }, t('card.hint')),
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), 'boost-teamwork: locale');
        ctx.inject(['layout'], (scope) => {
          const layout = (scope.get && scope.get('layout')) || scope.layout;
          if (layout && typeof layout.selectPanel === 'function') services.openPanel = () => layout.selectPanel(PANEL_ID);
        });
        ctx.inject(['uiWorkspace'], (scope) => {
          const ws = (scope.get && scope.get('uiWorkspace')) || scope.uiWorkspace;
          if (ws && typeof ws.openSession === 'function') services.openSession = (id) => ws.openSession(id);
        });
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({ name: 'conversation.input.dock', id: PANEL_ID, order: 30, locale: NS }, RunBar));
        ctx.slots.inject('conversation.chat.commandview', () => {
          const a = ctx.slots.register({ name: 'conversation.chat.commandview', key: 'boost', locale: NS }, CommandRow);
          const b = ctx.slots.register({ name: 'conversation.chat.commandview', key: 'teamwork', locale: NS }, CommandRow);
          return () => { try { a && a(); } catch { /* ignore */ } try { b && b(); } catch { /* ignore */ } };
        });
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS }, OrchestrationPanel));
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: PANEL_ID, order: 20, label: () => 'Boost + Teamwork',
        }, () => h('span', { 'aria-hidden': true, style: { fontSize: '14px' } }, '⚡')));
        ctx.inject(['actionCards'], (scope) => {
          const reg = (scope.get && scope.get('actionCards')) || scope.actionCards;
          if (!reg || typeof reg.register !== 'function') return;
          scope.effect(() => reg.register({ action: ACTION, locale: NS, Body: DecisionCardBody }), 'boost-teamwork: card body');
        });
      },
    };
  },
});
