# Boost × Teamwork UI 交互规格：对话优先的运行、审批与审阅（归档）

- 状态：已批准（2026-12-30），已归档；当前实现见 [architecture.md](../../architecture.md) 与 [DETAIL.md](../../DETAIL.md)
- 适用：`dsh-boost-teamwork` 0.1.0，DSH `0.4.0-rc.1`（`engines.dsh` 维持 `>=0.4.0-rc.1 <0.4.1`）
- 关联：[主规格 2026-12-29](2026-12-29-boost-teamwork.md)、[当前 worktree 说明](../../worktree-isolation.md)、[真实模型验证](../../verification/real-model-e2e.md)、[早期优化计划](../optimization-plan.md)
- 证据口径：本规格中的「事实」分三类标注——**只读源码/文档**、**本次已运行的检查**（`cordis_inspect` 读取 live slot/服务、`node --test`）、**历史实测记录**（项目文档记录的真实模型 E2E/截图）。未经运行的列为风险或证据缺口。

> **归档文档**：本规格描述对话优先改造的目标与当时设计，包含后来退役的受保护文件、`reviewGate` 等机制。当前行为和接口以 [architecture.md](../../architecture.md) 与 [DETAIL.md](../../DETAIL.md) 为准；有效验证结论见 [verification/ui-interaction-verification.md](../../verification/ui-interaction-verification.md)。

## 1. 背景与目标

### 1.1 现状与问题

| 问题 | 证据（只读源码/运行检查） |
|---|---|
| UI 只读、无会话归属：面板与 dock 展示全进程所有 run；两处各自 3 秒轮询 `/api/boost-teamwork/state`；无活跃 run 时 dock 仍轮询 | `src/client/client.js:11-29`、`src/client/client.js:78-86`、`src/client/client.js:91-99`；live slot 检查确认 `sidebar.panellist`、`main`、`conversation.composer.dock` 三个注册均 active |
| 人工门没有界面：批准是模型工具 `bt_teamwork_approve`，继续/接受/终止是模型工具 `bt_run_action`；模型在真实 E2E 里自行调用过 `accept` | `src/host/index.js:300-405`；`docs/real-model-e2e.md:97-100` |
| 模型可写权威事件：`bt_teamwork_event` 接受 `gate_result`、`final_audit` 等事件，可伪造门禁/终审结果 | `src/host/index.js:429-444`；`src/kernel/teamwork.mjs:271-316` |
| 进度信息过少：只展示 `state`、计数、里程碑状态圆点与 `humanReason` 字符串；没有阶段时间线、门禁 findings/evidence、预算、产物 | `src/host/engine.js:208-220`、`src/client/client.js:45-66` |
| 文案硬编码中文（夹英文状态词），不随 DSH locale 切换 | `src/client/client.js:68-99` |
| 引擎缺少可恢复的用户动作：worker 失败后 `continue` 无实际推进（里程碑仍是 `active`、`nextAction=await_worker`）；返工耗尽后 `rejected` 里程碑处于 `orchestrating` 但无用户出口；受保护文件被改后无可恢复动作；`solo` 路由的 run 停在 `routed_solo` | `src/host/engine.js:331-343`、`src/kernel/teamwork.mjs:351-387`、`src/kernel/boost.mjs:105-116` |
| 现有门禁证据校验未接入实机驱动：`driveTeamwork` 直接从模型 summary 解析 JSON，未调用 `validateGateReport`；解析失败时 fail-open | `src/host/engine.js:347-351`、`src/kernel/evidence.js:27-73`；本次先前读码确认 |

### 1.2 目标与成功信号

- **一键拍板**：用户能在会话内决策卡或面板按钮上完成规格批准、人工门选择与异常恢复；模型无法代做。
- **进度可见**：会话内运行条与面板实时展示阶段、里程碑进度、门禁裁决/证据、预算与产物；来源会话隔离；无活跃 run 的会话零占位、零请求。
- **结果可审**：面板详情以人能判断的单位呈现 verdict、findings、evidence、预算与 prompt draft。
- **自治执行**：用户批准后由 Host 自动推进，无需模型反复调用 drive；只在关键节点出现一句人话摘要。
- **成功信号**：在真实 DSH Web 中完成 Teamwork（访谈→草案→用户点击批准→worktree→计划→worker→门禁→人工门→终审）与 Boost（triage→round0→改进→lead verify→人工门）的完整走查，并留下截图、运行 journal 与工具目录/网络记录。

### 1.3 已确认决策

| 编号 | 决策 | 用户选择 |
|---|---|---|
| D1 | 交互主舞台 | 对话内为主、面板辅助 |
| D2 | 人工门权限 | 审批类动作全部收归用户专属（规格批准、里程碑通过、继续/接受/终止） |
| D3 | 首期范围 | 一次做完整套：交互主链 + 可下钻运行详情面板 + i18n/主题打磨 |
| D4 | 进度播报 | 界面实时呈现 + 关键节点由 lead 发一句摘要；不做周期播报 |

## 2. 范围与非目标

### 2.1 范围

1. 会话内运行条（`conversation.input.dock`），替代旧 `conversation.composer.dock` 状态条。
2. 对话内决策卡：DSH 原生 Action Card 的 Host kind 与 Client body；lead 在需要用户决定的回答末尾输出 `action-card` 块。
3. 侧栏「Boost + Teamwork」运行面板重写：总览（等待我处理→进行中→已结束）+ 可下钻详情。
4. Host 读模型（RunView + attention 派生）、认证读接口、SSE 推送、用户动作接口。
5. 权限拆分：模型工具只保留 `bt_status`、`bt_boost_triage`、`bt_boost_verify`、`bt_teamwork_draft`；用户动作唯一入口 `applyUserDecision`。
6. Host 自动调度器（AutoRunner，per-run 串行）+ 关键节点摘要唤醒。
7. 必要的内核/引擎补充：`milestone_retry`、受保护文件重新校验后的恢复、`solo` 完成态、attention 纯函数派生。
8. Client i18n（zh/en）、主题 token、可访问性；删除旧 dock 与全局 3 秒轮询。
9. 自动化测试与真实 DSH Web 验证。

### 2.2 非目标

- 不新增编排语义（角色、门禁阵容、拓扑、新阶段）；沿用现有状态机。
- 不自动合并/清理 worktree，不改隔离方式。
- 不做规格修订 UI：`bt_teamwork_amend` 从模型工具移除，也不在本期新增修订界面；后续单列设计。
- 不做多用户协作、移动端专门布局、CLI/TUI 界面；DSH Web/Desktop 的 Web UI 是唯一目标面。
- 不改 DSH 核心，不发布为官方插件。
- 不修既有门禁证据校验接入、`nextAction` 依赖顺序假设等非本规格问题；面板展示的是**已记录**的门禁数据，不等于独立验证。

## 3. 用户与场景

- **普通用户（对话内）**：`/boost`、`/teamwork` 发起；在对话里看进度、被询问时拍板；完成后看 lead 的精炼总结。
- **长期任务用户（面板）**：跨会话总览；「等待我处理」置顶；查看里程碑/门禁证据/预算/产物；跳回来源会话。
- 场景（按价值排序）：
  1. Teamwork 草案在对话内一次批准，随后自治执行。
  2. Teamwork 人工门或异常出现时，用户从通知→审阅→处理。
  3. Boost 长任务的进度与人工门。
  4. 面板复盘：里程碑、门禁、预算、产物。
  5. 重启恢复、SSE 断线、卡片过期、并发点击。

