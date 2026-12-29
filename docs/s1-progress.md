# S1/S2 进度快照（2026-12-29 02:10）

> **历史快照**：以下为 S1/S2 进行中的进度。后续变化：Teamwork 隔离已改为**仅 Git worktree**（原复制工作副本实现与测试已删除，见 [worktree-isolation.md](worktree-isolation.md)）；测试从 25 项增至 53 项；Boost 真实模型闭环与 Teamwork worktree 实机验证已完成（见 [real-model-e2e.md](real-model-e2e.md)）。当前状态见 [architecture.md](architecture.md) 与 [DETAIL.md](DETAIL.md)。
>
## 已完成并验证

| 切片 | 内容 | 验证 |
|---|---|---|
| S0 | DSH 0.4.0-rc.1 扩展点实证 | 见 [s0-findings.md](s0-findings.md) |
| S1 | 纯内核：Boost 状态机、Teamwork 状态机（路径/完整性/计划校验/继任者）、证据校验、哈希链日志 | `node --test tests/kernel.test.mjs tests/teamwork.test.mjs`（17 项） |
| S1 | 宿主引擎：run 存储、JSONL 哈希链日志、从日志重建状态、工具结果索引 | `tests/engine.test.mjs`（5 项）；在隔离 profile 内实测跨进程重启恢复 |
| S1 | 命令 `/boost`、`/teamwork`（含 `[skip-interview]` `[mode=]` `[path=]` 解析）创建持久 run 并 followup 唤醒 lead | 隔离 profile 实测：命令返回 success，`bt_status` 返回 run 状态 |
| S1 | 工具：`bt_status`、`bt_boost_triage`、`bt_boost_verify`、`bt_run_action`、`bt_teamwork_draft`、`bt_teamwork_approve`、`bt_teamwork_event` | 真实 live Agent 上 `tools.execute` 返回 `isError:false` |
| S1 | 宿主适配器：`ctx.subagents.startActivation`（continuable，具名）+ `followup` 唤醒；读角色提示词 | 已接线；需真实模型才能端到端验证 |
| S1 | 提示词蓝本（改编自 Rea1Felix/agy-skills，MIT，署名在 THIRD_PARTY_NOTICES.md） | `src/prompts/roles.js` |
| S2 | Teamwork 隔离工作副本（复制含 .git，原仓库不动）+ `.agents/teamwork/` 产物总线 + `.git/info/exclude` + 冻结文件哈希 | `tests/workspace.test.mjs`（3 项） |

## 尚未完成（后续切片）

- S2 剩余：Teamwork 驱动循环接 `bt_teamwork_event` + 真实子代理（访谈→批准→探索→计划→worker→5 门→返工→继任者→终局审计），以及完整性模式策略映射到工具白名单。
- S3：Web UI 侧栏「编排」页与 Chat 卡片（当前只有 composer dock 占位）。
- S4：真实模型 fixture E2E、预算/配额触顶暂停的运行时执行、文档与发布准备。
- 已知限制：`drive` 目前只实现了 Boost 路径；Teamwork 需通过 `bt_teamwork_event` 推进或后续补驱动循环；`worktrees` 在 base 模板未挂载。

## 测试命令

```powershell
cd E:\Workspace\Developing\boost-teamwork
node --test tests/*.test.mjs
```

当前：25 项测试通过。隔离启动探针脚本在 `.tmp/`（已 gitignore）。
