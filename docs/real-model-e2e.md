# 真实模型端到端验证记录（S4）

日期：2026-12-29。宿主：DeepSeek Harness 0.4.0-rc.1（Windows 桌面版，Electron-as-Node 进程内
加载 profile）。验证对象：`dsh-boost-teamwork` 在真实 LLM 下的 `/boost` 流。

## 1. 隔离测试环境

- 新建独立 profile（不触碰 `desktop` 的个性化配置）：
  `dsh plugin --profile bt-e2e add E:\Workspace\Developing\boost-teamwork`
- 把 `desktop` 的 `cordis.patch.yml` 中 `llm-pi-ai` 的 provider 配置（仅非密钥字段：
  `displayName` / `apiKeyEnv` / `api` / `baseURL` / `models` / `headers`，不含任何密钥值）
  合并进 `~/.dsh/profiles/bt-e2e/cordis.patch.yml`。密钥由 `~/.dsh/.credentials.yaml` 经
  DSH `credentials` 服务在运行时解析，不落盘、不打印。
- 可用 provider：`tt-switch-cac3a37f-…`（腾讯内网 · TT Switch，`openai-completions`）。
  E2E 使用 `deepseek-v4.1-flash`。`deepseek-official` 账号返回 402 Insufficient Balance，
  故不使用。
- 启动方式：用 `DeepSeek Harness.exe --expose-internals <script>.mjs`（`ELECTRON_RUN_AS_NODE=1`），
  脚本内 `runProfile({ environment: loadLayeredEnv('dsh'), profile: 'bt-e2e' })`，然后
  `ctx.get('agents').create({ cwd, agentOptions: { provider, model } })` 与
  `ctx.get('commands').execute(agent, '/boost <task>', [], signal)`。
- 说明：`/boost` 在隔离 profile 中运行，`agents.create` 没有默认模型时需显式传
  `agentOptions`；子代理继承父代理的 provider/model，无需额外配置。

## 2. 已验证的流程

### 2.1 solo 路由（boost-8d60bd4f）

- `/boost Reply with exactly PONG.` 创建 run 并 followup 唤醒 lead。
- 真实模型自主调用 `bt_boost_triage`（route=solo），工具返回 `state=routed_solo next=lead_solo`；
- 模型回复 `PONG`，`turn/end completed`。

### 2.2 coder 路由（boost-3188f31d，临时工作区 `.tmp/e2e-ws`）

- 任务：实现 token-bucket 限流模块 + 单元测试，并运行 `node --test`。
- 真实模型 triage 为 `coder`，lead 调用 `bt_run_action drive`；
- 适配器真实启动子代理 `boost_worker_l0`（spawn provider），子代理用真实模型创建了
  `.tmp/e2e-ws/rate-limit.mjs` 与 `.tmp/e2e-ws/tests/rate-limit.test.mjs`（9 项测试），
  在子代理内执行 `node --test` 通过；
- `round0_done` 记录 `status=completed`；lead 再次 drive 触发改进轮（`improving` → 激活
  `boost_improvement_worker`）。
- 该 run 后续在测试脚本超时终止进程后恢复；改进轮第一次因“名称已被使用”失败（见第 3 节
  缺陷 3），修复前该 run 经人工门 `accept` 结束。

### 2.4 完整闭环完成（boost-129c30cd，2026-12-29）

- 任务：`.tmp/e2e-ws` 中创建 `greet.mjs`（`greet(name)`）与 `tests/greet.test.mjs`（2 项测试），并运行
  `node --test`。
- 真实模型流程：`/boost` → `bt_boost_triage` 路由 `coder` → `bt_run_action drive` →
  `boost_worker_l0` 完成（`round0_done status=completed`，2 项测试通过）→
  `bt_run_action drive` 激活 `boost_improvement_worker`（约 90s 完成，`improve_done status=completed`，
  run 进入 `verifying`）→ lead 调用 `bt_boost_verify`（pass，证据含文件与测试退出码）→
  `state=completed`。
