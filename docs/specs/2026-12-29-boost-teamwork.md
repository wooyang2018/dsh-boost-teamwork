# Boost + Teamwork：DSH 双模式编排插件规格

- 状态：已批准（2026-12-29）
- 项目根：`E:\Workspace\Developing\boost-teamwork`（与 `my-trex-skills` 同级）
- 目标宿主：DeepSeek Harness 0.4.0-rc.1（Windows）
- 插件包名（暂定）：`dsh-boost-teamwork`

> **实施状态（2026-12-29 晚）**：本规格是批准时的基线。已落地：内核/引擎/驱动循环、受保护测试与三态裁决、`amend`、`reviewGate`、只读硬隔离、Web UI（实机验证）、Boost 真实模型完整闭环；Teamwork 隔离已确定为**仅 Git worktree**（原目录复制方案已删除）。实现现状以 [architecture.md](../architecture.md) 为准，验证见 [real-model-e2e.md](../real-model-e2e.md) 与 [worktree-isolation.md](../worktree-isolation.md)。 **2026-12-30 对齐更新**：Teamwork 已改为官方核心循环——Gate 1 = `teamwork_test_writer`、Gate 2 = reviewer + challenger，全部里程碑通过后直接完成（不另派 Victory Auditor）；`amend`、`reviewGate`、受保护测试/三态裁决、终审预算等本规格早期条款已退役，实际状态以 [architecture.md](../architecture.md) 与 [antigravity-analysis.md](../antigravity-analysis.md) 为准。

## 1. 背景与目标

在 DSH 内提供 `/boost <任务>`（高强度、迭代对抗式深度推理）与 `/teamwork <目标>`（两阶段、多里程碑、独立验收的长期团队）两个原生入口。两者共享一套「团队 + 任务图 + 门禁 + 证据」内核，但拥有各自的状态机与用户旅程。行为规格以 Google Antigravity 官方 `/boost`、`/teamwork` 文档为最高权威；提示词蓝本来自 MIT 许可的 `Rea1Felix/agy-skills`（改编，非逐字照搬）；运行时纪律借鉴 MIT 许可的 `aditya0si/OpenCode-Team`。

成功信号：在 fixture 仓库上两模式均可跑通；每个 `pass` 门禁附带真实命令证据；中途重启不丢进度且不重复派工；人可在关键点暂停、批准、接管。

## 2. 范围与非目标

包含：DSH-only bundle；两个命令；固定角色与可配模型/推理强度/工具白名单；日志投影与宿主调度器；门禁与证据校验；工作区隔离；三档完整性模式；预算上限与人工门；Web UI 面板与 Chat 卡片；测试与 fixture。

非目标：跨机器/跨 harness 集群、模型代理与计费、回退 DSH 原生 Agent Teams/Swarm、复制 Google 未公开内部实现、Lean/形式化证明、自动合并越界改动回主分支、向其他平台发布 manifest。

## 3. 角色与提示词蓝本

固定 10 个角色（可配 provider/model/reasoningEffort/toolAllowlist，模型不能扩权）：

| 角色 | 职责 | 写权限（工具层强制） |
|---|---|---|
| boost 主 orchestrator（当前主对话） | 路由 routine（Solo / Delegation）；不预研不预读；派 coordinator；核对报告并续派 | 写当前工作区 |
| boost_deep_coder / boost_deep_investigator（pipeline coordinator） | 只编排 worker，不直接改代码 | 不写源码，仅写团队状态 |
| boost_worker_l0 / boost_investigator_worker | 第 0 轮实现 / 只读调查 | 实现可写；调查零源码变更 |
| boost_improvement_worker / boost_falsifier_worker | 改进轮：独立理解→击破→修复→端到端复验；falsifier：逐条核实 file:line | 改进可写；falsifier 不写源码 |
| teamwork_sentinel | 记录 ORIGINAL_REQUEST.md、维护 BRIEFING.md、派发访谈/Orchestrator/Victory Auditor | 仅写 `.agents/teamwork/` |
| teamwork_interviewer | Phase 1 九步清单，产出 `prompt_draft.md`，获明确批准 | 仅写 `.agents/teamwork/interviewer/` |
| teamwork_orchestrator（每代） | 纯调度：Phase 0 Explorer 调查、里程碑 DAG、派 worker、派门禁、交接继任者 | 仅写 `.agents/teamwork/orchestrator/` |
| teamwork_explorer | 只读调查，记录基线哈希与调用链 | 仅写 `.agents/teamwork/explorers/` |
| teamwork_worker | 独占文件所有权内实现 + 自测 | 仅写被授权的 owned files + `.agents/teamwork/workers/` |
| teamwork_reviewer（×2） | 规范符合性 / 安全并发两视角审查 | 只写 `.agents/teamwork/gates/` |
| teamwork_challenger（×2） | 边界探测 / 压力、状态机红队；至少 5 个对抗探针 | 只写 `.agents/teamwork/gates/probes/` 与报告 |
| teamwork_auditor | 冻结文件哈希、完整性模式、测试真实性取证；独立重跑声称的命令 | 只写 `.agents/teamwork/gates/` |
| teamwork_victory_auditor | 零信任三阶段终审 A/B/C | 只写 `.agents/teamwork/auditor/` |

所有 leaf 角色禁用子代理派生（DSH `tools.restrict` 移除子代理/委派工具）。只读角色通过工具层移除写工具实现，不靠提示词自觉。

## 4. 状态机

Boost：`requested → routed(solo|coder|investigator) → round0 → improvement(1..maxImprovementRounds，默认 1、可配上限 2) → lead_verify → completed`；未满足且未超限 → 续派同一 coordinator；超限 → `awaiting_human → completed|aborted`。取消/暂停可在任意状态进入。