## 4. 需求与验收（可观察行为）

### R1 会话内运行条
- Given 当前会话存在未结束的 run，When 会话打开，Then `conversation.input.dock` 出现运行条，只含当前会话的 run，`等待你处理` 置顶。
- 每行显示：模式（Boost/Teamwork）、任务/目标短标题、当前阶段与进度（例：`里程碑 2/4 · 门禁评审中`、`改进轮 1/1 · 验证中`）、本地化状态标签；有 Attention 时高亮并给出动作按钮；点击展开阶段时间线、最近事件、「在面板中查看」。
- Given 当前会话没有未结束 run，Then 不渲染任何节点，且不发状态/事件请求。
- 旧 `conversation.composer.dock` 的 ⚡ 状态条被移除（只保留一个会话内状态面）。

### R2 对话内决策卡（原生 Action Card）
- Given 某 run 进入需要用户的节点（Teamwork `awaiting_approval`、Teamwork `awaiting_human`/`rejected`/返工耗尽、Boost `awaiting_human`），When lead 输出带 `action-card` 块的回答，Then 对话内出现一张决策卡：标题/说明来自 lead，按钮由插件根据 Host 当前 Attention 渲染。
- 卡片 details 只携带 `{ runId, decision, promptDraftHash? }`；`decision ∈ { "draft-approval", "human-gate" }`；`promptDraftHash` 仅在草案批准卡携带。
- 按钮点击 → 同一 Host 用户操作；成功后卡片显示已处理结果；Host 状态已变化、details 校验失败或 verb 不在当前 Attention 动作集时，返回拒绝并在卡片上显示「已变化/不可用」，不重复生效。
- 模型不能通过任何工具执行 approve/continue/accept/abort/retryMilestone/recheckProtected。

### R3 运行面板
- 分区排序：`等待我处理`（置顶）→`进行中`→`已结束`（默认折叠，限制最近 N 条）；每条显示模式、任务/目标摘要、进度、更新时间、来源会话（可打开）、worktree。
- 详情包含：概览头（模式、runId、会话、worktree `branch @ path`、创建/更新时间）；阶段时间线（由 journal 有意义事件派生、本地化标签）；Boost 的 attempts 与 verdicts；Teamwork 的里程碑（状态、依赖、ownedFiles、返工次数）、每轮门禁（角色、verdict、findings 的严重级/位置/消息、evidence 的 `cmd`/`exitCode`/`stdoutSha256` 短码）、预算用量（激活、返工、终审 used/limit）、prompt draft 文本。
- 详情/列表的动作与决策卡共用同一 Host 操作；不可执行时禁用并显示原因；空状态、读取失败、连接中断均有明确文案。

### R4 权限拆分与统一用户操作
- 本插件注册给模型的工具只有：`bt_status`、`bt_boost_triage`、`bt_boost_verify`、`bt_teamwork_draft`。
- 已移除：`bt_teamwork_approve`、`bt_run_action`、`bt_teamwork_amend`、`bt_teamwork_event`。
- 用户专属操作只有一个 Host 方法 `applyUserDecision(runId, verb, payload?)`；调用方仅限：决策卡的 kind `act` handler、认证 HTTP `POST /api/boost-teamwork/actions`（运行条/面板按钮）。执行前校验：调用者为 owner、run 存在、verb ∈ 当前 Attention 动作集、卡片 details 合法（草案批准卡还要求 `promptDraftHash` 与当前 run 一致）。
- 权威事件（`plan`、`gate_result`、`final_audit` 等）只由 Host 驱动从真实激活结果记录，模型工具不能提交。

### R5 Host 调度器 AutoRunner
- 每个 run 同一时刻最多一个驱动循环（per-run 串行），不会因重复触发而产生并发激活。
- 用户批准后，调度器自动创建 worktree 并推进 orchestrator → 计划 → 里程碑 worker → 门禁 → 返工/人工门/终审，无需模型调用 drive。
- 循环在以下情况停止：需要模型判断（Boost triage、Boost verify、Teamwork draft/访谈）→ 唤醒 lead；需要用户（Attention）→ 呈现决策卡并停止；终态（completed/aborted）。
- `kick(runId)` 幂等；循环进行中再次 kick 只合并为一次再检查。

### R6 关键节点摘要
- 关键节点：团队计划就绪、里程碑通过、进入返工、终审结束；进入人工门的节点由 lead 随决策卡发出的说明承担。Boost：round0 完成进入改进、改进轮完成请求验证。
- 每个节点由 lead 发 ≤2 句摘要；同一事件不重复发；摘要失败只记录日志，不阻断运行；无周期性播报。

### R7 实时读模型
- `GET /api/boost-teamwork/state?sessionId=` 返回 RunView 列表（带 sessionId 过滤；不带返回全部，供面板）。
- `GET /api/boost-teamwork/events` 为 SSE：连接即发一次快照；状态变化后 ≤1s 内推送新快照；心跳保活；客户端重连后自动重取快照。
- SSE 不可用时降级：仅当存在未结束 run 且页面可见时，每 5s 轮询 `/state`，并在界面显示「重连中」；无未结束 run 时不轮询。
- SSE 正常时，空闲与有活跃 run 都不存在周期轮询请求；界面更新由事件推送驱动。

### R8 内核/引擎补充
- `attention` 由纯函数从 run state 派生：需要用户时返回 `{reason, params, actions}`，否则 null。动作与状态映射见 §5.10。
- `milestone_retry`：
  - `awaiting_human(worker_failed)`：把失败/当前活跃里程碑重置为 `planned`，run 回到 `orchestrating`；
  - `orchestrating` 且存在 `rejected` 里程碑（返工耗尽）：该里程碑重置为 `needs_revision`；
  - 其它状态忽略。均不新增用户可见阶段，保留 workerAttempts 等计数。
- 受保护文件处理可回放：`gate_result` 全 PASS 但 `verifyProtected` 失败时，engine 追加并折叠内核事件 `protected_blocked { milestoneId, violations }`（不再直接改内存状态）：该里程碑置 `rejected`、run 置 `awaiting_human(protected_tests_changed)`、`protectedOk=false`、`lastVerdict='refuted'`、记录 `protectedFailure={milestoneId}`。对应的用户动作是 `recheckProtected`：Host 先重算 `verifyProtected(state.protectedRoot, {files: state.protectedFiles})`；通过则 transition `protected_recheck_ok`：run 回到 `orchestrating`、`protectedOk=true`、把 `protectedFailure.milestoneId` 对应里程碑恢复为 `approved` 并清 `protectedFailure`；不通过则保持等待并返回违规列表，不做 transition。
- 草案哈希：`draft_ready` 时 Host 计算 `promptDraftHash = sha256(promptDraft)` 并随事件持久化（reducer 写入 state）；`approve` 可携带并保留该 hash；`bt_teamwork_draft` 的结果返回 hash 供 lead 写入批准卡 details。新草案产生新 hash，旧批准卡自动失效。
- `solo_done`：`routed_solo` → `completed`；Host 在 lead 完成该轮直接回答的 turn 结束时触发。
- 恢复：所有新增状态字段与事件都能从 `journal.jsonl` 重放得到相同状态（`recoverAll`）。

