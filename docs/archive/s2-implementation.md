# 迭代记录（2026-12-29）：用户拍板后的实现（归档）

> **归档文档**：本文记录 2026-12-29 的实现切片，提到的 `protected-tests`、`amend`、`reviewGate`、`bt_run_action` 等机制后来已退役或移除。后续 Teamwork 隔离由“复制工作副本”改为**仅 Git worktree**（当前见 [worktree-isolation.md](../worktree-isolation.md)）；旧 Web UI 截图见 [screenshots/archive/orchestration-panel.png](../screenshots/archive/orchestration-panel.png)；真实模型验证见 [verification/real-model-e2e.md](../verification/real-model-e2e.md)；当前状态见 [architecture.md](../architecture.md)。
>
## 用户决策

1. 防篡改做**精简版**：`protected-tests` + 三态裁决（`verified/refuted/unverified`），**不做 canary**。
2. 补 `amend` 与可配置 `reviewGate: human|auto`（默认 `auto`）。
3. 只读硬隔离：做。
4. 真实 worktree 隔离：先调研 DSH 0.4.0-rc.1 如何挂载。

## 已实现

| 项 | 位置 | 验证 |
|---|---|---|
| 官方提取脚本（只读，输出到 `.tmp/` 且 gitignore） | `tools/extract-antigravity.mjs` | 运行成功：256,059,616 字节、SHA-256 `4983d9bd…`、阈值 32、83 个 `teamwork_*` 标识 |
| 官方同步文档 | `docs/antigravity-sync-2026-12-24.md` | — |
| `protected-tests` 快照/核验 + 三态 `computeVerdict` | `src/kernel/contract.js` | `tests/contract.test.mjs`（4 项） |
| Teamwork：`amend`、`reviewGate`、`milestone_human_gate`、`context_pressure`、`pendingChildren`、`artifactMode` 字段 | `src/kernel/teamwork.mjs` | `tests/teamwork-driver.test.mjs` 内核部分 |
| 引擎：`approve` 时对 `projectRoot` 做 protected 快照入日志；`gate_result` 全 PASS 时核验，改动受保护测试/配置则 `refuted` 并转 `awaiting_human(protected_tests_changed)`；`recoverAll` 回放快照与结果 | `src/host/engine.js` | `tests/teamwork-driver.test.mjs`（2 项） |
| `driveTeamwork`：访谈/审批/C 阶段的门 → 计划 → worker → 门禁（general 3 门、benchmark 4 门、focused 3 门）→ reviewGate human 暂停 → successor → victory auditor → 完成/拒绝 | `src/host/engine.js` | 合成 adapter 全流程测试通过；未批准时零激活已测 |
| `bt_run_action drive` 对 Teamwork 生效；新增 `bt_teamwork_amend`；`bt_teamwork_approve` 支持 `projectRoot` | `src/host/index.js` | 隔离 profile 实机：8 个 `bt_*` 工具注册、`bt_teamwork_amend` 调用可用、插件加载无报错 |
| 只读硬隔离：`tools.restrict`（子代理自己的 `agent.ctx` 上 deny 写/执行/委派工具）+ 宿主 `tools.guard` 按 `namesOf.self` 角色前缀兜底 | `src/host/adapter.js`、`src/host/index.js` | `tests/readonly.test.mjs`（2 项）；实机 guard 安装无报错 |
| Web UI：`/api/boost-teamwork/state`（同源校验，只读 JSON）+ 侧栏 `sidebar.panellist`/`main` 面板「Boost + Teamwork」+ composer dock 状态条 | `src/host/index.js`、`src/client/client.js` | 语法检查通过；**浏览器实测待做** |
| worktrees 调研 | `docs/worktrees-research.md` | 已确认：`dsh-experimental-worktree` 实验包，`dsh-base` 未默认挂载，桌面 profile 通过 forge-bundle 挂载；默认池 `<checkout>/.agents/worktrees/<name>`；API/限制已记录 |

## 测试

`node --test tests/*.test.mjs` → **41 项通过**。

## 剩余（S3/S4）

- S3 浏览器实测：在真实 DSH Web 打开侧栏「Boost + Teamwork」页、确认刷新/重连后可见 run 状态，并验证 dock 卡片显示；如需做人工门的卡片按钮（继续/终止）再补 UI 操作。
- S4 真实模型 E2E（需要用户模型凭据）；Teamwork 驱动在真实子代理上的端到端。
- 可选：将 `worktrees` 作为可选隔离方式接入 worker 派发（需用户确认是否挂载 experimental bundle）。
