# 真实模型端到端验证记录

> 类型：验证记录。本文记录特定日期、版本和隔离环境中的真实模型结果，不是当前操作说明。当前实现见 [architecture.md](../architecture.md) 与 [DETAIL.md](../DETAIL.md)。
>
> 最近一次真实模型实测：2026-12-30，DSH `0.4.0-rc.2`，模型 `deepseek-v4.1-flash`。之后新增的 Spec 阶段、命令证据账本、Victory Auditor 与 worktree 合并/清理没有做真实模型复验，见 §4。

## 1. 结论摘要

| 日期 | 范围 | 结果 | 详见 |
|---|---|---|---|
| 2026-12-29 | Boost solo、coder 完整闭环 | `boost-129c30cd` 到 `completed` | §2.2 |
| 2026-12-29 | Teamwork 到里程碑门禁 | `teamwork-00f53bc1` 完成 worktree、计划、worker 与门禁，未到完成态 | §2.2 |
| 2026-12-30 | Boost coder | `boost-980c1be4` 到 `completed`，生成测试 2/2 通过 | §3.2 |
| 2026-12-30 | Teamwork 草案 Action Card 与完整闭环 | 真实 lead 出卡，浏览器点击批准；`teamwork-c60aaa5e` 经最终树门禁与 finalize 到 `completed`，生成测试 4/4 通过 | §3.3 |

完整测试在 2026-12-30 整理文档前为 104 项通过。该数字包含随后新增机制的合成与 git 单测，不能当作真实模型覆盖范围的证明。

## 2. 2026-12-29 初次验证（DSH 0.4.0-rc.1）

### 2.1 隔离环境

- 创建独立 profile `bt-e2e`，从 desktop profile 复制 `llm-pi-ai` 的非密钥 provider 配置；密钥由 DSH credentials 服务在运行时解析，不落盘、不打印。
- 使用 provider `tt-switch-cac3a37f-…`（TT Switch，`openai-completions`）和模型 `deepseek-v4.1-flash`。`deepseek-official` 当时返回 402 Insufficient Balance，未使用。
- 用 `DeepSeek Harness.exe --expose-internals <script>.mjs`（`ELECTRON_RUN_AS_NODE=1`）加载 profile，脚本内调用 `runProfile`、`agents.create` 与 `commands.execute`。子代理继承父代理的 provider 和 model。
- 该轮流程使用当时的 `bt_run_action drive` 驱动模型推进；用户在后续的对话优先改造后不再通过模型工具驱动或批准。

### 2.2 已跑通的流程

- **Boost solo（`boost-8d60bd4f`）**：`/boost Reply with exactly PONG.` 创建 run；真实模型调用 `bt_boost_triage` 选择 solo，回复 `PONG`，`turn/end completed`。
- **Boost coder（`boost-3188f31d`）**：任务为 token-bucket 限流模块与测试。真实模型选择 coder，worker 创建 `.tmp/e2e-ws/rate-limit.mjs` 和 `.tmp/e2e-ws/tests/rate-limit.test.mjs`（9 项测试）。改进轮首次因重试名称重复失败，修复前该 run 经人工门 `accept` 结束。
- **Boost coder 完整闭环（`boost-129c30cd`）**：任务为在 `.tmp/e2e-ws` 创建 `greet.mjs` 和 2 项测试。流程为 `/boost` → triage 为 coder → `boost_worker_l0` 完成 → `boost_improvement_worker` 完成（约 90 秒）→ lead 调用 `bt_boost_verify` 给出 `pass` → `completed`。journal 为 `run_created → route → round0_done(completed) → improve_done(completed) → lead_verify(pass)`；`state.json` 为 `state=completed, route=coder, round=1, improvements=1, activations=2`。lead 曾在 `improving` 阶段提前调用 `bt_boost_verify`，工具返回 `(ignored: …) next=activate`，模型据此继续推进。
- **Teamwork 部分流程（`teamwork-00f53bc1`）**：真实模型在临时 Git 仓库创建 worktree，orchestrator 产出计划，worker 修改 worktree，三道路径门禁返回真实裁决；M1 进入 `needs_revision`，没有跑到最终完成。该结果只证明隔离、计划和门禁可以接真实子代理，不能证明 Teamwork 完成态。