### R9 i18n、主题、可访问性
- 所有可见 UI 文案通过 `ctx.locale`（至少 zh、en）渲染；状态/错误码映射到字典，插值参数来自 Host。
- 颜色只使用 `--dsw-alias-*` 主题 token；不引入字面色作为主色；不 require DSH Client 包；不写宿主 DOM 之外的内容。
- 状态不只靠颜色区分（图标/文字/aria-label）；按钮可键盘操作；禁用按钮提供原因文本；进度条支持 `role="progressbar"` 与 `aria-valuenow`（不确定进度时用 indeterminate 样式）。
- 卸载/关闭时清理 SSE、订阅与定时器。

### R10 兼容与迁移
- 既有 `~/.dsh/boost-teamwork/runs/*/journal.jsonl` 与 `state.json` 无需迁移；重启后可被新 UI 展示；`recoverAll` 行为保持（坏链跳过）。
- 不新增 DSH 会话事件类型；不写插件自有记录进 DSH Session（决策卡的用户动作由 DSH actionCards 记录，run 状态仍以 engine journal 为真源）。

### R11 测试与验证
- 见 §10；每条验收以真实产物为证据（测试命令输出、运行 journal、DSH Web 截图/网络记录、`cordis_inspect` 工具与 slot 输出）。

## 5. 设计

### 5.1 组件职责与状态所有权

| 组件 | 位置 | 职责 |
|---|---|---|
| 内核状态机 | `src/kernel/boost.mjs`、`src/kernel/teamwork.mjs`、新纯函数（attention 派生） | 状态转换、Attention 描述、新增 reducer 事件；不 import 宿主 |
| 引擎 | `src/host/engine.js` | journal 真源、状态折叠、受保护文件检查、RunView 数据（timeline 派生）；恢复 |
| Host 入口 | `src/host/index.js`（可拆 `run-service.js`/`auto-runner.js`） | 命令注册、工具权限拆分、认证 HTTP 接口（state/events/actions）、Action Card kind、AutoRunner、摘要唤醒 |
| 适配器 | `src/host/adapter.js` | 子代理激活/唤醒；保持不变 |
| 隔离 | `src/host/worktree.js` | 保持不变；审批时创建 |
| 客户端 | `src/client/client.js`（可拆模块） | 共享 store（SSE 订阅）、运行条（input.dock）、Action Card body、运行面板、i18n/theme；删除旧 dock |

**状态所有权**：run 的权威状态只在 engine journal / 内存 state；`RunView` 与 `attention` 是派生只读数据；Action Card 的用户决定由 DSH actionCards 记录（会话日志）并作为触发传到 Host；UI 不持有可提交的状态。**用户动作**只能经 `applyUserDecision` 修改 run；模型工具只能提交各自合法范围内的决策（triage、verify、draft）；推进只由 AutoRunner 发起。

**总览流程**：

```mermaid
flowchart LR
  U["用户点击卡片 / 面板按钮"] --> O["applyUserDecision 校验"]
  O --> T["engine.transition / 新内核事件"]
  T --> K["AutoRunner kick"]
  K --> D["driveBoost / driveTeamwork"]
  D --> A["adapter.startActivation"]
  A --> T
  D -->|需要模型| W["agent.followup 唤醒 lead"]
  W --> C["lead 输出摘要 + action-card 块"]
  T --> E["engine 变更事件"]
  E --> S["SSE 快照推送"]
  S --> UI["运行条 / 面板 / 卡片状态"]
```

### 5.2 运行条（`conversation.input.dock`）

- 会话作用域 slot，`id: 'boost-teamwork'`（排序值实施时从现有占用者中取一个不冲突的 order，避开 todo=0、worktree=5、redline=5、goal=10、timeline=20、queue=20、usage=40）。
- 数据：客户端共享 store 中 `runs.filter(r => r.sessionId === 当前会话 && 未终态)`；`awaiting_human`、`awaiting_approval`、`rejected` 等需要用户的状态排前。
- 行内容：模式徽标（Boost/Teamwork）、标题（Boost 用 task 首行截断；Teamwork 用 goal 首行截断）、进度摘要（由 RunView 的进度字段本地化拼接）、状态标签。有 Attention 时显示主按钮与次按钮（直接调用 actions 接口），点击行展开时间线/最近事件/「在面板中查看」。
- 终态 run 不在运行条出现（结果看 lead 消息与面板）；若 run 的 `attention` 是因为会话未打开而不可用，显示「打开来源会话」提示并禁用动作。

### 5.3 决策卡（DSH 原生 Action Card）

- **Host kind**：插件在 `apply` 中通过 `ctx.get('actionCards')` 注册一个 kind（若服务不可用则不注册并记录告警）。`action` 为唯一固定字符串（实现时确定，建议 `boost-teamwork-decision`）；`details` 用 zod schema 校验 `{ runId, decision, promptDraftHash? }`；verbs 为 `approve`、`continue`、`accept`、`abort`、`retryMilestone`、`recheckProtected`（内建 `dismiss` 由 DSH 处理；`dismiss` 不改变 run 状态，Attention 动作仍在运行条/面板可用）。`act(agent, proposal, verb, payload)` 校验：agent 是来源会话的 live root；run 存在且 sessionId 匹配；verb ∈ 当前 Attention 动作集；草案批准卡 `promptDraftHash` 等于当前 `promptDraftHash`；然后调用 `applyUserDecision` 并返回 `accepted`/`settled`/`refused`。
- **Client body**：Client 插件在 `ctx.actionCards.register({ action, locale, Body })` 注册主体；`Body` 通过共享 store 读取该 run 的当前 RunView，渲染标题/摘要（来自卡片 frame）、Attention 说明与按钮（来自 Host 的 `attention.actions`，不信任模型写的按钮列表）、已处理/已失效状态、禁用原因；点击按钮使用卡片提供的 `act(verb)`（经 DSH actionCards Remote 进入 Host kind handler）；运行条/面板按钮则调用认证 `POST /api/boost-teamwork/actions`。显示与决策结果以重新读取的 RunView 为准。
- **卡片块内容**：lead 的唤醒提示给出模板：
  ````text
  ```action-card
  {"action":"boost-teamwork-decision","title":"…","brief":"…","details":{"runId":"…","decision":"human-gate"}}
  ```
  ````
  草案批准卡 `decision: "draft-approval"` 并带 `promptDraftHash`。提示要求 lead 把语义写在说明文字中，按钮文案由插件渲染。
- **卡片何时出现**：DSH 只在回答是 turn 的最终文本时接纳卡片块。Host 在进入需要用户的节点时唤醒 lead，要求「输出简短说明 + 末尾一个 action-card 块 + 结束本轮」。
- **草案批准流程**：`bt_teamwork_draft` 的工具结果要求 lead 在随后的回答中给出草案摘要与批准卡并结束本轮（不额外唤醒，避免同一节点重复出卡）；若 lead 未出卡，运行条/面板的按钮仍可完成批准。
- **不新增用户可见 skill**（kind 注册不依赖 skill；模型通过插件唤醒提示获知块格式；卡片解析由 DSH 完成）。若真实模型验证发现指令遵从不稳定，再评估注册内部 skill 加强——作为实施期风险处理，不改变本规格的界面行为。

### 5.4 运行面板（`main` key `boost-teamwork`）

