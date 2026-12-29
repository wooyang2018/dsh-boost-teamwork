# 架构与来源：Boost + Teamwork DSH 插件

本文说明 `dsh-boost-teamwork` 的分层结构、各层为什么这样划分、每一部分参考了哪些项目，以及从实现和真实模型验证中沉淀下来的经验。它属于解释型文档（Explanation）：想查命令和工具用法看 [DETAIL.md](DETAIL.md)，想复现验证看 [real-model-e2e.md](real-model-e2e.md)，想查隔离细节看 [worktree-isolation.md](worktree-isolation.md)。

## 1. 一句话概括

插件在 DeepSeek Harness（DSH）里实现两条编排主线：`/boost`（深度推理流水线）和 `/teamwork`（长时程多里程碑团队）。整体是一个**纯函数状态机内核 + 追加式哈希链日志 + 宿主驱动器 + 子代理适配器 + 只读 UI** 的组合；模型负责决策和编写提示，宿主负责状态、派发、约束和证据核验。

## 2. 分层结构

| 层 | 位置 | 职责 | 是否依赖 DSH |
|---|---|---|---|
| 内核（纯函数） | `src/kernel/boost.mjs`、`teamwork.mjs`、`evidence.js`、`contract.js`、`journal.js`、`ids.js` | 状态归约 `reduce*`、下一步决策 `*NextAction`、里程碑 DAG 校验、门禁证据校验、受保护文件快照与三态裁决、哈希链工具 | 否；只用 Node `crypto`，可直接跑单测 |
| 提示词 | `src/prompts/roles.js` | 各角色提示词蓝本（`{{...}}` 占位符），自有措辞 | 否 |
| 宿主引擎 | `src/host/engine.js` | `Orchestrator`：run 存储、每 run 的 JSONL 哈希链日志、`recoverAll` 回放、`driveBoost` / `driveTeamwork` 驱动循环；接收注入的 `wakeLead` / `notifyHuman` / `activate` | 不直接依赖，靠 DI |
| 子代理适配器 | `src/host/adapter.js` | `HostAdapter.activate` 调 `ctx.subagents.startActivation`（continuable、具名、可带 `cwd`），结果取子代理 summary；只读角色调用 `tools.restrict`；`wakeLead` 用 `agent.followup` | 是 |
| 隔离 | `src/host/worktree.js`、`workspace.js` | 只用 `git worktree add` 为 Teamwork 创建独立分支/检出；产物总线目录与冻结哈希工具 | 否 |
| 插件入口 | `src/host/index.js` | 导出 `name`/`inject`/`apply`；注册 `/boost`、`/teamwork` 命令与 8 个 `bt_*` 工具；`/api/boost-teamwork/state` 只读路由；只读兜底 guard；webServer 延迟注入 | 是 |
| 客户端 UI | `src/client/client.js` | DSH 客户端模块（`__ModuleLoader__.load`）：侧栏入口 + 主面板轮询状态 + composer dock 卡片 | 是 |

## 3. 控制流

```
用户 ── /boost | /teamwork ──► 命令处理器（index.js）
                                 │ engine.start*() 创建 run（journal + state.json）
                                 │ agent.followup(提示) 唤醒 lead 模型
                                 ▼
                           lead 模型（主会话）
                                 │ 调 bt_boost_triage / bt_run_action(drive) / bt_teamwork_*
                                 ▼
                           Host 工具处理器（index.js）
                                 │ engine.transition(...) ─► journal.append(哈希链) ─► reduce(state,event)
                                 │ engine.drive*() ─► deps.activate(role)
                                 ▼
                           adapter.activate ─► subagents.startActivation（子代理，可选 cwd=worktree）
                                 │ 子代理执行真实的文件/命令/搜索工具
                                 │ 返回 summary（文本或 JSON）
                                 ▼
                           drive* 解析并 transition（round0_done / improve_done / gate_result / final_audit …）
                                 │ 需要复核时 wakeLead ─► followup 唤醒 lead
                                 ▼
                           lead 调 bt_boost_verify / bt_* 继续，直到 completed / awaiting_human / aborted
```

三个要点：

