# 官方 Antigravity 同步记录（2026-12-29，归档）

> **归档文档**：这是 2026-12-29 的官方行为同步快照。2026-12-30 基于同一安装（SHA-256 未变）做了更完整的解析，当前参考见 [antigravity-analysis.md](../antigravity-analysis.md) 与 [architecture.md](../architecture.md)。

- 本机安装：`C:\Users\weyoungli\AppData\Local\Programs\Antigravity`（应用版本 44.9.1）
- 语言服务器：`resources\bin\language_server.exe`，**256,059,616 字节**，修改时间 2026-12-24 10:21
- SHA-256：`4983d9bda866057ad119e6635f268eeb1f0a6fa26d7155a703d3ca7b58152674`
- 提取方式：`node tools/extract-antigravity.mjs`（只读；原始文本写到 `.tmp/antigravity-extract.json`，已 gitignore）
- 官方内置 skills：`~\.gemini\antigravity\builtin\skills\`（2026-12-29 10:46 刷新）

## 确认的行为规则（与上一轮一致，阈值 32 未变）

| 项 | 官方文本要点 | 我们的实现 / 差异 |
|---|---|---|
| Boost 路由 | 先二选一 Solo / Delegation；Delegation 只支持 Coding（`invoke_subagent(TypeName='DeepCoder')`）与 Investigation（`TypeName='DeepInvestigator'`）；二者隐藏但可调 | 我们的 `/boost` triage → `solo / coder / investigator` 对应；角色名按 `DeepCoder / DeepInvestigator` 对齐 |
| Boost 改进轮 | 报告 5 段：`Skepticism Disclaimer`、`What the prior attempt got wrong`、`What I changed`、`Verification Record`（Deep/Shallow/Unverified）、`Known Issues`（Fatal Functional Bug/Shallow Verification/Minor Robustness Risk 前缀）、`Remaining risk & next step`；无中途更新、结束时一次 `send_message` | `src/prompts/roles.js` 的 `improvementWorker` 已是此模板 |
| Succession | "Your cumulative sub-agent spawn count ≥ 32" 且所有子代理完成；上下文过大可提前；子编排者不检查，交接时把 successor 会话 ID 发给仍在运行的子编排者 | 默认 `successionAfterSpawns=32`（内核/宿主配置已改）；待补上下文压力触发与子编排者移交 |
| Teamwork 产物 | `Keep only prompt_draft.md: no progress.md or BRIEFING.md, and no handoff report.` | 计划新增 `artifactMode: minimal/full`，默认 minimal |
| Victory Auditor | "Independent post-victory auditor… 3-phase audit (timeline, cheating detection, independent test execution) with zero shared context from the implementation swarm." | `teamwork_victory_auditor` 提示词已覆盖三阶段 |
| 团队角色 | 83 个 `teamwork_*` 标识（含 `teamwork_writer`、`teamwork_analyst`、`teamwork_clarifier`、`teamwork_evaluator`、`teamwork_optimizer`、`teamwork_referee`、`teamwork_curator`、`teamwork_bootstrapper`、`teamwork_spec_reviewer`、`teamwork_spec_miner`、`teamwork_analyzer` 等） | 首版不实现全部；保留扩展点 |
| Swarm 内置 skill 更新 | `native_swarm_sizing` 现要求协调者亲自做小/顺序/紧密耦合工作、验证者配比更弹性；`native_swarm_coordination` 强调 verifier 只报告不修、作者修复后再跑**全量**测试、临时检查脚本用完删除 | 不实现 `/swarm`，仅将其「验证者不改代码」「作者修复后重跑全量」原则合入 Teamwork 门禁提示词 |

## 适配原则（与当时的参考策略一致）

- 官方原文不入库、不打包；提示词用自有措辞转写行为规则。
- 只做 Boost + Teamwork 两条主线；不追 83 角色与 Pipeline/Swarm 全量。
- 后续升级时重跑 `node tools/extract-antigravity.mjs`，对比 `sha256` 与 `constants.successionThreshold` / marker 存在性即可知道是否变化。
