# Teamwork 隔离：Git worktree 生命周期

本文描述当前实现中的 worktree 创建、子代理运行位置、产物落盘，以及完成后的合并与清理。分层设计与权限模型见 [architecture.md](architecture.md)，命令和用户动作见 [DETAIL.md](DETAIL.md)。

## 1. 规则

- Teamwork 的隔离只使用 Git worktree。原“复制工作目录”方案已经删除，没有降级路径。
- 非 Git 目录、没有提交的仓库，以及已存在的目标目录或分支都会让创建失败，run 不会回退到共享工作区。
- Boost 仍在会话工作目录运行，不创建 worktree。
- 插件不依赖 DSH 实验性 `worktrees` 服务，直接用本地 `git worktree add`，不切换父会话的当前目录。

## 2. 创建与记录

`src/host/worktree.js` 的 `createTeamworkWorktree({ repositoryRoot, runId, poolRoot })` 执行以下步骤：

1. 用 `git rev-parse --show-toplevel` 解析源仓库根，用 `git rev-parse --verify HEAD^{commit}` 确认至少有一个提交。
2. 读取当前分支为 `baseBranch`。detached HEAD 会得到 `null`，仍可创建，但不能通过界面自动合并。
3. 生成分支 `teamwork/<短 runId>`，默认目录为 `<源仓库父目录>/.teamwork-worktrees/<runId>`。插件配置 `worktreeRoot` 可以覆盖池位置。
4. 执行 `git worktree add -b <branch> <dir> <baseCommit>`。
5. 在 worktree 中准备 `.agents/teamwork/`，并把该目录写入共享 git 目录的 `info/exclude`，不修改受版本控制的 `.gitignore`。

创建结果记录在 `state.worktree`，包括路径、分支、基线提交、基线分支和源仓库根。以下入口会创建 worktree：

- **用户批准草案**：`applyUserDecision(runId, 'approve')` 校验 `promptDraftHash` 后，从来源会话解析 Git 仓库并创建 worktree。失败时返回 `worktree-failed`，run 保持 `awaiting_approval`。
- **`[skip-interview]`**：run 先进入 `approved`；AutoRunner 首次推进时调用 `ensureWorktree`，成功后记录 `worktree_ready`。在创建成功前不会启动 Teamwork 子代理。

`recoverAll` 通过重放 journal 恢复 `state.worktree`、`mergedAt` 与 `cleanedAt`，不会自动重新创建已经记录的 worktree。

## 3. 子代理与产物

- 所有 Teamwork 角色都以 `state.worktree.path` 为 `cwd` 激活，包括 orchestrator、specMiner、specReviewer、worker、testWriter、reviewer、challenger 与 victoryAuditor。缺少 worktree 时适配器返回错误，不回退到父工作区。
- 宿主在 worktree 的 `.agents/teamwork/` 写入 `ORIGINAL_REQUEST.md` 与 `prompt_draft.md`；Spec 阶段由 specMiner 写入 `SPEC.md`。该目录只存在于磁盘，已从 git 排除，不进入分支。
- 验证类角色通过 `bt_run_command` 执行的命令记录在 run journal 的 `command_evidence` 中，命令的 `cwd` 是当前派发上下文对应的 worktree。
- 门禁前后由 `snapshotWorktreeFingerprint` 比较 tracked 文件。跟踪文件发生变化时，该门禁按失败处理，不占用正常返工预算。

## 4. 完成后的合并与清理

worktree 分支不会自动合并、自动删除或 push。Teamwork run 进入 `completed` 且 worktree 尚未清理时，Attention 依次提供两个用户动作：

1. **`mergeWorktree`**：仅在 run 已 `completed`、源仓库当前位于记录的 `baseBranch`、源仓库没有未提交或未跟踪改动时执行 `git merge --no-edit <branch>`。合并冲突时立即执行 `git merge --abort` 并返回冲突文件，不保留半合并状态。成功后记录 `worktree_merged` 与 `mergedInto`。
2. **`cleanupWorktree`**：只在 `mergedAt` 已记录、worktree 没有任何未提交或未跟踪文件、且 `git merge-base --is-ancestor` 确认分支已合并时执行。清理使用 `git worktree remove`（不带 `--force`）与 `git branch -d`，成功后记录 `worktree_cleaned`。

两个动作与其他用户动作一样只能通过 Action Card、运行条或面板发起，模型工具不能调用。拒绝时返回明确原因，不修改 run 状态：

| 情况 | 结果 |
|---|---|
| 源仓库不在基线分支 | `branch-mismatch` |
| 源仓库有未提交或未跟踪改动 | `repo-dirty` |
| 合并发生冲突 | 返回 `merge-conflict` 与冲突文件，merge 已中止 |
| 创建时处于 detached HEAD | 合并返回 `no-base-branch`，需人工处理 |
| 尚未通过界面合并 | 清理返回 `not-merged` |
| worktree 有脏文件 | 清理返回 `worktree-dirty` |
| 已经合并或已经清理 | 返回 `already-merged` 或 `already-cleaned` |

## 5. 验证现状

- 2026-12-30 的真实模型 run `teamwork-c60aaa5e` 在浏览器点击批准后创建 worktree，worker 与全部门禁都在该 worktree 中运行，源仓库没有被该 run 修改。过程见 [real-model-e2e.md](verification/real-model-e2e.md) §3.3。
- 合并、冲突中止、脏仓库拒绝与安全清理由 `tests/worktree.test.mjs` 中的真实 git 临时仓库覆盖。
- 合并与清理的界面按钮、真实模型下的 failure path 还没有做浏览器或真实模型 E2E。
