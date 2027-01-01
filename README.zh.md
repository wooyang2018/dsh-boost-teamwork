# Boost + Teamwork

[English](README.md) | [中文](README.zh.md)

Boost + Teamwork 是一个 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）插件，为对话增加两个编排命令：

- `/boost <任务>`：深度推理流水线（实现 → 对抗式改进 → 独立复核；实现与调查两种管路）。
- `/teamwork <目标>`：范围访谈（或 `[skip-interview]`）→ 可审阅的规格草案（由你在对话卡片上批准）→ 独立 Git worktree 内的里程碑执行 → 每个里程碑的独立门禁 → 最终树全量门禁 →（`benchmark`/`demo` 或 `[victory=on]`）零信任 Victory Auditor 终审 → 完成 → 你决定是否合并/清理 worktree。

插件坚持对话优先：通过输入框上方的精简运行指针、DSH 原生 Action Card 与侧栏 **Boost + Teamwork** 运行工作台呈现等待你的决策、进度与门禁证据。批准、继续/接受/终止、重试、合并、清理等用户专属动作不会暴露给模型。

## 快速开始

1. 安装插件（见[安装](#安装)）。
2. 在 Git 工作区的对话中运行 `/boost 修复失败的测试` 或 `/teamwork 添加一个小功能并补齐测试`。
3. `/teamwork` 会先访谈你，或让你在原生 Action Card 上批准规格草案。
4. 通过输入框上方的运行指针查看当前讨论，或打开侧栏 **Boost + Teamwork** 运行工作台；Teamwork 完成后用运行详情/卡片上的动作合并或清理 worktree。

![Teamwork 批准卡片与运行指针](https://raw.githubusercontent.com/wooyang2018/dsh-boost-teamwork/main/docs/screenshots/market-action-card-before.png)

## 安装

需要 `engines.dsh` 兼容 `>=0.4.0-rc.1 <0.4.1` 的 DeepSeek Harness（在 `0.4.0-rc.2` 上开发与验证）。插件没有 npm 运行时依赖，也不需要构建。`/teamwork` 还要求有效的 Git 仓库；两个命令都需要已配置的模型 provider。

### 从 DSH 插件界面或 CLI 安装

- DSH Desktop 中打开 **Plugins → Add plugin**，输入 `dsh-boost-teamwork`（刚发布时可写精确版本 `dsh-boost-teamwork@0.1.1`）。
- 使用 DSH CLI：`dsh plugin --profile web add dsh-boost-teamwork@0.1.1`（把 `web` 换成你的 profile 名；显式写版本可避开 pnpm 对 24 小时内新发布版本的延迟选择）。
- 从 GitHub Release tarball 安装：退出 DSH Desktop 后，把 `https://github.com/wooyang2018/dsh-boost-teamwork/releases/latest/download/dsh-boost-teamwork.tgz` 用 `dsh plugin --profile <profile> add <tarball>` 添加。Windows 本地 tarball 脚本与 EPERM 说明见 [installation.md](https://github.com/wooyang2018/dsh-boost-teamwork/blob/main/docs/installation.md)。

### 从源码本地打包

```powershell
pnpm pack --pack-destination "$env:USERPROFILE\.dsh\boost-teamwork-dist"
# Windows 上先完全退出 DSH Desktop
dsh plugin --profile <profile> add "$env:USERPROFILE\.dsh\boost-teamwork-dist\dsh-boost-teamwork-0.1.1.tgz"
```

## 功能

### 两种编排模式

- **Boost** 把任务路由为 solo / coder / investigator，然后执行实现 → 对抗式改进 → 独立验证；验证失败或预算耗尽时进入人工门（继续改进 / 接受 / 终止）。
- **Teamwork** 把目标变成可审阅的草案与里程碑。每个里程碑由 Gate 1（`teamwork_test_writer`）和 Gate 2（`teamwork_reviewer` + `teamwork_challenger`）验收；全部里程碑通过后还会在最终树上再跑一次同样的门禁。`benchmark`/`demo` 模式（或 `[victory=on]`）在最终树门禁通过后由零信任 `victoryAuditor` 核对需求矩阵、完整性与来源、独立复跑命令。

### 交互（对话优先）

- **运行指针**（输入框上方）：当前对话最多一行。有待你处理的事项时显示最新一项（包括已完成但等待合并/清理的运行）及其余待处理数量；否则最多显示一条运行中进度。只有「查看」入口，不提供决策按钮、时间线或展开控件。
- **决策卡**（DSH 原生 Action Card）：Teamwork 草案批准、worker 失败重试、返工耗尽后的里程碑重试/终止，以及 Boost 人工门。卡片由 lead 的回答产生，按钮按 Host 当前运行状态渲染，**只有你在卡片或运行详情上点击才会生效**。
- **运行工作台**（侧栏「Boost + Teamwork」）：单色双路汇合图标；严格互斥的「待我处理 / 进行中 / 已结束」分组。列表行是被动入口。详情先给 attention 与关键事实，再按需展开时间线、Boost 尝试/Lead 验证或 Teamwork 里程碑/门禁及其发现/证据、规格草案（待批准时默认展开）、运行/工作区信息与动作；可打开来源会话。
- 状态通过认证的 `GET /api/boost-teamwork/state` 与 SSE `GET /api/boost-teamwork/events` 实时更新；运行详情与决策卡中的动作走 `POST /api/boost-teamwork/actions`，共用同一个 Host 用户动作方法。批准后 Host 的 AutoRunner 串行自动推进，lead 在关键节点（计划就绪、里程碑通过、进入返工、终审结束、人工门）给出一句简短说明，不做周期播报。
- **完成后交付**（Teamwork）：run 达到 `completed` 后，运行详情/Action Card 提供 `mergeWorktree`（合并到创建时的基线分支）与 `cleanupWorktree`（合并后移除 worktree 并安全删除已合并分支）。两者都是显式用户动作；冲突自动中止、不残留半合并状态；插件从不 push；清理只用 `git branch -d`，未合并或脏工作树拒绝清理。

### 模型工具

`bt_status`、`bt_boost_triage`、`bt_boost_verify`、`bt_teamwork_draft`、`bt_submit_report`、`bt_run_command`。

- `bt_status`、`bt_boost_triage`、`bt_boost_verify`、`bt_teamwork_draft` 面向 lead/主会话。
- `bt_submit_report` 仅供宿主派发的 Teamwork 子代理提交经校验的计划/门禁 JSON 报告；不合规或缺失不会默认 `pass`，而是有限次重试后升级为人工门。
- `bt_run_command` 仅供验证类角色（`teamwork_test_writer`、`teamwork_challenger`、`teamwork_victory_auditor`）在 run 的 worktree 内执行测试与审计命令（默认 300 秒超时，可配 `gateCommandTimeoutMs`）。宿主把命令、退出码与输出摘要写入命令证据账本并返回 `evidenceId`；`pass` 必须引用账本中 `exitCode=0` 且未超时的记录，普通 shell 自报的命令不能作为 `pass` 证据。
- 批准、继续/接受/终止、重试里程碑、合并与清理 worktree **不在模型工具中**；模型不能代批或伪造权威事件。

### `/teamwork` 可选参数

`[skip-interview]`、`[mode=development|demo|benchmark]`、`[path=general|focused]`、`[spec=on|off]`（Spec 阶段，默认仅多里程碑计划或 `benchmark`）、`[victory=on|off]`（终审，默认仅 `benchmark`/`demo`）。

## 截图

工作台中的受控示例运行，展示严格互斥的**待我处理 / 进行中 / 已结束**分组（隔离 DSH `0.4.0-rc.2`）：

![Boost + Teamwork 工作台](https://raw.githubusercontent.com/wooyang2018/dsh-boost-teamwork/main/docs/screenshots/market-workbench.png)

隔离浏览器验收中的批准卡片与单行运行指针：

![等待批准的 Teamwork 草案](https://raw.githubusercontent.com/wooyang2018/dsh-boost-teamwork/main/docs/screenshots/market-action-card-before.png)

在该隔离运行中点击批准后：

![批准后开始运行的 Teamwork](https://raw.githubusercontent.com/wooyang2018/dsh-boost-teamwork/main/docs/screenshots/market-action-card-after.png)

脚本模型验收运行中的 Teamwork 完成状态与最终树门禁：

![Teamwork 运行完成](https://raw.githubusercontent.com/wooyang2018/dsh-boost-teamwork/main/docs/screenshots/market-teamwork-complete.png)

确定性工作台示例中的 Boost 完成状态：

![Boost 运行完成](https://raw.githubusercontent.com/wooyang2018/dsh-boost-teamwork/main/docs/screenshots/market-boost-complete.png)

## 说明与限制

- **Teamwork 需要 Git。** Teamwork 只用 Git worktree，没有复制回退；`[skip-interview]` 也需要有效 Git 仓库。合并与清理是显式用户动作；插件不会自动 push 或强删 worktree。
- **用户专属决策。** 批准、继续/接受/终止、重试、合并、清理只经 UI HTTP 路由或原生 Action Card 到达 Host，不在模型工具中。
- **持久化状态。** 运行状态以 `$DSH_HOME/boost-teamwork/runs/<id>/journal.jsonl`（哈希链 journal）为真源；Host 在 worktree 的 `.agents/teamwork/` 写 `ORIGINAL_REQUEST.md`、可选的 `SPEC.md` 与门禁产物（排除出 git，不入分支）。DSH 会话日志记录卡片动作，UI RunView 是只读派生视图。
- **预算与恢复。** Teamwork 每个 run 最多 32 轮返工（可配 `maxRepairRounds`）与 400 次激活；Boost 默认 12 次激活。触顶都会进入人工门（continue 按步长追加预算，abort 终止），不会静默取消。
- **报告失败关闭。** 计划/门禁/最终门禁的结构化报告连续不合规超过 `maxContractRetries`（默认 2）会进入人工门（`plan_contract_failed`、`gate_contract_failed`、`final_gate_contract_failed`）；任何卡住状态进入 `orchestrator_stalled`，不会静默挂起。
- **角色权限由 Host 强制。** reviewer 只读且禁止执行命令；test writer / challenger / falsifier 可执行测试与探测命令但不得写文件或委派；验证类角色在门禁前后若跟踪文件发生改动，该门禁记为无效；同步守卫不可用时受限角色拒绝启动。
- **DSH 版本支持。** 包声明 `engines.dsh >=0.4.0-rc.1 <0.4.1`；其他 DSH 版本未测试。
- **验证范围。** 哪些流程做过真实模型/真实浏览器验证、哪些只有合成 host、fake adapter 或 kernel 单测，以 [verification/README.md](https://github.com/wooyang2018/dsh-boost-teamwork/blob/main/docs/verification/README.md) 为准。

## 文档

- [文档索引](https://github.com/wooyang2018/dsh-boost-teamwork/blob/main/docs/README.md)
- [使用参考（中文）](https://github.com/wooyang2018/dsh-boost-teamwork/blob/main/docs/usage.md) · [Usage reference (English)](https://github.com/wooyang2018/dsh-boost-teamwork/blob/main/docs/usage.en.md)
- [架构与设计](https://github.com/wooyang2018/dsh-boost-teamwork/blob/main/docs/architecture.md)
- [安装](https://github.com/wooyang2018/dsh-boost-teamwork/blob/main/docs/installation.md) · [安装方式与 Windows EPERM 说明](https://github.com/wooyang2018/dsh-boost-teamwork/blob/main/docs/installation-notes.md)
- [Worktree 隔离](https://github.com/wooyang2018/dsh-boost-teamwork/blob/main/docs/worktree-isolation.md)
- [Antigravity 行为解析](https://github.com/wooyang2018/dsh-boost-teamwork/blob/main/docs/antigravity-analysis.md)
- [验证记录](https://github.com/wooyang2018/dsh-boost-teamwork/blob/main/docs/verification/README.md)

## 许可

MIT。见 [LICENSE](https://github.com/wooyang2018/dsh-boost-teamwork/blob/main/LICENSE) 与 [THIRD_PARTY_NOTICES.md](https://github.com/wooyang2018/dsh-boost-teamwork/blob/main/THIRD_PARTY_NOTICES.md)。
