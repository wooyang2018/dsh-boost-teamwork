# UI 交互改造验证记录（2026-12-30）

对应规格：[2026-12-30-boost-teamwork-ui-interaction.md](specs/2026-12-30-boost-teamwork-ui-interaction.md)。

> 验证基线：commit `80e7f05`（conversation-first UI/runtime checkpoint，72 项测试通过）。交付后若工作区出现其他并行会话的 Teamwork 对齐改动（例如移除终审/人工门/reviewGate），测试与行为以那个会话的提交为准。

## 1. 自动化测试（已运行）

- 命令：`node --test tests/*.test.mjs`
- 结果：**72 项通过，0 失败**（2026-12-30，本机 Windows；包含既有 53 项与新增 19 项）。
- 新增测试文件：
  - `tests/attention.test.mjs`：attention 派生（Boost 人工门、Teamwork 草案/人工门/返工耗尽、受保护文件）、`milestone_retry`、`protected_blocked`/`protected_recheck_ok` 可回放、`solo_done`、RunView（live=false 禁用动作、timeline 过滤、evidence 摘要不泄露完整 stdout）。
  - `tests/runtime.test.mjs`：Teamwork 草案哈希校验→用户批准→AutoRunner 自动跑完 orchestrator/worker/门禁/终审；`reviewGate=human` 停等/继续；worker 失败→`retryMilestone`→继续；受保护文件恢复→`recheckProtected`；Boost 自动 round0→改进→验证唤醒→验证通过；solo 在 turn/end 完成；无 live 会话拒绝动作；并发 kick 共享同一循环且不重复激活。
  - `tests/host-ui.test.mjs`（fake Cordis context）：本插件注册的模型工具仅 `bt_status`、`bt_boost_triage`、`bt_boost_verify`、`bt_teamwork_draft`（四个旧工具不在目录中）；Action Card kind 注册（details 校验、6 个 verbs）；`/api/boost-teamwork/state|events|actions` 路由；SSE 首包快照；非 owner 请求 403；错误 `promptDraftHash` 返回 409 `hash-mismatch`；错误会话的卡片 action 被拒；原生卡片批准→AutoRunner 完成；HTTP 用户动作走同一 Host 方法。

## 2. 隔离 DSH Web 实测（已运行，2026-12-30）

- 环境：DSH `0.4.0-rc.1`，`DSH_HOME=.tmp/web-home`，profile `web`（`dsh-boost-teamwork` 以 `link:E:/Workspace/Developing/boost-teamwork` 安装），`dsh web --no-open --port 13999`。
- 该 profile **没有配置模型 API Key**（界面显示 `MISSING_CREDENTIAL`），因此使用预置的运行状态（通过引擎 journal 生成）验证界面，而非真实模型闭环。
- 已验证（截图见 `docs/screenshots/ui-*.png`）：
  1. 侧栏出现「Boost + Teamwork」入口并打开面板；空状态与中文文案正常。
  2. 面板显示 `等待我处理` 分组（Boost 预算耗尽/改进失败、Teamwork 草案待批准、里程碑人工门）与 `已结束` 分组；动作按钮本地化（继续改进 / 接受当前结果 / 批准并开始 / 通过并继续等）。
  3. 详情页显示运行概览、时间线、Teamwork 详情、里程碑、每轮门禁的角色/裁决、evidence 的命令/退出码/stdout SHA-256 短码。
  4. 会话视图内 `conversation.input.dock` 运行条显示当前会话的未结束运行、Attention 说明、动作按钮、展开与「在面板中查看」。
  5. 通过 `POST /api/boost-teamwork/actions {verb:"accept"}` 后，面板在**不点击刷新**的情况下由 SSE 更新（等待我处理 4→3，已结束 1→2）；在浏览器中点击运行条的「接受当前结果」按钮后，该运行从运行条消失（等待我处理 3→2，已结束 2→3）。
  6. 英文路径未切换验证；仅确认 zh 字典渲染。

## 3. 证据缺口与未验证项（commit 80e7f05 基线；后续补齐见 §5）

