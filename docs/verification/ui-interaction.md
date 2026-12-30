# UI 交互验证记录

> 类型：验证记录。本文记录 DSH `0.4.0-rc.2` 上对 Boost + Teamwork 当前交互的真实浏览器验证，不代表后续所有 UI 改动都已实测。当前行为见 [architecture.md](../architecture.md) 与 [DETAIL.md](../DETAIL.md)。
>
> 历史基线（commit `80e7f05`，无模型凭据）已移至 [archive/2026-12-30-ui-baseline-verification.md](../archive/2026-12-30-ui-baseline-verification.md)。对应交互规格也已归档到 [archive/specs/2026-12-30-boost-teamwork-ui-interaction.md](../archive/specs/2026-12-30-boost-teamwork-ui-interaction.md)。

## 1. 当前有效结论（DSH 0.4.0-rc.2，2026-12-30）

### 1.1 环境

- 独立 `DSH_HOME=.tmp/bt-verify/home`、profile `verify` 链接当前工作树。credentials 条目按路径读取现有凭据文件，不复制或输出密钥。模型为 `deepseek-v4.1-flash`，最小请求先返回 `PONG`。
- 真实 Chromium（Playwright 驱动）连接隔离 Web 服务。需要注入故障时，页面经过仅监听 loopback 的测试代理 [fault-proxy.mjs](../../tools/verify/fault-proxy.mjs)。代理日志只记录方法、路径、状态和相对时间，不记录 token、query、header 或正文。
- 确定性 UI 场景使用 [seed-run.mjs](../../tools/verify/seed-run.mjs) 写入的 Boost 人工门 run。它只用于界面机制验证，不作为真实模型 Action Card 或完成闭环的证据。真实模型证据见 [real-model-e2e.md](real-model-e2e.md) §3。

### 1.2 已验证的结果

1. **Action Card 真实出卡与点击**：真实 Teamwork lead 提交草案后，页面显示原生卡片与插件 body，包含标题、摘要和 `Approve & start`。点击前 run 为 `awaiting_approval`，journal 没有 `approve`，worktree 不存在。浏览器实际点击后 run 进入 `approved`，worktree 创建，journal 记录 `approve`，卡片更新为 `Processed: Approved`。随后 AutoRunner 自动完成全部里程碑门禁、最终树门禁与 finalize，run `teamwork-c60aaa5e` 到 `completed`。截图：[bt-verify-card-before.png](../screenshots/bt-verify-card-before.png)、[bt-verify-card-after.png](../screenshots/bt-verify-card-after.png)、[bt-verify-teamwork-complete.png](../screenshots/bt-verify-teamwork-complete.png)。
2. **真实模型 E2E**：Boost coder `boost-980c1be4` 与 Teamwork `teamwork-c60aaa5e` 均到 `completed`；生成产物和 `node --test` 独立复核通过（2/2、4/4）。首轮 Teamwork 发现受限门禁角色因 `tools.restrict` 绑定错误全部立即失败，已修复并重跑。详见 [real-model-e2e.md](real-model-e2e.md) §3。
3. **SSE 断线重连与降级轮询**：故障代理以网络级 reset 切断 `/events`。运行条立即显示英文重连文案。未结束 run 存在且页面可见时，`/state` 轮询间隔实测为 4996 ms。故障期间从页面外把 run 置为 `completed`，界面在 4875 ms 内由轮询更新并从运行条消失，随后不再有新轮询。恢复代理后 SSE 自动重连，重连提示消失，继续观察 6.2 秒没有 `/state` 请求。截图：[bt-verify-sse-reconnecting.png](../screenshots/bt-verify-sse-reconnecting.png)、[bt-verify-sse-recovered.png](../screenshots/bt-verify-sse-recovered.png)。
4. **英文 locale**：用宿主设置把语言从英文切到中文再切回英文，面板标题、分组、动作按钮、运行条，以及真实 Action Card 的提示和已处理状态都正确渲染，没有出现 locale key 字面量。验证中发现 `card.processed` 在 zh/en 字典中都缺失，已补齐并新增 `tests/client-locale.test.mjs`，随后重新真实点击验证。截图：[bt-verify-locale-en.png](../screenshots/bt-verify-locale-en.png)、[bt-verify-locale-zh.png](../screenshots/bt-verify-locale-zh.png)。
5. **打开来源会话**：在面板详情中核对来源会话 `session-55ce7184-89e8-4e48-90a1-75e43fa90d69` 后点击 `Open session`，主区域回到该会话，标题为 `Reply with exactly PONG.`，消息 `PONG` 可见。截图：[bt-verify-open-session-before.png](../screenshots/bt-verify-open-session-before.png)、[bt-verify-open-session-after.png](../screenshots/bt-verify-open-session-after.png)。
6. **刷新后运行条发现已有运行**：在一个没有 `/boost` 命令卡片行、也没有先打开面板的会话中加载页面，预置的未结束 run 直接出现在运行条。运行条在挂载或切换会话时发起一次 `store.ensure()`，并合并同时在途的重复 `ensure`。界面实测只有发现所需的初始请求，之后依赖 SSE；进入终态且面板关闭后没有周期请求。截图：[bt-verify-runbar-discovery.png](../screenshots/bt-verify-runbar-discovery.png)。

### 1.3 对应代码与回归

- [client.js](../../src/client/client.js)：运行条一次性发现与并发 `ensure` 合并；用独立的 `esOpen` 标记 SSE 是否真正打开，避免重连期间收到轮询快照时误把状态标回 live；运行条增加本地化重连提示；补齐 `card.processed`。
- [adapter.js](../../src/host/adapter.js)：受限角色通过 `child.ctx.tools.restrict(...)` 应用工具限制，修复此前 `.call(child.ctx, …)` 导致真实门禁角色启动即失败的问题。[adapter.test.mjs](../../tests/adapter.test.mjs) 与 [host-ui.test.mjs](../../tests/host-ui.test.mjs) 的 fake 同步新接口。
- [client-locale.test.mjs](../../tests/client-locale.test.mjs)：检查 zh/en 字典键一致、所有字面量 `t('…')` key 都存在，以及已处理卡片文案已注册。
- 验证脚本位于 [tools/verify](../../tools/verify/README.md)，不随插件发布。
- 2026-12-30 整理文档前的完整测试：`node --test tests/*.test.mjs`，104 项通过，0 项失败。

### 1.4 未覆盖

- 本轮没有验证多标签并发点击、真实模型下的预算耗尽、门禁返工、最终树修复或远程 HTTPS；这些只在 fake-host、合成 adapter 单测或静态检查中覆盖。
- 本轮浏览器验证发生在 Spec 阶段、Victory Auditor、`bt_run_command` 与 worktree 合并/清理 UI 加入之前。这些新增动作和界面没有重新做真实浏览器或真实模型验证，见 [verification/README.md](README.md)。

## 2. 历史基线

commit `80e7f05`（2026-12-30）的基线验证在无模型凭据的隔离 Web 中预置 run，确认了面板、运行条、基础 SSE 和中文文案可用，同时留下 Action Card 真实出卡、真实模型闭环、SSE 重连、英文 locale、打开来源会话与刷新发现等缺口。原文完整保存在 [archive/2026-12-30-ui-baseline-verification.md](../archive/2026-12-30-ui-baseline-verification.md)。本文 §1 已覆盖这些交互缺口；旧基线中的 `protected-tests`、`reviewGate` 等术语属于已退役机制，不代表当前实现。