- **模型提议，宿主裁决**：模型只能通过 `bt_*` 工具提交路由、验证结论、drive 和人工门决定。每个工具都调用 `engine.transition`，由 reducers 决定是否接受。状态不符时工具返回 `(ignored: …)` 并附带 `next`，不静默吞掉。
- **拉式驱动**：`driveBoost` / `driveTeamwork` 每次只推进一步（激活一个子代理、或唤醒 lead、或给人工门）。当前由 lead 模型调用 `bt_run_action drive` 拉下一步，而不是宿主后台事件循环自动推进。
- **日志是审计真源**：每个 run 在 `$DSH_HOME/boost-teamwork/runs/<id>/journal.jsonl` 追加哈希链事件，并同步写 `state.json` 快照；重启时 `recoverAll()` 校验哈希链并重放。

## 4. 设计原则

### 4.1 纯内核 + 宿主驱动

`reduceBoost` / `reduceTeamwork` 是 `(state, event) => state` 的纯函数；`boostNextAction` / `teamworkNextAction` 把状态映射为下一步（`triage`、`activate`、`wake_lead`、`human_gate`、`none` 等）。`engine.drive*` 把“下一步”翻译成注入的 IO。好处：内核可以脱离 DSH 单测，以及用合成 adapter 跑完整 Teamwork 流程；真实模型延迟与状态逻辑解耦。代价：驱动节奏依赖调用方。

### 4.2 事件溯源日志与确定性回放

每个事件写入前算 `hash = sha256(JSON.stringify({seq,time,...event,prev}))`，`prev` 指向上一条哈希，首条为 `genesis`。`recoverAll()` 校验后按 `reduce*` 重放，得到与进程退出前一致的状态。被 reducer 忽略的事件也会留在 journal 中（`transition` 先 append 再 reduce）；重放时同样被忽略，因此状态一致，但审计上需要知道这一点。

### 4.3 证据必须可证伪

- 验收门 `pass` 必须有非空 evidence；`auditor` / `victory_auditor` 的 evidence 必须引用本次已记录的工具结果（`seq`、`cmd`、整型 `exitCode`、`stdoutSha256`），宿主按 `toolIndex` 逐项比对，模型自述不算。
- 审批或创建 worktree 时对受保护测试/配置做 `snapshotProtected` 入日志；每次 `gate_result` 全 PASS 时重新核验，受保护文件被改则 `refuted` 并转 `awaiting_human(protected_tests_changed)`。
- 三态裁决 `verified / refuted / unverified` 由 `computeVerdict` 计算。本轮**没有**实现 canary 必败测试探针、树摘要变化使判决失效、独立 evidence bundle 落盘。

### 4.4 隔离只用 Git worktree

Teamwork 每次 run 一个分支与检出：`git worktree add -b teamwork/<id> <仓库父目录>/.teamwork-worktrees/<id> <HEAD>`。审批（`bt_teamwork_approve`）或 `[skip-interview]` 首次 `bt_run_action drive` 时创建；所有 Teamwork 子代理以 worktree 路径为 `cwd`；受保护文件快照以 worktree 为根。非 Git、无提交、分支/目录已存在都直接报错，没有 copy 降级；不自动合并、不自动清理。Boost 仍在会话工作区运行。详见 [worktree-isolation.md](worktree-isolation.md)。

### 4.5 只读隔离在代码层强制

`READ_ONLY_ROLES`（explorer、reviewer、challenger、auditor、victory_auditor、falsifier）在 `adapter.activate` 里对该子代理自己的 `ctx` 调 `tools.restrict`，deny 掉写文件、命令执行、再委派等工具；同时宿主 `tools.guard` 按子代理名识别只读角色做兜底。只读角色名用短别名（`reviewer`、`victory-auditor` 等），guard 同步识别新旧两种命名。

### 4.6 人工门与硬预算

- 预算：Boost `maxImprovementRounds=1`（上限 `maxImprovementsCap=2`）、`maxActivations=12`；Teamwork `maxMilestoneRepairs=2`、`maxMilestonesPerRun=12`、`maxActivationsPerRun=40`、`maxFinalAudits=2`、`successionAfterSpawns=32`。
- 触顶或失败进入 `awaiting_human`，`humanReason` 记录原因（`round0_failed`、`improve_failed`、`lead_rejected`、`improvement_budget_exhausted`、`worker_failed`、`protected_tests_changed`、`milestone_gate`、`victory_rejected`、`final_audit_budget_exhausted` 等），由 `bt_run_action` 的 `continue`/`accept`/`abort` 处理。
- `reviewGate: human|auto` 可配置里程碑边界是否停在人工门。
- 已知设计债：`bt_run_action` 的人工门决定对 lead 模型同样可调用，真实 E2E 中模型曾在 `improve_failed` 后自行 `accept`；是否收紧为仅人类发起的命令留待产品决策。

