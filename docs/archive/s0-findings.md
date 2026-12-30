# S0 技术验证结果（归档）

> **归档文档（S0，2026-12-29）**：以下是探测 DSH `0.4.0-rc.1` 扩展点时的原始记录。后续决定：插件**不使用** DSH 实验性 `worktrees` 服务，改由自建 `git worktree add` 做 Teamwork 隔离（当前生命周期见 [worktree-isolation.md](../worktree-isolation.md)）；当前整体状态见 [architecture.md](../architecture.md) 与 [DETAIL.md](../DETAIL.md)。
>
- 日期：2026-12-29
- 宿主：`D:\deepseek-harness\DeepSeek Harness.exe`，DSH `0.4.0-rc.1`，Windows
- 隔离环境：`DSH_HOME=<repo>\.tmp\probe-home`，profile `probe` 由 `dsh plugin --profile probe add <repo>` 初始化（模板 `@deepseek-ai/dsh-base`）

## 已验证结论

| 项 | 结果 | 证据 |
|---|---|---|
| 本地目录 bundle 可安装并入 profile | 通过 | `dsh --profile probe --dump-config` 输出含 `dsh-boost-teamwork` 行 |
| Host 插件加载 | 通过 | 直接调用 `runProfile` 启动成功，无未激活条目告警 |
| 命令注册与执行 | 通过 | `/boost` 返回 `{"kind":"success","text":"Boost 任务已接收（S0 探针）..."}`，`/teamwork` 同理；命令表列出 `boost`,`teamwork` |
| 工具注册与调用 | 通过 | `bt_status`、`bt_probe_inject` 出现在 `tools.getAll()`；`tools.execute` 在真实 Agent 上返回 `isError:false` 与 `value.text` |
| 真实 Agent 创建 | 通过 | `agents.create({cwd})` 返回 `status:'idle'` 的 live agent；`subagents.capacityOf(agent)` 返回 `{running:0,limit:8}` |
| 可选服务绑定 | 通过（需 `ctx.inject`） | 直接 `ctx.get('subagents')` 在插件对象上取不到（返回 undefined），改用 `ctx.inject([svc], ...)` 后全部可选服务（subagents/goals/systemPrompt/agentTeams/storageDomain/userQuestions/jobs/agentDefaultModel）为真 |
| 服务可用性（base 模板） | `worktrees` 为 false | 其余 required + optional 均可用；worktrees 需要按需启用 |

## API 形状（0.4.0-rc.1 实测/源码）

- `export const inject = ['commands', 'tools', 'sessionProjections']` 必须是字符串数组。
- `ctx.commands.register({ name, description, input: { hint }, handler(invocation) })`；handler 收到 `{ agent, rawInput, attachments, signal, commandId }`，返回 `{ kind:'success'|'error', text? }`。注册必须包在 `ctx.effect(function* () { yield ... })` 中；`ctx.effect` 的返回值不会被当作 disposer 自动收集。
- `ctx.tools.register({ name, description, parameters, output: { schema, render }, execute })`：
  - `parameters` 是 `ParameterSchemaSpec`（属性映射；每个属性可写 `required: true`）；
  - `output.schema` 是标准 JSON Schema（必填用顶层 `required: ['text']` 数组；字符串属性上的 `required` 会抛 `JsonSchemaError`）；
  - `execute(args, exec)` 返回 canonical value；`render(args, value)` 返回 `[{ type:'text', text }]`。
- `tools.execute({ calls: [{ type:'tool-call', id, name, arguments: '{}' }], signal, agent })` 需要真实 live Agent（伪造 agent 会因 `session "undefined" is not live in this store` 失败）。
- `Agent.followup(userMessage)` 唤醒；`Agent.inject(userMessage)` 不唤醒、只在下一步喂上下文；用户消息形如 `{ id, role:'user', content:[{type:'text',text}], source:{kind} }`。
- `ctx.sessionProjections.register({ key, stateSchema, init, apply, wire: { viewSchema, view, summary }, stateVersion })`，参考 `dsh-tool-todo`。
- `subagents.startActivation({ provider, label, name, childId?, delivery, signal, prompt, parent, agentOptions?, cwd?, agentPreset?, maxDepth? })`，返回 `{ childId, name, messageId?, result: Promise<SubagentResult>, dispose() }`；`sendMessage(sender, targetId, content, { signal })`、`interrupt(target, {kind:'user'})`、`selectModel(childId, selection, authority, signal)`。
- `agents.get(id)`、`agents.list()`、`agents.create({ cwd })`。

## 启动方式（本机无 dsh 在 PATH）

- CLI：`D:\deepseek-harness\resources\runtime\cli\bin\dsh.cmd`（内部执行 `DeepSeek Harness.exe --expose-internals ... dsh-desktop-host\lib\cli.js`）；建议 `DSH_HOME` 指向隔离目录，`plugin --profile <name> add <本地目录>` 安装。
- 直接跑代码：`ELECTRON_RUN_AS_NODE=1`，用 `DeepSeek Harness.exe --expose-internals <script.mjs>`，脚本里 `import('...@deepseek-ai/dsh/lib/profile-boot.js')` 取 `runProfile`，环境用 `loadLayeredEnv('dsh')`，`args: []` 时 profile 自行退出（base 模板无前后台常驻 app）。
- 注意：`dsh --profile <name> --help` 不作为 launch 选项（被当成 app 参数传给没有该参数的 base 树）。

## 未验证（继续做）

- `worktrees` 在 base 模板未挂载，需按需启用（后续 `agent-preset`/patch）。
- `subagents.startActivation` 真正跑一个子代理（需要模型凭据；合成 provider 或 mock LLM 由 S1 测试承担）。
- `agent.followup()` 真实唤醒（需真实 provider）。

## 追加验证（2026-12-29 晚）

| 项 | 结果 | 证据 |
|---|---|---|
| `storageDomain.open` 读写与跨进程持久化 | 通过 | `defineDomain({ name:'boost_teamwork_probe', version:1, tables:{ runs: domainTable(z.object(...)) } })` → `open` → `put('r1', {...})` → `get` 命中；关闭后新进程再次 `open`，`keys()` 仍为 `r1` 且值不变 |
| `sessionProjections.register` | 通过 | 在 boot 后注册 `key:'btProbe'` 的投影单元成功返回 |
| Zod 版本 | `zod/v4` | `import('.../zod/v4/index.js')` 的 `.z` 可用；`defineDomain` 的 `domainTable` 接受 zod v4 schema |
