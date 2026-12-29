# Teamwork 隔离：仅 Git worktree（已删除 copy 方案）

日期：2026-12-29。变更提交：`7e3e571`（另含唤醒文案修正）。

## 决定

Teamwork 的工作区隔离**只使用 Git worktree**；原有的“独立工作副本（复制目录）”实现已彻底删除，
不保留降级路径。非 Git 目录、无提交的仓库、已存在的分支/目录都会让审批或驱动**明确失败**，
不会回退到共享工作区或复制。

## 实现

### 1. worktree 创建（`src/host/worktree.js`）

`createTeamworkWorktree({ repositoryRoot, runId, poolRoot })`：

- `git rev-parse --show-toplevel` 解析仓库根；非 Git 仓库抛 `source is not a Git repository`。
- `git rev-parse --verify HEAD^{commit}` 要求至少一个提交；否则抛 `Git repository has no commit`。
- 分支：`teamwork/<runId 去掉 teamwork- 前缀>`（如 `teamwork/00f53bc1`）。
- 目录：`<worktreeRoot>/<runId>`，默认 `worktreeRoot = <仓库父目录>/.teamwork-worktrees`
  （可用插件配置 `worktreeRoot` 覆盖），位于仓库之外，不污染源仓库。
- 执行 `git worktree add -b <branch> <dir> <baseCommit>`。
- 在 worktree 内创建 `.agents/teamwork/...` 产物目录，并把 `.agents/teamwork/` 写入共享
  `git rev-parse --git-common-dir` 的 `info/exclude`（不改受版本控制的 `.gitignore`）。
- 返回 `{ path, branch, baseCommit, repositoryRoot, tw, dirs }`。

### 2. 何时创建、记录与恢复

- **正常审批**：`bt_teamwork_approve` 先创建 worktree（`projectRoot` 参数现在表示**源 Git 仓库根**，
  缺省取调用 agent 的当前工作目录），失败则直接返回错误、不改变 run 状态；成功后以
  `{ type: 'approve', projectRoot: worktree.path, worktree }` 转换，状态机记录 `state.worktree`。
- **[skip-interview] 路径**：run 直接进入 `approved`；首次 `bt_run_action drive` 时
  `ensureTeamworkWorktree` 惰性创建，以 `{ type: 'worktree_ready', worktree }` 记录。
- **保护文件快照**：在内核接受 approve / worktree_ready 时，对 worktree 根做
  `snapshotProtected` 并写入日志；`state.protectedRoot = worktree.path`。审批前到达的
  `worktree_ready` 会被忽略且不会触发快照。
- **重启恢复**：`recoverAll` 重放日志时通过 `reduceTeamwork` 还原 `state.worktree` 与 protected
  快照（`tests/worktree.test.mjs` 覆盖）。
- **状态展示**：`Orchestrator.status().detail.worktree = { path, branch }`；面板卡片显示
  `worktree: <branch> @ <path>`。

### 3. 子代理运行位置

`bt_run_action drive` 驱动 Teamwork 时，所有角色（orchestrator / explorer / worker / reviewer /
challenger / auditor / victory auditor）的 `adapter.activate` 都传入 `cwd = s.worktree.path`
（`startActivation` 的 `cwd` 字段，DSH 会将其设为子代理会话的工作目录）。若运行没有
worktree，激活返回错误而不是落回父工作区。

### 4. 删除的 copy 方案

- `src/host/workspace.js` 删除 `createProjectWorkspace`、`copyTree`；只保留产物总线
  （`ensureArtifactDirs`、`writeRunArtifacts`、`appendDispatch`）与冻结哈希工具。
- `tests/workspace.test.mjs` 删除复制相关测试，改为仅测产物总线与冻结哈希；
  新增 `tests/worktree.test.mjs` 覆盖 worktree 创建、源仓库不受影响、非 Git/无提交/重复
  创建失败、审批与恢复、`[skip-interview]` 惰性创建。

## 实机验证（真实模型 + bt-e2e profile）

- `teamwork-00f53bc1`：在临时 Git 仓库 `.tmp/e2e-wt-src` 上 `/teamwork [skip-interview]`，
  模型调用 `bt_run_action drive`：
  - journal 顺序：`start → protected_snapshot → worktree_ready → orchestrator_started → plan →
    milestone_started → milestone_review → gate_result`；
  - worktree：`.tmp/.teamwork-worktrees/teamwork-00f53bc1`，分支 `teamwork/00f53bc1`；
  - orchestrator 在 worktree 内产出 `PROJECT.md` / `PROGRESS.md` / `dispatch.md`，worker 在
    worktree 内修改 `math.mjs`、新增 `tests/double.test.mjs`；
  - 三道门禁返回真实裁决：reviewer pass / challenger pass / auditor revise（M1 → needs_revision）；
  - 源仓库 `git status` 保持干净（改动只存在于 worktree 分支）。

## 已知事项

- 不自动合并、不自动清理 worktree：分支与目录保留供人工审查/合并（`git merge teamwork/<id>`
  或 `git worktree remove`）。
- `worktree` 依赖本地安装的 `git`；失败原因（非 Git、无提交、路径/分支已存在）原样回显给模型与用户。
- `[skip-interview]` 跳过审批阶段：worktree 在首次 drive 时创建，在此之前不会派发任何子代理。
- 未变更：Boost 仍在当前会话工作区运行，不创建 worktree。