- journal 证据（`~/.dsh/boost-teamwork/runs/boost-129c30cd/journal.jsonl`）：
  `run_created → route → round0_done(completed) → improve_done(completed) → lead_verify(pass)`；
  `state.json`：`state=completed, route=coder, round=1, improvements=1, activations=2`。
- 过程中 lead 在 `improving` 阶段提前调用 `bt_boost_verify`：工具返回
  `(ignored: … run is in improving) next=activate`，模型据此继续 drive，未误判完成——验证了
  “被忽略转换反馈”修复在真实模型下起作用。

### 2.5 尚未在真实模型下跑完的部分（截至 2026-12-29；后续完成见 §6）

- Teamwork 的完整真实模型流程到 `completed`（访谈 → 草案 → 人工审批 → orchestrator 计划 →
  worker → 门禁 → 终局审计）：目前跑到 orchestrator 计划、worker 实现与三道路径门禁（详见
  `docs/worktree-isolation.md` 中的 `teamwork-00f53bc1` 实测），未继续到最终审计与完成。
  合成适配器的全流程测试仍为当前主要覆盖。

## 3. 真实 E2E 发现并修复的缺陷

1. **子代理名称非法**（`src/host/index.js`）
   DSH 要求子代理名称为 1–32 个字符的小写字母/数字/连字符、以字母开头且不为 `lead`；
   原代码用 `${role}-${runId}-${round}`，其中 `boost_worker_l0` 含下划线，`teamwork-…`
   前缀导致超过 32 字符。错误：`activation failed: agent name "boost_worker_l0-…" is invalid`。
   修复：新增 `activationName(role, tag, nonce)`，角色映射为短别名（worker / improver /
   investigator / orchestrator / reviewer / …）。

2. **`maxDepth: 0` 拒绝了合法子代理**（`src/host/adapter.js`）
   DSH `startActivation` 的 `maxDepth` 是绝对上限（运行时默认 1），顶层子代理已是 depth 1；
   原适配器默认传 `maxDepth: 0`，导致 `subagent depth 1 exceeds maxDepth 0`。
   修复：默认不传 `maxDepth`，仅在调用方显式给出时透传。

3. **重试/恢复时子代理名称重复**（`src/host/index.js`）
   DSH 拒绝同一父代理下已被使用过的子代理名（`agent name "improver-…" is already used`）。
   修复：每次激活的名称带唯一后缀（时间 + 进程内单调计数 + 随机盐）；单元测试断言唯一性与长度上限。
   同时把 `isReadOnlyDispatch` 的别名识别更新为新命名格式，避免只读兜底守卫因改名失效。

4. **工具静默接受被忽略的状态转换**（`src/host/index.js`）
   内核 reducer 在不合法状态（如 `improving` 阶段调用 `bt_boost_verify`）时是 no-op，但
   原工具只回显 `state=…`，导致模型误以为校验生效。修复：`bt_boost_triage`、
   `bt_boost_verify`、`bt_run_action`（人工门）在状态不符时返回
   `(ignored: …)` 并附带 `next` 行动提示。

## 4. 已知环境事项与待决问题

- **沙箱模式**：隔离 profile 默认 `workspace-write` 时，子代理的 `pwsh` 出现
  `sandbox-local: windows-acl workspace grant failed (Win32 5)`（无法为工作区设置 ACL）。
  测试脚本通过会话事件 `sandbox/mode = danger-full-access` 绕开；这不是插件缺陷，但说明
  插件依赖宿主沙箱可用，受限环境下子代理无法执行命令。
- **模型发起人工门决策**：`bt_run_action` 的 `continue/accept/abort` 暴露给 lead 模型，
  E2E 中模型在 `improve_failed` 后自行调用 `accept`。是否收紧为仅允许人类发起的命令/审批，
  需要产品决策。
- **被忽略的事件仍会写入 journal**：`Orchestrator.transition` 先 append 再 reduce，
  no-op 事件会留在 JSONL（恢复时被同样忽略，状态一致）；如需要审计严格性可考虑先校验
  再 append。
