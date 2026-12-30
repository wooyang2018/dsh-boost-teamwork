# 截图索引

本目录保存验证记录引用的截图。截图只证明截图当时的页面状态，不是当前界面快照。

## 当前验证截图

2026-12-30，DSH `0.4.0-rc.2`，真实 Chromium 隔离环境：

| 文件 | 内容 |
|---|---|
| [bt-verify-boost-complete.png](bt-verify-boost-complete.png) | Boost coder 到 `completed` 后的会话页面 |
| [bt-verify-card-before.png](bt-verify-card-before.png) | 真实 Action Card 批准前，包含卡片与运行条 |
| [bt-verify-card-after.png](bt-verify-card-after.png) | 点击批准后的 `Processed: Approved` |
| [bt-verify-teamwork-complete.png](bt-verify-teamwork-complete.png) | Teamwork 到 `completed` 后的会话页面 |
| [bt-verify-sse-reconnecting.png](bt-verify-sse-reconnecting.png) | SSE 断开后运行条显示重连提示 |
| [bt-verify-sse-recovered.png](bt-verify-sse-recovered.png) | SSE 恢复后运行条不再显示重连提示 |
| [bt-verify-locale-en.png](bt-verify-locale-en.png) | 英文面板 |
| [bt-verify-locale-zh.png](bt-verify-locale-zh.png) | 中文面板 |
| [bt-verify-open-session-before.png](bt-verify-open-session-before.png) | 面板详情中的来源会话与 `Open session` 按钮 |
| [bt-verify-open-session-after.png](bt-verify-open-session-after.png) | 点击后回到来源会话 |
| [bt-verify-runbar-discovery.png](bt-verify-runbar-discovery.png) | 无命令行且未打开面板时，刷新后由运行条发现已有 run |

这些截图只用于 [ui-interaction-verification.md](../verification/ui-interaction-verification.md) 与 [real-model-e2e.md](../verification/real-model-e2e.md) 记录的验证结论。截图已裁掉侧栏账号区域。

## 历史截图

`archive/` 保存旧 UI 基线截图，只被归档验证记录引用：

- [orchestration-panel.png](archive/orchestration-panel.png)
- [ui-panel.png](archive/ui-panel.png)
- [ui-detail.png](archive/ui-detail.png)
- [ui-runbar.png](archive/ui-runbar.png)

这些截图对应 commit `80e7f05` 的旧交互，不能用于判断当前 UI。