### 4.7 命名与唯一性是接口约束

DSH 要求子代理名为 1–32 个小写字母/数字/连字符、字母开头且不能是 `lead`，并拒绝同一父代理下已用过的名字。`activationName(role, tag, nonce)` 生成 `<角色别名>-<8位nonce>-<tag>`，nonce 由时间 + 进程内单调计数器 + 随机盐组成；适配器默认不传 `maxDepth`（DSH 的 `maxDepth` 是绝对上限，默认 1，顶层子代理已是 depth 1）。

### 4.8 UI 只读且简单

宿主通过 `ctx.inject(['webServer'], …)` 延迟绑定后注册 `GET /api/boost-teamwork/state`（同源校验、`cache-control: no-store`）。客户端每 3 秒轮询并在侧栏主面板与 composer dock 渲染 run 卡片（状态、`next`、路径/模式/代数/激活数、里程碑、worktree 分支与路径、人工门原因）。只读，不提供按钮操作。

## 5. 每一部分借鉴了哪些项目

### 5.1 直接蓝本（实际改写或按行为实现）

| 部分 | 来源 | 借鉴的具体内容 | 未照搬的部分 |
|---|---|---|---|
| 提示词蓝本（Boost 管线角色、Teamwork 访谈清单与角色结构） | [`Rea1Felix/agy-skills`](https://github.com/Rea1Felix/agy-skills)（MIT，署名在 `THIRD_PARTY_NOTICES.md`） | Boost 三角色/两种管线结构、Teamwork 9 步访谈清单与 `prompt_draft.md` 概念、角色划分 | 旧版 Succession 阈值 16、旧版 5 段报告结构、旧版角色数量 |
| 行为规格（Boost 路由、Teamwork 流程、Victory Auditor 三阶段、Succession 32、5 段改进报告、Reminder 只保留 `prompt_draft.md`） | Google Antigravity 公开文档 + 本机 2.35.0 `language_server.exe` 内置文本（只读提取对照，见 [antigravity-sync-2026-12-24.md](antigravity-sync-2026-12-24.md)） | 规则与阈值；以自有措辞写入提示词与内核默认值 | 不复制 Google 专有提示词原文；不实现 83 个 `teamwork_*` 角色与 Pipeline / Swarm 全量 |

### 5.2 工程实践来源（只吸收思路，没有引用其代码）

| 部分 | 来源项目 | 借鉴的机制 | 没有采用 |
|---|---|---|---|
| 验收契约、受保护测试、三态裁决 | [`Enderfga/claw-orchestrator`](https://github.com/Enderfga/claw-orchestrator)（MIT） | “verdicts the agent cannot write”：契约不由 agent 写；`protected-tests` 字节比对；`verified / refuted / unverified` 三态 | canary 必败测试、树摘要失效、独立 evidence bundle 落盘、`maxBudgetUsd` |
| 证据格式（`cmd + exitCode + stdoutSha256`）与运行时拥有的 DAG/哈希链 | [`aditya0si/OpenCode-Team`](https://github.com/aditya0si/OpenCode-Team)、[`sorcnr/opencode-teamwork-v2`](https://github.com/sorcnr/opencode-teamwork-v2)（MIT） | 门禁证据必须含真实退出码与 stdout 摘要、证据可追溯到已记录工具结果；运行时拥有状态机与证据 | 它们的源码、SQLite、`teamwork_cost` 等具体实现 |
| `amend` 受控修订、SHA-256 锁定需求、人工门、不自动合并 | [`wanglongan587/teamwork-engine`](https://github.com/wanglongan587/teamwork-engine)（许可待核实，只作思路参考） | `amend` 记录前值/理由/时间；`promptDraftHash`；`reviewGate: human\|auto` 与里程碑人工门；不自动合并/清理 | 每个里程碑都新起 orchestrator（我们改为代数/继任者机制）；未使用其代码 |
| 隔离工作区在仓库外、运行时只读强制 | [`sorcnr/opencode-teamwork-v2`](https://github.com/sorcnr/opencode-teamwork-v2)、[`wanglongan587/teamwork-engine`](https://github.com/wanglongan587/teamwork-engine) | out-of-repo worktree 思路；`permission.evaluate` 式代码层只读强制 | DSH 实验性 `worktrees` 服务（改用自建 `git worktree add`）；`permission.evaluate` 原实现（改用 DSH `tools.restrict` + `tools.guard`） |
| 总尝试额度而非逐步确认 | [`yzu883n/teamwork-dsh`](https://github.com/yzu883n/teamwork-dsh)（MIT） | `maxModelAttempts` 全局额度的思路 → `maxActivations` / `maxActivationsPerRun` | 每 Attempt 独立 SDK 进程、SQLite 状态、幂等命令/outbox/SSE（我们直接用 DSH 会话与 JSONL 日志） |
| 严格文件所有权、升级熔断、清晰流程与上下文卫生 | [`kaankimyager/antigravity-xteam`](https://github.com/kaankimyager/antigravity-xteam)（MIT）、[`toonight/get-shit-done-for-antigravity`](https://github.com/toonight/get-shit-done-for-antigravity)（MIT） | 里程碑独占 `ownedFiles` 与 DAG 校验；2 轮熔断 → 预算上限 + 人工门；规范/计划/进度文档分离 | 配额感知多模型池、0-Token Static Gate、原子提交、`gsd-verifier` 流程（未实现） |
| DSH 宿主扩展方式 | DeepSeek Harness `0.4.0-rc.1` 自身 API（见 [s0-findings.md](s0-findings.md)） | `inject` / `ctx.inject`、`ctx.effect`、命令与工具注册、`subagents.startActivation`、`agent.followup`、`tools.restrict` / `tools.guard`、客户端 slots、`webServer.register` | 无（宿主 API，不是第三方项目） |
| worktree 服务是否采用 DSH 实验包的判断依据 | [`@deepseek-ai/dsh-experimental-worktree`](worktrees-research.md) 调研 | 默认池位置、分支语义、depth 上限、`create` 会切换调用者会话目录等事实 | 不依赖实验包：自建 `git worktree add`，不切换父会话目录，base/web profile 也能运行 |

> 说明：调研文档中的 `teamwork-dsh`、`antigravity-xteam`、`get-shit-done-for-antigravity`、`devchain` 等只作为取舍依据；是否落地以源码与测试为准，未落地的条目已在表中标明“没有采用”。

## 6. 沉淀的经验

1. **真实模型 E2E 抓得到单测抓不到的缺陷。** 合成 adapter 的 41 项测试全过之后，真实模型链路仍连续暴露四个问题：子代理名 `boost_worker_l0-…` 含下划线且超长被 DSH 拒绝；适配器默认传 `maxDepth: 0` 导致 `depth 1 exceeds maxDepth 0`；恢复/重试时同名子代理被拒；`agents.create({ cwd })` 的 `cwd` 在 `meta.cwd` 而不是顶层。每个都补了单测与真实复验。
2. **工具返回值就是模型能看到的状态视图。** 内核 reducer 对非法状态 silent no-op，工具却回显 `state=improving`，真实模型因此误以为验证通过。修复是让工具明确返回 `(ignored: …) … next=…`。给模型设计的输出要说明“发生了什么、下一步是什么”。
3. **把命名、路径、深度这些当接口约束，并在测试里证明唯一性。** `activationName` 的随机后缀曾只有 2 位 base36，20 次调用约 15% 概率撞名；改成“时间 + 单调计数器 + 盐”后连跑 4 次全过。命名必须同时满足语法、长度上限和跨重试唯一。
4. **行为规格要与一手版本对齐。** 社区蓝本 `agy-skills` 的 Succession 阈值是 16，官方本机 2.35 已是 32；5 段报告模板和 Teamwork 产物要求也变了。升级判断靠可复现的只读提取脚本 + 哈希记录（[antigravity-sync-2026-12-24.md](antigravity-sync-2026-12-24.md)），且只转写行为规则、用自有措辞。
5. **能代码强制就别只写提示词。** 只读角色用 `tools.restrict` 在子代理自己的上下文里 deny 写/执行/委派工具，再用 `tools.guard` 兜底；预算、状态迁移、worktree 创建、受保护测试快照都在宿主代码里。提示词只负责“怎么做得更好”，不负责“能不能越权”。
6. **证据要能对上宿主自己的记录。** 审计门的 `pass` 如果只收模型自述就毫无约束力；把 evidence 绑定到 tool result 的 `seq + cmd + exitCode + stdoutSha256`，再算三态裁决，才能让“测试通过”可被复算。
7. **隔离宁可失败，也不静默降级。** 用户明确选择 worktree 后，copy 方案被整体删除；非 Git 仓库、无提交、分支已存在都报错。实机验证证明 worker 改动只落在 worktree 分支、源仓库 `git status` 保持干净。代价是合并与清理交给人工，这是有意的选择。
8. **纯内核 + 合成 adapter 是快速迭代的基础。** 状态机不依赖 DSH，完整 Teamwork 流程能在毫秒级单测里跑；真实模型只用于少量昂贵的端到端冒烟与验证。
9. **环境事实要写进文档。** 隔离 profile 默认 `workspace-write` 在 Windows 上会对工作区 ACL 授权失败（`Win32 5`），子代理 `pwsh` 跑不起来；E2E 脚本通过会话事件 `sandbox/mode = danger-full-access` 绕开。真实模型延迟约 1 分钟/轮，驱动脚本需要足够等待窗口。`bt-e2e` profile 共享同机凭据存储；密钥只在运行时解析，不打印、不落盘。
10. **文档分层，并标注历史状态。** 规格、决策记录、参考、进度快照、验证记录、架构说明各司其职；过时的快照文档保留原文并在顶部注明“历史快照 + 当前指向”，避免读者把阶段性计划当成现状。

## 7. 数据与状态

- 状态目录：`$DSH_HOME/boost-teamwork/runs/<runId>/`（可用插件配置 `stateDir` 覆盖）；每个 run 有 `journal.jsonl` 与 `state.json`。
- run id：`boost-<8位hex>` / `teamwork-<8位hex>`。
- Boost 状态：`requested → routed_solo | routed_coder | routed_investigator → improving → verifying → completed | awaiting_human | aborted`；coder/investigator 先经 `round0_done`。
- Teamwork 状态：`requested → interviewing → awaiting_approval → approved → orchestrating → (final_audit) → completed | rejected | awaiting_human | aborted`；里程碑 `planned → active → in_review → needs_revision → repairing → approved | rejected`。
- 命令：`/boost <任务>`、`/teamwork [flags] <目标>`；flag 支持 `[skip-interview]`、`[mode=development|demo|benchmark]`、`[path=general|focused]`。
- 工具（8 个）：`bt_status`、`bt_boost_triage`、`bt_boost_verify`、`bt_run_action`、`bt_teamwork_draft`、`bt_teamwork_approve`、`bt_teamwork_amend`、`bt_teamwork_event`。
- UI 路由：`GET /api/boost-teamwork/state`（同源 cookie 会话，只读 JSON）。

## 8. 现状与边界

- 测试：`node --test tests/*.test.mjs` → 53 项通过；覆盖内核、引擎恢复、Teamwork 合成 adapter 全流程、受保护测试、只读守卫、适配器、worktree 与产物总线。
- 真实模型验证（`bt-e2e` profile，`tt-switch-cac3a37f-…` + `deepseek-v4.1-flash`）：Boost solo、coder round0、**完整闭环至 `completed`**（`boost-129c30cd`，含 `boost_improvement_worker` 完成 → `verifying` → pass）；Teamwork 跑到 orchestrator 计划、worker 实现与门禁裁决（`teamwork-00f53bc1`，M1 `needs_revision`），未继续到最终审计。详见 [real-model-e2e.md](real-model-e2e.md) 与 [worktree-isolation.md](worktree-isolation.md)。
- UI：隔离 web 实例实测侧栏图标、主面板渲染 run 卡片；截图见 `docs/screenshots/orchestration-panel.png`。
- 已知未完成或留待决策：Teamwork 真实模型全流程到 `completed`；`drive` 仍为拉式且主要是手动/模型触发；人工门决定对模型开放；被忽略事件仍入 journal；`.agents/teamwork/` 产物总线目前只创建目录与排除规则，宿主未自动写入内容；未实现 canary / 树摘要失效 / 每里程碑 fresh orchestrator；Boost 不创建 worktree。

## 9. 进一步阅读

- 使用说明与限制：[DETAIL.md](DETAIL.md)
- 设计规格：[specs/2026-12-29-boost-teamwork.md](specs/2026-12-29-boost-teamwork.md)
- 决策与调研：[reference-strategy.md](reference-strategy.md)、[teamwork-reference-survey.md](teamwork-reference-survey.md)、[optimization-plan.md](optimization-plan.md)、[antigravity-sync-2026-12-24.md](antigravity-sync-2026-12-24.md)
- 隔离与验证：[worktree-isolation.md](worktree-isolation.md)、[worktrees-research.md](worktrees-research.md)、[real-model-e2e.md](real-model-e2e.md)
- 历史快照：[s0-findings.md](s0-findings.md)、[s1-progress.md](s1-progress.md)、[s2-implementation.md](s2-implementation.md)