- 保留侧栏 `sidebar.panellist` 入口（⚡ 图标 + `label`）。
- 布局：顶部标题与计数（等待我处理 n / 进行中 n / 已结束 n）；分区列表；选中 run 进入详情（宽屏双栏，窄屏（`useMediaQuery`）堆叠）；已结束区默认折叠，最多展示最近 50 条并在超限时显示计数。
- 列表项：模式徽标、标题（task/goal 摘要）、进度、更新时间（相对时间或本地化格式）、`等待我处理` 标签与主按钮、来源会话链接（`ctx.uiWorkspace.openSession`／等价会话打开方式；实现时以 live 检查确认可用入口）。
- 详情：
  - 概览头：模式、runId、sessionId、worktree `branch @ path`（无则显示「会话工作区」用于 Boost）、创建/更新时间、完整性模式与执行路径（Teamwork）。
  - 时间线：来自 engine 派生（见 R3/§5.7），只保留有意义事件；本地化标签；默认展示最近 N 条（N=20）并可展开全部（上限 200）。
  - Boost：route、round、improvements/max、attempts 列表（role/round/status/summary 截断）、lead verdicts（round/verdict/summary、evidence 摘要）。
  - Teamwork：generation、spawnCount、activations/max、里程碑列表（id/title/state/dependsOn/ownedFiles/workerAttempts/gateRounds/humanApproved）、每轮门禁（round 与每角色 verdict/findings/evidence 摘要）、final audits、lastVerdict、protectedOk 与受保护文件违规、promptDraft（Markdown 纯文本展示或打开）。
  - 动作区：渲染当前 Attention 说明与按钮（不可用动词不出现；通用动作不可用时禁用并给出原因——以 Attention 动作为准，所以不会出现引擎不支持的动作）。
  - 数据缺失显示占位并给出原因，不伪造内容。
- 全局面板在无 run 时显示空状态与创建提示，不发周期请求；连接出错显示错误与「重试」。

### 5.5 权限模型与 Host 用户操作

- **保留的模型工具**：
  | 工具 | 语义 |
  |---|---|---|
  | `bt_status` | 读取本会话 run 状态（可保留精简 `engine.status` 或 RunView 摘要） |
  | `bt_boost_triage` | lead 选择 Boost 路由（模型合法决策） |
  | `bt_boost_verify` | lead 对 Boost 结果的验证 verdict（模型合法决策，对应原设计 lead 职责） |
  | `bt_teamwork_draft` | 提交/更新 Phase 1 草案（进入 awaiting_approval；批准仍由用户） |
- **从模型工具移除**：`bt_teamwork_approve`（→ 用户动作 `approve`）、`bt_run_action`（`drive` 由 AutoRunner 接管；continue/accept/abort 由用户动作接管；`status` 合并进 `bt_status`/RunView）、`bt_teamwork_amend`（规格修订另行设计）、`bt_teamwork_event`（权威事件只由 Host 记录）。
- **`applyUserDecision(runId, verb, payload?)`**（Host 服务内部方法，名称可在实施时调整，但语义唯一）：
  1. 调用方校验：认证 HTTP 路由要求 owner peer；Action Card handler 要求来源会话的 live root agent。
  2. run 存在且 live agent 可解析（审批/推进需要来源会话 live；否则返回 `session-not-live`，由 UI 提示打开会话）。
  3. verb ∈ 当前 Attention 动作集；草案批准时校验 `promptDraftHash` 一致。
  4. 映射到现有事件或新内核事件（见 §5.10），调用 `engine.transition`；成功则 `AutoRunner.kick(runId)` 并返回更新后的 RunView。
  5. 失败返回明确 code：`not-found`、`forbidden`、`invalid-state`（过期/不可用，附当前状态摘要）、`hash-mismatch`、`session-not-live`、`worktree-failed`；不改变 run 状态（工作区创建失败也不更改审批状态）。
- **HTTP 路由**：
  - `GET /api/boost-teamwork/state`（可选 `sessionId`、`runId`）→ `{ version, generatedAt, runs: RunView[] }`。
  - `GET /api/boost-teamwork/events`（SSE，可选 `sessionId`）→ `event: snapshot` + `data: {version, generatedAt, runs}`；连接首次立即发送；变更后合并推送（500ms 内合并多次变更）；每 15s 注释心跳；unload 时关闭。
  - `POST /api/boost-teamwork/actions`，JSON `{runId, verb, payload?}` → 200 `{ok:true, run}` 或 4xx/409 `{ok:false, code, message}`。
  - 认证：`webServer.register` 使用 `auth:'required'`（0.4.0-rc.1 下验证）并校验 `peer.principal.kind === 'owner'`；拒绝无会话/非 owner 请求；保留 Origin/Host 同源检查为第二道防线。
- **模型不可达性**：不注册任何调用 applyUserDecision 的工具；移除后检查 `tools.getAll` 不再包含上述四项；`bt_teamwork_event` 删除后 Host 内部也不接受来自模型的权威事件。

### 5.6 Host 调度器 AutoRunner 与关键摘要

- 位置：Host 模块（建议 `src/host/auto-runner.js`），持有 `Map<runId, {running, again}>`。
- `kick(runId)`：若该 run 正在循环，仅置 `again=true`；否则启动循环：
  - 解析 live lead agent（`ctx.agents.get(run.sessionId)`）；不存在则标记等待会话并停止。
  - 准备 `deps`（activate 走 HostAdapter，prompt/cwd 构造沿用 `bt_run_action` 中的 Teamwork/Boost 逻辑，抽取为共享函数）。
  - 每次迭代取 `nextAction`：若是自动推进动作，调用对应 `driveBoost`/`driveTeamwork`（内部会等待当前激活返回并 transition），然后继续迭代；若是需要模型的动作（Boost `triage`/`verify`、Teamwork `requested`/`interviewing`/`awaiting_approval`）→ 唤醒 lead 并停止；若是 Attention/终态 → 停止。
  - 审批类用户动作先由 `applyUserDecision` 完成 transition（含 worktree 创建/批准），随后 `kick` 继续自动推进。
- **Boost 自动推进**：triage 由 lead 通过工具完成（`requested` 时唤醒）；`routed_coder/investigator → round0 → improving → verifying` 由循环自动激活；到 `verifying` 唤醒 lead 验证并停止；lead `bt_boost_verify` verdict 触发 `kick`：`pass` → 终态；`revise` 且预算允许 → 自动进入下一改进轮；否则进入 `awaiting_human` Attention。
- **Teamwork 自动推进**：用户在决策卡点击批准（或 `[skip-interview]` 草案自动通过——`skip-interview` 仍无访谈，启动即 approved）→ 创建 worktree → `orchestrating` 循环：orchestrator plan → 逐里程碑 worker+gates → 返工或门禁失败 → 人工门/异常/全部通过 → victory auditor → completed/rejected/awaiting_human。需要用户在 `awaiting_approval`、`awaiting_human`、`rejected`、返工耗尽时停止并生成 Attention 卡片。
- **会话重新打开**：Host 监听 `agent/created`（或 0.4.0-rc.1 中语义等价的会话 live 事件；事件名在切片 0 用 `cordis_inspect` 验证），对来源会话已 live、仍有自动推进空间的 run 执行一次 `kick`。`GET /state` 只读，不触发 kick；若该事件不可用，实施必须找到等价的 Host 侧触发点并记录，不能通过新增用户动作或客户端轮询来补。
- **关键节点摘要**：
  - Host 记录每个 run 的 `lastNotifiedSeq`（内存；重启后至多重发一次可接受）并在 transition 之后检查事件类型。
  - 触发摘要的事件：`plan`（计划就绪）、`gate_result` 使某里程碑变为 `approved`（里程碑通过）或 `needs_revision`（进入返工）、`final_audit`（终审结束）、Boost `round0_done` 状态为 completed（round0 完成）、`improve_done`（改进轮完成、请求验证）。进入 Attention 的卡片消息由卡片唤醒提示承担，不再发第二条摘要。
  - 唤醒 lead 的消息要求「只发一句不超过 2 句的进度摘要，不要调用工具」，并附带该节点事实；失败仅日志，不重试轰炸。
