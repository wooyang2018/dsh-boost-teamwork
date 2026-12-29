# Boost + Teamwork 使用说明

## 命令

- `/boost <任务>` — 从当前对话立刻开始高强度迭代推理（实现 / 调查两种管路）。
- `/teamwork <目标>` — 先访谈并生成可审阅的规格草案，**由用户在对话卡片上点击批准**后在独立 Git worktree 内按里程碑执行，每个里程碑由独立门禁验收，全部完成后由独立终审复核。

## 可选参数（/teamwork）

- `[skip-interview]`：已有完整规格时跳过访谈，Host 直接创建 worktree 并自动开始。
- `[mode=development|demo|benchmark]`：完整性档位。
- `[path=general|focused]`：团队拓扑。

## 交互界面

- **会话内运行条**（输入框上方）：显示当前会话未结束的运行、进度、等待原因与动作。
- **决策卡**：Teamwork 草案批准、人工门（通过并继续 / 终止）、worker 失败重试、返工耗尽、受保护文件被改后重新校验、终审被拒/预算耗尽，以及 Boost 的人工门（继续改进 / 接受 / 终止）。
- **侧栏「Boost + Teamwork」面板**：等待我处理 / 进行中 / 已结束；详情可看时间线、里程碑、门禁 findings 与 evidence（命令、退出码、stdout 摘要）、预算与规格草案，并可打开来源会话。

## 模型工具

- `bt_status`：查看当前会话的编排状态。
- `bt_boost_triage`：Lead 选择 Boost 路由（solo / coder / investigator）。
- `bt_boost_verify`：Lead 对 Boost 报告的验证裁决（pass / revise / reject）。
- `bt_teamwork_draft`：提交或更新 Phase 1 规格草案；返回 `promptDraftHash`，Lead 随后在回答末尾输出原生 `action-card` 块，由用户点击批准。

## 说明与限制

- 运行状态以插件自己的哈希链 journal（`$DSH_HOME/boost-teamwork/runs/<id>/journal.jsonl`）为真源；DSH 会话日志记录决策卡的用户动作，UI 的 RunView 是只读派生视图。
- 只有用户在界面上的点击能触发批准/继续/接受/终止/重试类动作；模型不能调用这些操作。
- Teamwork 的工作区是 Git worktree，不自动合并或清理；`[skip-interview]` 也需要一个有效的 Git 仓库。
- 门禁的 findings/evidence 展示的是已记录的门禁数据；它不改变现有验收契约（证据校验是否接入以 kernel/engine 实现为准）。
