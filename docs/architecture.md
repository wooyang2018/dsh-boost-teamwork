# 架构与来源：Boost + Teamwork DSH 插件

本文说明 `dsh-boost-teamwork` 的分层结构、各层为什么这样划分、每一部分参考了哪些项目，以及从实现和真实模型验证中沉淀下来的经验。它属于解释型文档（Explanation）：想查命令和工具用法看 [DETAIL.md](DETAIL.md)，想复现验证看 [real-model-e2e.md](real-model-e2e.md)，想查隔离细节看 [worktree-isolation.md](worktree-isolation.md)。

## 1. 一句话概括

插件在 DeepSeek Harness（DSH）里实现两条编排主线：`/boost`（深度推理流水线）和 `/teamwork`（长时程多里程碑团队）。整体是**纯函数状态机内核 + 追加式哈希链日志 + 宿主驱动器（RunRuntime 自动推进）+ 子代理适配器 + 对话优先的交互界面**；行为与提示词以反重力（Antigravity）官方实现为唯一依据，宿主只依赖 DSH 原生 API。

## 2. 分层结构

| 层 | 位置 | 职责 | 是否依赖 DSH |
|---|---|---|---|
| 内核（纯函数） | `src/kernel/boost.mjs`、`teamwork.mjs`、`evidence.js`、`journal.js`、`ids.js`、`attention.js` | 状态归约 `reduce*`、下一步决策 `*NextAction`、里程碑 DAG 校验、门禁报告校验、注意力（何时需要用户拍板）推导、哈希链工具 | 否；只用 Node `crypto`，可直接跑单测 |
| 提示词 | `src/prompts/roles.js` | 各角色提示词蓝本，自有措辞，按反重力行为重写 | 否 |
| 宿主引擎 | `src/host/engine.js` | `Orchestrator`：run 存储、每 run 的 JSONL 哈希链日志、`recoverAll` 回放、`driveBoost` / `driveTeamwork`；接收注入的 `wakeLead` / `notifyHuman` / `activate`；`rolesForGate` 定义 Gate 1 + Gate 2 角色 | 不直接依赖，靠 DI |
| 运行运行时 | `src/host/runtime.js`、`run-view.js` | `RunRuntime`：AutoRunner 串行驱动、用户决策服务（只有界面动作能调用）、注意力呈现与关键节点摘要、只读 RunView 派生、会话事件挂钩 | 是 |
| 子代理适配器 | `src/host/adapter.js`、`naming.js` | `HostAdapter.activate` 调 `ctx.subagents.startActivation`（continuable、具名、可带 `cwd`），结果取子代理 summary；只读角色调用 `tools.restrict`；`wakeLead` 用 `agent.followup`；合法的子代理名生成 | 是 |
| 隔离 | `src/host/worktree.js`、`workspace.js` | 只用 `git worktree add` 为 Teamwork 创建独立分支/检出；产物总线目录与冻结哈希工具 | 否 |
| 插件入口 | `src/host/index.js` | 导出 `name`/`inject`/`apply`；注册 `/boost`、`/teamwork` 命令与 **4 个**模型工具（`bt_status`、`bt_boost_triage`、`bt_boost_verify`、`bt_teamwork_draft`）；认证的 state/SSE/actions 路由；原生 Action Card kind；只读兜底 guard；webServer 延迟注入 | 是 |
| 客户端 UI | `src/client/client.js` | DSH 客户端模块（`__ModuleLoader__.load`）：侧栏入口 + 主面板 + 会话运行条 + 决策卡渲染 | 是 |

## 3. 控制流

```
用户 ── /boost | /teamwork ──► 命令处理器（index.js）
                                 │ engine.start*() 创建 run（journal + state.json）
                                 │ agent.followup(提示) 唤醒 lead 模型
                                 ▼
   lead 模型（主会话）── bt_status / bt_boost_triage / bt_boost_verify / bt_teamwork_draft
                                 │ 用户动作（批准、继续、接受、终止、重试）只能来自界面
                                 ▼
   HTTP actions / Action Card ─► RunRuntime.applyUserDecision ─► engine.transition（用户专属动作）
                                 │
   RunRuntime.kick() ─► engine.drive*() ─► deps.activate(role) / wakeLead
                                 ▼
                           adapter.activate ─► subagents.startActivation（子代理，Teamwork 带 cwd=worktree）
                                 │ 子代理执行真实的文件/命令/搜索工具
                                 │ 返回 summary（文本或 JSON）
                                 ▼
                           drive* 解析并 transition（round0_done / improve_done / gate_result / finalize …）
                                 │ 需要复核时 wakeLead ─► followup 唤醒 lead；需要用户拍板时呈现决策卡
                                 ▼
                           直到 completed / awaiting_human / aborted
```

