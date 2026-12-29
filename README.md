# Boost + Teamwork（DSH 插件）

为 DeepSeek Harness 提供两条多智能体编排主线：

- `/boost <任务>`：先由 lead 模型选择路由（solo / coder / investigator），再走“实现 → 对抗式改进 → 独立复核”流水线。
- `/teamwork <目标>`：访谈 → 规格审批 → **Git worktree 隔离**下的里程碑计划、worker 实现、多角度门禁与返工，最后经终局独立审计。

## 状态

- 宿主：DeepSeek Harness `0.4.0-rc.1`（`engines.dsh` 约束 `>=0.4.0-rc.1 <0.4.1`）。
- 测试：`node --test tests/*.test.mjs` → 53 项通过。
- 真实模型：Boost 已完整跑通 `coder → round0 → improvement → verifying → completed`（`boost-129c30cd`）；Teamwork 已跑通 worktree 创建、orchestrator 计划、worker 实现与门禁裁决（`teamwork-00f53bc1`）。
- 验证记录见 [docs/real-model-e2e.md](docs/real-model-e2e.md)、[docs/worktree-isolation.md](docs/worktree-isolation.md)。
- 反重力 Boost / Teamwork 实现解析（提示词对齐依据）：[docs/antigravity-analysis.md](docs/antigravity-analysis.md)。

## 命令

| 命令 | 说明 |
|---|---|
| `/boost <任务>` | 创建 Boost 运行并唤醒 lead 模型做 triage |
| `/teamwork [flags] <目标>` | 创建 Teamwork 运行（默认先访谈） |

`/teamwork` 支持 `[skip-interview]`、`[mode=development\|demo\|benchmark]`、`[path=general\|focused]`。

## 工具

`bt_status`、`bt_boost_triage`、`bt_boost_verify`、`bt_run_action`、`bt_teamwork_draft`、`bt_teamwork_approve`、`bt_teamwork_amend`、`bt_teamwork_event`。

## 文档

- 架构、来源与经验：[docs/architecture.md](docs/architecture.md)
- 反重力实现解析：[docs/antigravity-analysis.md](docs/antigravity-analysis.md)
- 使用说明：[docs/DETAIL.md](docs/DETAIL.md)
- 设计规格：[docs/specs/2026-12-29-boost-teamwork.md](docs/specs/2026-12-29-boost-teamwork.md)
- 隔离实现：[docs/worktree-isolation.md](docs/worktree-isolation.md)
- 真实模型验证：[docs/real-model-e2e.md](docs/real-model-e2e.md)
- 决策与调研：[docs/reference-strategy.md](docs/reference-strategy.md)、[docs/teamwork-reference-survey.md](docs/teamwork-reference-survey.md)、[docs/optimization-plan.md](docs/optimization-plan.md)

## 许可与第三方声明

MIT。角色提示词按 Antigravity 公开文档与本机安装的行为观察用自有措辞编写；早期蓝本的历史声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