- **Action Card 实际出卡/点击未在浏览器中验证**：没有模型凭据的隔离 profile 无法让 Lead 产出一段带 `action-card` 块的回答。Host kind 的注册、details 校验、verbs、错误会话拒绝、用户点击后的过渡与决策记录由 `tests/host-ui.test.mjs` 覆盖；Client body 的注册代码已随插件加载（侧栏/运行条/面板均正常，说明客户端插件加载成功），但卡片在真实对话中的渲染与按钮交互未经截图验证。
- **真实模型 E2E 未重跑**：Boost/Teamwork 的真实模型闭环没有本轮重新验证；此前 E2E 记录见 `docs/real-model-e2e.md`（属于旧工具路径）。隔离 web 中 AutoRunner 曾触发一次真实 `boost_improvement_worker` 子代理，因无 API Key 失败并正确进入 `awaiting_human(improve_failed)`（验证了失败→人工门路径，不代表成功路径）。
- **SSE 断线重连与降级轮询**：页面侧代码已实现（reconnecting 提示、仅活跃 run 时 5s 轮询），未在浏览器中断网复现。
- **零周期请求**：空面板/无运行时不发周期请求；但让运行条发现“外部已有运行”的机制是命令卡片行（`/boost`、`/teamwork` 的命令视图）或面板打开时的一次 `GET /state`。若页面刷新时既没有该命令行可见、也没有打开面板，会话内运行条在首次 `ensure()` 之前为空。没有周期性轮询。
- **`agent/created` 与 `session/event` 事件**：fake-host 测试直接调用了 `session/event` 处理器；隔离 web 中 `agent/created` 自动恢复由启动时对 live agent 的 `kick` 替代（两者并存）。真实 DSH 事件在真实模型会话中的时序未实测。
- 面板中的「打开来源会话」按钮已实现（`uiWorkspace.openSession`），未在浏览器中点击验证。

## 4. 变更摘要

- 内核：`attention.js`（新增）、Boost `solo_done`、Teamwork `draft_ready` 哈希、`milestone_retry`、`protected_blocked`、`protected_recheck_ok`。
- 引擎：受保护检查改为可回放内核事件；`onChange` 变更通知；`worker_failed` 广播。
- Host：`run-view.js`（RunView/timeline 派生）、`runtime.js`（用户动作、AutoRunner、卡片/摘要唤醒、会话事件）、`naming.js`、`index.js`（4 个工具、认证 HTTP 路由与 SSE、Action Card kind、恢复后 kick）。
- Client：运行条、决策卡 body、命令卡片行（`/boost`、`/teamwork`）、可下钻面板、共享 store/SSE/降级轮询、zh/en 字典、关闭订阅清理；删除旧 composer dock 与旧 3s 全局轮询。
- 文档：README、DETAIL 与本验证记录；`package.json` 的 `dsh.client.inject` 增加 action-cards 客户端包。

## 5. 2026-12-30 凭据与真实浏览器补验（DSH 0.4.0-rc.2）

本节覆盖 §3 的历史缺口；§1–§4 保留为 `80e7f05` 基线的原始记录。

### 5.1 环境

- 独立 `DSH_HOME=.tmp/bt-verify/home`、profile `verify` 链接当前工作树；credentials 条目按路径读取现有凭据文件（不复制、不输出密钥），模型 `deepseek-v4.1-flash`，最小请求先返回 `PONG`。
- 真实 Chromium（Playwright 驱动）连接隔离 Web 服务。需要注入故障时页面经过仅监听 loopback 的测试代理 [fault-proxy.mjs](../tools/verify/fault-proxy.mjs)；日志只记录方法、路径、状态和相对时间，不记录 token、query、header 或正文。
- 确定性 UI 场景使用 [seed-run.mjs](../tools/verify/seed-run.mjs) 写入的 Boost 人工门 run；它只用于界面机制验证，**不作为真实模型 Action Card 或完成闭环的证据**。真实模型证据见 [real-model-e2e.md](real-model-e2e.md) §6。

### 5.2 已补齐的结果