- **并发与幂等**：所有 kick 走同一队列；`bt_run_action` 移除后无模型侧 drive 入口；内部定时/事件触发均经 `kick`。

### 5.7 读模型与实时通道

**RunView（Host 派生，UI 只读）字段**（名称实施时可微调，但字段语义固定）：

| 字段 | 说明 |
|---|---|
| `id`、`mode`、`state`、`sessionId`、`createdAt`、`updatedAt` | 基本身份与时间 |
| `title` | Boost 取 task、Teamwork 取 goal，Host 截断为 ≤200 字符的短标题（超长以 `…` 标注）；不提供完整原文，原始任务/目标仍以命令文本为准 |
| `progress` | `{ key, params }`：Host 给稳定阶段 key 与插值参数（如 `milestone 2/4`、`improvement 1/1`、`gate role i/n`），Client 按 locale 渲染文案与进度条（可判定时用 params 中的 done/total，否则 indeterminate） |
| `attention` | `null` 或 `{ reason, params, actions: [{ verb, tone: 'primary'|'default'|'danger', enabled, disabledReason? }] }` |
| `boost` | `{ route, round, improvements, maxImprovements, activations, maxActivations, attempts[], verdicts[] }` |
| `teamwork` | `{ integrityMode, executionPath, generation, spawnCount, activations, maxActivations, maxMilestones, maxMilestoneRepairs, maxFinalAudits, milestones: [{ id,title,state,dependsOn,ownedFiles,workerAttempts,gateRounds,humanApproved,gates: [{ round, items: [{ role, verdict, findings: [{severity,specViolation?,message,file?,line?}], evidence: [{cmd?,exitCode?,stdoutSha256?,summary?}] }] }] }], finalAudits, lastVerdict, protectedOk, protectedViolations?, promptDraft, promptDraftHash, worktree }` |
| `timeline` | `[{ seq, time, type, params }]`，从 journal 有意义事件派生（排除 `tool_result`、`protected_snapshot` 等内部记录），最多返回最近 200 条 |
| `live` | 来源会话是否有 live agent（供 UI 判断是否禁用动作并提示打开会话） |

- 长文本截断策略：attempt summary ≤ 2000 字符；findings.message、evidence.summary 截断并按 UI 省略号+可展开显示（Host 返回原文上限，例如 2000；超过用 `…`）。evidence 不返回完整 stdout（仅已有摘要字段）。RunView 序列化时不包含 `Map`/函数。
- **SSE 快照**：每次变化取当前全量 RunView（全进程 run 数通常很少）；合并去抖 ≤500ms；连接建立时立刻发一次；`retry:` 由 EventSource 默认处理；服务端在插件卸载时关闭所有连接。
- **客户端 store**：模块级单例；持有 `runs`、`connection: 'live'|'reconnecting'|'polling'`；第一个订阅者创建 SSE（或按需建立），无订阅者时关闭；所有组件（运行条、卡片 body、面板）订阅同一 store；按会话过滤在组件层完成。
- 降级轮询：仅 `connection !== 'live'` 且存在未结束 run 且 `document.visibilityState === 'visible'` 时，每 5s 调 `/state`；重新连上 SSE 后停止轮询。

### 5.8 内核/引擎补充细节

1. `milestone_retry`（kernel reducer）：
   - `s.state === 'awaiting_human' && s.humanReason === 'worker_failed'`：目标里程碑 = `event.id` 或 `s.currentMilestone` 或唯一 `active` 里程碑；把它设为 `planned`；`s.state = 'orchestrating'`；清除 `humanReason`、`currentMilestone`。
   - `s.state === 'orchestrating'` 且存在 `rejected` 里程碑：目标里程碑设为 `needs_revision`（允许随后按 repair 流程激活）。
   - 其它情况不改变状态。
2. `protected` 处理改为可回放事件：
   - `engine.transition` 在 `gate_result` 归约后、全 PASS 且 `verifyProtected` 失败时，追加并折叠内核事件 `protected_blocked { milestoneId, violations }`（不再直接改内存 state）。reducer 效果：该里程碑 `rejected`、run `awaiting_human`、`humanReason='protected_tests_changed'`、`lastVerdict='refuted'`、`protectedOk=false`、`protectedFailure={ milestoneId }`。
   - reducer 新增 `protected_recheck_ok`：要求 `state === 'awaiting_human' && humanReason === 'protected_tests_changed'`；把 `protectedFailure.milestoneId` 对应里程碑恢复为 `approved`，`state='orchestrating'`、`humanReason=undefined`、`protectedOk=true`、清除 `protectedFailure`。
   - Host `recheckProtected(runId)`：先 `verifyProtected(state.protectedRoot, { files: state.protectedFiles })`；通过 → transition `protected_recheck_ok` 并 kick；不通过 → 返回 `violations`（不 transition）。
   - `recoverAll` 回放 `protected_blocked` / `protected_recheck_ok` 得到相同状态；既有日志中的 `protected_check` 仍按原样回填 `protectedOk`。
3. 草案哈希：`draft_ready` 时 Host 计算 `sha256(promptDraft)` 作为 `promptDraftHash` 随事件持久化（reducer 在 `draft_ready` 写入 state）；`approve` 事件可携带并保留该 hash。
4. `solo_done`（boost reducer）：`routed_solo → completed`。Host 在 lead 完成「直接回答」所在 turn 的 `turn/end` 时触发（使用 0.4.0-rc.1 可用的 durable 事件/服务；实现前用 live 检查确认）。健康状态下 solo run 不会长期出现在运行条。
5. `attentionOf(state)`（纯函数）按 §5.10 生成 Attention；Host 读模型再叠加 `live` 标记：没有 live 会话时 `actions` 仍然给出但 `enabled=false` 且 `disabledReason='session-not-live'`；UI 可显示打开来源会话的提示。
6. `recoverAll` 兼容既有 journal：未知事件忽略/跳过规则保持（目前 reducer 对未知 type 返回原状态）；新增事件需对旧日志无影响。

### 5.9 客户端实现规范

