# 官方最新提示词核实 + Teamwork 同类项目（归档）

> **归档文档（2026-12-29 调研）**：Teamwork 的行为与提示词已按反重力本地实现重写，见 [antigravity-analysis.md](../antigravity-analysis.md)；当前架构见 [architecture.md](../architecture.md)。本文其他项目与处理建议只作背景调研。

> 调研时间：2026-12-29。目的：确认 `Rea1Felix/agy-skills` 是否仍代表最新官方定义，并补充 Teamwork 的同类开源实现。

## 1. 一手来源：本机官方安装

本机已安装 **Antigravity**（`C:\Users\weyoungli\AppData\Local\Programs\Antigravity`，应用版本 `44.9.1`，`app.asar` 内 `package.json` 为 `antigravity@2.35.0`）。官方真正的 agent 逻辑不在 Electron 外壳里，而在 `resources\bin\language_server.exe`。我直接从该二进制提取了内置提示词与角色描述（只读，未修改任何文件）。

另外官方内置 skills 在 `C:\Users\weyoungli\.gemini\antigravity\builtin\skills\`，其中与多智能体相关的是：

- `native_swarm/SKILL.md` —— **官方 `/swarm` 协调者提示词**（新的协作面板版本，使用 `swarm` / `post_message` / `read_board` / `swarm_wait` 四个工具、`narrator`、`monitor` 看门狗、`channel`、`fork`、`workspace: share/branch/inherit`）。
- `swarm_monitor/SKILL.md` —— 官方内置 swarm 看门狗提示词。
- `swarm_narrator/SKILL.md` —— 官方内置 swarm 解说员提示词。
- `swarm_pane/SKILL.md`、`run-workflow/SKILL.md` 等。

## 2. `agy-skills` 与官方最新版的关键差异（已证实）

| 项 | `Rea1Felix/agy-skills`（社区还原） | 官方 2.35.x（从 `language_server.exe` 提取） |
|---|---|---|
| Boost 路由入口 | 主 orchestrator 调 `boost_deep_coder` / `boost_deep_investigator` | **`invoke_subagent(TypeName='DeepCoder')` / `('DeepInvestigator')`**；官方原文："Use DeepCoder … for coding tasks; Use DeepInvestigator … for investigation tasks. (Note: DeepCoder and DeepInvestigator are hidden from the subagents list but are fully available to be invoked via `invoke_subagent`.)" |
| Boost 角色定位 | boost_worker_l0 等 | 官方原文：DeepCoder = "DeepCoder Layer 0 coding worker that implements initial solutions from scratch."；改进 worker = "DeepCoder improvement coding worker that breaks and fixes prior implementations."；DeepInvestigator = "DeepInvestigator investigation coordinator that executes iterative investigation pipelines." |
| Succession 阈值 | **16** spawns | **32** spawns（原文："Your cumulative sub-agent spawn count ≥ 32"），且"所有子代理都已完成"两个条件同时满足才触发；另可在上下文过大时触发；需维护 `## Succession Status`（Spawn count: [N] / 32、Pending subagents）。原文还说子编排者不在此检查内，交接时要把 successor 的 conversation ID 发给仍在运行的子编排者。 |
| Teamwork 团队角色 | 9 个（Sentinel/Orchestrator/Explorer/Worker/Reviewer×2/Challenger×2/Auditor/Success Auditor） | 官方角色表更大：`teamwork_orchestrator`、`teamwork_worker`、`teamwork_explorer`、`teamwork_critic_orchestrator`、`teamwork_challenger`、`teamwork_auditor`、`teamwork_victory_auditor`、`teamwork_conductor`、`pipeline_conductor`、`swarm_orchestrator`、`teamwork_replanner`、`teamwork_solver`、`teamwork_referee`、`teamwork_curator`、`teamwork_ingestor`、`teamwork_synthesizer`、`teamwork_formalizer`、`teamwork_outliner`、`teamwork_planner`、`teamwork_checker`、`teamwork_patcher`、`teamwork_test_writer`、`teamwork_implementer`、`teamwork_follower` 等 |
| Teamwork 最终审计 | "Success Auditor" 三阶段 | 官方仍是 **Victory Auditor**（`teamwork_victory_auditor`），原文："Independent post-victory auditor. Spawned by the Sentinel when the team claims project completion. Conducts a 3-phase audit (timeline, cheating detection, independent test execution) with zero shared context from the implementation swarm. Reports a structured verdict." |
| Teamwork 提醒（官方内置） | 无 | 官方 `## Teamwork Reminder`："**Waiting**: A reply from the relay agent may take hours; that is normal, not a stall. **Files**: Keep only `prompt_draft.md`: no `progress.md` or `BRIEFING.md`, and no handoff report." —— 说明最新官方 teamwork 只保留 `prompt_draft.md` 一个文件，不再要求大量中间文档 |
| Boost 改进轮报告 | 5 段（Skepticism Disclaimer / What I changed / Why / Verification Record / Known Issues / Untested Edge Cases） | 官方 5 段有所不同：`> [!WARNING] **Skepticism Disclaimer**`、`## 1. What the prior attempt got wrong`、`## 2. What I changed`、`## 3. Verification Record`（区分 Deep/Shallow/Unverified）、`## 4. Known Issues`（Fatal Functional Bug / Shallow Verification / Minor Robustness Risk 前缀）、`## 5. Remaining risk & next step`；并明确"No Interim Updates"、"call send_message exactly once at end" |
| 官方 Pipeline 概念 | 无 | 官方有一套 **Pipeline**（`pipeline_conductor` → `swarm_orchestrator` → Synthesizer 写 `stage_artifact_<stage>_<task>.md`，进度文件 `.pipeline_progress_<task>.md` / `.swarm_blackboard_<task>.md`，模板含 `loop_to` / `max_loops` / `termination` / `delivery`）；还有 `stage_artifact`、`swarm_blackboard` 约定 |
| 「/boost」命令开关 | 无 | 官方二进制存在 `boost_command_disabled` 字段（计划/开关控制，说明 /boost 可被禁用） |

