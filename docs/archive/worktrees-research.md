# DSH 0.4.0-rc.1 worktrees 调研（只读，归档）

> **归档文档（2026-12-29）**：这是对 DSH 实验性 worktrees 服务的当时调研。插件后来决定不依赖该实验包，改用自建 `git worktree add`；当前生命周期见 [worktree-isolation.md](../worktree-isolation.md)，当前架构见 [architecture.md](../architecture.md)。下文“现状”是当时记录。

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
   - 我们的 Teamwork 隔离不经过该服务（见下节）；如果今后要让模型工具 `enter_worktree` / `exit_worktree` 在当前仓库可用，才需要在 profile 中挂载该 bundle。

## 当时的实现结论

- **当时的选择**：Teamwork 改为**仅 Git worktree 隔离**：`src/host/worktree.js` 用 `git worktree add -b teamwork/<id>`
  在 `<仓库父目录>/.teamwork-worktrees/<runId>` 创建独立分支与检出，审批或 `[skip-interview]`
  首次推进时创建，所有 Teamwork 子代理以 worktree 路径为 `cwd` 运行。原“复制工作副本”方案已删除。
- 本插件不依赖 `ctx.worktrees`（DSH 实验包）：自建 `git worktree add` 不切换父会话目录，
  在未挂载实验 bundle 的 profile（如 `bt-e2e`/`web`）中同样可用；代价是合并/清理需人工执行
  （不自动合并、不自动删除 worktree 与分支）。
- 当时验证：真实模型 `teamwork-00f53bc1` 在临时仓库上成功创建 worktree、orchestrator 在
  worktree 内输出计划、worker 代码改动与门禁裁决均发生在 worktree 分支，源仓库保持干净。
