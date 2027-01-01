# 截图索引

本目录同时保存已归档的验证证据和当前商店展示截图。两类文件不能互相替代。

## 验证记录截图

2026-12-30，DSH `0.4.0-rc.2`，真实 Chromium 隔离环境：

| 文件 | 内容 |
|---|---|
| [boost-complete.png](boost-complete.png) | Boost coder 到 `completed` 后的会话页面 |
| [action-card-before.png](action-card-before.png) | 真实 Action Card 批准前，包含卡片与运行条 |
| [action-card-after.png](action-card-after.png) | 点击批准后的 `Processed: Approved` |
| [teamwork-complete.png](teamwork-complete.png) | Teamwork 到 `completed` 后的会话页面 |
| [sse-reconnecting.png](sse-reconnecting.png) | SSE 断开后运行条显示重连提示 |
| [sse-recovered.png](sse-recovered.png) | SSE 恢复后运行条不再显示重连提示 |
| [locale-en-panel.png](locale-en-panel.png) | 英文面板 |
| [locale-zh-panel.png](locale-zh-panel.png) | 中文面板 |
| [open-session-before.png](open-session-before.png) | 面板详情中的来源会话与 `Open session` 按钮 |
| [open-session-after.png](open-session-after.png) | 点击后回到来源会话 |
| [runbar-discovery.png](runbar-discovery.png) | 无命令行且未打开面板时，刷新后由运行条发现已有 run |

这些截图只用于 [ui-interaction.md](../verification/ui-interaction.md) 与 [real-model.md](../verification/real-model.md) 记录的验证结论。截图已裁掉侧栏账号区域；真实模型截图 Environment 面板中的本机工作区绝对路径已遮除。

## 商店展示截图

2027-01-01，隔离 DSH `0.4.0-rc.2` 与真实 Chromium；[screenshots.json](../../screenshots.json) 按商店顺序列出这五个文件：

| 文件 | 内容 | 状态来源 |
|---|---|---|
| [market-workbench.png](market-workbench.png) | 工作台三个互斥分组与被动列表行 | 确定性种子状态 |
| [market-action-card-before.png](market-action-card-before.png) | 原生批准卡片与单行运行指针，只有 `View` | 回环脚本模型验收 |
| [market-action-card-after.png](market-action-card-after.png) | 浏览器点击批准后的卡片与运行指针 | 回环脚本模型验收 |
| [market-teamwork-complete.png](market-teamwork-complete.png) | Teamwork 完成与最终树门禁结果 | 回环脚本模型验收 |
| [market-boost-complete.png](market-boost-complete.png) | Boost 完成详情 | 确定性种子状态 |

这些图片展示当前界面，但不证明真实模型能完成任务：确定性状态不调用模型，脚本模型由本机回环端点驱动。图片来自隔离环境与受控示例，不包含账号、令牌、本机用户名或私人工作区；历史验证证据继续使用上面的原名文件。
