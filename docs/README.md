# Boost + Teamwork 文档

本目录只保留当前实现说明和验证记录。实现事实以源码和当前文档为准；验证记录只证明特定日期、版本和环境下的结果，不代表后续所有改动都已实测。

## 当前文档

| 文档 | 类型 | 用途 |
|---|---|---|
| [architecture.md](architecture.md) | Explanation | 分层结构、控制流、设计取舍、数据与当前边界 |
| [usage.md](usage.md) | Reference | 命令、flags、模型工具、交互界面与已知限制；中文插件详情入口 |
| [usage.en.md](usage.en.md) | Reference | English usage reference; 英文插件详情入口 |
| [installation.md](installation.md) | How-to | 用 tarball 打包并安装到 DSH profile |
| [installation-notes.md](installation-notes.md) | Explanation | 为什么不用 `link:`，以及 Windows 安装 EPERM 的原因 |
| [releasing.md](releasing.md) | How-to | 维护者发布 npm 与 GitHub Release，核对注册表状态并恢复中断的发布 |
| [worktree-isolation.md](worktree-isolation.md) | Reference | Teamwork 的 worktree 生命周期、合并与清理规则 |
| [antigravity-analysis.md](antigravity-analysis.md) | Reference | Antigravity 行为解析，以及本插件的采用范围与结构差异 |

`usage.md` 被 `locale/zh.json` 的 `meta.detail` 引用，`usage.en.md` 被 `locale/en.json` 的 `meta.detail` 引用。修改文件名时必须同步更新两个 locale 文件和文档索引。

## 验证记录

先看 [verification/README.md](verification/README.md)，它列出最近一次真实模型与真实浏览器验证的范围，以及仍未实测的路径。

- [real-model.md](verification/real-model.md)：真实模型运行、发现的问题与修复。
- [workbench-ui.md](verification/workbench-ui.md)：2026-12-31 工作台 A 切片的确定性真实浏览器验证。
- [workbench-detail.md](verification/workbench-detail.md)：2027-01-01 工作台详情页（摘要优先、折叠区）的确定性真实浏览器验证。
- [ui-interaction.md](verification/ui-interaction.md)：2026-12-30 的 Action Card、SSE、locale、来源会话与运行条历史验证。
- [screenshots/README.md](screenshots/README.md)：验证截图索引。

## 推荐阅读顺序

- 使用插件：先读 [usage.md](usage.md)，安装或升级时读 [installation.md](installation.md)。
- 修改实现：读 [architecture.md](architecture.md)，涉及 Teamwork 隔离时再读 [worktree-isolation.md](worktree-isolation.md)，动手前查看 [verification/README.md](verification/README.md) 的未覆盖项。
- 核对验证结论：直接看 [verification/README.md](verification/README.md)，需要原始过程和截图时进入各验证记录。
- 追溯历史实现或旧方案：查看 `git log` 与当时提交的文档差异，不在 `docs/` 保留过期的架构或规格副本。