要点：

- **模型提议，宿主裁决**：模型只能调 4 个只读/记录型工具；用户专属动作（批准、继续、接受、终止、重试）不在模型工具中，只能由用户在 Action Card 或面板上触发，经 HTTP actions 进入 `RunRuntime.applyUserDecision`。
- **自动推进**：`RunRuntime` 在命令、用户动作、会话/agent 事件时 `kick()` 串行推进；`driveBoost` / `driveTeamwork` 每次推进一步（激活一个子代理、或唤醒 lead、或给人工门），直到终态或等待用户。
- **日志是审计真源**：每个 run 在 `$DSH_HOME/boost-teamwork/runs/<id>/journal.jsonl` 追加哈希链事件并同步 `state.json`；重启时 `recoverAll()` 校验并重放；`buildRunView` 从状态与日志派生 UI 只读视图。

## 4. 设计原则

### 4.1 纯内核 + 宿主驱动

`reduceBoost` / `reduceTeamwork` 是 `(state, event) => state` 的纯函数；`boostNextAction` / `teamworkNextAction` 把状态映射为下一步（`triage`、`activate`、`wake_lead`、`human_gate`、`finalize`、`none` 等）。`engine.drive*` 把“下一步”翻译成注入的 IO。好处：内核可以脱离 DSH 单测，以及用合成 adapter 跑完整 Teamwork 流程；真实模型延迟与状态逻辑解耦。

### 4.2 事件溯源日志与确定性回放

每个事件写入前算 `hash = sha256(JSON.stringify({seq,time,...event,prev}))`，`prev` 指向上一条哈希，首条为 `genesis`。`recoverAll()` 校验后按 `reduce*` 重放，得到与进程退出前一致的状态。被 reducer 忽略的事件（包括已退役的事件类型）也会留在 journal 中；重放时同样被忽略，状态一致。

### 4.3 完成门：Gate 1 测试执行 + Gate 2 评审/挑战（对齐官方 General 路径）

- 每个里程碑由 `rolesForGate(executionPath, integrityMode)` 派发：**Gate 1** = `teamwork_test_writer`（跑规范 build/test/benchmark 并给出裁决）；**Gate 2** = `teamwork_reviewer` 与 `teamwork_challenger`（`benchmark` 模式为 2 reviewer + 1 challenger，`general`/`focused` 为 1 reviewer + 1 challenger）。
- 门禁角色必须在回答末尾给出 JSON `{verdict: pass|revise|reject, findings, evidence}`，`driveTeamwork` 用 `parseJsonFromSummary` 解析后写入 `gate_result`；所有门禁 pass 里程碑才 `approved`，否则进入 `needs_revision`/返工。
- 全部里程碑 approved 后，`teamworkNextAction` 返回 `{ kind: 'finalize' }`，`driveTeamwork` 执行 `finalize` 事件把 run 置为 `completed`——**不另派 Victory Auditor**（官方 General 路径由自身 Gate 1/2 验收）。
- 已退役的非官方机制：`protected-tests` 快照与三态裁决（`contract.js` 已删除）、`amend` 修订、`reviewGate: human` 里程碑人工门、`maxFinalAudits`/终审预算、Victory Auditor 派发。提示词中保留了官方 `auditor`/`victoryAuditor` 角色蓝图，但 General 流程不再调度它们。

### 4.4 隔离只用 Git worktree

Teamwork 每次 run 一个分支与检出：`git worktree add -b teamwork/<id> <仓库父目录>/.teamwork-worktrees/<id> <HEAD>`。用户在界面批准草案或 `[skip-interview]` 首次自动推进时创建；所有 Teamwork 子代理以 worktree 路径为 `cwd`。非 Git、无提交、分支/目录已存在都直接报错，没有 copy 降级；不自动合并、不自动清理。Boost 仍在会话工作区运行。详见 [worktree-isolation.md](worktree-isolation.md)。

### 4.5 只读隔离在代码层强制

`READ_ONLY_ROLES`（explorer、reviewer、challenger、test_writer、falsifier）在 `adapter.activate` 里对该子代理自己的 `ctx` 调 `tools.restrict`，deny 掉写文件、命令执行、再委派等工具；同时宿主 `tools.guard` 按子代理名识别只读角色做兜底。只读角色名用短别名（`reviewer`、`test-writer` 等），guard 同步识别新旧两种命名。