- **真实模型延迟**：`deepseek-v4.1-flash` 下 worker 单轮约 1 分钟，改进轮约 90 秒；驱动脚本需
  实时轮询、给足等待窗口（本次闭环总耗时约 3 分钟）。
- `bt-e2e` profile 仍保留在 `~/.dsh/profiles/bt-e2e`（仅供复现 E2E，可随时删除）；
  `.tmp/` 下脚本、工作区与日志均被 gitignore，不入库。

## 5. 2026-12-30 设计对齐轮次后的状态

本轮修改了门禁/计划的结构化报告通道（`bt_submit_report` + 严格 `bt-report` 围栏）、角色权限分级与失败即拒绝的守卫、run 级预算与人工门、纯事件合并、以及 finalize 前的最终树全量门禁（final gate + final repair）。

- **设计对齐当次编码会话没有运行真实模型 E2E**（当时未启动 `bt-e2e` profile 的真实模型驱动脚本与凭据注入路径）；合成 adapter 与 fake host 覆盖了新路径。
- 随后在同一工作树上使用隔离 profile 与现有凭据完成了真实模型补验，见 §6：Boost coder 与 Teamwork 均跑到 `completed`，Teamwork 的草案 Action Card 由真实 lead 产出并在浏览器中实际点击批准。补验还发现并修复了受限门禁角色的 `tools.restrict` 调用绑定错误。
- 这仍是一次单 run、单模型的链路验证；不能据此宣称任意模型、任意任务或所有失败路径都已与官方行为一致。

## 6. 2026-12-30 凭据闭环复验（DSH 0.4.0-rc.2）

### 6.1 环境与隔离

- DSH `0.4.0-rc.2` 桌面安装；独立 `DSH_HOME=.tmp/bt-verify/home`、profile `verify` 以链接方式加载当前工作树。credentials 服务条目指向现有 `~/.dsh/.credentials.yaml`（仅解析、未复制或输出密钥），provider 使用非密钥配置块，模型为 `deepseek-v4.1-flash`。
- 使用一次性 Git 仓库 `.tmp/bt-verify/repo-boost` 与一次性 worktree；真实 Chromium（Playwright 驱动，1360×900/1440×1000）连接 loopback Web 服务。仅动作卡片与关键页面截图存入 `docs/screenshots/`，原始 journal、请求日志在 gitignore 的 `.tmp/bt-verify/`。
- 模型请求的最小冒烟先返回 `PONG`，确认凭据可用后才启动长流程。

### 6.2 Boost coder（`boost-980c1be4`）

- 从浏览器会话发送 `/boost`，真实 lead triage 为 `coder`；真实 `boost_worker_l0` 与 `boost_improvement_worker` 都 `completed`，lead 调用 `bt_boost_verify` 给出 `pass`，run 到 `completed`。总耗时约 1 分 43 秒，激活 2 次。
- journal 关键事件：`run_created → route → round0_done → improve_done → lead_verify`。在一次性仓库中核对到 `src/greet.mjs`、`test/greet.test.mjs`；独立运行 `node --test test/greet.test.mjs` 为 2/2 通过。截图：[bt-verify-boost-complete.png](screenshots/bt-verify-boost-complete.png)。

### 6.3 Teamwork 完整闭环与真实 Action Card（`teamwork-c60aaa5e`）

