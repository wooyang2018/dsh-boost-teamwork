# 验证记录索引

这些页面是证据记录，不是操作指南。它们按日期记录当时的 DSH 版本、模型、隔离环境和结果；当前接口与状态以 [usage.md](../usage.md) 和 [architecture.md](../architecture.md) 为准。

## 最近一次验证能证明什么

### 2027-01-01：工作台详情页 Slice 1（确定性 UI）

在 DSH `0.4.0-rc.2` 的隔离 Web 宿主、真实 Chrome/Chromium 中，模型类别为 `none`（不调用模型）：

| 范围 | 结果 | 证据 |
|---|---|---|
| 摘要优先与折叠区 | `workbench-ui` 16 项检查通过：草案待批准默认展开；时间线、Boost 尝试/Lead 验证、Teamwork 里程碑与门禁、逐门禁发现/证据、运行信息默认折叠且可展开；切换 run 重置折叠状态，同一 run 的 Accept 快照更新不收起已展开区 | [workbench-detail.md](workbench-detail.md) |
| 探索入口与既有 A 切片 | 原有的图标、互斥分组、被动列表、单行运行指针、详情动作、安静进度、暗色、插件管理器列表与 1024 视口检查全部保留通过 | [workbench-detail.md](workbench-detail.md) |
| 图标补查与动作回归 | 打开本地插件管理器详情页并确认 36×36 图标加载；`teamwork-merge-cleanup` 10 项检查通过，真实 Git 合并/清理路径未回归 | [workbench-detail.md](workbench-detail.md) |

### 2026-12-31：工作台 A 切片（确定性 UI）

在 DSH `0.4.0-rc.2` 的隔离 Web 宿主、真实 Chrome/Chromium 中，模型类别为 `none`（不调用模型）：

| 范围 | 结果 | 证据 |
|---|---|---|
| 侧栏图标 | 内联单色双路汇合图标、16px、`currentColor`，浅色/深色均随宿主 token；无 emoji/底块/渐变 | [workbench-ui.md](workbench-ui.md) |
| 互斥分组与被动列表 | 6 个确定性运行按「待我处理 / 进行中 / 已结束」分为 2/2/2，每个只出现一次；终态待合并只在待我处理组；列表行是无行内动作的按钮 | [workbench-ui.md](workbench-ui.md) |
| 运行条与详情 | 当前会话只显示一条待处理指针与数量；点击进入同 run 详情；从详情接受 Boost 人工门后 run 移入已结束；另一个只有运行中 run 的会话显示安静进度行 | [workbench-ui.md](workbench-ui.md) |
| 既有合并/清理回归 | `teamwork-merge-cleanup` 10 项检查通过：从详情执行真实按钮动作，真实 Git 合并、清理、拒绝非法清理 | [workbench-ui.md](workbench-ui.md) |

### 2026-12-30：真实模型记录（早于 A 切片）

在 DSH `0.4.0-rc.2`、`deepseek-v4.1-flash` 上完成了以下验证：

| 范围 | 结果 | 证据 |
|---|---|---|
| Boost coder 真实模型闭环 | `boost-980c1be4` 到 `completed`；生成测试 2/2 通过 | [real-model.md](real-model.md) |
| Teamwork 真实 Action Card 与闭环 | 真实 lead 出卡；浏览器点击批准；最终树门禁与 finalize 后 `teamwork-c60aaa5e` 到 `completed`；生成测试 4/4 通过 | [real-model.md](real-model.md) |
| 当时浏览器 UI 机制 | 真实 Chromium 中验证 Action Card、SSE 断线重连与 5 秒降级轮询、zh/en 切换、打开来源会话、刷新后运行条发现 | [ui-interaction.md](ui-interaction.md) |
| 当时自动化回归 | 2026-12-30 整理前完整测试 104 项通过 | 两个验证记录及仓库测试 |

## 这些记录不能证明什么

- 真实模型验证是单会话、单 run 的闭环，没有覆盖并发多 run、计划/门禁报告非法重试、预算耗尽、最终树修复或 worker 失败恢复。
- 2026-12-31 的 `workbench-ui` 与 `teamwork-merge-cleanup` 是确定性种子加真实 DSH/浏览器/Git，不调用模型，不证明模型编排或回答质量；真实模型 E2E 仍是 2026-12-30 的有限记录。
- Spec/Victory 的脚本模型浏览器场景已加入 `tools/acceptance/`，但本索引不把未记录运行结果的场景算作已验收；Spec/Victory 仍没有真实模型 E2E 记录。
- 2026-12-30 的 [ui-interaction.md](ui-interaction.md) 早于 A 切片及合并/清理界面；它只能证明当时的 Action Card、SSE 和 locale 行为。新列表/运行条由 [workbench-ui.md](workbench-ui.md) 覆盖；合并/清理的真实浏览器行为由 2026-12-31 的确定性回归覆盖。
- 2027-01-01 的详情页验证没有重跑真实模型（本次无模型/提示词/Action Card 语义变化）；同一 run 的状态保持只在 Boost Accept 路径验证。
- A 切片当时只核对了插件管理器列表条目的 36×36 SVG；2027-01-01 的 `workbench-detail` 补查了本地插件详情页 hero 图标，但 `icon-180.png` 在远端商店的展示仍未核对。
- A 切片没有实现 DSH 全局 attention inbox（B 切片），也没有接入 `dsh-notify-me` 的 pending 面板。
- 测试 fixture 使用完全权限绕过 Windows 沙箱 ACL 限制；这不能证明默认 `workspace-write` 配置下子代理可以执行命令。
- 浏览器验证在隔离 DSH Web 与 Chrome/Chromium 中进行，不证明 Electron Desktop 外壳的表现。

## 文件

- [real-model.md](real-model.md)：2026-12-29 的首次真实模型验证与 2026-12-30 的凭据复验。
- [workbench-ui.md](workbench-ui.md)：2026-12-31 工作台 A 切片的确定性真实浏览器验证。
- [workbench-detail.md](workbench-detail.md)：2027-01-01 工作台详情页的确定性真实浏览器验证。
- [ui-interaction.md](ui-interaction.md)：2026-12-30 的 Action Card、SSE 与 locale 历史记录。
