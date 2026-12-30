# 优化计划：对齐最新官方 Antigravity 并克制吸收优质开源实践（归档）

> **归档文档（2026-12-29 制定）**：本计划中的阶段划分和开源项目取舍已被实际实现取代。当前行为依据见 [antigravity-analysis.md](../antigravity-analysis.md)，当前架构见 [architecture.md](../architecture.md)；本文只用于追溯当时计划。

> **状态更新（2026-12-29 晚，覆盖本计划中的“当前/待做”表述）**：阶段 A（只读提取脚本、同步文档、提示词对齐）、B（Succession 32、`contextPressure`、`pendingChildren`、`artifactMode`）、C（`driveTeamwork` + 合成 adapter 全流程）、E（Web UI 实机验证、真实模型 Boost 闭环、worktree 隔离）已完成。阶段 D 结果：`protected-tests` + 三态裁决已做（未做 canary、树摘要失效、独立 evidence bundle）；`amend`、`reviewGate: human|auto`、只读硬隔离已做；worktree 隔离改为**自建 `git worktree add`** 并**删除 copy 方案**（不依赖 DSH 实验包）。未做：每 Attempt 独立进程/outbox、SQLite 独立 runtime、83 角色全量、Pipeline/Swarm、每里程碑 fresh orchestrator、配额感知模型池。这些旧机制后来多次调整，当前状态只看 [architecture.md](../architecture.md)。
>
- 日期：2026-12-29
- 项目：`E:\Workspace\Developing\boost-teamwork`（DSH 插件 `dsh-boost-teamwork`）
- 依据：本机 Antigravity 重新提取；`docs/reference-strategy.md`；现有实现与 25 项测试
- 约束：优质 GitHub 项目只吸收「确实非常重要」的特性，其余先讨论；不复制 Google 专有提示词原文进开源仓库。

## 0. 本轮重新核实的官方变化（一手证据）