- **草案卡**：真实 lead 在 `interviewing` 后提交草案，run 为 `awaiting_approval`、`attention.reason=teamwork-draft-approval`；浏览器出现 DSH 原生卡片和插件 body（标题、摘要、`Approve & start`）。点击前 journal 仅有 `run_created, start, draft_ready`，无 `approve`，worktree 不存在。截图：[bt-verify-card-before.png](screenshots/bt-verify-card-before.png)。
- **真实点击**：在卡片中点击 `Approve & start` 后，run 变为 `approved`，卡片显示 `Processed: Approved`，journal 追加 `approve`，worktree `teamwork-c60aaa5e` 已创建。截图：[bt-verify-card-after.png](screenshots/bt-verify-card-after.png)。
- **自动推进**：无需额外模型工具 drive，AutoRunner 依次完成 orchestrator 计划（M1: `src/slugify.mjs`, `test/slugify.test.mjs`）→ worker → Gate 1 `teamwork_test_writer` 与 Gate 2 `teamwork_reviewer` / `teamwork_challenger` 全部 `pass` → 最终树三角色门禁全部 `pass` → `finalize` → `completed`。激活 8 次，约 2 分 51 秒。
- 在一次性 worktree 中独立运行 `node --test test/slugify.test.mjs` 为 4/4 通过；源仓库未被该 Teamwork run 修改。journal 含 `plan, gate_result, final_gate_result, finalize`。截图：[bt-verify-teamwork-complete.png](screenshots/bt-verify-teamwork-complete.png)。
- 同轮还暴露并修复了 `card.processed` 字典缺失（批准后字面量显示在卡片上），补了 `tests/client-locale.test.mjs` 的字典完整性回归。

### 6.4 本轮发现的真实缺陷

1. **门禁角色全部 fail-closed**：第一次 Teamwork（`teamwork-2f74d75b`）M1 的三个门禁角色都在启动后立即报 `activation error`，重试 3 轮后进入 `gate_contract_failed`。根因不在模型报告：`HostAdapter` 用 `tools.restrict.call(child.ctx, …)` 重绑了服务方法，而 `tools.restrict` 从服务绑定的 `this.ctx` 读取作用域，导致抛错并被 fail-closed 中断。改为 `child.ctx.tools.restrict(...)`，同步 `tests/adapter.test.mjs` 与 `tests/host-ui.test.mjs` 的 fake 形状。修复后 `teamwork-c60aaa5e` 完成全部门禁与最终树校验。
2. **Action Card 已处理文案缺 locale key**：`card.processed` 在 zh/en 字典中都不存在，批准后显示 key 本身；补齐 `已处理：{phase}` / `Processed: {phase}`，新增客户端字典完整性测试并重验实时点击。

### 6.5 仍未覆盖

- 本轮只覆盖单会话、单 Teamwork run 与一个 Boost coder run；未在真实模型下逐项触发计划报告非法、门禁报告非法重试、最终树修复、预算耗尽、worker 失败恢复、并发多 run 或断网重连期间的模型推进。这些仍由 fake-host/合成 adapter 单测覆盖。
- 门禁角色提交的结构化报告已被 Host 校验接受并写入 `gate_result` / `final_gate_result`，但没有逐个子会话统计是经 `bt_submit_report` 工具还是 `bt-report` 回退围栏提交。

## 7. 2026-12-30 验收可信度与交付闭环增强轮次（未做真实模型 E2E）

本轮新增并在合成 adapter / fake host / 真实 git 单测中覆盖：宿主命令证据账本 `bt_run_command` 与 `evidenceId` 强制校验、worktree 显式合并/安全清理（含冲突中止与脏树拒绝）、Spec 阶段与 `ORIGINAL_REQUEST.md`/`SPEC.md` 落盘、条件式 Victory Auditor（benchmark/demo 或 `[victory=on]`）。

- **本轮未运行真实模型 E2E**，因此不要把这些路径当作已在真实模型上验证。
- 需要真实模型复验的点：specMiner 是否真的写出 SPEC.md 且 specReviewer 仅提交评审；`teamwork_test_writer` / `teamwork_victory_auditor` 是否通过 `bt_run_command` 执行并引用 `evidenceId`；benchmark 模式是否走完 final gate → victory audit → completed（以及 audit reject 后的 final_repair 回环）；completed 后的 `mergeWorktree` / `cleanupWorktree` UI 动作是否只由用户点击触发。
- 测试 fixture 使用“完全权限”以避开 Windows 沙箱 ACL 已知环境限制；该选择只作用于一次性隔离 home，不代表默认权限配置已修复。
