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
      'panel.title': 'Boost + Teamwork 编排', 'panel.subtitle': '待我处理的运行置顶，状态实时更新',
      'panel.empty': '暂无运行。在对话中发送 /boost <任务> 或 /teamwork <目标> 开始。',
      'panel.error': '读取运行状态失败：{message}', 'panel.refresh': '刷新', 'panel.retrying': '重新连接中…',
      'panel.section.waiting': '待我处理', 'panel.section.running': '进行中', 'panel.section.ended': '已结束',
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
      'panel.teamwork.gen': '第 {gen} 代编排', 'panel.prompt': '规格草案', 'panel.prompt.empty': '尚未提交草案',
      'panel.prompt.none': '规格草案：尚未提交', 'panel.summary.milestones': '里程碑：{approved}/{total} 已通过',
      'panel.summary.branch': '分支：{branch}', 'panel.summary.finalGatePass': '最终门禁：通过',
      'panel.timeline.count': '{count} 条记录', 'panel.milestones.approved': '已通过 {approved}/{total}',
      'panel.attempts.count': '尝试 {attempts} · 验证 {verdicts}', 'panel.section.attemptsVerdicts': '尝试记录与 Lead 验证',
      'panel.section.milestonesGates': '里程碑与门禁', 'panel.section.runInfo': '运行信息',
      'panel.gate.evidenceToggle': '发现与证据', 'panel.gate.evidenceCounts': '发现 {findings} · 证据 {evidence}',
      'panel.gate.noEvidence': '无发现或证据',
      'panel.budget': '预算', 'panel.budget.activations': '激活 {used}/{total}', 'panel.budget.repairs': '返工轮次 {used}/{max}',
      'panel.endedMore': '仅显示最近 50 条已结束运行',
      'progress.boost.requested': '等待路由', 'progress.boost.solo': '直接回答', 'progress.boost.round0': '第 0 轮 · {route}',
      'progress.boost.improving': '改进轮 {round}/{total}', 'progress.boost.verifying': '验证中 · 第 {round} 轮',
      'progress.boost.completed': '已完成', 'progress.boost.awaiting': '等待你的决定', 'progress.boost.aborted': '已终止', 'progress.boost.state': '{state}',
      'progress.teamwork.requested': '已创建', 'progress.teamwork.interviewing': '访谈中', 'progress.teamwork.awaiting-approval': '草案待你批准',
      'progress.teamwork.approved': '即将开始', 'progress.teamwork.planning': '规划中', 'progress.teamwork.milestone-active': '里程碑 {index}/{total} · {title}',
      'progress.teamwork.milestone-review': '里程碑 {index}/{total} · 门禁评审中', 'progress.teamwork.milestone-needs-revision': '里程碑 {index}/{total} · 待返工',
      'progress.teamwork.milestone-rejected': '里程碑 {index}/{total} · 返工耗尽', 'progress.teamwork.orchestrating': '里程碑 {approved}/{total} 已通过', 'progress.teamwork.awaiting': '等待你的决定',
      'progress.teamwork.final-review': '最终树门禁验证中', 'progress.teamwork.final-repair': '最终树门禁未通过 · 修复中',
      'progress.teamwork.spec-mining': '规格挖掘中（SPEC.md）', 'progress.teamwork.spec-review': '独立规格评审中',
      'progress.teamwork.replan': '依据 SPEC 重新校验计划中', 'progress.teamwork.victory-audit': '零信任终审中（Victory Auditor）',
      'progress.teamwork.completed': '已完成', 'progress.teamwork.aborted': '已终止', 'progress.teamwork.state': '{state}',
      'attention.teamwork-draft-approval.title': '规格草案待你批准',
      'attention.teamwork-draft-approval.desc': '审阅上面的规格草案；批准后将创建独立 worktree 并开始团队执行。',
      'attention.teamwork-worker-failed.title': '里程碑 {milestoneId} 执行失败',
      'attention.teamwork-worker-failed.desc': 'worker 未能完成。可重试该里程碑或终止运行。',
      'attention.teamwork-milestone-rejected.title': '里程碑 {milestoneId} 返工次数已用尽',
      'attention.teamwork-milestone-rejected.desc': '已尝试 {attempts} 次。可再给它一次返工机会，或终止运行。',
      'attention.teamwork-awaiting-human.title': '运行等待你的决定', 'attention.teamwork-awaiting-human.desc': '原因：{humanReason}',
      'attention.boost-round0-failed.title': '初始轮失败', 'attention.boost-round0-failed.desc': '第 0 轮未能完成。可重试或终止运行。',
      'attention.boost-improve-failed.title': '改进轮失败', 'attention.boost-improve-failed.desc': '改进轮未能完成。可继续改进、接受当前结果或终止。',
      'attention.boost-lead-rejected.title': 'Lead 验证未通过', 'attention.boost-lead-rejected.desc': '验证被拒绝。可继续改进、接受当前结果或终止。',
      'attention.boost-budget-exhausted.title': '改进预算已用尽', 'attention.boost-budget-exhausted.desc': '可再继续一轮改进、接受当前结果或终止。',
      'attention.boost-activation-budget.title': '激活预算已用尽', 'attention.boost-activation-budget.desc': '可继续（追加一轮激活预算）或终止运行。',
      'attention.teamwork-repair-budget.title': '返工轮次预算已用尽', 'attention.teamwork-repair-budget.desc': '已用 {repairRounds}/{maxRepairRounds} 轮。可继续（追加预算）或终止运行。',
      'attention.teamwork-activation-budget.title': '激活预算已用尽', 'attention.teamwork-activation-budget.desc': '已用 {activations}/{maxActivations} 次。可继续（追加预算）或终止运行。',
      'attention.teamwork-contract-failed.title': '模型报告不合规', 'attention.teamwork-contract-failed.desc': '已重试仍不满足结构化报告契约（{humanReason}）。可继续重试或终止运行。',
      'attention.teamwork-spec-failed.title': '规格评审未通过', 'attention.teamwork-spec-failed.desc': '已产出 {specRounds}/{maxSpecRounds} 版 SPEC.md 仍未通过独立评审。可继续（追加轮次）或终止运行。',
      'attention.teamwork-worktree-merge.title': '运行已完成，等待合并', 'attention.teamwork-worktree-merge.desc': '分支 {branch} 已验证通过。点击可将它合并回 {baseBranch}（不会推送，冲突会自动中止）。',
      'attention.teamwork-worktree-cleanup.title': '已合并，可清理工作树', 'attention.teamwork-worktree-cleanup.desc': '分支 {branch} 已合并。可安全移除 worktree 并删除已合并分支；不会强制删除未合并分支。',
      'attention.boost-awaiting-human.title': 'Boost 等待你的决定', 'attention.boost-awaiting-human.desc': '原因：{humanReason}',
      'action.approve': '批准并开始', 'action.accept': '接受当前结果', 'action.abort': '终止运行', 'action.continue': '继续',
      'action.continueRepair': '继续修复', 'action.continueBoost': '继续改进', 'action.retryBoost': '重试', 'action.retryMilestone': '重试该里程碑',
      'action.retryRepair': '再次返工', 'action.mergeWorktree': '合并到基线分支', 'action.cleanupWorktree': '清理工作树与分支', 'disabled.session-not-live': '请先打开来源会话',
      'card.loading': '正在读取运行状态…', 'card.missing': '找不到对应的运行，可能已被清理。', 'card.stale': '运行状态已更新，请以最新卡片或运行面板为准。',
      'card.updated': '草案已更新，请以最新的批准卡片为准。', 'card.waiting': '正在提交…', 'card.error': '操作未生效：{reason}', 'card.processed': '已处理：{phase}',
      'card.phase.approve': '已批准', 'card.phase.continue': '已继续', 'card.phase.accept': '已接受', 'card.phase.abort': '已终止',
      'card.phase.retryMilestone': '已重试', 'card.hint': '当前动作由运行状态决定；完成操作后此卡片会更新。',
      'refusal.invalid-state': '状态已变化或动作不可用', 'refusal.hash-mismatch': '草案已更新，请查看最新卡片', 'refusal.session-not-live': '请先打开来源会话',
      'refusal.worktree-failed': '创建 worktree 失败', 'refusal.not-found': '运行不存在',
      'refusal.forbidden': '无权操作该运行', 'refusal.unknown': '未知的卡片', 'refusal.unavailable': '当前不可用', 'refusal.not-live-root': '会话不可用',
      'refusal.access-denied': '无访问权限', 'refusal.read-only': '当前会话为只读', 'refusal.closing': '插件正在卸载', 'refusal.transport': '网络请求失败', 'refusal.error': '操作失败',
      'bar.open': '查看', 'bar.moreWaiting': '另有 {count} 项待处理', 'bar.moreRunning': '另有 {count} 个运行中', 'bar.working': '处理中…',
      'bar.retrying': '连接中断，正在重连；恢复前每 5 秒刷新一次状态',
      'time.justNow': '刚刚', 'time.minutesAgo': '{count} 分钟前', 'time.hoursAgo': '{count} 小时前',
      'timeline.start': '开始', 'timeline.draft_ready': '草案已提交', 'timeline.approve': '已批准', 'timeline.worktree_ready': '工作区已创建 {branch}',
      'timeline.orchestrator_started': '编排者已启动', 'timeline.plan': '里程碑计划已生成（{count} 个）', 'timeline.milestone_started': '里程碑 {id} 开始',
      'timeline.milestone_review': '里程碑 {id} 进入门禁评审', 'timeline.gate_result': '里程碑 {id} 门禁：{verdicts}',
      'timeline.milestone_repair_started': '里程碑 {id} 开始返工', 'timeline.successor_started': '继任编排者已启动', 'timeline.human_decision': '用户决定：{decision}', 'timeline.human_resume': '用户决定：{decision}', 'timeline.milestone_retry': '里程碑已重试',
      'timeline.worker_failed': 'worker 执行失败（{milestoneId}）', 'timeline.cancel': '运行已终止', 'timeline.solo_done': '直接回答完成',
      'timeline.route': '路由：{route}', 'timeline.round0_done': '第 0 轮完成（{role}，{status}）', 'timeline.improve_done': '改进轮完成（{role}，{status}）',
      'timeline.lead_verify': 'Lead 验证：{verdict}',
      'timeline.plan_invalid': '计划报告不合规（{count} 项错误），重试中', 'timeline.plan_successor': '继任计划已合并（新增 {count} 个里程碑）',
      'timeline.gate_invalid': '里程碑 {id} 门禁报告不合规（{failures}），重试门禁', 'timeline.final_gate_result': '最终树门禁：{verdicts}',
      'timeline.final_gate_invalid': '最终树门禁报告不合规（{failures}），重试门禁', 'timeline.final_repair_started': '最终树返工开始',
      'timeline.final_repair_done': '最终树返工完成', 'timeline.budget_exhausted': '预算已用尽，等待你的决定', 'timeline.stalled': '无法继续推进，等待你的决定',
      'timeline.command_evidence': '门禁命令记录 {evidenceId}：{role} · {cmd}（退出码 {exitCode}）', 'timeline.spec_drafted': 'SPEC.md 已产出（第 {round} 轮）',
      'timeline.spec_review_result': '规格评审：{verdict}', 'timeline.spec_invalid': '规格阶段报告不合规，重试中',
      'timeline.plan_revalidated': '计划已依据 SPEC 重新校验（{count} 个里程碑）', 'timeline.victory_audit_result': 'Victory Auditor：{verdict}',
      'timeline.victory_audit_invalid': '终审报告不合规，重试中', 'timeline.worktree_merged': '已合并到 {branch}（{commit}）',
      'timeline.worktree_cleaned': 'worktree 与已合并分支已清理',
      'command.boost': 'Boost 任务', 'command.teamwork': 'Teamwork 目标', 'command.running': '执行中…',
    };
    const EN = {
      'mode.boost': 'Boost', 'mode.teamwork': 'Teamwork',
      'panel.title': 'Boost + Teamwork Orchestration', 'panel.subtitle': 'Runs waiting for you come first; state updates live',
      'panel.empty': 'No runs yet. Send /boost <task> or /teamwork <goal> in a conversation to start one.',
      'panel.error': 'Failed to read run state: {message}', 'panel.refresh': 'Refresh', 'panel.retrying': 'Reconnecting…',
      'panel.section.waiting': 'Needs you', 'panel.section.running': 'Running', 'panel.section.ended': 'Finished',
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
      'panel.teamwork.gen': 'Orchestrator generation {gen}', 'panel.prompt': 'Prompt draft', 'panel.prompt.empty': 'No draft submitted yet',
      'panel.prompt.none': 'Prompt draft: not submitted yet', 'panel.summary.milestones': 'Milestones: {approved}/{total} approved',
      'panel.summary.branch': 'Branch: {branch}', 'panel.summary.finalGatePass': 'Final gates: passed',
      'panel.timeline.count': '{count} events', 'panel.milestones.approved': '{approved}/{total} approved',
      'panel.attempts.count': 'Attempts {attempts} · verdicts {verdicts}', 'panel.section.attemptsVerdicts': 'Attempts & lead verdicts',
      'panel.section.milestonesGates': 'Milestones & gates', 'panel.section.runInfo': 'Run info',
      'panel.gate.evidenceToggle': 'Findings & evidence', 'panel.gate.evidenceCounts': '{findings} findings · {evidence} evidence',
      'panel.gate.noEvidence': 'No findings or evidence',
      'panel.budget': 'Budgets', 'panel.budget.activations': 'Activations {used}/{total}', 'panel.budget.repairs': 'Repair rounds {used}/{max}',
      'panel.endedMore': 'Showing the latest 50 finished runs',
      'progress.boost.requested': 'Routing', 'progress.boost.solo': 'Direct answer', 'progress.boost.round0': 'Round 0 · {route}',
      'progress.boost.improving': 'Improvement {round}/{total}', 'progress.boost.verifying': 'Verifying · round {round}',
      'progress.boost.completed': 'Completed', 'progress.boost.awaiting': 'Waiting for you', 'progress.boost.aborted': 'Stopped', 'progress.boost.state': '{state}',
      'progress.teamwork.requested': 'Created', 'progress.teamwork.interviewing': 'Scoping interview', 'progress.teamwork.awaiting-approval': 'Draft awaiting approval',
      'progress.teamwork.approved': 'Starting', 'progress.teamwork.planning': 'Planning', 'progress.teamwork.milestone-active': 'Milestone {index}/{total} · {title}',
      'progress.teamwork.milestone-review': 'Milestone {index}/{total} · gate review', 'progress.teamwork.milestone-needs-revision': 'Milestone {index}/{total} · needs revision',
      'progress.teamwork.milestone-rejected': 'Milestone {index}/{total} · rejected', 'progress.teamwork.orchestrating': '{approved}/{total} milestones approved', 'progress.teamwork.awaiting': 'Waiting for you',
      'progress.teamwork.final-review': 'Final-tree gates running', 'progress.teamwork.final-repair': 'Final-tree gates failed · repairing',
      'progress.teamwork.spec-mining': 'Mining SPEC.md', 'progress.teamwork.spec-review': 'Independent spec review',
      'progress.teamwork.replan': 'Re-validating plan against SPEC.md', 'progress.teamwork.victory-audit': 'Zero-trust victory audit',
      'progress.teamwork.completed': 'Completed', 'progress.teamwork.aborted': 'Stopped', 'progress.teamwork.state': '{state}',
      'attention.teamwork-draft-approval.title': 'Prompt draft awaiting your approval',
      'attention.teamwork-draft-approval.desc': 'Review the prompt draft above. Approving creates an isolated worktree and starts the team.',
      'attention.teamwork-worker-failed.title': 'Milestone {milestoneId} failed',
      'attention.teamwork-worker-failed.desc': 'The worker did not complete. Retry the milestone or stop the run.',
      'attention.teamwork-milestone-rejected.title': 'Milestone {milestoneId} exhausted repairs',
      'attention.teamwork-milestone-rejected.desc': 'After {attempts} attempts you can grant one more repair round or stop the run.',
      'attention.teamwork-awaiting-human.title': 'Run waiting for you', 'attention.teamwork-awaiting-human.desc': 'Reason: {humanReason}',
      'attention.boost-round0-failed.title': 'Round 0 failed', 'attention.boost-round0-failed.desc': 'The first round did not complete. Retry or stop.',
      'attention.boost-improve-failed.title': 'Improvement round failed', 'attention.boost-improve-failed.desc': 'The improvement round did not complete. Continue, accept, or stop.',
      'attention.boost-lead-rejected.title': 'Lead verification rejected', 'attention.boost-lead-rejected.desc': 'Continue improving, accept the current result, or stop.',
      'attention.boost-budget-exhausted.title': 'Improvement budget exhausted', 'attention.boost-budget-exhausted.desc': 'Continue one more improvement round, accept, or stop.',
      'attention.boost-activation-budget.title': 'Activation budget exhausted', 'attention.boost-activation-budget.desc': 'Continue to grant another activation allowance, or stop the run.',
      'attention.teamwork-repair-budget.title': 'Repair budget exhausted', 'attention.teamwork-repair-budget.desc': 'Used {repairRounds}/{maxRepairRounds} repair rounds. Continue to grant more budget, or stop the run.',
      'attention.teamwork-activation-budget.title': 'Activation budget exhausted', 'attention.teamwork-activation-budget.desc': 'Used {activations}/{maxActivations} activations. Continue to grant more budget, or stop the run.',
      'attention.teamwork-contract-failed.title': 'Structured report rejected', 'attention.teamwork-contract-failed.desc': 'Retries did not produce a valid structured report ({humanReason}). Continue to retry or stop the run.',
      'attention.teamwork-spec-failed.title': 'Spec review rejected', 'attention.teamwork-spec-failed.desc': 'After {specRounds}/{maxSpecRounds} SPEC.md drafts the independent review still requests changes. Continue to grant more rounds or stop the run.',
      'attention.teamwork-worktree-merge.title': 'Run completed — ready to merge', 'attention.teamwork-worktree-merge.desc': 'Branch {branch} passed verification. Merge it into {baseBranch} (no push; conflicts abort safely).',
      'attention.teamwork-worktree-cleanup.title': 'Merged — ready to clean up', 'attention.teamwork-worktree-cleanup.desc': 'Branch {branch} is merged. Remove the worktree and delete the merged branch safely (never force-delete unmerged work).',
      'attention.boost-awaiting-human.title': 'Boost waiting for you', 'attention.boost-awaiting-human.desc': 'Reason: {humanReason}',
      'action.approve': 'Approve & start', 'action.accept': 'Accept result', 'action.abort': 'Stop run', 'action.continue': 'Continue',
      'action.continueRepair': 'Continue repair', 'action.continueBoost': 'Continue improving', 'action.retryBoost': 'Retry', 'action.retryMilestone': 'Retry milestone',
      'action.retryRepair': 'Repair again', 'action.mergeWorktree': 'Merge into base branch', 'action.cleanupWorktree': 'Clean up worktree & branch', 'disabled.session-not-live': 'Open the source session first',
      'card.loading': 'Loading run state…', 'card.missing': 'This run no longer exists.', 'card.stale': 'The run state changed; use the latest card or the run panel.',
      'card.updated': 'The draft changed; use the latest approval card.', 'card.waiting': 'Submitting…', 'card.error': 'Action not applied: {reason}', 'card.processed': 'Processed: {phase}',
      'card.phase.approve': 'Approved', 'card.phase.continue': 'Continued', 'card.phase.accept': 'Accepted', 'card.phase.abort': 'Stopped',
      'card.phase.retryMilestone': 'Retried', 'card.hint': 'Actions come from the current run state; this card updates after an action.',
      'refusal.invalid-state': 'State changed or action unavailable', 'refusal.hash-mismatch': 'The draft changed; review the latest card', 'refusal.session-not-live': 'Open the source session first',
      'refusal.worktree-failed': 'Could not create the worktree', 'refusal.not-found': 'Run not found',
      'refusal.forbidden': 'Not allowed for this run', 'refusal.unknown': 'Unknown card', 'refusal.unavailable': 'Unavailable', 'refusal.not-live-root': 'Session unavailable',
      'refusal.access-denied': 'Access denied', 'refusal.read-only': 'The session is read-only', 'refusal.closing': 'Plugin unloading', 'refusal.transport': 'Network request failed', 'refusal.error': 'Action failed',
      'bar.open': 'View', 'bar.moreWaiting': '{count} more waiting', 'bar.moreRunning': '{count} more running', 'bar.working': 'Working…',
      'bar.retrying': 'Connection lost; reconnecting and refreshing state every 5 seconds until restored',
      'time.justNow': 'just now', 'time.minutesAgo': '{count} min ago', 'time.hoursAgo': '{count} h ago',
      'timeline.start': 'Started', 'timeline.draft_ready': 'Draft submitted', 'timeline.approve': 'Approved', 'timeline.worktree_ready': 'Worktree created {branch}',
      'timeline.orchestrator_started': 'Orchestrator started', 'timeline.plan': 'Milestone plan created ({count})', 'timeline.milestone_started': 'Milestone {id} started',
      'timeline.milestone_review': 'Milestone {id} in gate review', 'timeline.gate_result': 'Milestone {id} gates: {verdicts}',
      'timeline.milestone_repair_started': 'Milestone {id} repair started', 'timeline.successor_started': 'Successor orchestrator started', 'timeline.human_decision': 'User decision: {decision}', 'timeline.human_resume': 'User decision: {decision}', 'timeline.milestone_retry': 'Milestone retried',
      'timeline.plan_invalid': 'Invalid plan report ({count} error(s)), retrying', 'timeline.plan_successor': 'Successor plan merged ({count} new milestone(s))',
      'timeline.gate_invalid': 'Milestone {id} gate report invalid ({failures}), retrying gates', 'timeline.final_gate_result': 'Final-tree gates: {verdicts}',
      'timeline.final_gate_invalid': 'Final-tree gate report invalid ({failures}), retrying gates', 'timeline.final_repair_started': 'Final-tree repair started',
      'timeline.final_repair_done': 'Final-tree repair finished', 'timeline.budget_exhausted': 'Budget exhausted, waiting for you', 'timeline.stalled': 'Cannot advance, waiting for you',
      'timeline.command_evidence': 'Gate command {evidenceId}: {role} · {cmd} (exit {exitCode})', 'timeline.spec_drafted': 'SPEC.md drafted (round {round})',
      'timeline.spec_review_result': 'Spec review: {verdict}', 'timeline.spec_invalid': 'Spec-phase report invalid, retrying',
      'timeline.plan_revalidated': 'Plan re-validated against SPEC.md ({count} milestones)', 'timeline.victory_audit_result': 'Victory Auditor: {verdict}',
      'timeline.victory_audit_invalid': 'Victory audit report invalid, retrying', 'timeline.worktree_merged': 'Merged into {branch} ({commit})',
      'timeline.worktree_cleaned': 'Worktree and merged branch cleaned up',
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
      page: { height: '100%', width: '100%', maxWidth: '1040px', margin: '0 auto', overflow: 'auto', padding: '16px 20px', color: C.text, fontSize: '13px', lineHeight: 1.5 },
      title: { fontSize: '16px', fontWeight: 600, margin: '0 0 4px' },
      sub: { color: C.sub, margin: '0 0 12px', fontSize: '12px' },
      row: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      card: { border: `1px solid ${C.border}`, borderRadius: '10px', padding: '10px 12px', marginBottom: '10px', background: C.panel },
      summary: { border: `1px solid ${C.border}`, borderRadius: '10px', padding: '10px 12px', marginBottom: '10px', background: C.panel, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '4px 16px' },
      fact: { fontSize: '12px', color: C.text, wordBreak: 'break-word' },
      disclosure: { borderTop: `1px solid ${C.border}` },
      disclosureButton: { display: 'flex', alignItems: 'center', gap: '8px', width: '100%', boxSizing: 'border-box', padding: '10px 2px', border: 0, background: 'transparent', color: C.text, cursor: 'pointer', textAlign: 'left', fontFamily: 'inherit', fontSize: '13px', fontWeight: 600 },
      disclosureTitle: { flex: '0 0 auto' },
      disclosureSummary: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'right', color: C.sub, fontSize: '12px', fontWeight: 400 },
      chevron: { flex: '0 0 auto', width: '12px', color: C.sub },
      disclosureBody: { padding: '0 2px 12px' },
      emptyLine: { fontSize: '12px', color: C.sub, padding: '10px 2px', borderTop: `1px solid ${C.border}` },
      list: { border: `1px solid ${C.border}`, borderRadius: '10px', overflow: 'hidden', marginBottom: '10px', background: C.panel },
      listRow: { display: 'flex', flexDirection: 'column', gap: '4px', width: '100%', boxSizing: 'border-box', padding: '10px 12px', border: 0, background: 'transparent', color: C.text, cursor: 'pointer', textAlign: 'left', fontFamily: 'inherit', fontSize: 'inherit', lineHeight: 'inherit' },
      bar: { display: 'flex', flexDirection: 'column', gap: '4px', padding: '4px 6px 2px' },
      barRow: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flexWrap: 'nowrap', padding: '6px 10px', border: `1px solid ${C.border}`, borderRadius: '10px', background: C.panel, fontSize: '12px' },
      barTitle: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '12px', fontWeight: 600 },
      barStatus: { flex: '0 1 auto', minWidth: 0, maxWidth: '42%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '12px' },
      badge: { fontSize: '11px', padding: '1px 8px', borderRadius: '999px', background: C.panel2, color: C.sub, whiteSpace: 'nowrap' },
      btn: { fontSize: '12px', padding: '3px 10px', borderRadius: '7px', border: `1px solid ${C.border}`, background: 'transparent', color: C.text, cursor: 'pointer' },
      btnPrimary: { fontSize: '12px', padding: '3px 10px', borderRadius: '7px', border: `1px solid ${C.border}`, background: C.panel2, color: C.text, cursor: 'pointer', fontWeight: 600 },
      btnDanger: { fontSize: '12px', padding: '3px 10px', borderRadius: '7px', border: `1px solid ${C.border}`, background: 'transparent', color: C.danger, cursor: 'pointer' },
      btnDisabled: { fontSize: '12px', padding: '3px 10px', borderRadius: '7px', border: `1px solid ${C.border}`, background: 'transparent', color: C.sub, cursor: 'not-allowed', opacity: 0.6 },
      mono: { fontFamily: C.mono, fontSize: '12px' },
      chip: { fontSize: '11px', padding: '1px 7px', borderRadius: '999px', border: `1px solid ${C.border}`, color: C.sub },
      section: { fontSize: '12px', fontWeight: 600, color: C.sub, margin: '14px 0 6px' },
      pre: { margin: '6px 0 0', padding: '8px', background: C.panel2, borderRadius: '8px', whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: C.mono, fontSize: '12px', maxHeight: '260px', overflow: 'auto' },
      err: { color: C.danger, fontSize: '12px', marginTop: '6px' },
      meta: { color: C.sub, fontSize: '12px' },
      dot: (tone) => ({ width: '8px', height: '8px', borderRadius: '50%', display: 'inline-block', flex: '0 0 auto', background: tone === 'danger' ? C.danger : tone === 'success' ? C.success : C.warning }),
    };
    const btnFor = (tone) => (tone === 'primary' ? S.btnPrimary : tone === 'danger' ? S.btnDanger : S.btn);

    // ---------- client store (one SSE stream per tab, opened only when needed) ----------
    function createRunStore() {
      let snapshot = { runs: [], connection: 'idle', error: null, focusRunId: null };
      const listeners = new Set();
      let es = null;
      let esOpen = false;
      let pollTimer = null;
      let panelOpen = false;
      let ensurePromise = null;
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
        snapshot = { ...snapshot, runs: Array.isArray(data?.runs) ? data.runs : [], connection: esOpen ? 'live' : snapshot.connection, error: null };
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
        esOpen = false;
        stopPoll();
        if (snapshot.connection === 'live' || snapshot.connection === 'reconnecting') set({ connection: 'idle' });
      }
      function openSSE() {
        if (es || typeof EventSource === 'undefined') return;
        try {
          const source = new EventSource('/api/boost-teamwork/events');
          es = source;
          esOpen = false;
          source.addEventListener('snapshot', (ev) => {
            try { applySnapshot(JSON.parse(ev.data)); } catch { /* ignore malformed */ }
            if (!anyUnfinished(snapshot.runs) && !panelOpen) closeSSE();
          });
          source.onopen = () => { if (es !== source) return; esOpen = true; stopPoll(); set({ connection: 'live', error: null }); };
          source.onerror = () => {
            if (es !== source) return;
            esOpen = false;
            set({ connection: 'reconnecting' });
            if (anyUnfinished(snapshot.runs) || panelOpen) startPoll();
          };
        } catch (e) {
          esOpen = false;
          set({ connection: 'reconnecting', error: String((e && e.message) || e) });
          startPoll();
        }
      }
      function ensure() {
        if (ensurePromise) return ensurePromise;
        ensurePromise = (async () => {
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
        })().finally(() => { ensurePromise = null; });
        return ensurePromise;
      }
      function setPanelOpen(open) {
        panelOpen = !!open;
        if (panelOpen) { openSSE(); ensure(); }
        else if (!anyUnfinished(snapshot.runs)) closeSSE();
      }
      function requestFocusRun(runId) { set({ focusRunId: runId || null }); }
      function clearFocusRun() { if (snapshot.focusRunId) set({ focusRunId: null }); }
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
      return { subscribe, getSnapshot, ensure, act, setPanelOpen, openSSE, requestFocusRun, clearFocusRun };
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
      if (verb === 'mergeWorktree') return t('action.mergeWorktree');
      if (verb === 'cleanupWorktree') return t('action.cleanupWorktree');
      if (verb === 'continue') {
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
    function fmtRelativeTime(ts, t) {
      if (!ts) return '-';
      const then = new Date(ts).getTime();
      if (!Number.isFinite(then)) return String(ts);
      const diff = Math.max(0, Date.now() - then);
      if (diff < 60_000) return t('time.justNow');
      if (diff < 3_600_000) return t('time.minutesAgo', { count: Math.floor(diff / 60_000) });
      if (diff < 86_400_000) return t('time.hoursAgo', { count: Math.floor(diff / 3_600_000) });
      try {
        return new Date(then).toLocaleString(undefined, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
      } catch { return String(ts); }
    }
    function shortHash(hash) { return typeof hash === 'string' ? `${hash.slice(0, 8)}…` : ''; }
    function errorText(t, e) {
      const code = e && e.code;
      if (code && t(`refusal.${code}`) !== `refusal.${code}`) return t(`refusal.${code}`);
      return String((e && e.message) || e || t('refusal.error'));
    }

    // ---------- shared children ----------
    function BoostTeamworkIcon({ size } = {}) {
      const edge = typeof size === 'number' && size > 0 ? size : 16;
      return h('svg', {
        width: edge, height: edge, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false',
      },
        h('circle', { cx: 4, cy: 5.5, r: 1.8 }),
        h('circle', { cx: 4, cy: 18.5, r: 1.8 }),
        h('path', { d: 'M5.4 6.4C9 7.2 10 10.3 13.5 11.7' }),
        h('path', { d: 'M5.4 17.6C9 16.8 10 13.7 13.5 12.3' }),
        h('path', { d: 'M13.5 12H21' }),
      );
    }

    function Disclosure({ title, summary, defaultOpen, nested, dataDisclosure, anchor, children }) {
      const [open, setOpen] = React.useState(!!defaultOpen);
      const contentId = React.useId();
      return h('section', {
        'data-boost-teamwork': anchor || 'disclosure', 'data-disclosure': dataDisclosure, 'data-open': open ? 'true' : 'false', style: S.disclosure,
      },
        h('button', {
          type: 'button', 'aria-expanded': open ? 'true' : 'false', 'aria-controls': contentId,
          style: { ...S.disclosureButton, ...(nested ? { padding: '6px 2px', fontSize: '12px', fontWeight: 500 } : {}) },
          onClick: () => setOpen((value) => !value),
        },
          h('span', { 'aria-hidden': 'true', style: S.chevron }, open ? '▾' : '▸'),
          h('span', { style: S.disclosureTitle }, title),
          summary ? h('span', { style: S.disclosureSummary, title: summary }, summary) : null,
        ),
        h('div', { id: contentId, role: 'region', 'aria-label': title, hidden: !open, style: S.disclosureBody }, children),
      );
    }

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
      React.useEffect(() => { if (sessionId) store.ensure(); }, [sessionId]);
      const all = snap.runs || [];
      const sessionRuns = all.filter((v) => v.sessionId === sessionId);
      const byRecent = (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0);
      const attentionRuns = sessionRuns.filter((v) => !!v.attention).sort(byRecent);
      const runningRuns = sessionRuns.filter((v) => !v.attention && !ended(v)).sort(byRecent);
      const primary = attentionRuns[0] || runningRuns[0] || null;
      if (!primary) return null;
      const isAttention = !!primary.attention;
      const info = attentionInfo(t, primary.attention);
      const status = isAttention ? info.title : progressText(t, primary);
      const more = (isAttention ? attentionRuns.length : runningRuns.length) - 1;
      const canOpen = !!services.openPanel;
      const openRun = () => {
        if (!canOpen) return;
        store.requestFocusRun(primary.id);
        services.openPanel();
      };
      return h('div', { 'data-boost-teamwork': 'runbar', style: S.bar },
        snap.connection === 'reconnecting' ? h('div', { role: 'status', 'data-boost-teamwork': 'runbar-reconnecting', style: S.meta }, t('bar.retrying')) : null,
        h('div', { 'data-boost-teamwork': 'runbar-row', 'data-run-id': primary.id, style: { ...S.barRow, borderColor: isAttention ? C.warning : C.border } },
          h('span', { style: S.badge }, t(`mode.${primary.mode}`)),
          h('span', { style: S.barTitle, title: primary.title }, primary.title),
          h('span', { style: { ...S.barStatus, color: isAttention ? C.warning : C.sub }, title: status }, status),
          more > 0 ? h('span', { style: { ...S.meta, flex: '0 0 auto', fontSize: '11px' } }, t(isAttention ? 'bar.moreWaiting' : 'bar.moreRunning', { count: more })) : null,
          canOpen ? h('button', { type: 'button', style: S.btn, onClick: openRun }, t('bar.open')) : null,
        ),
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
    function RunListItem({ v, t, onOpen, first }) {
      const info = attentionInfo(t, v.attention);
      const status = info ? info.title : progressText(t, v);
      return h('button', {
        type: 'button', 'data-boost-teamwork': 'run-row', 'data-run-id': v.id, onClick: () => onOpen(v.id),
        style: { ...S.listRow, borderTop: first ? 'none' : `1px solid ${C.border}` },
      },
        h('span', { style: { display: 'flex', alignItems: 'baseline', gap: '8px', width: '100%', minWidth: 0 } },
          h('strong', { style: { flex: '1 1 auto', minWidth: 0, fontSize: '13px', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: v.title }, v.title),
          h('time', { style: { ...S.meta, flex: '0 0 auto' }, title: fmtTime(v.updatedAt) }, fmtRelativeTime(v.updatedAt, t)),
        ),
        h('span', { style: { display: 'flex', alignItems: 'center', gap: '6px', width: '100%', minWidth: 0 } },
          h('span', { style: S.badge }, t(`mode.${v.mode}`)),
          h('span', { 'data-boost-teamwork': 'run-status', style: { fontSize: '12px', flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: info ? C.warning : C.sub }, title: status }, status),
          h('span', { style: { ...S.meta, flex: '0 0 auto' }, 'aria-hidden': 'true' }, '→'),
        ),
      );
    }

    function RunDetail({ v, t, onBack, onAction, pending }) {
      const info = attentionInfo(t, v.attention);
      const b = v.boost || {};
      const tw = v.teamwork || {};
      const boost = v.mode === 'boost';
      const milestones = boost ? [] : (tw.milestones || []);
      const approved = milestones.filter((m) => m.state === 'approved').length;
      const attempts = boost ? (b.attempts || []) : [];
      const verdicts = boost ? (b.verdicts || []) : [];
      const draftApproval = v.attention?.reason === 'teamwork-draft-approval';
      const summaryFacts = boost
        ? [
            t('panel.boost.route', { route: b.route || t('panel.none') }),
            t('panel.boost.round', { round: b.round || 0, imps: b.improvements || 0, max: b.maxImprovements || 0 }),
            t('panel.budget.activations', { used: b.activations || 0, total: b.maxActivations || 0 }),
          ]
        : [
            t('panel.summary.milestones', { approved, total: milestones.length }),
            t('panel.budget.activations', { used: tw.activations || 0, total: tw.maxActivations || 0 }),
            t('panel.budget.repairs', { used: tw.repairRounds || 0, max: tw.maxRepairRounds || 0 }),
            t('panel.summary.branch', { branch: tw.worktree?.branch || t('panel.none') }),
            ...(tw.finalGatePassed ? [t('panel.summary.finalGatePass')] : []),
          ];
      const infoRows = [
        [t('panel.session'), v.sessionId],
        [t('panel.created'), fmtTime(v.createdAt)],
        [t('panel.updated'), fmtTime(v.updatedAt)],
        [t('panel.worktree'), boost ? t('panel.none') : (tw.worktree ? `${tw.worktree.branch} @ ${tw.worktree.path}` : t('panel.none'))],
      ];
      const renderGate = (g, key) => {
        const findings = Array.isArray(g.findings) ? g.findings : [];
        const evidence = Array.isArray(g.evidence) ? g.evidence : [];
        const hasDetails = findings.length > 0 || evidence.length > 0;
        return h('div', { key, style: { marginTop: '3px' } },
          h('div', { style: { fontSize: '12px', fontWeight: 600, color: g.verdict === 'pass' ? C.success : (g.verdict === 'revise' || g.verdict === 'reject') ? C.danger : C.text } }, `${g.role} · ${g.verdict}`),
          hasDetails
            ? h(Disclosure, {
                nested: true, anchor: 'gate-evidence', dataDisclosure: 'gate-evidence', title: t('panel.gate.evidenceToggle'),
                summary: t('panel.gate.evidenceCounts', { findings: findings.length, evidence: evidence.length }),
              },
                findings.length > 0 ? h('div', { style: S.meta }, t('panel.findings')) : null,
                h(FindingsList, { t, findings }),
                evidence.length > 0 ? h('div', { style: { ...S.meta, marginTop: findings.length > 0 ? '4px' : 0 } }, t('panel.evidence')) : null,
                h(EvidenceList, { t, evidence }),
              )
            : h('div', { style: S.meta }, t('panel.gate.noEvidence')),
        );
      };
      const milestoneNodes = milestones.length === 0
        ? h('div', { style: S.meta }, t('panel.milestones.none'))
        : milestones.map((m) => h('div', { key: m.id, style: { borderTop: `1px solid ${C.border}`, paddingTop: '8px', marginTop: '8px' } },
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
              (round.items || []).map((g, gi) => renderGate(g, gi)),
            )),
          ));
      const attemptNodes = [
        h('div', { key: 'attempts-title', style: { ...S.meta, fontWeight: 600, marginBottom: '4px' } }, t('panel.boost.attempts')),
        attempts.length === 0
          ? h('div', { key: 'attempts-empty', style: S.meta }, t('panel.none'))
          : attempts.map((a, i) => h('div', { key: `attempt-${i}`, style: { fontSize: '12px', marginBottom: '4px' } },
              h('span', { style: S.mono }, `#${i + 1} ${a.role} · round ${a.round} · ${a.status}`),
              a.summary ? h('div', { style: { color: C.sub, whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, a.summary) : null,
            )),
        h('div', { key: 'verdicts-title', style: { ...S.meta, fontWeight: 600, marginTop: '10px', marginBottom: '4px' } }, t('panel.boost.verdicts')),
        verdicts.length === 0
          ? h('div', { key: 'verdicts-empty', style: S.meta }, t('panel.none'))
          : verdicts.map((vd, i) => h('div', { key: `verdict-${i}`, style: { fontSize: '12px' } },
              h('span', { style: S.mono }, `round ${vd.round} · ${vd.verdict}`), vd.summary ? h('span', { style: { color: C.sub } }, ` — ${vd.summary}`) : null)),
      ];
      const runInfoBody = [
        h('div', { key: 'meta', style: { display: 'grid', gridTemplateColumns: '120px 1fr', gap: '4px 10px' } },
          infoRows.map(([k, val]) => h(React.Fragment, { key: k },
            h('div', { style: S.meta }, k),
            h('div', { style: { fontSize: '12px', fontFamily: C.mono, wordBreak: 'break-all' } }, String(val ?? ''),
              k === t('panel.session') && services.openSession && v.sessionId ? h('button', {
                type: 'button', style: { ...S.btn, marginLeft: '8px', fontFamily: 'inherit' }, onClick: () => services.openSession(v.sessionId),
              }, t('panel.openSession')) : null),
          )),
        ),
        !boost ? h('div', { key: 'teamwork-env', style: { ...S.row, marginTop: '8px' } },
          h('span', { style: S.chip }, t('panel.teamwork.mode', { mode: tw.integrityMode || '' })),
          h('span', { style: S.chip }, t('panel.teamwork.path', { path: tw.executionPath || '' })),
          h('span', { style: S.chip }, t('panel.teamwork.gen', { gen: tw.generation || 0 })),
        ) : null,
      ];
      const timelineCount = Array.isArray(v.timeline) ? v.timeline.length : 0;
      return h('div', { 'data-boost-teamwork': 'run-detail', 'data-run-id': v.id },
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
        h('div', { 'data-boost-teamwork': 'detail-summary', style: S.summary },
          summaryFacts.map((fact, index) => h('div', { key: `${index}:${fact}`, style: S.fact }, fact)),
        ),
        !boost ? (tw.promptDraft
          ? h(Disclosure, {
              key: `spec-draft:${v.attention?.reason || ''}`, dataDisclosure: 'spec-draft', title: t('panel.prompt'),
              summary: tw.promptDraftHash ? shortHash(tw.promptDraftHash) : '', defaultOpen: draftApproval,
            }, h('pre', { style: S.pre }, tw.promptDraft))
          : h('div', { 'data-boost-teamwork': 'prompt-empty', style: S.emptyLine }, t('panel.prompt.none'))) : null,
        h(Disclosure, {
          key: 'timeline', dataDisclosure: 'timeline', title: t('panel.timeline'),
          summary: t('panel.timeline.count', { count: timelineCount }),
        }, h(Timeline, { t, timeline: v.timeline, limit: 20 })),
        boost
          ? h(Disclosure, {
              key: 'attempts', dataDisclosure: 'attempts', title: t('panel.section.attemptsVerdicts'),
              summary: t('panel.attempts.count', { attempts: attempts.length, verdicts: verdicts.length }),
            }, h('div', null, attemptNodes))
          : h(Disclosure, {
              key: 'milestones', dataDisclosure: 'milestones', title: t('panel.section.milestonesGates'),
              summary: t('panel.milestones.approved', { approved, total: milestones.length }),
            }, h('div', null, milestoneNodes)),
        h(Disclosure, {
          key: 'run-info', dataDisclosure: 'run-info', title: t('panel.section.runInfo'),
        }, h('div', null, runInfoBody)),
      );
    }

    function OrchestrationPanel({ t }) {
      const snap = useRuns();
      const [selectedId, setSelectedId] = React.useState(null);
      const [pending, setPending] = React.useState(null);
      const [err, setErr] = React.useState(null);
      const runs = snap.runs || [];
      React.useEffect(() => {
        store.setPanelOpen(true);
        return () => store.setPanelOpen(false);
      }, []);
      React.useEffect(() => {
        const target = snap.focusRunId;
        if (!target) return;
        if (runs.some((v) => v.id === target)) setSelectedId(target);
        store.clearFocusRun();
      }, [snap.focusRunId, runs]);
      const waiting = runs.filter((v) => !!v.attention);
      const running = runs.filter((v) => !v.attention && !ended(v));
      const finished = runs.filter((v) => !v.attention && ended(v));
      const selected = selectedId ? runs.find((v) => v.id === selectedId) : null;
      const runAction = async (runId, verb) => {
        setPending(`${runId}:${verb}`); setErr(null);
        try { await store.act(runId, verb); } catch (e) { setErr(errorText(t, e)); } finally { setPending(null); }
      };
      const renderSection = (key, items) => {
        if (items.length === 0) return null;
        return h('div', { key, 'data-boost-teamwork': 'panel-section', 'data-section': key },
          h('div', { style: S.section }, `${t(key)} · ${items.length}`),
          h('div', { style: S.list },
            items.map((v, index) => h(RunListItem, { key: v.id, v, t, onOpen: setSelectedId, first: index === 0 })),
          ),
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
        selected ? h(RunDetail, { key: selected.id, v: selected, t, onBack: () => setSelectedId(null), onAction: runAction, pending }) : (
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
        }, BoostTeamworkIcon));
        ctx.inject(['actionCards'], (scope) => {
          const reg = (scope.get && scope.get('actionCards')) || scope.actionCards;
          if (!reg || typeof reg.register !== 'function') return;
          scope.effect(() => reg.register({ action: ACTION, locale: NS, Body: DecisionCardBody }), 'boost-teamwork: card body');
        });
      },
    };
  },
});
