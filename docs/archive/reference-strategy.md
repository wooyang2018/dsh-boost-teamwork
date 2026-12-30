# 参考策略决策：官方原版 vs. 优质 GitHub 项目（归档）

> **归档文档（2026-12-29 调研）**：当前设计与提示词的唯一一手依据是反重力官方实现，见 [antigravity-analysis.md](../antigravity-analysis.md)；当前架构与来源见 [architecture.md](../architecture.md)。本文中的阶段优先级、开源项目取舍和旧工具名只作早期背景，不再是实施依据。

- 日期：2026-12-29
- 范围：`boost-teamwork` DSH 插件
- 结论：**行为规格以官方为准；工程实现与代码结构参考 MIT 优质 GitHub 项目；不复制 Google 专有提示词原文。**

## 1. 两边的证据盘点

### 官方（本机 Antigravity 2.35.0 + 公开文档）

- `antigravity.google/docs/boost/`、`/docs/teamwork/`：官方行为规格。
- 本机 `resources\bin\language_server.exe`：内置了最新提示词文本，例如 Boost 路由调用 `DeepCoder` / `DeepInvestigator`，Succession 阈值是 **32**（旧社区版写 16），改进 worker 报告是 5 段不同模板。
- 本机 `~\.gemini\antigravity\builtin\skills\`：官方内置 `native_swarm`、`swarm_monitor`、`swarm_narrator` 等（新 swarm 版的四人工具、narrator、monitor、channel）。
- 二进制内共有 **73 个 `teamwork_*` 角色名**（orchestrator、worker、explorer、critic_orchestrator、challenger、auditor、victory_auditor、conductor、pipeline_conductor、swarm_orchestrator、replanner、solver、referee、curator、ingestor、synthesizer、formalizer、outliner、planner、checker、patcher、test_writer、implementer、follower 等），外加官方 `Pipeline` 概念（`pipeline_conductor` → `swarm_orchestrator` → Synthesizer 写 `stage_artifact_<stage>_<task>.md`，`loop_to` / `max_loops` / `termination` / `delivery` 模板）。

### 优质 GitHub 项目

- [`Enderfga/claw-orchestrator`](https://github.com/Enderfga/claw-orchestrator)（680★，MIT，活跃）：
  - 统一 runtime 支持 Claude Code / Codex / Antigravity / Grok / Cursor / OpenCode / ACP / A2A；
  - `clawo mode` 可以把 agy 的 `/boost`、`/teamwork` 作为 mode 在任意引擎/混合引擎上运行（v8.6.0）；
  - **“verdicts the agent cannot write”**：acceptance contract 由 runtime 执行（command / http / screenshot / diff_policy / file / metric），三种结果 `verified / refuted / unverified`；`protected-tests` 校验测试与测试配置未被改动，`canary` 植入必败测试防止 runner 被做成永不失败；判定失效（树内容变了）则降级 `unverified`；契约来自调用方/模式默认，**绝不从 agent 输出读取**；证据 bundle 独立落盘。
  - 持久化 sessions、worktree 隔离、预算 `maxBudgetUsd`、崩溃恢复、`clawo verify`。
- [`yzu883n/teamwork-dsh`](https://github.com/yzu883n/teamwork-dsh)（DSH 原生预览，MIT，0.2.0-dev.1 / 0.3 开发中，243 测试）：
  - 独立 Runtime：SQLite 状态、幂等命令、outbox、SSE 事件；每 Attempt 独立工作副本 + 独立 DSH SDK 进程；
  - 可选验收：候选内容摘要 → 新只读审查 → 独立验收命令 → 确定性 Gate；`revise` 保留旧证据并作废旧 Gate；`budget.maxModelAttempts` 全局额度；未授权时原项目不被修改；`teamwork_integrate` 先预览再串行写回、留备份、验收最终树。
- [`sorcnr/opencode-teamwork-v2`](https://github.com/sorcnr/opencode-teamwork-v2) / [`aditya0si/OpenCode-Team`](https://github.com/aditya0si/OpenCode-Team)（MIT）：运行时拥有 DAG 状态机与证据（`cmd + exitCode + stdoutSha256`），只读角色代码级强制，仓库外 worktree。
- [`wanglongan587/teamwork-engine`](https://github.com/wanglongan587/teamwork-engine)：thin Sentinel + 每里程碑全新 Python orchestrator + 隔离 git worktree + SHA-256 锁定 `REQUEST.md` + 四门（Critic/Challenger/Auditor/Success Auditor）+ 人工门。
- [`Rea1Felix/agy-skills`](https://github.com/Rea1Felix/agy-skills)（MIT）：社区还原版提示词（旧；阈值 16、角色较少），可作结构参考但**已证实落后于官方**。
- [`zou172866/Antigravity-agy-cmd`](https://github.com/zou172866/Antigravity-agy-cmd)（102★）：Antigravity 路由/护栏插件；其反捷径校验（拦截 `|| true`/stub/弱化断言、盲审、自动重试）验证了“硬拦截”的必要性。
- [`toonight/get-shit-done-for-antigravity`](https://github.com/toonight/get-shit-done-for-antigravity)（1001★，MIT）：Wave 执行 + 独立 `gsd-verifier` + 原子提交 + 规范文档（SPEC/ROADMAP/STATE/PLAN/SUMMARY），说明清晰流程与上下文卫生的价值。

## 2. 参考官方（行为规格）的理由

1. **权威性**：官方定义就是用户口中“做得很好”的那套编排；我们做 DSH 版的目标是让用户得到等价价值。
2. **已证实的更新**：本机 2.35.0 的官方内置文本已经与我们旧参考不同（DeepCoder/DeepInvestigator、Succession 32、5 段报告、仅保留 `prompt_draft.md`）；不跟官方会越来越偏。
3. **官方有公开的完整角色表**：73 个 `teamwork_*` 角色与 Pipeline 概念说明官方已从“单一团队”演化成“多拓扑/流水线引擎”；这是长期演进方向。

## 3. 不直接照抄官方、要参考 GitHub 的理由

1. **法律/许可**：官方内置提示词是 Google 专有文本，从二进制提取的原文不能直接打包进我们的 MIT 代码；只能把行为规则转写为自有措辞。
2. **实现空白**：官方只给行为描述和内置提示词，没有公开的运行时源码（调度器、DAG、证据校验、崩溃恢复、UI 面板）。优质 GitHub 项目补上了这些工程实现。
3. **质量差异与踩坑**：
   - `agy-skills` 已证实滞后（阈值/角色/模板都对不上）；
   - `antigravity-boost`（同名）根本不是 /boost 深推理，而是 git checkpoint 插件，容易引用错；
   - 官方 73 个角色不可能也无必要一次全做——需要取舍，GitHub 项目里 `teamwork-engine`、`claw-orchestrator`、`teamwork-dsh` 已经证明哪些角色/门/状态是真正有用的最小集合。
4. **可运行、可测试**：GitHub 项目有可复用的算法与测试（哈希链、证据校验、DAG、worktree 隔离、预算与限流），能直接减少我们实现和验证的风险。
5. **可直接借鉴的“硬约束”经验**：
   - `claw-orchestrator`：**验收契约绝不能由 agent 写**，`protected-tests` 记录并比对测试与配置字节内容，`canary` 植入必败测试抓“永不失败的 runner”，结果三分 `verified/refuted/unverified`，树被改动后判决失效——这些都是纯提示词永远做不到的。
   - `teamwork-dsh`：每 Attempt 独立 DSH SDK 进程 + SQLite 状态 + 幂等命令 + 崩溃恢复 + 预算总次数（而不是每步确认）。
   - `teamwork-engine`：每里程碑全新 orchestrator（fresh context）+ SHA-256 锁定 REQUEST + 人工门。
   - `opencode-teamwork-v2`：`session.context` 注入活跃 run 状态与 pitfalls、`permission.evaluate` 运行时只读强制、合并前安全门。

## 4. 结论与执行方案

**策略：官方定义行为，GitHub 项目提供工程实践；两者分层使用，不二选一。**

| 层 | 来源 | 做法 |
|---|---|---|
| 功能/流程语义（Boost 三阶段、Teamwork 两阶段、角色、门禁、继任者、完整性模式） | 官方 | 按官方文档 + 本机当前版本内置文本的行为规则；条款变化以官方为准 |
| 提示词文本 | 官方为基准，MIT 项目为蓝本 | 用自有措辞实现同样的行为规则；不复制 Google 专有文本；社区 MIT 文本需保留声明 |
| 运行时代码结构 | 优质 GitHub 项目（MIT） | 吸收 `claw-orchestrator` 的验收契约与防篡改、`teamwork-dsh` 的独立进程/幂等/恢复、`teamwork-engine` 的 fresh orchestrator 与 REQUEST 锁定、`OpenCode-Team` 的哈希链与证据格式 |
| 范围取舍 | 我们产品判断 | 首版只做 Boost + Teamwork 两种核心；不做官方 73 角色全量与 Pipeline/Swarm；保留扩展点 |

**具体优先级**（对当前实现）：
1. 立刻对齐官方已证实的差异：Succession 32（已改）、5 段改进报告（已改）、角色命名 `DeepCoder/DeepInvestigator/teamwork_victory_auditor`、`prompt_draft.md` 可选精简产物。
2. 从 `claw-orchestrator` 移植的关键机制（最高价值）：
   - 验收契约是**调用方**给的，不从 agent 输出读取；契约指纹锁定，run 中途不可换规则；
   - `protected-tests`（字节比对测试/测试配置）+ `canary`（必败测试探针）+ 三态 verdict；
   - 树内容摘要变化导致判决失效（防“验完又改”）；
   - 独立的 evidence bundle 落盘。
3. 从 `teamwork-dsh` 吸收：每个 Attempt 独立子进程/工作副本、幂等 transition、outbox 与重放、总尝试额度。
4. 从 `teamwork-engine` 吸收：每里程碑新 orchestrator、SHA-256 锁定 REQUEST、`amend` 受控修订、人工门。
5. 继续按原计划完成 S2 驱动循环 / S3 UI / S4 真实 E2E。

**不做**：不复制 Google 专有提示词原文进入开源仓库；不照搬 73 个角色；不在无验收契约时宣称 verified（保持 `unverified` 三态）。

## 5. 实施结果对照（2026-12-29 晚）

本节记录上述策略最终的落地情况，覆盖前文的“优先级”表述。

| 参考 | 落地内容 | 位置 | 未采用 |
|---|---|---|---|
| 官方 Antigravity 行为（公开文档 + 本机 2.35.0 提取） | Boost 三路由、5 段改进报告、Succession 32（可配置）、Victory Auditor 三阶段、`artifactMode` 字段、Teamwork 仅保留 `prompt_draft` 的语义 | `src/kernel/boost.mjs`、`teamwork.mjs`、`src/prompts/roles.js`、`docs/antigravity-sync-2026-12-24.md` | Google 专有提示词原文、83 角色全量、Pipeline/Swarm |
| `Rea1Felix/agy-skills`（MIT） | 提示词蓝本（Boost 管线与 Teamwork 访谈/角色结构），已按官方最新行为改写为自有措辞 | `src/prompts/roles.js`、`THIRD_PARTY_NOTICES.md` | 旧版 Succession 16、旧版报告模板 |
| `Enderfga/claw-orchestrator` | 验收契约不由 agent 写、`protected-tests` 字节比对、三态 `verified/refuted/unverified`、审批时快照 + 每次 `gate_result` 复核 | `src/kernel/contract.js`、`src/host/engine.js` | canary 必败测试、树摘要失效、独立 evidence bundle、`maxBudgetUsd` |
| `aditya0si/OpenCode-Team` / `sorcnr/opencode-teamwork-v2` | 证据格式 `cmd + exitCode + stdoutSha256` 并回溯到已记录工具结果（`seq` 校验）；运行时拥有状态与哈希链；仓库外 worktree 思路；只读角色的运行时代码级强制 | `src/kernel/evidence.js`、`src/kernel/journal.js`、`src/host/engine.js`、`src/host/adapter.js`、`src/host/worktree.js` | 其源码、SQLite、`teamwork_cost` 等具体实现 |
| `wanglongan587/teamwork-engine` | `amend` 受控修订（理由/前值/时间）、`promptDraftHash`、`reviewGate: human\|auto` 与里程碑人工门、不自动合并/清理 | `src/kernel/teamwork.mjs`、`src/host/index.js`、`src/host/worktree.js` | 每里程碑新 orchestrator（以 generation/succession 代替）、其代码 |
| `yzu883n/teamwork-dsh` | 总尝试额度思路 → `maxActivations` / `maxActivationsPerRun` / `maxFinalAudits` / `maxMilestoneRepairs` | `src/kernel/*.mjs` 策略、`cordis.patch.yml` | 每 Attempt 独立 SDK 进程、SQLite 状态、幂等命令/outbox/SSE |
| DSH 0.4.0-rc.1 宿主 API | `inject`/`ctx.inject`、`ctx.effect`、命令与 8 个工具、`subagents.startActivation`、`agent.followup`、`tools.restrict`/`tools.guard`、客户端 slots、`webServer.register` | `src/host/index.js`、`adapter.js`、`src/client/client.js` | — |
| `@deepseek-ai/dsh-experimental-worktree` 调研 | 作为自建 `git worktree add` 的依据（默认池位置、分支语义、会话目录切换语义） | `docs/worktrees-research.md`、`docs/worktree-isolation.md` | 未依赖该实验包（不挂载、不调用 `ctx.worktrees`） |
| `kaankimyager/antigravity-xteam`、`toonight/get-shit-done-for-antigravity` | 独占文件所有权、DAG 校验、预算上限 + 人工门、规范/计划/进度文档分离 | `src/kernel/teamwork.mjs`（`validateMilestones`、预算）、`src/prompts/roles.js` | 配额感知多模型池、0-Token Static Gate、原子提交、`gsd-verifier` 流程 |

整体状态与逐部分来源见 [architecture.md](../architecture.md)。