Teamwork：`requested → sentinel → interviewing(9 步) → awaiting_approval(不创建任何 worker) → approved → orchestrator(gen k) → exploring → planning → executing → gating(2 reviewer+2 challenger+1 auditor 并行；focused 为 1+1+1) → (revise → worker 下一迭代 → 全新全套门禁，每里程碑最多 2 次返工) → milestone_approved → … → final_audit(victory auditor A/B/C) → completed | rejected(回派修复 + 新 auditor 复审)`。里程碑 `planned → active → in_review → needs_revision → repairing → approved | rejected`。

命令参数：`[skip-interview]`、`[mode=development|demo|benchmark]`、`[path=general|focused|review|proof|proof-large]`。首版实现 `general` 与 `focused`；`review` 可选；`proof`/`proof-large` 显式返回「未支持」而非静默降级。

## 5. 数据与状态

- 会话日志是唯一真源。不新增自定义 Session 事件类型；宿主侧转换用现有事件（工具结果、注入消息）落日志；`ctx.sessionProjections` 折叠为 run/task/attempt/gate/budget 投影；`storageDomain` 仅存可重建索引与检查点。
- 插件调度器：宿主内单例；事件驱动（turn/end、tool/result、子代理状态），需模型行动时 `agent.followup()` 唤醒；派发用 `subagents.startActivation`（continuable、具名）+ `selectModel`；`interrupt`/`drainDescendants` 取消。
- 去重：`transitionId` + `attemptId`；重启回放日志，`in_progress` 但宿主已死标 `interrupted` 后按策略重试或升级。

## 6. 工作区与产物

- Teamwork：**仅 Git worktree**（2026-12-29 更新，原目录复制方案已删除）——审批或 `[skip-interview]` 首次 drive 时用 `git worktree add -b teamwork/<id>` 在 `<仓库父目录>/.teamwork-worktrees/<runId>` 创建独立分支/检出，所有 Teamwork 子代理以 worktree 路径为 `cwd`；非 Git/无提交/分支或目录已存在时明确失败，不回退。不自动合并或清理 worktree。`.agents/teamwork/` 产物总线（`ORIGINAL_REQUEST.md`、`BRIEFING.md`、`interviewer/prompt_draft.md`、`orchestrator/{dispatch.md,PROJECT.md,PROGRESS.md,handoff.md}`、`explorers/`、`workers/`、`gates/`、`auditor/{DISPATCH.md,BRIEFING.md,VICTORY_AUDIT_REPORT.md}`）位于 worktree 内，写入共享 `info/exclude` 而不改受控 `.gitignore`。
- Boost：当前工作区，同一时刻单写者；用户要求并行时才用 DSH `worktrees`。
- 继任者：`spawn_count >= 16` 且处于里程碑/门禁边界时交接（另可配 `maxMilestonesPerGen`）。

## 7. 门禁与证据

- 统一 Gate：`verdict(pass|revise|reject) + issues[] + evidence[]`。
- pass 必须带非空、可追溯证据；auditor/victory auditor 证据必须引用本次 attempt 的真实工具执行（`cmd + exitCode + stdoutSha256`），纯自述不算；revise 至少一条阻断 finding；测试以真实退出码为准。
- 冻结文件哈希由 auditor 重算比对。
- 人工门：审批、超限、争议以卡片/消息呈现，不自动绕过。

## 8. 完整性模式

按蓝本原文：`development` 禁伪造输出、桩实现、跳过/mock 目标逻辑、改冻结文件；`demo` 另禁抄核心算法、禁委托外部 CLI 做核心逻辑、禁读隐藏测试硬编码；`benchmark` 另要求纯标准库从零实现、零 mock 通过、真实系统端到端执行。局限：仅能执行工具策略与证据审计，无法形式化证明未抄逻辑。

## 9. 预算与升级

默认：Boost 改进轮 1（上限 2）；Teamwork 每里程碑返工 ≤2、里程碑上限可配、子代理激活上限、并发上限、软 token 预算；触顶 → 暂停并通知人；配额/鉴权失败有限退避重试后升级；取消中断全部子代理。

## 10. 入口与 UI

命令：`/boost`、`/teamwork`；工具：`bt_status`、`bt_pause`、`bt_resume`、`bt_cancel`、`bt_approve`。UI：原生 slot 侧栏「编排」页（run 列表、阶段时间线、里程碑 DAG、角色状态、门禁证据、预算、人工操作）+ Chat 卡片。全部用宿主主题 token，CLI 场景核心可用。

## 11. 验收

1. 离线合成模型测试：Boost 零预研、两种 routine、5 段报告、改进轮 1/2/超限升级、investigator 零源码变更；Teamwork 未批准不派工、`[skip-interview]`、参数解析、general 5 门并行且全 PASS 才放行、任一 FAIL 则 HOLD+返工+全套重审、16 spawn 继任新会话仅读产物、`.git/info/exclude` 生效、冻结文件被改则 FAIL、victory rejected 后新 auditor 复审、触顶暂停。
2. 重启恢复：杀进程重启后状态一致且不重复派发。
3. 真实模型 fixture E2E：真实文件改动与测试，核对退出码与证据一致。
4. UI 实测：DSH Web 中加载并操作，刷新后状态保持。

## 12. 实施切片

- S0 技术验证：日志写入/投影重建、Remote/UI slot 注册与热重载、Windows worktrees、selectModel 推理档位、隔离目录复制语义。
- S1：骨架 + 投影 + 调度器 + Boost 全流程（合成模型 fixture + 重启恢复）。
- S2：Teamwork 全状态机。
- S3：Web UI。
- S4：真实模型 E2E、文档、发布准备。
