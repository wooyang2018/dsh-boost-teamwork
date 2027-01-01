# 工作台详情页收敛规格（Slice 1）

- 日期：2027-01-01
- 状态：已实现（2027-01-01）；验证见 docs/verification/workbench-detail.md
- 范围：Boost + Teamwork 插件详情页的摘要优先与折叠区；单栏导航保持不变
- 前置：A 切片（`specs/2026-12-30-workbench-attention-inbox.md`）已实现；本规格不修改 A

## 1. 背景与目标

A 切片把入口、分组、被动列表和单行运行指针收敛完成，但 `RunDetail` 仍按顺序平铺标题、attention、元信息、时间线、Boost/Teamwork 详情、门禁、证据与草案；来源的 show case 度量过 Teamwork 详情 `scrollHeight=1680 / clientHeight=980`。用户打开详情时，需要先越过大量细节才能确认“现在怎样、需要我做什么”。

本切片只改插件客户端详情页的呈现：

- 首屏先看到状态、注意项/动作与摘要事实；
- 时间线、Boost 尝试/Lead 验证、Teamwork 里程碑/门禁/证据、运行信息默认折叠，按需展开；
- 规格草案在待批准时默认展开；
- 所有现有信息仍可访问，所有动作与权限逻辑不变；
- 不引入 DSH 通用 inbox，不依赖、读取或修改 `dsh-notify-me`；没有该插件的用户同样完整可用。

成功信号：打开任一待处理 run，首屏可以确认原因并执行原动作；展开折叠区后信息与现实现等价；不增加侧栏入口、不增加 Host 字段、不改变运行指针与列表行为。

## 2. 范围与非目标

### 2.1 本切片包含

1. `RunDetail` 重构为“头部 → attention 卡（如有）→ 摘要事实 → 可折叠区”。
2. 新增共享的 `Disclosure` 组件，统一折叠标题、计数/摘要与展开/收起行为。
3. 详情字段重新归位：摘要事实、规格草案、时间线、模式专属细节、运行信息。
4. 门禁项内的 findings/evidence 单独折叠。
5. 同步中英文文案、当前行为文档与验证记录。
6. 扩展 `workbench-ui` 真实浏览器验收；`teamwork-merge-cleanup` 作为动作回归。

### 2.2 非目标

- 不做 DSH 通用 attention inbox、跨插件契约或全局入口；不改 `dsh-notify-me`。
- 不做 Slice 2：两栏/响应式 master-detail、Action Card 的「在工作台查看」入口。待 Slice 1 真机结果后另行确认。
- 不改侧栏入口名、面板标题、图标、列表行、运行指针与文案。
- 不改 Host 路由、`RunView` 字段、journal 事件、模型工具、提示词、状态机；不新增运行时依赖。
- 不改动作按钮的顺序/可用性/权限；不新增动作确认。
- 不重跑真实模型流程；不验证已发布远端商店的 `icon-180.png` 展示。
- 不修改并行会话的未提交改动，不 push。

## 3. 用户与场景

1. **处理待办**：用户从侧栏或运行指针打开一个待批准/待确认/待合并的 run，首屏看到原因与动作，不需要滚动经过时间线和证据。
2. **审阅草案**：Teamwork 草案待批准时，规格草案默认展开；用户审阅后可执行原「批准并开始」动作。
3. **查看门禁证据**：需要复核时，展开「里程碑与门禁」，再展开某个 gate 的「发现与证据」，看到完整的 findings、命令、退出码、hash 与摘要。
4. **回看 Boost**：路由/轮次/预算与摘要事实可见；尝试记录与 Lead 验证按需展开。
5. **查看运行信息**：会话、创建/更新时间、worktree 完整路径、Teamwork 完整性/执行路径/代次在运行信息折叠区中，并可打开来源会话。

## 4. 需求与验收

### 4.1 详情顺序与摘要

- 顺序固定为：头部 → attention 卡（如有）→ 摘要事实 → 折叠区。头部保持现有返回、模式、标题与进度状态。
- attention 卡继续使用现有 `ActionButtons`，标题/描述/动作都位于折叠区之外。
- 摘要事实始终可见，紧凑网格并在窄宽度换行：
  - Boost：路由、轮次与改进（`panel.boost.round`）、激活预算（`panel.budget.activations`）。
  - Teamwork：里程碑已通过/总数、激活预算、返工预算、分支；`finalGatePassed === true` 时再显示「最终门禁：通过」。未通过/未运行时不显示通过。
- 摘要不重复 attention 描述、时间线内容或原始门禁证据。

### 4.2 折叠区与默认值

