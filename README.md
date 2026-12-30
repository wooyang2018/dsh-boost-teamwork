# Boost + Teamwork（DSH 插件）

为 DeepSeek Harness 提供两个命令：

- `/boost <任务>`：深度推理流水线（实现 → 对抗式改进 → 独立复核）。
- `/teamwork <目标>`：范围访谈（或 `[skip-interview]`）→ 独立的里程碑执行（Git worktree 隔离）→ 多角度门禁（Gate 1 构建/测试 + Gate 2 评审/挑战）→ 最终树全量门禁 →（`benchmark`/`demo` 或 `[victory=on]`）零信任 Victory Auditor 终审 → 完成 → 用户决定是否合并/清理 worktree。

## 交互（对话优先）

- **运行条**（会话输入框上方）：只显示当前会话未结束的运行，等待你处理的状态置顶，带进度、状态与可执行动作。
- **决策卡**（DSH 原生 Action Card）：Teamwork 草案批准、worker 失败重试、返工耗尽后的里程碑重试、Boost 人工门；卡片由 lead 的回答产生，按钮由插件按 Host 的当前运行状态渲染，**只有用户在卡片或面板上点击才能生效**。
- **运行面板**（侧栏「Boost + Teamwork」）：等待我处理 / 进行中 / 已结束分组；详情包含阶段时间线、里程碑、每轮门禁的角色/裁决/findings/evidence、预算、worktree 与规格草案。
- 状态通过认证的 `GET /api/boost-teamwork/state` 与 SSE `GET /api/boost-teamwork/events` 实时更新；运行条/面板按钮走 `POST /api/boost-teamwork/actions`，与决策卡共用同一个 Host 用户动作方法。
- 审批后由 Host 的 AutoRunner 串行自动推进；关键节点（计划就绪、里程碑通过、进入返工、终审结束、人工门）由 lead 给出一句简短说明，不做周期播报。

## 模型工具

`bt_status`、`bt_boost_triage`、`bt_boost_verify`、`bt_teamwork_draft`、`bt_submit_report`、`bt_run_command`。前四个面向 lead/主会话；`bt_submit_report` 仅供宿主派发的 Teamwork 子代理提交经校验的计划/门禁 JSON 报告（不合规会被拒绝，绝不默认 pass）；`bt_run_command` 仅供验证类角色（test writer / challenger / victory auditor）在 worktree 内执行测试与审计命令，由宿主写入命令证据账本并签发 `evidenceId`，`pass` 必须引用账本中成功的命令。批准、继续/接受/终止、重试里程碑、合并/清理 worktree 等用户专属动作**不在模型工具中**，模型不能代批或伪造权威事件。

可选 flags：`[mode=development|demo|benchmark]`、`[path=general|focused]`、`[spec=on|off]`（Spec 阶段，默认仅多里程碑/benchmark）、`[victory=on|off]`（终审，默认仅 benchmark/demo）。

设计规格见 [docs/specs/2026-12-30-boost-teamwork-ui-interaction.md](docs/specs/2026-12-30-boost-teamwork-ui-interaction.md)，实现验证记录见 [docs/ui-interaction-verification.md](docs/ui-interaction-verification.md)。

架构与来源见 [docs/architecture.md](docs/architecture.md)，反重力 Boost / Teamwork 实现解析见 [docs/antigravity-analysis.md](docs/antigravity-analysis.md)。

许可：MIT。
