# Boost + Teamwork 使用说明

## 命令

- `/boost <任务>` — 由 lead 模型 triage 后选择路由：`solo`（直接回答）、`coder`（实现/修复，round0 → 改进轮 → 复核）、`investigator`（只读调查，round0 → 证伪轮 → 复核）。
- `/teamwork <目标>` — 先访谈并产出 `prompt_draft`，经 `bt_teamwork_approve` 批准后，在**该 run 的 Git worktree** 内由 orchestrator 拆分里程碑，worker 实现，多角度门禁验收（全 PASS 才通过），最终由独立审计复核。

## `/teamwork` 可选参数

- `[skip-interview]`：跳过访谈直接进入 `approved`；`approve` 被绕过，worktree 在首次 `drive` 时创建。
- `[mode=development|demo|benchmark]`：完整性档位。
- `[path=general|focused]`：团队拓扑（`review`/`proof`/`proof-large` 暂不支持，会明确报错）。

## 工具

| 工具 | 作用 |
|---|---|
| `bt_status` | 查看会话内的 run 状态（state、next、详情） |
| `bt_boost_triage` | 记录 Boost 路由：`solo \| coder \| investigator` |
| `bt_boost_verify` | lead 的验证结论：`pass \| revise \| reject`（仅在 `verifying` 状态被记录） |
| `bt_run_action` | 运行控制：`continue \| abort \| accept \| status \| drive`；`drive` 推进下一步，可选 `project_root` 指定源仓库根 |
| `bt_teamwork_draft` | 提交访谈草案，进入 `awaiting_approval` |
| `bt_teamwork_approve` | 批准草案，创建 Git worktree 并记录受保护文件快照；`projectRoot` 指定源仓库根（缺省取调用方工作目录） |
| `bt_teamwork_amend` | 带理由修订已冻结规格，记录前值与时间 |
| `bt_teamwork_event` | 手工推进 Teamwork 事件（一般由 `drive` 自动完成） |

## 隔离：只使用 Git worktree

- 批准 Teamwork 或 `[skip-interview]` 首次 `drive` 时，宿主执行
  `git worktree add -b teamwork/<id> <仓库父目录>/.teamwork-worktrees/<id> <HEAD>`。
- 所有 Teamwork 子代理以 worktree 路径为工作目录；受保护测试快照以 worktree 为根。
- 非 Git 仓库、没有提交的仓库、已存在的目录或分支都会直接报错；**没有目录复制降级**。
- 完成后不自动合并、不自动清理 worktree 与分支，由人工审查后处理。
- Boost 仍在当前会话工作区运行，不创建 worktree。
- 插件配置项 `worktreeRoot` 可覆盖 worktree 池目录。

## 状态与恢复

- 每个 run 在 `$DSH_HOME/boost-teamwork/runs/<runId>/` 下保存 `journal.jsonl`（哈希链）与 `state.json`；重启时校验哈希链并回放。
- 预算默认值：Boost 改进轮 1（上限 2）、总激活 12；Teamwork 每里程碑返工 2、里程碑上限 12、总激活 40、终审 2 次、继任阈值 32 spawn、`reviewGate` 默认 `auto`。
- 触顶、失败或需人工确认时进入 `awaiting_human`，`humanReason` 说明原因，由 `bt_run_action` 的 `continue`/`accept`/`abort` 处理。

## 说明与限制

- 门禁 `pass` 必须带证据；`auditor`/`victory_auditor` 的证据必须引用已记录的工具结果（`seq`、`cmd`、`exitCode`、`stdoutSha256`），纯文字自述不算通过。
- 只读角色（explorer、reviewer、challenger、auditor、victory auditor、falsifier）通过 `tools.restrict` 在代码层禁用写/执行/委派工具。
- 真实模型下 `drive` 由 lead 模型按工具返回的 `next` 主动推进；状态不符时工具返回 `(ignored: …)`。
- 人工门决定目前经由 `bt_run_action`，对 lead 模型同样可调用（设计债，待决策）。
- `review`/`proof`/`proof-large` 路径、canary 必败测试探针、树摘要失效、自动合并/清理均未实现。

更多：架构与来源见 [architecture.md](architecture.md)，隔离细节见 [worktree-isolation.md](worktree-isolation.md)，验证记录见 [real-model-e2e.md](real-model-e2e.md)。