1. **Action Card 真实出卡与点击**：真实 Teamwork lead 提交草案后，页面显示原生卡片与插件 body（标题、摘要、`Approve & start`）。点击前 `awaiting_approval`、journal 无 `approve`、worktree 不存在；浏览器实际点击后 run 变 `approved`、worktree 创建、journal 记录 `approve`，卡片更新为 `Processed: Approved`。随后 AutoRunner 自动完成全部里程碑门禁、最终树门禁与 finalize，run `teamwork-c60aaa5e` 到 `completed`。截图：[bt-verify-card-before.png](screenshots/bt-verify-card-before.png)、[bt-verify-card-after.png](screenshots/bt-verify-card-after.png)、[bt-verify-teamwork-complete.png](screenshots/bt-verify-teamwork-complete.png)。
2. **真实模型 E2E**：Boost coder `boost-980c1be4` 与 Teamwork `teamwork-c60aaa5e` 均到 `completed`；产物和 `node --test` 独立复核通过（2/2、4/4）。首轮 Teamwork 发现受限门禁角色因 `tools.restrict` 绑定错误全部立即失败，已修复并重跑。详见 [real-model-e2e.md](real-model-e2e.md) §6。
3. **SSE 断线重连与降级轮询**：故障代理以网络级 reset 切断 `/events`。运行条立即显示英文重连文案；未结束 run 存在且页面可见时，`/state` 轮询间隔实测为 4996 ms。故障期间从页面外把 run 置为 `completed`，界面在 4875 ms 内由轮询更新并从运行条消失；随后不再有新轮询。恢复代理后 SSE 自动重连、重连提示消失，继续观察 6.2 秒无 `/state` 请求。截图：[bt-verify-sse-reconnecting.png](screenshots/bt-verify-sse-reconnecting.png)、[bt-verify-sse-recovered.png](screenshots/bt-verify-sse-recovered.png)。
4. **英文 locale**：用宿主设置把语言从英文切到中文再切回英文，面板标题/分组/动作按钮、运行条、真实 Action Card 的提示和已处理状态均正确渲染，未出现 locale key 字面量。验证中发现 `card.processed` 在 zh/en 字典中都缺失，已补齐并新增 `tests/client-locale.test.mjs`，随后重新真实点击验证。截图：[bt-verify-locale-en.png](screenshots/bt-verify-locale-en.png)、[bt-verify-locale-zh.png](screenshots/bt-verify-locale-zh.png)。
5. **打开来源会话**：在面板详情中核对来源会话 `session-55ce7184-89e8-4e48-90a1-75e43fa90d69` 后点击 `Open session`，主区域回到该会话（标题 `Reply with exactly PONG.`，消息 `PONG` 可见），未停留在面板。截图：[bt-verify-open-session-before.png](screenshots/bt-verify-open-session-before.png)、[bt-verify-open-session-after.png](screenshots/bt-verify-open-session-after.png)。
6. **刷新后运行条发现已有运行**：在一个没有 `/boost` 命令卡片行、也没有先打开面板的会话中加载页面，预置的未结束 run 直接出现在运行条。实现改为运行条挂载/切换会话时发起一次 `store.ensure()`，并合并同时在途的重复 `ensure`；界面实测只有发现所需的初始请求，之后依赖 SSE，进入终态且面板关闭后没有周期请求。截图：[bt-verify-runbar-discovery.png](screenshots/bt-verify-runbar-discovery.png)。

### 5.3 本轮代码变更

- [client.js](../src/client/client.js)：运行条一次性发现与并发 `ensure` 合并；用独立的 `esOpen` 标记 SSE 是否真正打开，避免重连期间收到轮询快照时误把状态标回 live；运行条增加本地化重连提示；补齐 `card.processed`。
- [adapter.js](../src/host/adapter.js)：受限角色通过 `child.ctx.tools.restrict(...)` 应用工具限制，修复此前 `.call(child.ctx, …)` 导致真实门禁角色启动即失败的问题；[adapter.test.mjs](../tests/adapter.test.mjs) 与 [host-ui.test.mjs](../tests/host-ui.test.mjs) 的 fake 同步新接口。
- [client-locale.test.mjs](../tests/client-locale.test.mjs)：检查 zh/en 字典键一致、所有字面量 `t('…')` key 均存在、已处理卡片文案已注册。
- 验证脚本集中在 [tools/verify](../tools/verify/README.md)；不随插件发布。

### 5.4 回归与剩余边界

- 完整测试：`node --test tests/*.test.mjs` → **104 项通过，0 失败**（含并行 Teamwork 对齐改动与本次新增测试）。
- 本轮没有验证多标签并发点击、真实模型下的预算耗尽/门禁返工/最终树修复、远程 HTTPS 等路径；这些只在 fake-host/合成 adapter 单测或静态检查中覆盖，不能据本节宣称已实测。