- 只通过 slot 注册与标准 props（`sessionId`、`useSession`、`useMediaQuery`、`useTheme` 等）读取数据；不 require DSH Client 包；不向 `document.body` 挂载；组件样式用内联样式或组件内 `<style>`，只用 `--dsw-alias-*` token。
- 语言：`ctx.locale` 注册命名空间（建议 `boost-teamwork`）并注册 zh/en 字典；`label` 使用 thunk 或通过绑定翻译函数；`locale/zh.json`/`en.json` 仅保持插件元数据。
- 旧 `conversation.composer.dock` 注册删除；新运行条在 `conversation.input.dock`，`id` 固定 `boost-teamwork`，order 选不冲突值（建议 30）。
- 动作调用：Action Card body 一律使用卡片提供的 `act(verb, payload)`（经 DSH actionCards Remote 进入 Host kind handler）；运行条/面板按钮一律调用认证 `POST /api/boost-teamwork/actions`；两路最终都调用同一 Host 方法。成功/拒绝后重新读取 store。
- 清理：`ctx.effect` 生命周期内注册的 SSE/事件/定时器的 disposer 必须返回；组件卸载后 store 无订阅者则断开连接。
- 可访问性：按钮 `type="button"`、禁用原因通过文本/`title`/aria 关联；状态徽标带文字；时间线列表语义化；错误区域 `role="alert"`。

### 5.10 Attention 与用户动作映射

动作由 Host 的 `attentionOf` 给出；读模型 `attention.actions` 按以下顺序/可用性生成。`verb` 是 `actions` 接口的字符串；「Host 执行」列是内核事件语义。

| 模式 / 状态 | 触发原因 | 动作（verb → 语义） | Host 执行 |
|---|---|---|---|
| Teamwork `awaiting_approval` | 草案已提交 | `approve`（批准并开始，primary）；修改请在对话中直接回复（不设按钮） | 校验卡片 details.promptDraftHash 与当前 state.promptDraftHash 一致 → createTeamworkWorktree（源仓库从 run 会话解析；失败返回 `worktree-failed` 不改状态）→ transition `{type:'approve', promptDraftHash, worktree}` → kick；`bt_teamwork_draft` 在 awaiting_approval 下仍可更新草案（保持状态、产生新 hash，旧批准卡失效） |
| Teamwork `awaiting_human` / `humanReason='milestone_gate'` | reviewGate=human 且里程碑过门禁 | `continue` → 确认并继续；`abort` → 终止 | `human_decision continue` 或内核 `cancel`（abort）→ continue 后 kick |
| Teamwork `awaiting_human` / `humanReason='worker_failed'` | worker 激活未完成 | `retryMilestone`（重试该里程碑）；`abort`（终止） | transition `milestone_retry`（→ planned，state orchestrating）；或 `cancel` |
| Teamwork `awaiting_human` / `humanReason='protected_tests_changed'` | 受保护测试/配置被改/删 | `recheckProtected`（我已恢复文件，重新校验）；`abort`（终止） | 重算 verifyProtected；通过 → `protected_recheck_ok` + kick；不通过返回 violations（state 不变） |
| Teamwork `orchestrating` 且有 `rejected` 里程碑 | 返工耗尽（`nextAction.kind==='human_gate'` reason exhausted） | `retryMilestone`（再次返工）；`abort`（终止） | `milestone_retry`（→ needs_revision）+ kick；`cancel` |
| Teamwork `rejected`（victory_rejected） | 终审被拒 | `continue`（继续修复，primary）；`abort`（终止） | `human_decision continue`（重开未通过里程碑）+ kick；`cancel` |
| Teamwork `awaiting_human` / `humanReason='final_audit_budget_exhausted'` | 终审次数用尽 | `continue`（追加终审）；`accept`（接受当前结果）；`abort`（终止） | `human_decision continue/accept` 或内核 `cancel`（abort）；continue 后 kick |
| Boost `awaiting_human` / `humanReason='round0_failed'` | 初始轮失败 | `continue`（重试）；`abort`（终止） | `human_resume continue/abort` + kick if continue |
| Boost `awaiting_human` / `humanReason ∈ {'improve_failed','lead_rejected','improvement_budget_exhausted'}` | 改进/验证未通过或预算耗尽 | `continue`（继续改进）；`accept`（接受当前结果）；`abort`（终止） | `human_resume continue/accept/abort` + kick if continue |
| Boost 其它终态 / Teamwork 其它终态 | — | 无 Attention | — |

- 术语统一：UI 用「终止」对应 `abort`；Boost 的 `abort` 走 `human_resume { decision: 'abort' }`；Teamwork 的 `abort` 一律走内核 `cancel` 事件（reducer 对所有非终态生效，最终 `state=aborted`）。
- Attention 的动作集是唯一来源：如果某个状态没有定义动作（或被忽略），UI 不渲染按钮。所有按钮均需在 `session-live` 才可执行（Approval 还需要可解析源仓库）。

## 6. 边界与失败

| 情况 | 行为 |
|---|---|
| 卡片/按钮对应的 run 状态已变（例如草案被重新提交、已被其他标签处理） | Host 返回 `invalid-state`/`hash-mismatch`（含当前状态摘要）；卡片按钮显示已失效并刷新 store；不重复执行 |
| 同一卡片并发点击、多标签同时点 | Host 以 run 为单位串行处理用户动作，并在临界区内重新读取状态与 Attention 后校验；后到的请求返回 `invalid-state`/已失效；动作只生效一次 |
| 来源会话未打开（无 live agent） | RunView `live=false`，动作禁用并显示「打开来源会话后继续」；运行条/面板仍展示已恢复状态；会话变为 live 后由 Host 的会话 live 事件重新 kick（见 §5.6） |
| SSE 断开 | store 标 `reconnecting`，UI 显示「重连中」；带 5s 降级轮询（仅有未结束 run 且页面可见）；重连成功取新快照后恢复 live |
| worktree 创建失败（非 Git/无提交/已存在） | 审批动作返回 `worktree-failed` 与原始错误；run 保持 `awaiting_approval`；卡片/运行条显示错误，可重试 |
| worker 失败 / 返工耗尽 / 受保护文件被改 | 进入 Attention，按 §5.10 渲染动作；`retryMilestone`/`recheckProtected` 走新内核事件；`recheckProtected` 不通过则保留 waiting 并展示违规文件 |
| 关键摘要唤醒失败 | 记录日志；不重试、不阻断 AutoRunner；节点仍体现在 RunView/timeline |
| 模型输出不了合法 action-card 块 | lead 的文字说明仍然可见；Attention 在运行条/面板仍有按钮；卡片缺失不阻断决策。真实模型遵从性作为风险在实施期验证并加强提示 |
| 面板 run 数量很多 | 已结束默认折叠并限制 50 条；timeline 上限 200；标题/summary 截断 |
| 插件重载/卸载 | 移除 slot、Action Card body、路由、SSE 连接与订阅；面板/运行条消失；run 数据与 journal 保留 |

## 7. 质量属性

- **安全**：用户专属动作不暴露为模型工具；HTTP 路由要求认证 owner；Action Card handler 绑定 live root 与来源会话；权威事件不接受外部模型提交。SSE/state 仅认证 owner 可读，不缓存（`cache-control: no-store`）。
- **隐私**：RunView 不包含凭据或完整工具 stdout；仅暴露状态、摘要、路径、门禁 findings/evidence 摘要。
- **性能**：空闲会话零请求；有活跃 run 时由一次 SSE 推快照（合并 500ms），无轮询；RunView 大小上限（timeline 200、summary 截断）；客户端按需渲染。
- **可访问性**：键盘可达、焦点样式、aria 标签、非颜色单一信号、对比度沿用宿主 token。
- **兼容性**：`engines.dsh` 不变；不新增 DSH Session 事件类型；既有 journal 可直接恢复；不使用 DSH 实验性 worktrees 服务。
- **可观测性**：Host 记录 action 拒绝码、worktree 失败、SSE 连接数（logger）；面板/卡片错误有可见文案；decision 结果写回 engine journal 可审计。

