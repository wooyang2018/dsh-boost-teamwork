# DSH 0.4.0-rc.1 worktrees 调研（只读）

- 日期：2026-12-29
- 宿主：DeepSeek Harness 0.4.0-rc.1（安装 `D:\deepseek-harness\resources\app.asar\dsh`）
- 目的：确认 `ctx.worktrees`（原生 git worktree 服务）与 `enter_worktree` 工具在本机如何挂载

## 结论

1. **`worktrees` 服务来自 `@deepseek-ai/dsh-experimental-worktree` 包**，通过 bundle 挂载，而不是 `dsh-base` 默认模板。
   - 实测：`dsh-base` 模板的 `cordis.patch.yml` 中没有 worktree 行；隔离 `probe` profile 启动后 `ctx.get('worktrees') === undefined`。
   - 当前桌面 profile（用户实际使用的 `profiles/desktop`）通过 `@deepseek-ai/dsh-experimental-forge-bundle` 挂载了它，因此本会话工具列表中有 `enter_worktree` / `exit_worktree`。
2. **挂载方式**（官方 bundle patch 原文）：
   ```yaml
   - insert:
       - id: worktree
         name: '@deepseek-ai/dsh-experimental-worktree'
       - id: tool-worktree
         name: '@deepseek-ai/dsh-experimental-tool-worktree'
   ```
   `tool-worktree` bundle 自身即插入上面两行；也可只挂 `dsh-experimental-worktree` 使用服务 API 不暴露模型工具。
3. **服务依赖**（来自 README）：`workingDirectory`、`fs`、`subprocess`、`sandbox`、`sandboxPolicy`、`sessionProjections`；归档清理额外需要 `workspaceRegistry` 与 `sessionQuery`（以及可选 `sessionProjectionCache`）。
4. **默认池位置**：`<当前 checkout root>/.agents/worktrees/<name>`（README 原文），不是外部目录。每个 worktree 是新命名分支的本地检出，离开后保留分支与目录。
5. **API**（`cordis_inspect` 实测 0.4.0-rc.1 存在）：
   - `ctx.worktrees.create(agent, { name?, from?, fetch? }, signal?, onPhase?)` → `{ path, branch, baseCommit, repositoryRoot }`，并**把当前会话切到该目录**；
   - `enter(agent, { name }, signal?)`、`exit(agent, signal?)`、`request(session, from, name, signal)`、`restore(...)`、`cleanupOf(...)`、`sessionState(session)` 等。
6. **限制与风险**：
   - 属于 **experimental** 包；`create`/`enter` 仅在本地执行宿主可用时工作，远程执行宿主报 `WORKTREE_HOST_UNSUPPORTED`。
   - 在执行宿主为远程时拒绝；worktree 中的会话固定在本机。
   - 子代理的 `cwd` 给到 worktree 路径即可让子代理在独立目录工作，但它与父会话的“进入/会话记录”语义不同（`create` 会切换调用者自身会话）。
   - 若用我们的 Teamwork 隔离项目目录方案（复制工作副本），不需要 `worktrees`；若要在当前仓库做并行 worker 隔离，则需要 profile 挂载该 bundle。

## 本插件现状与建议

- 当前 Teamwork 使用**复制工作副本**（`createProjectWorkspace`，位置 `E:\Workspace\Developing\teamwork_projects\<slug>` 或配置 `projectRoot`），不依赖 `ctx.worktrees`。
- 若要引入原生 worktree 隔离（目标：并行 worker 各自独立分支、可合并）：
  1. 在插件 `cordis.patch.yml` 中追加 `insert` 行挂载 `@deepseek-ai/dsh-experimental-worktree`（experimental，需用户确认）；
  2. 给 worker 派发时传 `cwd` = worktree 路径，而不是调用 `worktrees.create(agent)`（后者会切换父会话目录）；
  3. 合并/清理沿用 `worktrees` 的 `exit` / `cleanupOf`，或自行 `git merge`（受沙箱权限约束）。
- 建议：**先不默认启用**，作为可选项在后续迭代实现；当前 `driveTeamwork` 不依赖它。
