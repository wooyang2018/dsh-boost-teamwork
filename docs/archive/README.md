# 历史归档索引

归档保留原始过程、当时判断和失败记录。它们帮助解释某个决定如何形成，但不再作为实现、使用或验收依据。每篇顶部的引用链接已改到当前路径，正文保留当时写法。

| 文档 | 当时是什么 | 当前替代 |
|---|---|---|
| [specs/2026-12-29-boost-teamwork.md](specs/2026-12-29-boost-teamwork.md) | 2026-12-29 批准的首版规格 | [architecture.md](../architecture.md)、[DETAIL.md](../DETAIL.md) |
| [specs/2026-12-30-boost-teamwork-ui-interaction.md](specs/2026-12-30-boost-teamwork-ui-interaction.md) | 对话优先 UI 交互改造的批准规格 | [architecture.md](../architecture.md)、[ui-interaction-verification.md](../verification/ui-interaction-verification.md) |
| [2026-12-30-ui-baseline-verification.md](2026-12-30-ui-baseline-verification.md) | 无凭据隔离 Web 的 UI 基线验证（commit `80e7f05`） | [ui-interaction-verification.md](../verification/ui-interaction-verification.md) |
| [s0-findings.md](s0-findings.md) | DSH `0.4.0-rc.1` 扩展点探测记录 | [architecture.md](../architecture.md) |
| [s1-progress.md](s1-progress.md) | S1/S2 进行中的进度快照 | [architecture.md](../architecture.md)、[verification/README.md](../verification/README.md) |
| [s2-implementation.md](s2-implementation.md) | 2026-12-29 决策后的实现切片记录 | [architecture.md](../architecture.md) |
| [optimization-plan.md](optimization-plan.md) | 早期吸收开源实践与对齐官方的计划 | [antigravity-analysis.md](../antigravity-analysis.md) |
| [reference-strategy.md](reference-strategy.md) | “官方行为 + GitHub 工程实践”的参考策略调研 | [architecture.md](../architecture.md) 的来源说明 |
| [teamwork-reference-survey.md](teamwork-reference-survey.md) | Teamwork 提示词与同类项目的对比调研 | [antigravity-analysis.md](../antigravity-analysis.md) |
| [worktrees-research.md](worktrees-research.md) | DSH `0.4.0-rc.1` 实验性 worktrees 服务的只读调研 | [worktree-isolation.md](../worktree-isolation.md) |
| [antigravity-sync-2026-12-24.md](antigravity-sync-2026-12-24.md) | 官方 Antigravity 二进制哈希与行为同步记录 | [antigravity-analysis.md](../antigravity-analysis.md) |

## 使用提示

- 需要当前工具名、flags、状态或动作时，不要从归档复制。
- 需要追溯某条机制为何退役时，先查 [architecture.md](../architecture.md) 的“设计原则”和来源说明，再到归档查原始记录。
- 归档文档中的旧提交、旧测试数、旧路径和旧截图只表示当时状态。