## 8. 依赖、假设与风险台账

### 8.1 证据与依赖

| 依赖/假设 | 证据等级 | 验证方式 |
|---|---|---|
| DSH 0.4.0-rc.1 已挂载 `actionCards` Host 服务与 `conversation.chat.turnTail` 的 action cards 占用者 | 已运行 `cordis_inspect`（live slot + service 可用）；已读包 README | 实施前后各 inspect 一次 |
| Action Card 可被第三方插件扩展（Host `ctx.actionCards.register(kind)` + Client `ctx.actionCards.register({action, locale, Body})`） | 只读包 README/源码说明；**本插件尚未实跑注册** | 第一批原型：注册测试 kind 与 body 在 DSH Web 出卡并点击 |
| webServer 支持 `auth:'required'` + owner peer 校验与 prefix 路由 | 第三方 dsh-awesome-hud 源码先例；本机已装；本插件现有 exact 路由可用（未授权 401） | 原型验证路由注册与拒绝非 owner |
| SSE 长连接经 webServer 路由可用 | **未验证**（现有路由仅短响应） | 原型验证流式响应、断开清理与重载 |
| lead 模型能稳定在需要时输出合法 action-card 块 | 只读 actionCards README（模型块规则）；**未实跑** | 真实模型走查；必要时加强唤醒提示或内部 skill |
| DSH 提供 `agent/created` 与 `turn/end` 等事件用于会话恢复与 solo 完成 | 只读 dsh-doc 实践文档提到 durable 事件与 `agent/created` 监听；未在本插件实测 | 用 cordis_inspect Event 与最小原型验证 |
| 插件可声明 `zod` 依赖并加载（Action Card details schema） | 未验证（当前 package.json 无 dependencies） | 原型安装并加载 |
| 来源会话工作目录可解析（审批建 worktree、AutoRunner 激活 cwd） | 只读 `src/host/index.js:85-95` 现有 `sourceRepository` 逻辑 | 更新后走查含重启场景 |

### 8.2 风险台账

| 风险 | 触发方式 | 文件:行（当前代码） | 可能性/代价 | 检查 |
|---|---|---|---|---|
| 第三方 Action Card kind/body 注册失败（API 细节不符） | 实施第一批注册 | `package.json` 无 action cards 依赖；`dsh-action-cards` 包 README | 中 / 阻塞决策卡 | 原型注册 + live 截图/点击 |
| SSE 不被 webServer 支持或被缓冲 | 接入 events 路由 | `src/host/index.js:114-134` 现有短响应路由 | 中 / 进度实时性降级 | 原型 + 浏览器 Network 记录 |
| AutoRunner 与用户动作/模型工具并发导致重复激活 | 两个 kick 同时发生 | `src/host/engine.js:227-260`、`src/host/engine.js:276-376` 每次 drive 会激活 | 中 / 重复子代理与费用 | per-run 队列单测 + 并发 kick 测试 |
| 移除模型工具破坏现有 lead 协议/测试脚本 | 更新 prompts、E2E 脚本 | `src/host/index.js:300-444`、`src/prompts/roles.js` | 中 / 流程失败 | 全套单测 + 真实 E2E 重跑 |
| 新内核事件与恢复不一致（重启后 attention 错误） | 新增状态字段/回放 | `src/host/engine.js:171-202`、`src/kernel/teamwork.mjs:128-348` | 中 / 恢复后卡住 | 新增 replay 单测 + 杀进程恢复实测 |
| `worker_failed` 后 retry 仍无法推进（里程碑状态未正确重置） | retryMilestone 实现错误 | `src/host/engine.js:337-343`、`src/kernel/teamwork.mjs:369-370` | 中 / 用户动作无效 | 驱动集成测试：失败→重试→worker 激活 |
| 受保护文件恢复逻辑破坏原有否决语义 | 修改 engine protected 分支 | `src/host/engine.js:137-150` | 低-中 / 安全边界 | 原有 contract 测试 + 新恢复测试 |
| 模型伪造权威事件 | 未移除 `bt_teamwork_event` 或仍可从别处提交 | `src/host/index.js:429-444` | 中 / 验收被绕过 | tools 目录断言 + 移除后 grep 无注册 |
| 卡片过期误判：promptDraftHash 校验不一致导致合法批准被拒 | 草案更新后旧卡 | `src/kernel/teamwork.mjs:143-158`、`src/kernel/teamwork.mjs:167-184` | 低 / 用户重试 | 用例：重提草案→旧卡拒绝→新卡批准 |
| 会话未打开/重启后 run 永远停在恢复态 | 无 live agent 时无人 kick | `src/host/engine.js:171-202`、`src/host/index.js:300-335` | 中 / 用户以为在跑 | 重启恢复走查 + `agent/created` 会话 live 事件 kick 测试 |
| `solo` 完成事件依赖 turn/end 名称不符 | 替换事件名/时机 | `src/kernel/boost.mjs:105-116` | 低-中 / 运行条残留 | live Event 检查 + 真实 solo 走查 |
| 移除旧 dock 后移动端/窄屏无可读状态 | 布局判断缺失 | `src/client/client.js:78-86` | 低 / 体验下降 | 窄屏截图检查（useMediaQuery） |

### 8.3 已检查并排除的风险

- **覆盖 DSH 自带 UI**：全部使用自有 id/key（`sidebar.panellist` id 与 `conversation.input.dock` id 均为 `boost-teamwork`，`main` 用新 key `boost-teamwork`，不占用既有的 `conversation` key）；新增 list 条目只追加不替换（live slot 目录确认这些 slot 为 list / open key 域）。
- **依赖 DSH Client 包样式/组件导致崩溃**：遵循 dsh-doc 的插件规范，不 require DSH Client 包；自写控件与 token 样式。
- **向 DSH 会话写入未知事件类型**：不新增 Session 事件类型；decision 走 actionCards 内置记录，run 状态在 engine journal。
- **iframe 页面失去主题/locale**：不使用 iframe，全部用 slot React 组件。
- **旧 journal 不兼容**：新增事件对旧日志无影响；既有 `recoverAll` 坏链跳过策略保留。

## 9. 方案决策与被拒绝方案

| 决策 | 选定 | 拒绝的替代方案及理由 |
|---|---|---|
| 主舞台 | 对话内运行条 + 原生决策卡；面板做详情/总览 | 以侧栏控制台为主（用户否决：远离 Antigravity 与 DSH 原生交互习惯）；只做最小闭环（用户选择完整范围） |
| 决策控件 | DSH 原生 Action Card（Host kind + Client body） | 自定义 turnTail/chat 节点（失去内置卡片 frame、decision 日志与状态通知）；模型工具按钮（无法保证用户专属） |
| 权限 | 审批/人工门全收归用户；模型只留 triage/verify/draft/status | 按钮与工具并存（模型可代批，违背 D2）；只收规格批准（人工门仍被模型代批） |
| 驱动 | Host AutoRunner per-run 串行自动推进 | 模型每步调用 `bt_run_action drive`（依赖模型自觉、易漏步与并发）；完全去掉 drive 而无替代（无法自动执行） |
| 进度更新 | 会话内运行条 + 面板 SSE 实时；关键节点一句摘要 | 3 秒全局轮询（空闲流量 + 双轮询）；周期播报（token 成本高、嘈杂） |
| 用户数据通道 | 认证 HTTP state/SSE/actions；决策卡走原生 actionCards act | 全局 sessionProjections 折叠（run 状态不在 DSH 会话日志中，需另建真源）；在 Client 直接扫 session 事件 |
| i18n | `ctx.locale` zh/en 字典；状态用稳定 key+params | 硬编码中文（现状）；只做中文（DSH 双语用户） |

