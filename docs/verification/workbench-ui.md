# 工作台 A 切片验证记录

本文给维护者看：2026-12-31 的隔离 DSH 与真实 Chromium 验证证明了工作台 A 切片的哪些行为、哪些没有证明。当前交互以 [usage.md](../usage.md) 为准，实现边界见 [architecture.md](../architecture.md)。

## 这次验证覆盖了什么

- 日期：2026-12-31（Asia/Shanghai）。
- 环境：DSH 0.4.0-rc.2 的隔离 Web 宿主与隔离 `DSH_HOME`，本机真实 Chrome/Chromium，插件版本 0.0.1。本机没有独立的 `dsh` 可执行文件，验收通过临时 shim 调用应用内置的同一 CLI。
- 模型类别：`none`。场景使用 Orchestrator 确定性种子，不调用模型，不证明模型编排或回答质量。
- 场景：`workbench-ui`（10 项检查全部通过）与既有 `teamwork-merge-cleanup`（10 项检查全部通过，已适配“先从列表进详情、再点击动作”）。
- 原始验收目录在 `.tmp/acceptance/workbench-ui-20261231-11` 与 `.tmp/acceptance/teamwork-merge-cleanup-20261231-6`（不入库）；下列证据摘要来自该轮 `verdict.json` 与 `evidence/`。
- 仓库检查：本轮 `pnpm check`、`pnpm pack:verify` 与 `pnpm check:compat` 均通过。它们分别证明文档/单测、打包内容与已安装 DSH 的静态兼容性，不替代上面的真实浏览器结论。

## 工作台场景证明了什么

| 检查 | 结果 | 可观察证据 |
|---|---|---|
| `ui.icon-sidebar` | 通过 | 侧栏入口渲染内联 SVG：16×16、`fill=none`、`stroke=currentColor`、`stroke-width=1.7`、`aria-hidden=true`，5 个 `path/circle` 几何，无 emoji、底块或渐变。 |
| `ui.icon-dark` | 通过 | 将宿主切到暗色后 `data-ds-dark-theme` 为真，图标的计算颜色由 `rgb(15, 17, 21)` 变为 `rgb(249, 250, 251)`。 |
| `ui.plugin-manager-icon` | 通过 | 插件管理器列表出现已安装插件条目，条目中的 `img` 加载打包的 36×36 SVG（`complete=true`）。 |
| `ui.groups-exclusive` | 通过 | 6 个确定性运行分入「待我处理 / 进行中 / 已结束」三组（2/2/2），每个 id 只出现一次；终态但仍待合并的 Teamwork run 只在待我处理组。 |
| `ui.rows-passive` | 通过 | 每行是原生 `button` 且没有嵌套按钮/行内动作；标题、状态、相对时间可读，时间不含秒；待合并行显示 attention 标题「运行已完成，等待合并」而非裸「已完成」。 |
| `ui.runbar-single-attention` | 通过 | 当前会话有两个待处理运行时，输入框上方只显示最新一条、一个「查看」按钮和「另有 1 项待处理」；没有动作按钮、时间线或展开控件。 |
| `ui.runbar-opens-detail` | 通过 | 点击「查看」打开工作台并直接聚焦同一个 run 的详情（`data-run-id` 与预期一致）。 |
| `ui.detail-action-moves-group` | 通过 | 在 Boost 人工门详情中点击「接受当前结果」，产品状态变为 `completed` 且 `attention=null`；返回列表后该 run 已进入已结束组，计数从 2/2/2 变为 1/2/3。 |
| `ui.quiet-running-pointer` | 通过 | 只有运行中 run 的会话，输入框上方显示一条安静进度「等待路由」，没有待处理文案、额外数量、动作、时间线或展开控件。 |
| `ui.narrow-viewport` | 通过 | 1024px 视口下工作台宽度不超过主列，`scrollWidth <= clientWidth + 1`。 |

此外，既有 `teamwork-merge-cleanup` 场景在新列表/详情结构下重新通过：真实浏览器从详情执行 merge/cleanup、验证真实 Git 祖先关系、验证脏工作树和未合并分支的拒绝、验证动作路由状态码，并确认所有按钮仍由 Host 状态决定。

## 图标资产做了哪些静态检查

单元测试 `tests/client-workbench.test.mjs` 检查：

- 侧栏代码使用内联合并图标，不含旧 emoji；
- `icon.svg` 为 36×36 透明单色描边、无渐变/底块/位图，且含 2 个圆点和 3 条路径；
- `icon-180.png` 是 180×180 的 RGBA PNG；
- 中英文分组标题分别为「待我处理」/`Needs you`。

## 这份记录不能证明什么

- 不证明真实模型能完成 `/boost` 或 `/teamwork`，也不覆盖模型质量、真实凭据、真实并发或预算耗尽路径。`workbench-ui` 的模型类别是 `none`。
- 不证明 DSH 全局 attention inbox（B 切片）：本切片没有新增全局入口、跨插件 item 契约或与 `dsh-notify-me` 的迁移。
- 插件管理器只核对了列表条目中的 36×36 SVG 图标加载；没有另开插件详情页或检查 `icon-180.png` 在远端商店的展示。
- 没有重新跑真实模型 Action Card 流程；Action Card 的布局和逻辑在本切片未改动，详情动作由 `teamwork-merge-cleanup` 的真实浏览器点击覆盖。
- 浏览器验证运行在隔离 DSH Web + Chrome/Chromium，不证明 Electron Desktop 外壳的表现。

## 如何复跑

先准备可用的 DSH CLI 与 Chromium，并让隔离环境运行：

```powershell
$env:DSH_CLI = '<DSH CLI 路径>'
pnpm acceptance -- --scenario workbench-ui
pnpm acceptance -- --scenario teamwork-merge-cleanup
```

`workbench-ui` 不需要模型；`teamwork-merge-cleanup` 同样使用确定性种子。两者都会新建 `.tmp/` 下的隔离运行目录并输出 `verdict.json` 与证据清单。