结论：**`agy-skills` 确实不是最新版**，其角色划分与 Succession 阈值、报告模板均与官方二进制内置文本有差异。但它的**整体流程形状**（Boost 三阶段、Teamwork 访谈→批准→里程碑→门禁→继任者→终局审计）与官方一致，仍是可用的结构蓝本。官方团队角色明显更多（含 Conductor、Synthesizer、Referee、Curator、Replanner、Formalizer 等），说明官方 Teamwork 已演进成一个**流水线/多拓扑引擎**，不只是单一协作模式。

## 3. 处理建议（写入我们的规格修订）

1. **以官方为准的修正**：
   - Succession 阈值默认改为 **32**（可配置），保留"阈值 + 所有子代理完成"双条件，并加入"上下文过大时提前触发"选项。
   - Boost 改进轮报告模板改为官方 5 段格式（What the prior attempt got wrong / What I changed / Verification Record 三段式 / Known Issues 带前缀 / Remaining risk & next step），并要求"无中途更新、结束时一次呈报"。
   - 官方内置 `Teamwork Reminder` 只保留 `prompt_draft.md`：我们的 `.agents/teamwork/` 产物总线**改为可选**（默认仍写以利恢复，但不再要求模型生成大量文档）；或者按官方收敛为仅 `prompt_draft.md` + 必要的进度日志由插件引擎自己写。
   - 角色命名对齐官方的 `teamwork_critic_orchestrator`、`teamwork_victory_auditor` 等，并支持更多角色作为后续扩展。
2. **保留的社区/工程增强**（明确标注来源）：
   - `agy-skills` 的 9 步访谈清单与 `prompt_draft.md` 模板（官方仍有 `prompt_draft.md`，说明该概念一致）。
   - `OpenCode-Team` 的运行时代码纪律（DAG 引擎、哈希链事件日志、证据必须含真实 `exitCode` 与 `stdoutSha256`）。
   - 官方不公开的 CLI 行为（例如我们之前验证过 Succession 触发时机、检查 spawn 次数）。
3. **不从二进制复制大段专有提示词**：官方内置提示词是 Google 的专有文本，我们只把**行为规则**转写为自有措辞（已有 `src/prompts/roles.js` 是 MIT 社区版改写）；后续若有规则更新，以"行为等价、措辞自有"方式实现，并在 `THIRD_PARTY_NOTICES.md` 注明"基于公开文档与本机安装内置文本的行为观察"。

## 4. 更多 Teamwork 同类项目（本轮新查）

