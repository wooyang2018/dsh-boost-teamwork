# 反重力（Antigravity）Boost / Teamwork 实现解析

- 日期：2026-12-30
- 对象：本机安装的 Antigravity 2.35.0（`C:\Users\weyoungli\AppData\Local\Programs\Antigravity\resources\bin\language_server.exe`，256,059,616 字节，SHA-256 `4983d9bd…`，与 [archive/antigravity-sync-2026-12-24.md](archive/antigravity-sync-2026-12-24.md) 记录一致）
- 方法：只读提取 binary 中的内置提示词字符串（脚本在 `tools/extract-antigravity.mjs` 与 `.tmp/`，原始文本不入库），按角色与流程手工整理。下面**不是**官方原文，而是对其行为与结构的自有措辞转述；个别角色（如 Layer 0 编码 worker）的完整提示词在 binary 中并非连续字符串，只能从角色描述、调度模板与报告模板推断其行为。

## 1. Boost 的实际实现

### 1.1 入口：Solo 还是 Delegation

主对话里的 orchestrator 收到每个请求先二选一：

- **Solo**：简单任务，或既非编码也非调查的任务。
- **Delegation**：**Coding** → `DeepCoder`；**Investigation** → `DeepInvestigator`。二者通过 `invoke_subagent(TypeName=..., Workspace='inherit')` 拉起，对用户可见的子代理列表隐藏。

### 1.2 Delegation Routine：先派工，后验收

- **No Pre-work**：派发第一个子代理之前，不做独立的研究、规划、探索或编辑；主代理只负责路由。
- 按 Prompt Template 组织初始 prompt：把用户的任务**原文**放入 `<original_task>`，不改写、不注入自己的设计。
- 子代理返回后主代理要**独立快速验证**：是否覆盖完整范围？有遗漏或只做了部分的需求吗？抽查代码找明显问题；不能只读报告就接受。
- 失败处理：任一子代理失败时向父代理发送 “DeepCoder pipeline failed / DeepInvestigator pipeline failed + 错误详情”。
- **后续轮次**：父代理发来追补任务时，从 Step 1 起跑一条**全新 pipeline**，用新 worker，并完整使用父代理的整条消息原文。

### 1.3 DeepCoder：pipeline coordinator 只做调度

`DeepCoder` 本身是一个 **pipeline coordinator**，不写代码，只依次拉起：

1. **Layer 0 coding worker**（从零实现初始方案）：传原文 `<original_task>`，等完整报告。
2. **Improvement worker**（改进/加固）：传原文 `<original_task>` + 上一个 worker 的**完整报告原文** `<prior_attempt>`，并保留审阅要求。
3. 改进 worker 返回后，向父代理发送 “DeepCoder pipeline completed” + **完整 worker 报告原文** + “请审阅改动、对照每个需求、必要时继续迭代”的提示。

### 1.4 DeepCoder 改进 worker（对抗式加固）

- 前提：上一个 worker 的改动已在工作区，报告在 `<prior_attempt>`。
- **Step 1 先独立理解任务**：在采纳 `prior_attempt` 的框架之前，先读原始任务、相关规范与目标源码，自己列需求、不变量与交付物清单。
- **Step 2 打破先前尝试**：对照清单审查 diff/status 和新测试；攻击报告里列出的每个已知问题与未测边界；写并运行具体的对抗/边界测试（竞态、畸形输入、NaN/零边界、部分失败），暴露真实缺陷。
- **Step 3 修复并加固**：修复每个真实 bug、规范偏差、回归或弱断言；冻结文件保持字节一致；清理授权路径之外的草稿。
- **Step 4 端到端复验**：在最终树上重新运行规范测试，记录真实命令与退出码。
- **报告格式**（无中途进度、结束时一次发送）：Skepticism Disclaimer（诚实的一句话置信度）→ What the prior attempt got wrong（按 input → expected → actual → root cause，或以证据证明无误）→ What I changed → Verification Record（Deep/Shallow/Unverified）→ Known Issues（带 Fatal Functional Bug / Shallow Verification / Minor Robustness Risk 前缀）→ Remaining risk & next step。

### 1.5 DeepInvestigator：调查 → 证伪/补全