## 10. 测试与发布验证

### 10.1 自动化测试（单元/集成，node --test）
1. kernel：`attention` 派生对每个状态/原因返回预期 reason/params/actions；既有 reducer 测试保持通过；新增 `milestone_retry`、`protected_recheck_ok`、`solo_done` 的单测（含非法状态忽略）。
2. engine：protected 检查失败记录 `protectedFailure.milestoneId`，恢复事件后可回放；recoverAll 后状态一致；RunView 派生字段（timeline 过滤、截断、attention live 标记）。
3. AutoRunner（用合成 adapter）：审批后不调用任何外部 drive 也能推进到人工门/终态；并发 `kick` 只产生一次激活；失败→retryMilestone→再次激活；受保护文件恢复后继续。
4. 用户操作：verb 不在 Attention → 拒绝；promptDraftHash 不符 → `hash-mismatch`；非 owner → 403/forbidden；无 live agent → 拒绝/禁用；重复点击 → 只生效一次。
5. HTTP/SSE：state 按 sessionId 过滤；events 连接首发快照、变更推送（≤500ms 合并）；断开清理；actions 路由状态码与错误码。
6. 工具目录断言：`tools.getAll` 中本插件注册的 bt_* 工具只含保留的 4 个，四个已移除工具不存在。
7. Client 可纯逻辑测试的部分（store 过滤、降级轮询启停、i18n 字典完整性）在 jsdom/纯函数层覆盖；静态检查无 `require('@deepseek-ai/...')`。

### 10.2 验收场景（真实 DSH Web / Desktop，以截图、journal、网络与 inspect 为证）
1. **Teamwork 主闭环**：在隔离 profile 或桌面 profile 用 `/teamwork` 发起 fixture 任务 → 访谈 → lead 提交草案 → 对话内出现「草案批准卡」（标题/摘要/按钮）→ **点击批准前 journal 无 orchestrator/worker 事件且 worktree 不存在**；点击后 worktree 创建、orchestrator 计划、worker、门禁依次发生且无需模型再 drive；直到终审完成/进入人工门。证据：截图、journal 序列、`worktree` 存在、工具目录 inspect。
2. **模型不能代批**：检查 `tools.getAll` 不含已移除工具；让 lead 仅用保留工具，确认无法触发 approve/continue/accept/abort；在 HTTP 直接 POST actions 无认证/非 owner 被拒。
3. **Teamwork 人工门**：`reviewGate=human` 配置下里程碑通过门禁后出现人工门卡片与「等待我处理」；点击「通过并继续」恢复推进；「终止」-> aborted；状态与 RunView 一致。
4. **异常恢复**：分别构造 worker_failed、返工耗尽、protected_tests_changed、victory_rejected、final_audit_budget_exhausted 五种情形；UI 显示对应动作；逐一执行（含 protected 恢复前失败/恢复后成功、worker 失败后重试），journal 与状态符合 §5.10。
5. **Boost 闭环**：`/boost`（coder 与 investigator 各一）→ 运行条显示 round0→改进→验证；lead verify `revise`/预算耗尽/`reject` 出现人工门卡片，继续/接受/终止生效；`solo` 路由的 run 在 lead 回答后不再出现在运行条（completed）。
6. **会话隔离与零请求**：两个会话各有一个 run，运行条各自只显示自己的；无活跃 run 的会话（或全无 run 时）面板/运行条无状态请求（Network 记录）；dock 只有 SSE 一条连接。
7. **实时与摘要**：运行中 worker 完成后 ≤1s 运行条/面板更新（SSE 记录）；关键节点出现 lead 的 ≤2 句摘要且非周期；摘要不重复。
8. **重启恢复**：在 `orchestrating` / `awaiting_human` 时重启 DSH；重启后面板显示 run；打开来源会话后动作可用并能继续；无重复子代理。
9. **卡片过期/并发**：提交新草案后点击旧批准卡 → 拒绝并提示已变化；两个标签同时点击同一动作 → 只生效一次。
10. **i18n/主题/窄屏**：切换 zh/en 无需刷新，所有文案切换；深浅色主题下可读（截图）；窄屏面板可堆叠、按钮可用键盘操作。
11. **回归**：`node --test tests/*.test.mjs` 全绿；真实模型 E2E 脚本更新并通过（boost coder 至少一轮）。

### 10.3 证据缺口（实施期关闭）
- Action Card 第三方注册、SSE 长连接、DSH 事件名（`agent/created`、`turn/end`）、对 `zod` 依赖的加载：均需通过第一批原型验证（见 §10.4）。
- 真实模型对 action-card 块格式的遵从性需真实模型验证。
- 本规格未证明 UI 组件在 DSH 0.4.0-rc.1 所有布局（移动/窄屏）上的渲染细节；验收场景 10 覆盖。

### 10.4 实施顺序与首个可独立验证的切片
- **切片 0（原型，先做）**：在开发 profile 注册最小 Action Card kind + body，验证 DSH Web 中卡片可显示、按钮可点击并记录 decision；同时验证 webServer SSE 流式响应与 `auth:'required'`/peer；验证 `zod` 依赖加载与 `agent/created`/`turn/end` 事件可得。验收：截图 + 路由日志 + inspect 输出。
- **切片 1**：Host 权限拆分（移除 4 个工具）、`applyUserDecision`、RunView/attention、Teamwork 草案批准闭环（卡片→用户点击→worktree→orchestrator）、SSE state/events、AutoRunner 基础与串行化。验收：§10.2 场景 1、2 的最小走查 + 单测。
- **切片 2**：Teamwork 全人工门/异常 + attention 动作 + 内核补充 + 关键摘要；Boost 人工门与 solo 完成；运行条与面板详情/本地化/主题；旧 dock 与轮询删除。验收：§10.2 全部场景。
- **切片 3**：回归测试、真实 E2E 脚本迁移、文档更新。

### 10.5 回滚
- UI/客户端变更与 Host 新接口在同一插件版本发布；回滚即回退版本，engine journal 与 run 数据格式不需要迁移（新增内核事件只追加语义，旧数据可读）。旧 `bt_*` 工具的移除会改变模型可见工具，回滚版本即可恢复。

## 11. 术语

- **RunView**：Host 为 UI 派生的只读运行视图（含 Attention、进度、时间线、详情）。
- **Attention**：从 run 状态纯函数推导的「现在需要用户做什么」描述（reason + params + actions）。
- **决策卡**：DSH 原生 Action Card 的一种，插件注册的 kind/body，由 lead 的回答中的 `action-card` 块生成。
- **AutoRunner**：Host 内 per-run 串行的自动驱动循环。
- **用户专属动作**：只能由已认证用户在 UI 上触发的操作；不提供模型工具入口。