### 4.6 人工门与硬预算

- 预算：Boost `maxImprovementRounds=1`（上限 `maxImprovementsCap=2`）、`maxActivations=12`；Teamwork `maxMilestoneRepairs=2`、`maxMilestonesPerRun=12`、`maxActivationsPerRun=40`、`successionAfterSpawns=32`。
- 触顶或失败进入 `awaiting_human`，`humanReason` 记录原因（`round0_failed`、`improve_failed`、`lead_rejected`、`improvement_budget_exhausted`、`worker_failed` 等），由用户在界面上的 `continue`/`accept`/`abort`/`retryMilestone` 处理。
- 草案批准与人工门动作只来自界面（Action Card 或面板按钮），模型不能调用。

### 4.7 命名与唯一性是接口约束

DSH 要求子代理名为 1–32 个小写字母/数字/连字符、字母开头且不能是 `lead`，并拒绝同一父代理下已用过的名字。`activationName(role, tag, nonce)` 生成 `<角色别名>-<8位nonce>-<tag>`，nonce 由时间 + 进程内单调计数器 + 随机盐组成；适配器默认不传 `maxDepth`（DSH 的 `maxDepth` 是绝对上限，默认 1，顶层子代理已是 depth 1）。

### 4.8 UI 对话优先、动作只归用户

宿主通过 `ctx.inject(['webServer'], …)` 注册认证路由：`GET /api/boost-teamwork/state`（按 sessionId/runId 过滤的只读快照）、`GET /api/boost-teamwork/events`（SSE 推送快照）、`POST /api/boost-teamwork/actions`（用户动作）。客户端在侧栏主面板与 composer dock 渲染运行条、状态与可执行动作，并把需要拍板的场景渲染为 DSH 原生 Action Card；动作按钮由 Host 按当前 run 状态生成，只有用户在界面上点击才生效。面板同时展示时间线、里程碑、每轮门禁的角色/裁决/findings/evidence、预算、worktree 与规格草案。

## 5. 每一部分借鉴了哪些项目（已收敛）

> 2026-12-30 收敛：本插件的**唯一行为与提示词依据是反重力（Antigravity）官方实现**，宿主只依赖 DSH 原生 API，其余是我们自己的最小实现。此前调研过的 GitHub 项目只保留在调研文档里作背景，不再是设计依据。

### 5.1 三个来源

| 层 | 来源 | 内容 |
|---|---|---|
| 行为、流程、角色、门禁、报告格式 | Antigravity 公开文档 + 本机 2.35.0 安装的 `language_server.exe` 内置提示词（只读提取，见 [antigravity-analysis.md](antigravity-analysis.md)） | Boost：Solo/Delegation（DeepCoder / DeepInvestigator）、No Pre-work、coordinator → worker → improvement → 独立复核、五段改进报告、Succession 32；Teamwork：Sentinel 四件事、Task Interview + `[skip-interview]`、Interviewer 九步 Prompt Crafting、Orchestrator 三阶段 SWE 循环（Spec → Implement/Test → Gate 1 与 Gate 2 并行）、最多 32 轮修复、Gate 1 test writer 跑规范 build/test、Gate 2 reviewer/challenger 分片、Victory Auditor 三阶段（蓝图） |
| 宿主接入 | DeepSeek Harness `0.4.0-rc.1` 原生 API（见 [s0-findings.md](s0-findings.md)） | `ctx.inject` / `ctx.effect`、命令与工具注册、`subagents.startActivation`、`agent.followup`、`tools.restrict` / `tools.guard`、客户端 slots、Action Card、`webServer.register`；worktree 由自建 `git worktree add` 实现（不依赖实验包） |
| 本插件自有 | 本仓库 | 纯函数状态机、每 run 的 JSONL 哈希链日志与重启回放、扁平 host driver、RunRuntime 自动推进与用户决策服务、worktree-only 隔离、人工门与硬预算、对话优先的只读派生 UI |

### 5.2 与官方不同的选择性取舍