- Coordinator 先派 investigation worker（只读调查），再派 improvement/falsifier worker（带原文问题 + 完整先前报告），最后回传 “DeepInvestigator pipeline completed” + 完整最终报告原文，并提示父代理逐点核对是否回答了问题的每一部分。
- **Investigation worker**：只读调查，不改仓库；可形成竞争假设；通过入口、调用链、状态迁移与实际命令证明或证伪，附精确 file:line 与运行输出；区分已证明与推断；报告含 Executive verdict / Detailed findings / Empirical reproduction / Recommended fixes & trade-offs / Remaining questions & gaps。
- **Improvement/falsifier worker** 四步：① 先独立理解问题再看 `prior_attempt`，把先前报告当作待检验假设；② 质疑先前结论：重读所引代码路径，检查文件路径、行号与片段是否真实、是否支持其说法，攻击 “Remaining questions & gaps”，找替代解释、遗漏调用点、未追踪路径与逻辑跳跃；每个问题记录 claim → 引用的证据 → 代码实际显示 → 修正后的结论；③ 补缺口、纠正错误，追踪先前没走的路径；④ 综合出统一、带引用的答案，诚实报告不确定性。

## 2. Teamwork 的实际实现

### 2.1 Project Sentinel：4 件事

1. 把请求原文记入状态目录的 `ORIGINAL_REQUEST.md`（追加式）。
2. 监控并汇报进度（轻量）。
3. **路由**：按 Routing Decision Table 选择一个执行路径并启动对应 agent。
4. **完成验证**：按各路径的规则核实完成；**未经核实绝不报告完成**。

### 2.2 Task Interview 与参数

- 未跳过访谈时，Sentinel 的第一件事是派出 `teamwork_interviewer` 并作为 relay 把问题/草案**原样**转给用户，等待答复（可能很久）。
- 只有 `Approved task prompt:` 消息（或访谈草案的 `BEGIN PROMPT`…`END PROMPT` 之间的文本）才算批准；批准前不派发任何其他 agent。
- 参数：只认请求开头方括号里的已知名字，目前是 `[skip-interview]`（跳过访谈直接执行）。未知名字忽略并告知。

### 2.3 路由表

| 路径 | 目标 agent | 触发信号 |
|---|---|---|
| Document Review | `teamwork_document` | 用户给了文档并要求评审 |
| Formal Math / Lean 4 | `teamwork_lean` | 明确要求在 Lean 4 中证明/检查 |
| Math / Proof（Large Team） | `teamwork_proof` | 数学/证明且明确要求超大规模团队 |
| Math / Proof | `teamwork_pipeline` | 自然语言数学求解或非形式证明 |
| Codebase Optimization | `teamwork_optimizer` | 已有可运行 benchmark 的量化指标优化 |
| **General** | **`teamwork_orchestrator`** | **其余全部（SWE、重构、研究、运维）** |

旧的 `teamwork_swe`（SWE Light）与 `teamwork_legacy_orchestrator`（SWE Project）只在用户明确点名时使用，不再主动选择。模棱两可时选 General。

### 2.4 完成验证（关键差异）

- **General（`teamwork_orchestrator`）由它自己的 Gate 1（以及运行时的 Gate 2）验证，Sentinel 不再另派 victory auditor**，直接汇报该结果。
- 只有其它路径（legacy SWE、optimizer、document 等）才会派 `teamwork_victory_auditor`（各有对应的专项审计者），且必须有 `VICTORY CONFIRMED` 才能报告完成；`VICTORY REJECTED` 时把完整审计报告转给原 agent 继续修复，再做新一轮审计。
- 中途暂停（等待用户输入）不得派审计、不得清理，直接转述问题；非胜利的终止（未完成、穷尽预算、放弃）不得报告完成，如实转述。

### 2.5 Interviewer 的 Prompt Crafting

核心原则：**说清要什么、不规定怎么做**；每条需求都要有独立于实现者自评的客观验证；验收标准是防止自证“做完了”的护栏；需求最小化（用户关心的才写）。选项不附加任何要求。

