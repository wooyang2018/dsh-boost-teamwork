# 工作台详情页验证记录

本文给维护者看：2027-01-01 的隔离 DSH 与真实 Chromium 验证证明了工作台详情页 Slice 1 的哪些行为、哪些没有证明。当前交互以 [usage.md](../usage.md) 为准。

## 这次验证覆盖了什么

- 日期：2027-01-01（Asia/Shanghai）。
- 环境：DSH `0.4.0-rc.2` 的隔离 Web 宿主与隔离 `DSH_HOME`，本机真实 Chrome/Chromium；模型类别 `none`（不调用模型）。
- 场景：`workbench-ui`（16 项检查全部通过）与 `teamwork-merge-cleanup`（10 项检查全部通过）。
- 验收 profile 不安装、不引用 `dsh-notify-me`；工作台的「待我处理」分组和详情功能在该 profile 中独立工作。
- 原始验收目录在 `.tmp/acceptance/workbench-ui-20270101-4` 与 `.tmp/acceptance/teamwork-merge-cleanup-20270101-1`（不入库）；下列结论来自该轮 `verdict.json` 与 `evidence/`。
- 仓库检查：本轮 `pnpm check`、`pnpm pack:verify` 与 `pnpm check:compat` 均通过；它们分别证明文档/测试、打包内容与已安装 DSH 的静态兼容性，不替代上面的真实浏览器结论。

## 工作台场景证明了什么

| 检查 | 结果 | 可观察证据 |
|---|---|---|
| `ui.detail-draft-default` | 通过 | 打开 Teamwork 草案待批准 run：摘要事实可见，规格草案 `data-open=true` / `aria-expanded=true` 且文本可见；时间线、里程碑与门禁、运行信息为折叠且内容不可见。 |
| `ui.detail-teamwork-collapse` | 通过 | 已合并待清理 run：摘要显示里程碑、分支与「最终门禁：通过」；规格草案默认折叠、时间线默认折叠、里程碑与门禁默认折叠、运行信息默认折叠。展开时间线后可见、再收起隐藏；展开里程碑与门禁后，finding 与 evidence 在各自「发现与证据」展开前仍不可见，展开后分别可见；运行信息展开后出现会话与「打开会话」按钮。 |
| `ui.detail-boost-summary` | 通过 | Boost 人工门：摘要显示「路由：coder」「轮次：1 · 改进 1/1」「激活 2/12」；无规格草案区；时间线/尝试与验证/运行信息默认折叠；展开尝试记录后可见原有 `boost_worker_l0` 内容，再收起隐藏。 |
| `ui.detail-run-switch-reset` | 通过 | 在 Teamwork 详情展开运行信息后返回列表，再打开 Boost 详情，后者时间线、尝试记录与运行信息均按默认折叠，没有继承前一个 run 的展开状态。 |
| `ui.detail-same-run-snapshot-state` | 通过 | 在 Boost 人工门详情展开「尝试记录与 Lead 验证」后，直接点击「接受当前结果」并等待同一 run 的状态变为 `completed`、`attention=null`；不返回列表，折叠区仍为 `data-open=true` / `aria-expanded=true`，原尝试文本继续可见。 |
| `ui.plugin-manager-detail-icon` | 通过 | 从插件管理器列表进入 Boost + Teamwork 详情页，标题可见，详情 hero 的 36×36 图标完成加载且可见。 |

此前 A 切片的 10 项检查（图标、互斥分组、被动列表、单行运行指针、点开同一 run 详情、从详情接受跨组、安静运行指针、暗色图标、插件管理器列表图标、1024px 视口）全部保留并通过。`teamwork-merge-cleanup` 的 10 项检查也全部通过，确认详情首屏动作与真实 Git 合并/清理路径未回归。

可见截图（位于上述 `.tmp` 目录内）：

- `detail-draft-default.png`：草案待批准详情，草案默认展开。
- `detail-teamwork-summary.png`：Teamwork 合并待处理详情的默认摘要态。
- `detail-teamwork-evidence.png`：展开里程碑/门禁并展开逐门禁「发现与证据」后的状态。
- `detail-boost-summary.png`、`detail-boost-attempts.png`：Boost 摘要与展开尝试记录。
- `detail-same-run-state.png`：Accept 快照更新后，同一 run 的 Attempts 折叠区仍展开。
- `detail-teamwork-run-info.png`：展开运行信息。
- `plugin-manager-detail.png`：插件管理器详情页的 36px 图标。

## 这份记录不能证明什么

- 不证明真实模型流程或模型质量：本次没有模型工具、提示词、状态机或 Action Card 语义变化，模型类别为 `none`。
- 同一 run 的展开状态保持只在 Boost 人工门点击 Accept 的快照更新路径上验证；没有逐动作复验 merge、cleanup、retry 等其他状态更新。
- 没有核对 `icon-180.png` 在远端商店/市场发布后的展示；只验证了本地插件管理器列表与详情页的 36×36 图标。
- 浏览器验证在隔离 DSH Web 与 Chrome/Chromium 中进行，不证明 Electron Desktop 外壳的表现。
- 不包含 Slice 2（列表+详情两栏、Action Card 的工作台入口）。

## 如何复跑

```powershell
$env:DSH_CLI = '<DSH CLI 路径>'
pnpm acceptance -- --scenario workbench-ui
pnpm acceptance -- --scenario teamwork-merge-cleanup
```

两个场景都使用确定性种子，不需要模型；都会新建 `.tmp/` 下的隔离运行目录并输出 `verdict.json` 与证据清单。