| 区块 | 默认 | 内容 |
|---|---|---|
| 规格草案（Teamwork，有草案时） | 仅 `attention.reason === 'teamwork-draft-approval'` 时展开，其余折叠 | 标题带草案 hash；展开为现有完整 `<pre>` 草案；不再叠加旧的草案开关按钮 |
| 时间线 | 折叠 | 标题显示条数；展开沿用现有 `Timeline`（最近 20 条 + 展开全部） |
| 尝试记录与 Lead 验证（Boost） | 折叠 | 标题显示尝试/验证数；展开为现有 attempts、Lead verdicts |
| 里程碑与门禁（Teamwork） | 折叠 | 标题显示已通过里程碑/总数；展开为现有 milestone 行、依赖、文件、每轮门禁与 verdict |
| 门禁项内的发现/证据 | 在里程碑区内仍折叠 | 每个 gate 项显示 role · verdict 与发现/证据计数；展开显示现有 `FindingsList` 与 `EvidenceList`；无发现且无证据时显示 muted「无发现或证据」，不提供空开关 |
| 运行信息 | 折叠 | 会话（含现有打开会话按钮）、创建/更新时间、worktree 分支与完整路径；Teamwork 另含完整性模式、执行路径、编排代次 |

- Teamwork 无草案时保留一行「规格草案：尚未提交」提示，不使用折叠区。
- Boost 顺序：摘要 → 时间线 → 尝试与 Lead 验证 → 运行信息。
- Teamwork 顺序：摘要 → 规格草案 → 时间线 → 里程碑与门禁 → 运行信息。
- 折叠不删除数据：展开后应显示原先位于 RunDetail 的所有字段。

### 4.3 状态与交互

- 折叠状态属于当前选中的 run：切换 run 时重置默认；同一 run 的 SSE/轮询更新保留用户当前展开/收起选择。
- 通过在 `OrchestrationPanel` 用 `key={selected.id}` 渲染 `RunDetail` 实现；同时修复现有草案开关跨 run 串状态的问题。
- 规格草案在 run 进入草案待批准时默认展开；用户手动收起后，同一 run 的后续快照不反复强制展开。实现可用以 attention reason 为变化的派生 key/状态，不改变服务端数据。
- 选中 run 从快照消失时，继续按现有行为回到列表。
- pending/error 仍显示在详情上方；折叠不影响动作可用性。
- 空数组/空字段沿用现有文案；不伪造占位数据。

### 4.4 可访问性与视觉

- `Disclosure` 使用原生 `button`，`type="button"`、`aria-expanded`、`aria-controls`；内容区 `id` 对应、`role="region"`、`aria-label` 为标题；折叠时内容使用 `hidden`，不可被读屏/键盘访问。
- chevron 使用 `aria-hidden`；保留按钮键盘焦点；标题与摘要可被读屏读出。
- 保持 1040px 阅读宽度与单栏导航。
- 摘要事实与 attention 是主要表面；折叠区使用细分隔线和留白，不再为每个区块套大描边卡片。
- 继续使用 host tokens；分区标题不恢复全大写/额外字距样式。

## 5. 设计

### 5.1 组件与渲染

在 `src/client/client.js` 增加共享 `Disclosure`（props：title、可选 summary、defaultOpen、dataDisclosure、children）。按钮控制 section 展开；内容始终以 `hidden` 切换，保留稳定 DOM 与可访问引用。

`RunDetail`：

- 保留 `RunDetail` 接口（`v, t, onBack, onAction, pending`）。
- 保留头部、attention 卡和 `ActionButtons` 原样。
- 增加摘要事实区（`data-boost-teamwork="detail-summary"`）。
- 用 `Disclosure` 替换原时间线/Boost/Teamwork/草案各节；原 `Timeline`、`FindingsList`、`EvidenceList` 内容原样复用。
- 移除 `RunDetail` 的 `draftOpen` 状态和旧草案按钮；草案展开由 `Disclosure` 管理。
- 为验收提供稳定锚点：`data-boost-teamwork="disclosure"`、`data-disclosure="spec-draft|timeline|attempts|milestones|run-info"`、`data-boost-teamwork="gate-evidence"`、`data-boost-teamwork="detail-summary"`。
- `OrchestrationPanel` 渲染 `RunDetail` 时增加 `key={selected.id}`。

### 5.2 数据流

只读 `RunView`：

- 新建的摘要事实由现有 `v.boost`、`v.teamwork`、`v.timeline` 派生；`approved` 为 `milestones.filter(m => m.state === 'approved').length`。
- 不新增字段、接口、持久化或状态归属；折叠状态仅是 `RunDetail` 内的局部 UI 状态。
- 不改 `store`、SSE、HTTP 路由与 `ApplyUserDecision` 路径。