九个步骤（摘要）：
1. **引出想法**：做什么、为什么（showcase / production / eval / exploration）、给谁用；1–2 句。
2. **找歧义**：只问影响范围或验证的决策（规模、硬技术约束、基础设施、质量档位、完整性、验证资源），提供具体选项（含让团队决定）。
3. **完整性模式**：不让用户选模式名，而是问“团队**不得**做什么”（复制开源核心代码 / 用预构建核心库 / 委托外部脚本 / 实现前读测试源码 / 都不限）；按禁止项映射 development / demo / benchmark；“from scratch” 至少 demo，且禁止委托则 benchmark；草稿写明 `Integrity mode:` 与 `The team must NOT:`。
4. **需求**：R1..R5，每块 1–3 句，只写用户表达过的需求；许可/非目标不是需求，禁止项是约束。
5. **验证设计**：能程序化验证的用测试/基准/指标脚本，否则用带具体 rubric 的独立评审；询问已有测试、脚本、评估指南，写入 `## Verification Resources`。
6–8. 工作目录（只有用户给了才写）、团队规模/opt-in（只在用户明确要求时写进开头）、跳过访谈时从用户原文构造最小 prompt。
9. **组装与校验**：模板为开头 1–2 句 + 可选 `Working directory:` + `Integrity mode:` + 可选 `The team must NOT:` + `## Requirements`（`### R1.` 等）+ `## Acceptance Criteria`（复选框式客观条件）；校验每条需求/判据都能追溯到用户原文或回答、没有实现提示、每条判据客观可检、不会让熟练工程师觉得受限、实现者无法轻易自证半成品。

反模式：只给文件路径不给 prompt 全文；未获明确批准就结束（跳过访谈除外）；迭代时丢失草稿；把触碰含义的修改称为“只改措辞”；默认加实现提示。

### 2.6 Orchestrator 的 SWE Team Loop（核心）

- 只指挥，不写产品/测试代码，只写状态 `.md`；**以独立测试证据而非 worker 自述作为完成门**。
- **按任务规模伸缩**：单文件小修只配一个小里程碑 + implementer + test writer；多模块/绿地/横切任务才拆多个独占文件的里程碑。
- **3 阶段循环，最多 32 轮修复迭代，否则报告 BLOCKED**：
  1. **Spec**：写/复用 `ORIGINAL_REQUEST.md`，由 `teamwork_spec_miner` 产出 `SPEC.md`；随后派**全新** `teamwork_spec_reviewer` 独立审计 `SPEC.md`（只读，不改），有可行动缺口则让 spec miner 精准修订。
  2. **Milestones & Acceptance Tests**：`teamwork_implementer` 并行做互不重叠文件的里程碑（重叠则串行）；`teamwork_test_writer` 同时建设黑盒验收测试，入口落地后持续补齐；确认快速集成构建/smoke。
  3. **并行 Gate 1 与 Gate 2**：
     - **Gate 1**：`teamwork_test_writer` 运行完整规范 build/test/benchmark，结果写入 `GATE_RESULT.md`，由 orchestrator 直接读取。
     - **Gate 2**：按改动代码量分片——约每 500 KB 被审代码配 N=ceil(…/500) 个 reviewer 分片，再按约 1:2 配 ceil(N*0.5) 个（至少 1 个）challenger 分片；按子系统切分覆盖改动文件及受影响的调用者/接口。计时基准与重压力测试错开运行。
- **修复路由**：把可复现 bug 固化为回归测试，按文件所有权把修复派给对应专家；改完必须干净构建并在**同一最终树**上重新通过两道门；`PEERS.md` 记录活跃 worker 与所属文件；不轮询子代理，被动等待回复。
- 状态文件：`ORIGINAL_REQUEST.md`、`SPEC.md`、`PEERS.md`、`GATE_RESULT.md` 放在状态目录（官方默认在应用数据目录的 scratch/teamwork/<run_id>/.agents/teamwork/），不放进工作区源码；临时脚本在独立 scratch，报告可写 `messages/<id>/`。

### 2.7 Teamwork 角色要点