- 官方 coordinator / orchestrator 自己再 spawn 子代理；DSH 子代理有深度上限，改为 **host 扁平调度**：orchestrator 输出 JSON 里程碑计划，门禁角色输出 JSON 裁决。
- 官方默认 `Workspace=inherit` 共享工作区；按用户要求 Teamwork 改为**仅 Git worktree**，Boost 仍在会话工作区。
- 官方 Teamwork 有 6 条路由（文档评审、Lean 4、数学证明、大团队、代码库优化、General）；本插件只做 General 类（加 `focused` 质量分层），其余明确不支持。
- 官方由 Gate 1/2 验收后直接完成，不另派 Victory Auditor；本插件已对齐（`finalize`）。`specMiner`/`specReviewer` 仍是提示词蓝图，尚未接入宿主调度。
- 官方靠 `ORIGINAL_REQUEST.md` / `SPEC.md` / `PROGRESS.md` 等文件与对话恢复；本插件另有哈希链日志与状态机回放。
- 官方提示词包含 "system prompt protection"（拒绝透露内部提示词的套话）；本插件提示词是自有文本，不需要也不采用该段。

### 5.3 历史调研（非设计依据）

- 早期工程实践调研（`claw-orchestrator`、`OpenCode-Team`、`teamwork-dsh`、`teamwork-engine`、`antigravity-xteam`、`agy-skills` 等）记录在 [reference-strategy.md](reference-strategy.md)、[teamwork-reference-survey.md](teamwork-reference-survey.md)、[optimization-plan.md](optimization-plan.md)；自 2026-12-30 起不再作为实现蓝图，仅作背景资料。
- 早期提示词曾改编自 `Rea1Felix/agy-skills`（MIT），2026-12-30 已按反重力行为重写；历史声明保留在 `THIRD_PARTY_NOTICES.md`。
- 早期借鉴的 `amend`、`reviewGate`、`protected-tests`/三态裁决、终审预算等非官方机制已在 2026-12-30 的对齐中退役。

## 6. 沉淀的经验

1. **真实模型 E2E 抓得到单测抓不到的缺陷。** 合成 adapter 的测试全过之后，真实模型链路仍连续暴露子代理名非法、`maxDepth: 0` 拒绝合法子代理、恢复重试同名、`agents.create` 的 `cwd` 位置等问题。每个都补了单测与真实复验。
2. **工具返回值就是模型能看到的状态视图。** 内核 reducer 对非法状态 silent no-op，工具却回显 `state=improving`，真实模型因此误以为验证通过。修复是让工具明确返回 `(ignored: …) … next=…`。给模型设计的输出要说明“发生了什么、下一步是什么”。
3. **把命名、路径、深度这些当接口约束，并在测试里证明唯一性。** `activationName` 的随机后缀曾只有 2 位 base36，20 次调用约 15% 概率撞名；改成“时间 + 单调计数器 + 盐”后连跑 4 次全过。
4. **行为规格要与一手版本对齐。** 社区蓝本 `agy-skills` 的 Succession 阈值是 16，官方本机 2.35 已是 32；5 段报告模板和 Teamwork 产物要求也变了。升级判断靠可复现的只读提取脚本 + 哈希记录（[antigravity-sync-2026-12-24.md](antigravity-sync-2026-12-24.md)），且只转写行为规则、用自有措辞。
5. **能代码强制就别只写提示词。** 只读角色用 `tools.restrict` 在子代理自己的上下文里 deny 写/执行/委派工具，再用 `tools.guard` 兜底；预算、状态迁移、worktree 创建、用户动作权限都在宿主代码里。提示词只负责“怎么做得更好”，不负责“能不能越权”。
6. **抓住核心，少造机制。** 反重力的核心是：Boost 的“路由 → 实现 → 改进 → 复核”，Teamwork 的“访谈 → 批准 → Spec → 实现/测试 → Gate 1/2 → 完成”。不属于这条主线的机制（amend、reviewGate、受保护测试、终审预算）会增加维护面却与官方行为不一致，已整体移除；保留的每条机制都能对应到官方角色或 DSH 宿主约束。
7. **隔离宁可失败，也不静默降级。** 用户明确选择 worktree 后，copy 方案被整体删除；非 Git 仓库、无提交、分支已存在都报错。实机验证证明 worker 改动只落在 worktree 分支、源仓库 `git status` 保持干净。代价是合并与清理交给人工，这是有意的选择。
8. **纯内核 + 合成 adapter 是快速迭代的基础。** 状态机不依赖 DSH，完整 Teamwork 流程能在毫秒级单测里跑；真实模型只用于少量昂贵的端到端冒烟与验证。
9. **环境事实要写进文档。** 隔离 profile 默认 `workspace-write` 在 Windows 上会对工作区 ACL 授权失败（`Win32 5`），子代理 `pwsh` 跑不起来；E2E 脚本通过会话事件 `sandbox/mode = danger-full-access` 绕开。真实模型延迟约 1 分钟/轮，驱动脚本需要足够等待窗口。`bt-e2e` profile 共享同机凭据存储；密钥只在运行时解析，不打印、不落盘。
10. **文档分层，并标注历史状态。** 规格、决策记录、参考、进度快照、验证记录、架构说明各司其职；过时的快照文档保留原文并在顶部注明“历史快照 + 当前指向”。