### 5.3 文案

- 中英文词典同步增加：详情折叠区标题（里程碑与门禁、尝试记录与 Lead 验证、运行信息）、摘要事实（里程碑、分支、最终门禁通过）、门禁发现/证据切换与计数、无发现或证据、时间线条数、尝试/验证计数、草案未提交提示。
- 仍用现有 `t()` 与 locale 字典；不新增运行时依赖。

## 6. 边界与失败

- 时间线为空、里程碑为空、门禁为空、findings/evidence 为空、无草案、无 worktree：显示现有/新增空态，不渲染损坏的空开关。
- 长草案、长命令、长路径：沿用现有换行、滚动与 `clip`/截断；摘要事实在窄宽度换行，不引入横向滚动。
- 切换 run：由 `key={selected.id}` 重建，折叠状态重置，旧草案开关不再泄漏到新 run。
- 同一 run 的实时快照：同一组件实例、不重挂，展开/收起状态保留；规格草案在进入草案待批准时按规则展开。
- 动作错误：仍由 `OrchestrationPanel` 在详情上方展示；不影响折叠/展开。
- 与 `dsh-notify-me` 无关：不读取其 DOM/状态、不依赖其服务；验收 profile 不安装它也可全部通过。

## 7. 质量属性

- 可访问性：原生按钮、`aria-expanded`/`aria-controls`、`hidden` 内容、稳定区域标签；键盘可操作。
- 性能：仅客户端状态切换；折叠内容保持现有 DOM 规模（数据已被 RunView 限制），不新增请求/订阅/定时器。
- 兼容性：不新增依赖、不改 manifest/export/版本；依赖现有 React 版本（已使用 hooks/useSyncExternalStore）。
- 安全：无动作/权限改动；折叠不隐藏 attention 卡或任何动作。

## 8. 依赖与假设

- 现有 `RunView` 字段足以派生摘要；不新增 Host 数据。
- 不实现 Slice 2；不修改 `dsh-notify-me`；真实模型与远端商店图标验证不在本切片。
- 验收使用现有隔离 DSH 0.4.0-rc.2 + 真实 Chromium；不连接日常 profile。
- 仓库 `specs/` 为规格位置；新规格不修改已完成的 A 规格。

## 9. 方案决策

- **摘要优先而非两栏**：先用最小改动解决详情过长，再根据真实截图决定布局；两栏留待 Slice 2。
- **Attention 卡与动作保持顶部不可折叠**：避免摘要优先变成隐藏决策依据；证据折叠后仍可一键展开。
- **保留全部信息**：折叠不是删字段；新增摘要只重组现有字段。
- **仅客户端实现**：不需要 Host/API/模型变化，因此不重跑真实模型。
- **被拒绝的方案**：只隐藏时间线但仍把所有门禁证据平铺（长页问题仍在）；直接把详情做成两栏（改动过大且本切片明确延后）；在侧栏接入全局 inbox 或 `dsh-notify-me`（超出插件边界）。

## 10. 测试与发布验证

- **真实浏览器**（隔离 DSH + Chromium，模型类别 `none`）扩展 `tools/acceptance/scenarios/workbench-ui.mjs`：
  - 增加 Teamwork 草案待批准种子（主会话），同步更新分组/运行指针计数。
  - 给 Teamwork 完成 run 的门禁加入 finding 与 evidence 以验证证据折叠。
  - 断言摘要事实与 attention 首屏可见；时间线/门禁/证据/运行信息默认折叠；展开/收起有效；草案待批准默认展开、普通 run 默认折叠；Boost facts/尝试/Lead 验证；运行信息与打开会话；切换 run 状态重置；既有 A 检查全部保持。
  - 尝试在插件管理器详情页补本地 36px 图标检查；无法稳定定位则记录为未覆盖。
  - 回归 `teamwork-merge-cleanup`，确认详情动作路径未回归。
- **仓库门禁**：`pnpm check`（docs + 全量测试）、`pnpm pack:verify`、`pnpm check:compat`。
- **证据记录**：新增 2027-01-01 验证记录并接入 docs 索引；只记录实际运行结果与真实截图路径。真实模型未重跑、远端商店图标未核对等作为显式缺口。
- **回滚**：纯 UI 变动，无数据/API 迁移，回滚本切片提交即可。

## 11. 未决事项

无。Slice 2（两栏 + Action Card 工作台入口）另行确认，不在本规格内。