- **Spec miner**：读 `ORIGINAL_REQUEST.md`、仓库、文档与测试/基准，写 `SPEC.md`（需求、验收判据、接口、约束、基线状态），不实现。
- **Spec reviewer**：全新上下文，只读审计 `SPEC.md` 对照 `ORIGINAL_REQUEST.md` 与仓库，不改文件，提出缺口/兼容性破坏/不可验证项/未请求范围。
- **Implementer（worker）**：只改分配给自己的文件与范围；不动验收/端到端测试、基准或容差；遵守 `ORIGINAL_REQUEST.md` 与现有接口（其优先于 `SPEC.md`）；修同类缺陷而非单点补丁；真实实现、不特判测试；先简述计划，再实现，再给带真实命令证据的简短总结。
- **Test writer（tester/qa）**：拥有黑盒验收/回归测试，"评估标尺独立于实现"；不改产品代码；随入口与 bug 复现落地扩充测试；**Gate 1 运行时编辑任何文件都不允许**，只运行完整规范 build/test/benchmark 并记录结果。
- **Reviewer**：独立、基于证据的质量评审：正确性、逻辑完整性、质量、风险（含依赖与调用者覆盖度）；先独立阅读，再验证关键声明，看覆盖缺口，不确定处先问而不是凭空拒绝；报告 Critical/Major/Minor 的 what/where(why)/suggestion、已验证声明、覆盖缺口、未验证项。
- **Challenger（critic）**：对抗式，主动找失败模式：坏输入、未验证假设、未处理错误路径、超时/配额/内存压力；用具体探针与复现证据说话。
- **Explorer（read-only）**：只读调查；定问题边界、从入口出发追踪调用链；可提出补丁/替换文件/片段建议；报告带 path:line 引用。
- **Auditor / Victory Auditor**：`victory_auditor` 与实现团队**零共享上下文**，"Trust NOTHING on disk; verify EVERYTHING yourself"；读 `ORIGINAL_REQUEST.md`；三阶段：**A 时间线与来源审计**（需求→实现/测试覆盖追溯，找出缺失/遗漏），**B 完整性检查**（范围/所有权、完整性模式、禁止捷径、证据一致性；任何一项失败即 VICTORY REJECTED），**C 独立执行测试**（自己跑规范 build/test/benchmark，与团队声称的分数/计数比对，任何不符即 VICTORY REJECTED）；结论 `VICTORY CONFIRMED` 或 `VICTORY REJECTED`。
- **Succession**（出现在 orchestrator/pipeline 提示词中）：spawn 计数达到 32 且所有已派子代理都已交付时才触发；上下文过大可提前触发；子编排者不计入该检查，交接需把后继会话 ID 告知仍在运行的子编排者。

## 3. 我们的采用与适配

| 官方机制 | 本插件如何采用 | 备注 |
|---|---|---|
| Boost Solo/Delegation 与 No Pre-work | 采用；`/boost` 的 lead 调 `bt_boost_triage` 路由后 host 派发 worker | 与官方一致 |
| DeepCoder coordinator 调度 worker → improvement worker → 回传完整报告 | 采用其行为：host 充当 coordinator，按状态依次激活 worker/improvement worker，并唤醒 lead 复核 | 官方 coordinator 自己 spawn 子代理；DSH 子代理有深度上限，故由宿主扁平调度（见 §4） |
| Improvement worker 四步 + 五段报告 + 无中途更新 | 采用，重写 `BOOST.improvementWorker` 等提示词 | — |
| DeepInvestigator 调查 → 证伪/补全 | 采用，重写 investigator/falsifier 提示词 | — |
| Teamwork Sentinel 4 件事 + 先访谈 + 批准后才派工 | 采用，重写 sentinel/interviewer 提示词；host 仍保留自己的状态机 | 官方路由表的多条路径（Lean/Proof/Optimization/Document）不在本 host 范围 |
| Interviewer 九步 Prompt Crafting（what/how、验证、验收判据、最小需求、禁止项映射完整性模式、R1..、跳过访谈） | 采用，重写 interviewer 提示词；host 用 `bt_teamwork_draft` 提交，用户在对话卡片/面板上批准 | 官方写入 `prompt_draft.md`；我们用工具提交并在 run 状态中保存 `promptDraft` |
| Orchestrator 3 阶段 SWE 循环（Spec → Implement/Test → 并行 Gate 1/2），≤32 轮修复 | 采用其行为并写入 orchestrator 提示词；host 当前用里程碑 DAG 驱动（orchestrator 返回计划 JSON，host 依次激活 worker、门禁） | 见 §4 的扁平化说明 |
| Gate 1 = test writer 跑规范 build/test 写 `GATE_RESULT.md`；Gate 2 = reviewer 分片 + challenger 分片 | **已接入**：`rolesForGate` 返回 `teamwork_test_writer` + `teamwork_reviewer` + `teamwork_challenger`（benchmark 为 2 reviewer + 1 challenger），门禁输出 JSON 裁决 | 分片仍按 `general`/`focused`/`benchmark` 固定档位，未按 500KB 动态计算 |
| Victory Auditor 三阶段、零共享上下文、VICTORY CONFIRMED/REJECTED | 已接入为**条件式终审**：`benchmark`/`demo`（或 `[victory=on]`）在最终树门禁通过后派发 `teamwork_victory_auditor`，要求账本命令证据；reject → final_repair → 重验 | `development` 默认不派发，与小任务上的 final gate 不重复；与官方 General 默认路径保持一致 |
| Spec miner / Spec reviewer 角色 | 已接入：多里程碑计划或 `benchmark`（或 `[spec=on]`）下，宿主先落盘 ORIGINAL_REQUEST.md，specMiner 写 SPEC.md，全新只读 specReviewer 评审，通过后 orchestrator 据 SPEC 重新提交计划 | `[spec=off]` 可关闭；`maxSpecRounds` 默认 2，耗尽进人工门 |
| amend / reviewGate / protected-tests / 终审预算（早期非官方机制） | 不属于官方 General 流程，已退役：`contract.js` 删除，`amend`、`reviewGate`、`milestone_human_gate`、`protected_*`、`final_audit` 事件与配置全部移除 | 对应测试同步更新 |
| 报告格式（Skepticism Disclaimer 五段） | 写入 Boost 改进/调查提示词；gate/plan 角色额外提交宿主可校验的结构化 JSON 报告 | 当前通过 `bt_submit_report` 提交，工具不可用时才接受唯一 `bt-report` 围栏；不再从普通摘要里猜 JSON |

