# tools/ — 开发与验证辅助脚本

这里放的是**开发期工具**，不随插件发布（`package.json` 的 `files` 不包含 `tools/`）。所有生成物（隔离 `DSH_HOME`、日志、原始提取文本）一律写到仓库根的 `.tmp/`，不要入库。

| 目录 | 用途 | 前置 |
|---|---|---|
| `dsh/asar-node.ps1` | 用 Electron 内置 Node 运行探针脚本，使 `app.asar` 里的文件可读；只读，不修改安装 | `DSH_NODE_EXECUTABLE` 指向 DSH 桌面端可执行文件 |
| `dsh/probe/ls.cjs` | 列出 `app.asar` 内某目录条目（最多 200 条） | 通过 `asar-node.ps1` 调用 |
| `dsh/probe/grep.cjs` | 在 `app.asar` 内某个文件中按正则检索，可带上下文行数与最大匹配数 | 通过 `asar-node.ps1` 调用 |
| `antigravity/extract-antigravity.mjs` | 只读提取本机 Antigravity language server 的角色/标记信息，默认写入 `.tmp/antigravity-extract.json` | 本机安装 Antigravity（可用 `ANTIGRAVITY_LS` 指定路径） |
| `install/install-local.mjs` | 打包/校验并暂存 tarball，通过 DSH 原生插件管理器安装到 profile；`desktop` 可在运行中使用，不先卸载或手删目录。`install-desktop.ps1` 仅作兼容转调 | Node、DSH 安装；见 [docs/installation.md](../docs/installation.md) |
| `verify/` | 隔离与故障辅助：`sandbox.mjs` 创建独立 home/profile 并启动真实 DSH Web，`seed-run.mjs` 造人工门状态，`fault-proxy.mjs` 注入 SSE/接口故障 | DSH CLI、打包后的插件、隔离环境，详见 `verify/README.md` |
| `checks/check-dsh-compat.mjs` | 按站点表只读核对已安装 DSH 的清单、宿主与客户端契约 | 可读取的 DSH 安装；只证明当前版本 |
| `pack/verify-pack.mjs` | 独立读取 tarball，检查路径/链接安全、`files` 白名单并输出逐文件 SHA-256 | `pnpm`（检查 tarball 本身时需要）；不需要网络 |
| `acceptance/` | 真实浏览器与脚本模型的验收 runner、证据/判定核心、驱动和场景 | Node 24、系统 Chromium、Playwright core 开发依赖、DSH CLI |
| `release/` | 发布预检、本机 npm 发布与传播验证、CHANGELOG 发布说明、registry 三态与内容核对、隔离安装验证、dsh-market 目录检查 | `pnpm`、`npm`、Git、发布凭据与 DSH CLI；普通检查不发布 |
| `lib/` | 各工具共用的路径、参数、入口、文档与归档读取辅助（部分结构借鉴 `dsh-waypoint/scripts/lib`，MIT） | 无 |
| `check-docs.mjs` | 文档门禁：链接与锚点、显式索引、标题层级、命名、行号/私有成员引用与 locale detail 路径 | 无 |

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

# 文档与测试
pnpm check

# 检查已打出的 tarball（不传参数时重新打包到 .tmp/pack-verify）
pnpm pack:verify

# 只读检查当前安装的 DSH 兼容站点
pnpm check:compat

# 需要真实 DSH/本机 Chrome 的脚本模型冒烟场景
pnpm acceptance -- --scenario scripted-model-smoke

# 只读发布预检与市场目录检查
pnpm release:preflight -- --tag vX.Y.Z --dist-tag latest
pnpm release:market-check

# 本机发布 npm，验证后推送标签；dry 不写外部系统
pnpm release:publish:dry
pnpm release:publish:tag
```

`verify/README.md` 有沙箱、seed 与故障代理的参数说明。`acceptance/README.md` 记录场景如何声明模型类别、运行检查并校验证据。维护者发布步骤见 [docs/releasing.md](../docs/releasing.md)。

`check` 与 `pack:verify` 等脚本只适用于源码检出：工具不进入发布包，安装 npm 包后不能把其中的脚本当作可用命令。`acceptance` 默认不包含真实模型场景；脚本模型产生的通过只属于脚本模型层。

## 安全与边界

- **只读优先**：app.asar / Antigravity 探针只读取本机安装，不写回安装目录。
- **专有材料**：Antigravity 原始提取文本属于第三方专有内容，只允许落在 `.tmp/` 或 `--out` 指定的本地路径，绝不提交。
- **不是验收证据**：种子/故障注入只用于 UI、SSE、语言包、刷新恢复等确定性检查；`seed-run.mjs` 生成的状态**不能**当作真实模型 Action Card 或完整 run 的证据。真实模型 E2E 记录见 [docs/verification/real-model.md](../docs/verification/real-model.md)。
- **隔离**：不要对日常 `~/.dsh` 运行 seed、沙箱或故障代理；沙箱拒绝主 home，产物留在 `.tmp/`。带 token 的启动地址只供运行时使用，不写入日志或证据。
- **发布不混入检查**：普通测试与只读检查不会发布、打标签或推送。npm 只由维护者显式运行本机发布命令写入；标签出现后 CI 只核对 npm 产物并创建 GitHub Release。凭据只经进程环境传递，不写入日志、参数或配置文件。
- **不随包发布**：新增工具时不要把它加进 `package.json` 的 `files`；插件运行时也不需要 `tools/`。