## 7. 数据与状态

- 状态目录：`$DSH_HOME/boost-teamwork/runs/<runId>/`（可用插件配置 `stateDir` 覆盖）；每个 run 有 `journal.jsonl` 与 `state.json`。
- run id：`boost-<8位hex>` / `teamwork-<8位hex>`。
- Boost 状态：`requested → routed_solo | routed_coder | routed_investigator → improving → verifying → completed | awaiting_human | aborted`；coder/investigator 先经 `round0_done`。
- Teamwork 状态：`requested → interviewing → awaiting_approval → approved → orchestrating → completed | awaiting_human | aborted`；里程碑 `planned → active → in_review → needs_revision → repairing → approved | rejected`。
- 命令：`/boost <任务>`、`/teamwork [flags] <目标>`；flag 支持 `[skip-interview]`、`[mode=development|demo|benchmark]`、`[path=general|focused]`。
- 模型工具（4 个）：`bt_status`、`bt_boost_triage`、`bt_boost_verify`、`bt_teamwork_draft`。
- 用户动作（仅界面可触发）：`approve`、`continue`、`accept`、`abort`、`retryMilestone`。
- UI 路由：`GET /api/boost-teamwork/state`、`GET /api/boost-teamwork/events`（SSE）、`POST /api/boost-teamwork/actions`。

## 8. 现状与边界

- 测试：`node --test tests/*.test.mjs` → 63 项通过；覆盖内核、引擎恢复、Teamwork 合成 adapter 全流程（plan → worker → Gate 1 test writer + Gate 2 reviewer/challenger → finalize）、只读守卫、适配器、worktree 与产物总线、RunRuntime 自动推进、UI 读模型与 Action Card。
- 真实模型验证（`bt-e2e` profile，`tt-switch-cac3a37f-…` + `deepseek-v4.1-flash`）：Boost solo、coder round0、**完整闭环至 `completed`**（`boost-129c30cd`）；Teamwork 跑到 orchestrator 计划、worker 实现与门禁裁决（`teamwork-00f53bc1`，M1 `needs_revision`），未继续到最终审计/完成。详见 [real-model-e2e.md](real-model-e2e.md) 与 [worktree-isolation.md](worktree-isolation.md)。
- UI：对话优先交互（运行条、Action Card、侧栏面板、SSE）见 [specs/2026-12-30-boost-teamwork-ui-interaction.md](specs/2026-12-30-boost-teamwork-ui-interaction.md) 与 [ui-interaction-verification.md](ui-interaction-verification.md)。
- 已知未完成或边界：Teamwork 真实模型全流程到 `completed`；`specMiner`/`specReviewer` 仍是蓝图；被忽略/退役事件仍入 journal；`.agents/teamwork/` 产物总线目前只创建目录与排除规则，宿主未自动写入内容；Boost 不创建 worktree。

## 9. 进一步阅读

- 使用说明与限制：[DETAIL.md](DETAIL.md)
- 反重力 Boost / Teamwork 实现解析：[antigravity-analysis.md](antigravity-analysis.md)
- 设计规格：[specs/2026-12-29-boost-teamwork.md](specs/2026-12-29-boost-teamwork.md)、[specs/2026-12-30-boost-teamwork-ui-interaction.md](specs/2026-12-30-boost-teamwork-ui-interaction.md)
- 决策与调研：[reference-strategy.md](reference-strategy.md)、[teamwork-reference-survey.md](teamwork-reference-survey.md)、[optimization-plan.md](optimization-plan.md)、[antigravity-sync-2026-12-24.md](antigravity-sync-2026-12-24.md)
- 隔离与验证：[worktree-isolation.md](worktree-isolation.md)、[worktrees-research.md](worktrees-research.md)、[real-model-e2e.md](real-model-e2e.md)、[ui-interaction-verification.md](ui-interaction-verification.md)
- 历史快照：[s0-findings.md](s0-findings.md)、[s1-progress.md](s1-progress.md)、[s2-implementation.md](s2-implementation.md)