## 4. 与官方的结构性差异（DSH 适配）

1. **扁平调度 vs 嵌套编排**：官方 DeepCoder coordinator 自己 `invoke_subagent` 起 worker，Teamwork orchestrator 自己起 spec/implement/test/reviewer 等子代理；DSH 对子代理有最大深度限制（默认 1），本插件因此把“编排”上移到 host：lead 或 host 引擎作为 driver，直接激活扁平的子代理。提示词随之写成“对 host 的一次派发如何回应”，并明确 orchestrator 输出 JSON 计划、门禁输出 JSON 裁决。
2. **隔离**：官方默认 `Workspace='inherit'` 共享工作区（只在需要时用 branch/share）；本插件 Teamwork 按要求改为**仅 Git worktree**（分支 + 仓库外检出），Boost 仍共享工作区。
3. **状态与恢复**：官方靠 `ORIGINAL_REQUEST.md`、`BRIEFING.md`、`progress.md` 等文件与对话历史；本插件额外有每 run 的 JSONL 哈希链日志、纯函数状态机与重启回放（DSH 宿主侧的持久化选择）。
4. **范围收敛**：官方 Teamwork 有 6 条路由、大量 `teamwork_*` 角色与 Pipeline/Swarm；本插件只实现 General 类的编码/研究/运维工作（以及用于质量分层的 focused 路径），不实现 Lean 4 形式化、数学证明、文档评审、代码库优化与多拓扑 Pipeline。
5. **终局复核**：General 路径由 Gate 1（test writer）与 Gate 2（reviewer + challenger）验收；本插件在完成前增加最终树全量门禁，并在 `benchmark`/`demo`（或 `[victory=on]`）时派发零信任 `victoryAuditor` 做需求矩阵、完整性与独立复跑审计；`development` 默认跳过，`auditor`/`sentinel`/`explorer` 等不可达蓝图已删除。
6. **退役机制**：早期从外部项目借鉴的 `amend`、`reviewGate`、`protected-tests`/三态裁决、终审预算已整体移除，Teamwork 只保留官方核心循环。

## 5. 来源说明

- 官方行为：Antigravity 公开文档与本机安装 `language_server.exe` 的内置提示词字符串（只读提取；原始文本保存在本地 `.tmp/`，已 gitignore，不进入仓库）。
- 本插件提示词：`src/prompts/roles.js`，按上述行为重写，措辞自有；早期版本曾改编自 MIT 的 `Rea1Felix/agy-skills`，已在本轮替换，历史声明保留在 `THIRD_PARTY_NOTICES.md`。
- 本文只做解析与对照，不复制官方专有文本。