### 2.3 该轮发现并修复的缺陷

1. **子代理名称非法**：原名称含下划线或超过 32 字符，DSH 拒绝启动。修复为 `activationName(role, tag, nonce)` 生成合法短名。
2. **`maxDepth: 0` 拒绝合法子代理**：DSH 的 `maxDepth` 是绝对上限，顶层子代理已是 depth 1。适配器默认不再传 `maxDepth`，仅在调用方显式给出时透传。
3. **重试或恢复时子代理重名**：DSH 拒绝同一父代理下已用过的名称。名称后缀改为时间、进程内单调计数和随机盐的组合，并同步只读角色别名识别。
4. **工具静默接受被忽略的状态转换**：内核 no-op 时工具仍回显原状态，模型误以为操作生效。`bt_boost_triage`、`bt_boost_verify` 与当时的人工门工具改为返回 `(ignored: …)` 和 `next` 提示。

### 2.4 环境与遗留事项

- Windows 下隔离 profile 使用 `workspace-write` 时，子代理 `pwsh` 曾报 `sandbox-local: windows-acl workspace grant failed (Win32 5)`。测试用完全权限绕开；这不是插件缺陷修复的证据。
- 被 reducer 忽略的事件仍写入 journal，回放时同样忽略，状态一致。
- `deepseek-v4.1-flash` 下 worker 单轮约 1 分钟，改进轮约 90 秒，驱动需要足够的等待窗口。
- 当时“模型可以调用 `bt_run_action` 做人工门决策”的问题已由后续 UI 权限拆分解决；当前用户动作不再暴露为模型工具。

## 3. 2026-12-30 凭据复验（DSH 0.4.0-rc.2）

### 3.1 环境

- 独立 `DSH_HOME=.tmp/bt-verify/home`、profile `verify` 以链接方式加载当前工作树。credentials 服务条目指向现有凭据文件，测试不复制或输出密钥。
- provider 使用非密钥配置块，模型 `deepseek-v4.1-flash`。先发送最小请求取得 `PONG`，确认凭据可用后再运行长流程。
- 用真实 Chromium 通过 loopback 打开隔离 Web 服务；Boost 与 Teamwork 都从页面发送命令。原始 journal 与请求日志在 gitignore 的 `.tmp/bt-verify/`，截图存入 [screenshots/](../screenshots/)。
- 正式流程使用一次性仓库 `.tmp/bt-verify/repo-boost` 与一次性 worktree，使用完全权限。

### 3.2 Boost coder（`boost-980c1be4`）

- 页面发送 `/boost`，lead 自主选择 `coder`；`boost_worker_l0` 与 `boost_improvement_worker` 均 `completed`，lead 给出 `pass`，run 约 1 分 43 秒到 `completed`，激活 2 次。
- journal 关键事件：`run_created → route → round0_done → improve_done → lead_verify`。
- 一次性仓库中生成 `src/greet.mjs` 与 `test/greet.test.mjs`；独立运行 `node --test test/greet.test.mjs` 得到 2/2 通过。
- 截图：[bt-verify-boost-complete.png](../screenshots/bt-verify-boost-complete.png)。

### 3.3 Teamwork 完整闭环与真实 Action Card（`teamwork-c60aaa5e`）

- **草案卡**：真实 lead 在访谈阶段提交草案，run 进入 `awaiting_approval`，`attention.reason=teamwork-draft-approval`。页面出现原生卡片和插件 body，包含标题、摘要与 `Approve & start`。点击前 journal 只有 `run_created, start, draft_ready`，没有 `approve`，worktree 不存在。截图：[bt-verify-card-before.png](../screenshots/bt-verify-card-before.png)。
- **真实点击**：点击卡片按钮后 run 进入 `approved`，卡片显示 `Processed: Approved`，journal 追加 `approve`，worktree `teamwork-c60aaa5e` 创建。截图：[bt-verify-card-after.png](../screenshots/bt-verify-card-after.png)。
- **自动完成**：无需额外模型工具 drive，AutoRunner 完成 orchestrator 计划（M1：`src/slugify.mjs`、`test/slugify.test.mjs`）、worker、Gate 1 与 Gate 2、最终树三角色门禁、`finalize`，run 约 2 分 51 秒到 `completed`，激活 8 次。journal 包含 `plan, gate_result, final_gate_result, finalize`。
- worktree 中独立运行 `node --test test/slugify.test.mjs` 得到 4/4 通过。截图：[bt-verify-teamwork-complete.png](../screenshots/bt-verify-teamwork-complete.png)。

