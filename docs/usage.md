# Boost + Teamwork 使用参考

本页是安装后的使用参考：命令、可选参数、交互界面、模型工具与限制。安装步骤见 [installation.md](installation.md)，实现结构和设计取舍见 [architecture.md](architecture.md)。

## 命令

- `/boost <任务>` — 从当前对话立刻开始高强度迭代推理（实现 / 调查两种管路）。
- `/teamwork <目标>` — 先访谈并生成可审阅的规格草案，**由用户在对话卡片上点击批准**后在独立 Git worktree 内按里程碑执行，每个里程碑由独立门禁验收，全部里程碑通过后还会对**最终树**再跑一次 Gate 1（构建/测试）与 Gate 2（评审/挑战），最终树门禁通过才完成。

## 可选参数（/teamwork）

- `[skip-interview]`：已有完整规格时跳过访谈，Host 直接创建 worktree 并自动开始。
- `[mode=development|demo|benchmark]`：完整性档位。
- `[path=general|focused]`：团队拓扑。
- `[spec=on|off]`：是否运行 Spec 阶段（specMiner 写 `SPEC.md` → 独立只读 specReviewer 评审 → orchestrator 据此重新提交计划）。默认 `auto`：仅多里程碑计划或 `benchmark` 模式启用；`on` 强制开启，`off` 关闭。
- `[victory=on|off]`：是否在最终树门禁通过后运行零信任 Victory Auditor（需求矩阵 + 完整性/来源审计 + 独立复跑命令）。默认 `auto`：仅 `benchmark`/`demo` 启用；`on` 强制开启，`off` 关闭。`development` 默认跳过。

## 交互界面

- **会话内运行条**（输入框上方）：只显示当前会话的一条上下文指针。有需要你处理的事项时显示最新一项（包括已完成但等待合并/清理的运行）和其余待处理数量；否则最多显示一条运行中进度。运行条只有「查看」入口，不承载动作、时间线或展开控件。
- **决策卡**：Teamwork 草案批准、worker 失败重试、返工耗尽后的里程碑重试/终止，以及 Boost 的人工门（继续改进 / 接受 / 终止）。
- **侧栏「Boost + Teamwork」运行工作台**：使用单色双路汇合图标；分组严格互斥为「待我处理 / 进行中 / 已结束」。列表行只显示标题、模式、attention 标题或进度、相对时间，点击后进入详情；行内不提供动作按钮。详情采用摘要优先：顶部是状态/attention 与关键事实（Boost 路由/轮次/预算；Teamwork 里程碑/预算/分支/已通过的最终门禁）；时间线、Boost 尝试记录与 Lead 验证、Teamwork 里程碑与门禁、逐门禁的发现/证据、规格草案和运行信息均可展开/收起，待批准草案默认展开。详情仍可打开来源会话并执行当前可用动作。
- **完成后交付**：Teamwork run 达到 `completed` 后，运行详情/Action Card 提供 `mergeWorktree`（合并到创建时的基线分支）与 `cleanupWorktree`（合并后移除 worktree 并安全删除已合并分支）。两者都是显式用户动作；冲突自动中止、不残留半合并状态；从不 push；清理只用 `git branch -d`，未合并或脏工作树拒绝清理。

## 模型工具

- `bt_status`：查看当前会话的编排状态。
- `bt_boost_triage`：Lead 选择 Boost 路由（solo / coder / investigator）。
- `bt_boost_verify`：Lead 对 Boost 报告的验证裁决（pass / revise / reject）。
- `bt_teamwork_draft`：提交或更新 Phase 1 规格草案；返回 `promptDraftHash`，Lead 随后在回答末尾输出原生 `action-card` 块，由用户点击批准。
- `bt_submit_report`：Teamwork 编排派发的子代理（orchestrator 提交里程碑计划；test writer / reviewer / challenger 提交门禁裁决）用它提交结构化 JSON 报告。报告经宿主校验，不合法会被拒绝并返回错误供修正；缺报告或格式不合规**不会**被当作 pass，而是有限次重试后升级为人工门。仅当工具不可用时才退回到最终消息中唯一的 ```` ```bt-report ```` 围栏。
- `bt_run_command`：仅供活跃派发的 `teamwork_test_writer`、`teamwork_challenger`、`teamwork_victory_auditor` 调用，在 run 的 worktree 内执行命令（默认 300s 超时，可配 `gateCommandTimeoutMs`），由宿主写入命令证据账本并返回 `evidenceId`、退出码与输出摘要。`teamwork_test_writer` 与 `teamwork_victory_auditor` 的 `pass` 必须引用账本中 `exitCode=0` 且未超时的记录；普通 shell 自报的命令不能作为 pass 证据。

## 说明与限制

- 运行状态以插件自己的哈希链 journal（`$DSH_HOME/boost-teamwork/runs/<id>/journal.jsonl`）为真源；DSH 会话日志记录决策卡的用户动作，UI 的 RunView 是只读派生视图。
- 产物落盘：宿主在 worktree 的 `.agents/teamwork/`（已排除出 git，不入分支）写 `ORIGINAL_REQUEST.md`（goal 原文 + 已批准 promptDraft + integrity mode）；Spec 阶段由 specMiner 写 `SPEC.md`；所有 Teamwork 派发的上下文附带这两个路径。
- 只有用户在界面上的点击能触发批准/继续/接受/终止/重试类动作；模型不能调用这些操作。
- Teamwork 的工作区是 Git worktree，不自动合并或清理；`[skip-interview]` 也需要一个有效的 Git 仓库。
- 门禁由 Gate 1 的 `teamwork_test_writer` 与 Gate 2 的 `teamwork_reviewer`/`teamwork_challenger` 并行给出结构化裁决；全部里程碑通过后对最终树再跑一次同样的门禁。`benchmark`/`demo`（或 `[victory=on]`）在最终树门禁通过后由零信任 `victoryAuditor` 核对 ORIGINAL_REQUEST/SPEC 需求矩阵、审计完整性与来源、独立复跑规范命令；reject 会触发修复并重新经过最终树门禁与终审。
- 角色权限由宿主代码强制：reviewer 只读且禁止执行命令；test writer / challenger / falsifier 可以执行测试与探测命令但不得写文件或委派；验证类角色在门禁前后若跟踪文件发生改动，该门禁记为无效。受限角色在同步守卫不可用时拒绝启动。
- 预算：Teamwork 是 run 级最多 32 轮返工（可配置 `maxRepairRounds`）与 400 次激活；Boost 默认 12 次激活。触顶都会进入人工门（continue 会按步长追加预算，abort 终止），不会静默取消。
- 计划/门禁/最终门禁的结构化报告连续不合规超过 `maxContractRetries`（默认 2）会进入 `plan_contract_failed` / `gate_contract_failed` / `final_gate_contract_failed` 人工门；任何"无法推进"的状态会进入 `orchestrator_stalled` 人工门，不会静默卡住。
- `amend`、`reviewGate`、受保护测试与旧终审预算等非官方机制已退役；`sentinel`、`explorer`、`auditor` 等不可达提示词蓝图已删除。提示词清单只保留有真实调用点的角色：`interviewer`、`orchestrator`、`specMiner`、`specReviewer`、`worker`、`reviewer`、`challenger`、`testWriter`、`victoryAuditor`（以及 Boost 的活跃提示词）。
