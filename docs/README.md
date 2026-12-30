# Boost + Teamwork 文档

本目录包含当前文档、验证记录和历史归档。实现事实以源码和当前文档为准；验证记录只证明特定日期、版本和环境下的结果；归档文档不再作为实施或评审依据。

## 当前文档

| 文档 | 类型 | 用途 |
|---|---|---|
| [architecture.md](architecture.md) | Explanation | 分层结构、控制流、设计取舍、数据与当前边界 |
| [DETAIL.md](DETAIL.md) | Reference | 命令、flags、模型工具、交互界面与已知限制；也是插件详情入口 |
| [install.md](install.md) | How-to | 用 tarball 打包并安装到 DSH profile |
| [desktop-install-notes.md](desktop-install-notes.md) | Explanation | 为什么不用 `link:`，以及 Windows 安装 EPERM 的原因 |
| [worktree-isolation.md](worktree-isolation.md) | Reference | Teamwork 的 worktree 生命周期、合并与清理规则 |
| [antigravity-analysis.md](antigravity-analysis.md) | Reference | Antigravity 行为解析，以及本插件的采用范围与结构差异 |

`DETAIL.md` 的文件名同时被插件 locale 的 `meta.detail` 引用，不随其他文档一起改名。

## 验证记录

先看 [verification/README.md](verification/README.md)，它列出最近一次真实模型与真实浏览器验证的范围，以及仍未实测的路径。

- [real-model-e2e.md](verification/real-model-e2e.md)：真实模型运行、发现的问题与修复。
- [ui-interaction-verification.md](verification/ui-interaction-verification.md)：真实浏览器中的 Action Card、SSE、locale、来源会话与运行条验证。
- [screenshots/README.md](screenshots/README.md)：当前验证截图与历史截图的索引。

## 历史归档

[archive/README.md](archive/README.md) 按文档给出归档原因和当前替代入口。归档包括早期规格、调研、进度快照、旧安装说明和旧 UI 基线验证；其中的工具名、状态名和测试数保持当时写法，不代表当前实现。

## 推荐阅读顺序

- 使用插件：先读 [DETAIL.md](DETAIL.md)，安装或升级时读 [install.md](install.md)。
- 修改实现：读 [architecture.md](architecture.md)，涉及 Teamwork 隔离时再读 [worktree-isolation.md](worktree-isolation.md)，动手前查看 [verification/README.md](verification/README.md) 的未覆盖项。
- 核对验证结论：直接看 [verification/README.md](verification/README.md)，需要原始过程和截图时进入各验证记录。
- 追溯早期决策：从 [archive/README.md](archive/README.md) 进入，遇到与当前实现冲突的表述时以当前文档和源码为准。
