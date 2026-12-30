# 验证记录索引

这些页面是证据记录，不是操作指南。它们按日期记录当时的 DSH 版本、模型、隔离环境和结果；当前接口与状态以 [DETAIL.md](../DETAIL.md) 和 [architecture.md](../architecture.md) 为准。

## 最近一次验证能证明什么

2026-12-30 在 DSH `0.4.0-rc.2`、`deepseek-v4.1-flash` 上完成了以下验证：

| 范围 | 结果 | 证据 |
|---|---|---|
| Boost coder 真实模型闭环 | `boost-980c1be4` 到 `completed`；生成测试 2/2 通过 | [real-model-e2e.md](real-model-e2e.md) |
| Teamwork 真实 Action Card 与闭环 | 真实 lead 出卡；浏览器点击批准；最终树门禁与 finalize 后 `teamwork-c60aaa5e` 到 `completed`；生成测试 4/4 通过 | [real-model-e2e.md](real-model-e2e.md) |
| 浏览器 UI 机制 | 真实 Chromium 中验证 Action Card、SSE 断线重连与 5 秒降级轮询、zh/en 切换、打开来源会话、刷新后运行条发现 | [ui-interaction-verification.md](ui-interaction-verification.md) |
| 自动化回归 | 2026-12-30 整理前完整测试 104 项通过 | 两个验证记录及仓库测试 |

## 这些记录不能证明什么

- 真实模型验证是单会话、单 run 的闭环，没有覆盖并发多 run、计划/门禁报告非法重试、预算耗尽、最终树修复或 worker 失败恢复。
- 2026-12-30 后半段新增的 Spec 阶段、命令证据账本 `bt_run_command`、条件式 Victory Auditor，以及 worktree 的 `mergeWorktree` / `cleanupWorktree`，只有合成 adapter、fake host 和真实 git 单测，没有做真实模型 E2E。
- 真实浏览器验证早于上述 UI 新动作的加入，`mergeWorktree` / `cleanupWorktree` 以及 Spec/Victory 相关界面没有重新做浏览器实测。
- 测试 fixture 使用完全权限绕过 Windows 沙箱 ACL 限制；这不能证明默认 `workspace-write` 配置下子代理可以执行命令。

## 文件

- [real-model-e2e.md](real-model-e2e.md)：2026-12-29 的首次真实模型验证与 2026-12-30 的凭据复验。
- [ui-interaction-verification.md](ui-interaction-verification.md)：2026-12-30 当前有效的 UI 验证结论，以及 `80e7f05` 历史基线的归档入口。
- 历史基线全文：[2026-12-30-ui-baseline-verification.md](../archive/2026-12-30-ui-baseline-verification.md)。
