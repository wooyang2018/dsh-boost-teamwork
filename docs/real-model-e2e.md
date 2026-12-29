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

### 2.5 尚未在真实模型下跑完的部分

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
