# tools/ — 开发与验证辅助脚本

这里放的是**开发期工具**，不随插件发布（`package.json` 的 `files` 不包含 `tools/`）。所有生成物（隔离 `DSH_HOME`、日志、原始提取文本）一律写到仓库根的 `.tmp/`，不要入库。

| 目录 | 用途 | 前置 |
|---|---|---|
| `dsh/asar-node.ps1` | 用 Electron 内置 Node 运行探针脚本，使 `app.asar` 里的文件可读；只读，不修改安装 | `DSH_NODE_EXECUTABLE` 指向 DSH 桌面端可执行文件 |
| `dsh/probe/ls.cjs` | 列出 `app.asar` 内某目录条目（最多 200 条） | 通过 `asar-node.ps1` 调用 |
| `dsh/probe/grep.cjs` | 在 `app.asar` 内某个文件中按正则检索，可带上下文行数与最大匹配数 | 通过 `asar-node.ps1` 调用 |
| `antigravity/extract-antigravity.mjs` | 只读提取本机 Antigravity language server 的角色/标记信息，默认写入 `.tmp/antigravity-extract.json` | 本机安装 Antigravity（可用 `ANTIGRAVITY_LS` 指定路径） |
| `install/install-desktop.ps1` | 把打包好的 tarball 安装到 DSH profile（先完全退出 DSH Desktop） | `pnpm pack` 产物、DSH CLI、见 [docs/installation.md](../docs/installation.md) |
| `verify/` | 浏览器/UI 层确定性检查：`seed-run.mjs` 造人工门状态、`fault-proxy.mjs` 注入 SSE/接口故障 | 隔离的 `DSH_HOME` 与正在运行的 DSH Web/Desktop 服务，详见 `verify/README.md` |
| `lib/` | 新增检查/打包脚本共用的小工具：仓库根路径 `paths.mjs`、参数解析 `args.mjs`、入口判断 `entry.mjs`（结构借鉴 `dsh-waypoint/scripts/lib`，MIT） | 无 |
| `check-docs.mjs` | 文档门禁：本地链接、从 `docs/README.md` 可达、标题层级、kebab-case 命名与 locale detail 路径 | 无 |

## 常用命令

从仓库根目录执行：

```powershell
# DSH app.asar 只读探针（先设置 $env:DSH_NODE_EXECUTABLE）
& .\tools\dsh\asar-node.ps1 -Script .\tools\dsh\probe\ls.cjs -ScriptArgs 'D:\deepseek-harness\resources\app.asar\dsh\node_modules\@deepseek-ai'
& .\tools\dsh\asar-node.ps1 -Script .\tools\dsh\probe\grep.cjs -ScriptArgs '<asar内文件路径>' 'pattern' 40 2

# 提取 Antigravity 角色/标记（输出只进 .tmp/，原始提示词文本不得入库）
node .\tools\antigravity\extract-antigravity.mjs

# 用隔离 home 造一个 Boost 人工门状态（先停 DSH，造完再启动让它恢复）
node .\tools\verify\seed-run.mjs --home .\.tmp\probe-home --session <sessionId>

# 校验文档链接、可达性与命名
node .\tools\check-docs.mjs
```

`verify/README.md` 有 `fault-proxy.mjs` 的参数说明与建议流程。

## 安全与边界

- **只读优先**：app.asar / Antigravity 探针只读取本机安装，不写回安装目录。
- **专有材料**：Antigravity 原始提取文本属于第三方专有内容，只允许落在 `.tmp/` 或 `--out` 指定的本地路径，绝不提交。
- **不是验收证据**：`verify/` 下的种子/故障注入只用于 UI、SSE、语言包、刷新恢复等确定性检查；`seed-run.mjs` 生成的状态**不能**当作真实模型 Action Card 或完整 run 的证据。真实模型 E2E 记录见 [docs/verification/real-model.md](../docs/verification/real-model.md)。
- **隔离**：不要对日常 `~/.dsh` 运行 seed 或故障代理；使用单独 profile / 临时 `DSH_HOME`，产物留在 `.tmp/`。
- **不随包发布**：新增工具时不要把它加进 `package.json` 的 `files`；插件运行时也不需要 `tools/`。