### 3.4 该轮发现并修复的缺陷

1. **受限门禁角色全部 fail-closed**：首次 Teamwork（`teamwork-2f74d75b`）的 M1 三个门禁角色启动后立即报 `activation error`，重试 3 轮后进入 `gate_contract_failed`。根因不是模型报告，而是适配器用 `tools.restrict.call(child.ctx, …)` 重绑了服务方法；`tools.restrict` 从服务绑定的 `this.ctx` 读取作用域，重绑后抛错并被 fail-closed 中断。改为 `child.ctx.tools.restrict(...)` 后，重新运行的 Teamwork 完成全部门禁与最终树校验。回归见 `tests/adapter.test.mjs`、`tests/host-ui.test.mjs`。
2. **Action Card 已处理文案缺少 locale key**：`card.processed` 在 zh/en 字典中都不存在，批准后显示字面量 key。补齐 `已处理：{phase}` 与 `Processed: {phase}`，新增 `tests/client-locale.test.mjs`，并在第二次真实点击中确认显示 `Processed: Approved`。

浏览器层面的 SSE 重连、5 秒降级轮询、语言切换、打开来源会话与运行条发现见 [ui-interaction-verification.md](ui-interaction-verification.md)。

## 4. 后续增强轮次（未做真实模型 E2E）

2026-12-30 的凭据复验之后，代码又加入了以下路径，并由合成 adapter、fake host 和真实 git 单测覆盖：

- 宿主命令证据账本：验证类角色调用 `bt_run_command` 执行门禁命令，`pass` 引用账本中的 `evidenceId`。
- worktree 的显式用户动作：完成后 `mergeWorktree` 合并到基线分支；仅在已合并后允许 `cleanupWorktree`。
- Spec 阶段：`ORIGINAL_REQUEST.md` 落盘，specMiner 写 `SPEC.md`，只读 specReviewer 评审，随后 orchestrator 重新提交计划。
- 条件式 Victory Auditor：`benchmark`/`demo` 或 `[victory=on]` 在最终树门禁后执行三阶段审计。

这些路径没有经过真实模型 E2E。若要把它们标为“真实模型已验证”，至少需要复验：

1. specMiner 写出 `SPEC.md`，specReviewer 只提交评审，orchestrator 按批准后的规格重新提交计划。
2. `teamwork_test_writer` 与 `teamwork_victory_auditor` 通过 `bt_run_command` 执行命令并引用账本中的 `evidenceId`。
3. `benchmark` 模式完成 final gate、victory audit 和 completed，并覆盖 audit reject 后的 final_repair 回环。
4. run 完成后，`mergeWorktree` 与 `cleanupWorktree` 只能由用户点击触发；合并冲突和脏工作树会按文档拒绝。

## 5. 尚未覆盖与边界

- 真实模型闭环目前只到单会话、单 run。并发多 run、计划或门禁报告非法重试、预算耗尽、返工耗尽、最终树修复与 worker 失败恢复没有真实模型证据。
- 2026-12-30 的门禁报告被 Host 校验接受并写入 `gate_result` 与 `final_gate_result`，但没有逐个审计子会话是经 `bt_submit_report` 工具还是 `bt-report` 回退围栏提交。
- 测试 fixture 的完全权限只作用于一次性隔离 home，不代表默认权限配置已经修复。
- 历史基线验证见 [ui-interaction-verification.md](ui-interaction-verification.md) 与 [archive/2026-12-30-ui-baseline-verification.md](../archive/2026-12-30-ui-baseline-verification.md)。