| 项目 | 许可 | 与 Teamwork 的关系 | 可取之处 |
|---|---|---|---|
| [sorcnr/opencode-teamwork-v2](https://github.com/sorcnr/opencode-teamwork-v2) | MIT（保留 aditya0si 原声明） | 上一轮 `OpenCode-Team` 的 **OpenCode V2 原生移植**，11 agents（新增 `team/security-auditor`），7 命令。README 明确称是 `opencode-teamwork` 的 V2 版本 | 运行时代码更成熟：DAG 状态机（pending→worker_active→worker_done→verifier_active→verified_pass/failed/blocked）、`teamwork_next` 拓扑调度、`teamwork_cost` 按真实 session tree 计费、`teamwork_security_audit` 合并前安全门、out-of-repo worktree、`session.context` 注入活跃 run 状态与 pitfalls、`permission.evaluate` 代码级只读强制；**工作树在仓库外**（`../.teamwork-worktrees/<session>`） |
| [wanglongan587/teamwork-engine](https://github.com/wanglongan587/teamwork-engine) | 待核实（文件） | **直接以官方 /teamwork 为蓝本的跨 agent Python 引擎**：thin Sentinel + fresh Python orchestrators per milestone、隔离 git worktree、SHA-256 锁定的 `REQUEST.md`、严格文件所有权、确定性命令证据、Critic+Challenger+Auditor+Success Auditor 四门 | 8 角色（explorer/planner/orchestrator/worker/critic/challenger/auditor/success_auditor）；**每个里程碑新起一个 orchestrator（真正的 fresh context）**；每里程碑有 `ESCALATED`/`MILESTONE_PASSED` 人工门；支持 Antigravity `run_workflow`、Claude Code、Codex 混合后端；`amend` 受控修改已冻结需求；绝不 auto-merge/push/delete |
| [jk-cmd-projects/claude-dev-env 的 e-teamwork](https://github.com/jl-cmd-projects/claude-dev-env/blob/main/packages/claude-dev-env/.agents/skills/e-teamwork/SKILL.md) | 待核实 | 面向 Claude Code 的 Teamwork 移植：Sentinel 负责访谈→记录 brief→`request.md`→起团队→转播进度→派 Success Auditor；支持 `[skip-interview]`、`do not block` 默认假设路径 | Orchestrator 与 Worker 作为**可见会话**（可打开、可发消息）；Explorer/Critic/Challenger/Auditor 作为后台子代理；**有一个独立的 "Verifier-Challenger" gate** 与 Success Auditor；访谈里要求把用户"不能用的捷径"映射为 Assumptions |
| [kaankimyager/antigravity-xteam](https://github.com/kaankimyager/antigravity-xteam) | MIT | Antigravity 专用、配额感知的多模型编排 skill（非 Teamwork 复刻，是同类编排思路） | **0-Token Static Gate**：在调用任何 LLM reviewer 之前先跑 build/typecheck/lint/test；按配额窗口分模型池（5h/周/组合池）；2 轮 circuit breaker 后升级；短会话热换模型、长会话摘要后重启；严格文件所有权与 build 锁；daemon 清理 |
| [Rea1Felix/agy-skills](https://github.com/Rea1Felix/agy-skills) | MIT | 上一轮的 Boost/Teamwork 还原（较旧版本） | 详见 §2 差异；仍可作访谈清单与报告结构的参考 |
| [Twitech-LAB/devchain](https://github.com/TwiTech-LAB/devchain) | 待核实 | "Run AI coding teams in parallel on your machine. Local-first orchestration for Claude Code, Codex, OpenCode, Antigravity, GitHub Copilot, Devin" | 本机并行多 agent 团队编排，与 Teamwork 目标重叠，可作观测面参考 |
| [h3ndric/SWE-Orchestrator-Skills](https://github.com/h3ndric/SWE-Orchestrator-Skills/) | 待核实 | "SWE Orchestrator Skills: hire an AI engineering team" | 软件工程编排技能集，可作补充 |

## 5. 下一步建议

1. 先做两件低风险同步（改 `src/kernel/teamwork.mjs` 默认策略 + `src/prompts/roles.js` 报告模板），并跑现有测试。
2. 评估是否要在我们的 S2 驱动中引入 `teamwork-engine` 的两个优秀点：
   - 里程碑级 **PLAN 审批门**（Phase 1.5）+ 每里程碑结束人工门（我们当前默认是自动过门，应做成可配 `reviewGate: human|auto`）；
   - `SHA-256 锁定 REQUEST.md` 与 `amend` 受控修订（我们已有冻结文件哈希基础）。
3. 参考 `opencode-teamwork-v2` 的 `permission.evaluate` 运行时只读强制与 `teamwork_security_audit` 合并前安全门（当前 DSH `worktrees` 未挂载，实现需先接入）。
4. 若你想要最接近官方的提示词，我们可以在本机从 `language_server.exe` 抽取更多官方内置角色文本做**内部对照材料**（不打包进开源代码），但开源发布仍需用自有措辞。

## 6. 采纳结果（2026-12-29 晚）

- 已按官方 2.35.x 行为对齐：Succession 阈值 32（并可配置）、Boost 改进轮官方 5 段报告、`teamwork_victory_auditor` 三阶段提示词、`artifactMode: full|minimal` 字段、角色名 `teamwork_*`。
- 已采纳的工程实践：`teamwork-engine` 的 `amend`、`reviewGate: human|auto`、里程碑人工门、不自动合并；`OpenCode-Team` 的 `cmd + exitCode + stdoutSha256` 证据格式与哈希链；`opencode-teamwork-v2` 的仓库外 worktree 思路与只读强制（改用 DSH `tools.restrict`/`tools.guard`）。
- Teamwork 隔离最终选择**仅 Git worktree**（自建 `git worktree add`），原复制副本方案已删除，当前生命周期见 [worktree-isolation.md](../worktree-isolation.md)。
- 未采纳：83 个 `teamwork_*` 角色、Pipeline/Swarm/Conductor 多拓扑、`teamwork-cost`、SQLite/outbox、配额感知模型池；canary 与树摘要失效也未实现。
- 当前架构与逐部分来源见 [architecture.md](../architecture.md)。