本机 Antigravity：`resources\bin\language_server.exe` 244.2 MB（2026-12-24 10:21，较之前 208 MB 已更新），`~\.gemini\antigravity\builtin\skills\` 于 2026-12-29 10:46 刷新。

| 项 | 之前版本 | 最新本机版本 | 对 DSH 适配的含义 |
|---|---|---|---|
| Boost 路由 | `DeepCoder` / `DeepInvestigator` | 不变：`invoke_subagent(TypeName='DeepCoder'/'DeepInvestigator', Workspace='inherit')`，二者隐藏但可用 | DSH 用 `subagents.startActivation` + 角色提示词实现同名路由；lead 首步零预研 |
| Boost 改进轮 | 报告 5 段 | 不变：`Skepticism Disclaimer` / `What the prior attempt got wrong` / `What I changed` / `Verification Record`（Deep/Shallow/Unverified）/ `Known Issues`（带前缀）/ `Remaining risk & next step` | 已同步到 `src/prompts/roles.js` |
| Succession | 阈值 16 | **32** 不变；双条件（spawn ≥ 32 且所有子代理完成）；上下文过大可提前；子编排者不参与检查 | 内核默认已改 32；补「上下文压力」触发与「子编排者移交 successor ID」 |
| Teamwork 角色 | 73 个 `teamwork_*` | **83 个**，新增 `clarifier`、`evaluator`、`optimizer`、`judge`、`spec_reviewer`、`spec_miner`、`writer`、`updater`、`gate_merger`、`write_merger`、`pipeline_updater`、`document_victory_auditor`、`optimizer_victory_auditor`、`legacy_orchestrator`、`analyst`、`bootstrapper`、`critic`、`verifier` 等 | 说明官方 Teamwork 演进为多拓扑 + Pipeline 引擎；我们首版不追 83 角色，保留其「评审/审计/合并门」语义与扩展点 |
| 官方团队角色名 | `teamwork_worker` 等 | 仍存在 `teamwork_orchestrator`、`teamwork_worker`、`teamwork_explorer`、`teamwork_critic_orchestrator`、`teamwork_challenger`、`teamwork_auditor`、`teamwork_victory_auditor`、`teamwork_conductor`、`pipeline_conductor`、`swarm_orchestrator` | 对齐我们已有角色名；`critic` 对应官方 `teamwork_critic_orchestrator` |
| Victory Auditor | 三阶段 | 原文不变："Independent post-victory auditor. Spawned by the Sentinel when the team claims project completion. Conducts a 3-phase audit (timeline, cheating detection, independent test execution) with zero shared context from the implementation swarm. Reports a structured verdict." | 我们的 `teamwork_victory_auditor` 名称与三阶段描述已对齐 |
| Teamwork 产物 | Reminder: 只保留 `prompt_draft.md`，不要 progress/BRIEFING/handoff | 仍不变 | 将 `.agents/teamwork/` 产物总线改为「可选/精简」：默认只要求 `prompt_draft.md`，其余由插件引擎写以便恢复 |
| 官方内置 swarm skills | `native_swarm`、`swarm_monitor`、`swarm_narrator` | 新增 `native_swarm_coordination`、`native_swarm_sizing`（更细的规模计算、verifier 配比、工作区 share/branch/inherit、验证者批注） | 不引入 swarm 模式，但吸收其「验证者配比」「独立验证者不改代码」「工作区选择」思路到 Teamwork 门禁说明 |
| Pipeline 概念 | 已有 | 仍在：`pipeline_conductor → swarm_orchestrator → Synthesizer 写 stage_artifact_<stage>_<task>.md`，`loop_to`/`max_loops`/`termination`/`delivery` | 首版不做；在规格中标注为后续扩展点 |

## 1. 目标与成功标准

目标：在现有 S1/S2 基础上，把 DSH 插件对齐到最新官方行为语义，同时以「少而精」的方式吸收对正确性影响最大的开源工程实践，并完成可运行的 Teamwork 驱动循环。

成功标准（可验证）：
- 官方新版 83 个角色 / Succession 32 / Victory Auditor 三阶段 / 仅保留 `prompt_draft.md` 的行为在我们的内核、提示词与测试中可追溯（有对照表与测试）。
- 角色提示词完全自有措辞（MIT 仓库），保留 `THIRD_PARTY_NOTICES.md` 声明，不包含 Google 原文。
- Teamwork 端到端驱动在合成模型下可跑通：访谈→批准→探索→计划→worker→门禁→返工→继任→终局审计→完成/升级；重启可恢复。
- 只吸收经你确认的重要开源特性；未确认的特性进入「待讨论」清单，不安装。

## 2. 阶段与任务

### 阶段 A：官方提示词再提取与适配（只读对照，不复制原文）
1. 写一个可复现的只读提取脚本（`tools/extract-antigravity.mjs`），从本机 `language_server.exe` 提取 Teamwork/Boost 相关字符串，输出到 `docs/antigravity-extract/`（**不入库原文**，加入 `.gitignore`；只保留角色名、阈值、规则摘要等元信息到 `docs/antigravity-sync-2026-12-24.md`）。
2. 生成《官方 2.35.x → DSH 适配对照表》：
   - Boost：主 orchestrator 路由（solo / coder / investigator）、`DeepCoder`/`DeepInvestigator`、改进轮 4 步 + 5 段报告 + 无中途更新；
   - Teamwork：Sentinel/Interviewer/Orchestrator/Explorer/Worker/Critic/Challenger/Auditor/Victory Auditor 的 DSH 工具映射；Succession 双条件 32；上下文过大触发；人工门；完整性模式；
   - Swarm 新规则：验证者配比、只报告不修复、工作区 `inherit/share/branch` 对应 DSH 的当前工作区/独立 worktree/隔离 clone；仅作为 Teamwork 计划校验参考，不新增 `/swarm` 命令。
3. 用自有措辞更新 `src/prompts/roles.js`：
   - `teamwork_reviewer` 标注官方对应 `teamwork_critic_orchestrator`（不强制改名内部角色，避免破坏测试；对外显示名对齐）。
   - 官方新增角色**不逐个实现**，只在规格中列「未来拓扑扩展点」。
   - 访谈、批准、计划、门禁提示词按最新官方 Reminder 精简产物要求调整（仍写必要引擎状态，模型不写 progress/BRIEFING）。
4. 增加 `docs/antigravity-sync-2026-12-24.md` 记录本次提取的版本、哈希（`language_server.exe` 的 SHA-256）、时间、差异摘要，便于以后升级对照。

### 阶段 B：内核与引擎对齐
1. `src/kernel/teamwork.mjs`：
   - 默认 `successionAfterSpawns=32`（已改），保留可配置；
   - `teamworkNextAction` 增加「上下文压力触发继任」条件（由引擎提供 `contextPressure` 信号，例如宿主 `tokenMeter` 或估计 token 超过阈值），不改变默认行为；
   - 记录 `generation` 与 `successorSessionId`，交接时携带 `handoff.md` 路径；
   - 新增「仅 `prompt_draft.md` 必写、其它产物可选」的状态字段 `artifactMode: 'minimal'|'full'`（默认 minimal，便于官方对齐；full 时写完整 `.agents/teamwork/`）。
2. `src/prompts/roles.js`：按 A.3 更新；保留 MIT 声明；新增官方角色的“未来扩展”注释而非实现。
3. `src/host/engine.js`：
   - 状态文件与日志继续保持哈希链；将 `promptDraft` 写入“最小产物”；
   - `recoverAll` 兼容新字段，保持向后兼容；
   - 为 Teamwork 增加 `driveTeamwork(id, deps)` 纯驱动骨架（先只实现到「派发 orchestrator + 接收 plan + 状态推进」，与 S2 完整驱动衔接）。
4. 更新 `cordis.patch.yml` 默认配置与文档。
5. 测试：补充 Succession 32 默认值测试、最小产物模式测试、driveTeamwork 状态推进测试；保持 25 项全过。

### 阶段 C：Teamwork 驱动循环（S2 收尾）
1. `bt_run_action` 的 `drive` 扩展支持 Teamwork：
   - 未批准（`awaiting_approval`）→ 只唤醒 lead 继续访谈/等待批准，**绝不创建 worker**；
   - `approved` → `adapter.activate('teamwork_orchestrator')`，记录 `orchestrator_started`；
   - orchestrator 返回 plan → 校验 `validateMilestones`（独占文件、DAG、环）后 `plan`；
   - 逐个里程碑：`milestone_started` → `milestone_review` → 并行派发 5 门（general：2 reviewer + 2 challenger + 1 auditor；focused：1+1+1）→ `gate_result` 汇总；全部 PASS 才 approved；任一 revise → `milestone_repair_started` → worker → 重新全套门禁（受 `maxMilestoneRepairs` 限制）；
   - 达到 `successionAfterSpawns` 且所有子代理完成 → 写 `handoff.md` → `successor_started` 派新 orchestrator（新会话、只读产物）；
   - 全部 milestone approved → `teamwork_victory_auditor` 终局审计（三阶段提示词），pass → completed；reject → rejected 并回派修复（受 `maxFinalAudits` 限制）；预算/超限 → awaiting_human 并唤醒人。
2. 事件驱动：使用 `subagent/end` 与 `turn/end` 触发推进（或 `bt_run_action drive` 手动/定时驱动）。先实现手动 `drive` + 定时器，事件订阅在后续。
3. 真实子代理控制：`adapter.activate` 已支持 `startActivation`；统一角色名映射 `teamwork_reviewer` 等；只读角色在提示词与可用工具列表上约束（DSH 侧后续用 `tools.restrict`）。
4. 测试：合成模型（stub adapter）跑通完整 Teamwork 流程、批准前零派发、返工受限、继任者新会话、victory rejected 后复审、预算暂停、崩溃恢复。

### 阶段 D：可选项 —— 与你讨论后再定（不默认实现）
按 reference-strategy.md 的「最高价值」列表，以下特性我认为值得讨论，**未经你确认不实施**：
1. **验收契约防篡改（来自 claw-orchestrator）**：
   - 契约由调用方声明，不从 agent 输出读取；
   - `protected-tests`（测试/配置字节摘要，Agent 改测试即判否决）；
   - `canary`（植入必败测试抓「永不失败的 runner」）；
   - 三态 `verified/refuted/unverified`，树摘要变化则判决失效；
   - 证据 bundle 独立落盘。
   我的判断：这是纯提示词永远做不到的硬保障，**重要性最高**，建议纳入 S2/S4 的验收层（作为可选配置，默认只启用 `protected-tests` + 三态）。
2. **每 Attempt 独立子进程/工作副本 + 幂等 + outbox**（teamwork-dsh）：DSH 当前 worktrees 在 base 模板未挂载，需先解决；中等价值。
3. **每里程碑全新 orchestrator + REQUEST SHA-256 锁定 + amend**（teamwork-engine）：fresh orchestrator 已在规格与内核中；REQUEST 锁定已有冻结文件哈希基础；`amend` 流程可以补，**建议做**。
4. **每里程碑人工门与 Phase 1.5 PLAN 审批**：`reviewGate: human|auto` 可配置；建议默认 auto（与当前行为一致），提供 human 选项。
5. **只读硬隔离（tools.restrict）**：DSH 插件可在派发/子代理上下文中限制写工具，避免只读角色越权；建议做。
6. **真实 worktree 隔离**：`worktrees=false`（base 模板未挂载）；需要研究如何挂载或改用外部工作副本（我们已有隔离副本方案）；中等价值。
7. **不做**：照搬 73/83 个角色、Pipeline/Swarm 全量、SQLite 独立 runtime（我们已用哈希链 JSONL + 宿主日志作为真源）、maxBudgetUsd（DSH 采用软 token 预算）。

### 阶段 E：UI 与收尾（S3/S4）
- S3：实现原生 slot 侧栏「编排」页：run 列表/阶段时间线/里程碑 DAG/角色状态/门禁证据/预算/人工操作；Chat 卡片；用宿主主题 token。
- S4：真实模型 fixture E2E；文档；发布准备。

## 3. 风险与待验证
- 本机 Antigravity 二进制提取的提示词是内部文本，无法证明为完整官方版本；只用作行为对照，不直接分发。
- DSH 宿主 `subagents` 在真实多模型下并发/配额行为，需要在 S4 真实模型 E2E 验证。
- `worktrees` 服务在 base 模板未挂载；隔离副本方案已存在但不等于 git worktree 合并。
- 真实模型运行需要用户凭据，本机只做合成模型测试，不能宣称真实质量提升。

## 4. 实施顺序
1. 阶段 A（提取脚本 + 对照表 + 提示词更新 + 同步文档）
2. 阶段 B（内核字段、Succession 上下文触发、最小产物模式、driveTeamwork 骨架）
3. 阶段 C（Teamwork 驱动循环 + 测试）
4. 阶段 D 先与你讨论第 1/4/5/6 项再决定
5. 阶段 E（UI、真实 E2E、文档）
