# 发布流程对齐与 dsh-market 收录规格

- 日期：2027-01-01
- 状态：设计已批准，待实施
- 目标版本：`0.1.1`
- 相关代码：`tools/release/`、`.github/workflows/release.yml`、`docs/releasing.md`

## 1. 背景与目标

第一次真实发布 `0.0.1` 暴露了发布链的断裂：标签触发的工作流在 GitHub runner 队列中超时，`release` 环境保护环境没有配置，最终靠手工 `npm publish` 与 `gh release create` 才完成；`0.0.1` 还低于已经发布的 `0.1.0`，却被放到了 `latest`。这说明“有发布检查”不等于“发布流程可重复执行且不会把错误版本带进公共安装链”。

`dsh-waypoint` 的做法把 npm 发布放在维护者本机，在下载、内容与安装都通过后才创建公开标签；CI 只从标签构建并发布 GitHub Release。它还以 CHANGELOG 固定版本段生成发布说明，并让市场入口指向 GitHub Release 中不带版本号的稳定资产名。

本项目要实现同样的可靠顺序，并补齐一个被文档提前承诺、实际不存在的环节：dsh-market 收录。dsh-market 读取的是 `awesome-dsh-plugin` 的条目文件，不是直接读取 GitHub topic 或 npm 包。官方目录当前没有本项目。

成功信号：

- npm 只有本机发布入口会写入；CI 不持有 npm 写权限。
- 只有已发布且可下载、可核对、可在隔离 DSH 安装的版本，才会得到公开标签和 GitHub Release。
- 已发布版本、已有标签、版本回退、CHANGELOG/README 漂移在写入 npm 前被拒绝。
- `0.1.1` 发布后，目录 PR 获批并同步，dsh-market 的目录中能查到本项目；在真正收录前，README 不声称已收录。

## 2. 范围与非目标

### 2.1 包含

1. 新增本机发布命令、dry-run、幂等恢复、两阶段 registry 等待和发布后隔离安装验证。
2. 扩展预检：注册表版本、版本单调、标签占用、发布说明、文档版本引用和市场素材。
3. 把 npm 写入从标签工作流移出；标签工作流只核对 npm 产物并创建 GitHub Release。
4. 新增 `CHANGELOG.md`，作为 GitHub Release 说明的唯一来源。
5. 发布 `0.1.1`，刷新市场截图，修正未收录前的 README/安装文档表述。
6. 新增只读市场检查工具，提交 `awesome-dsh-plugin` 单文件 PR，并在合并后核对目录与已安装的 dsh-market。

### 2.2 不包含

- 不删除、撤回或重写已发布的 `0.0.1`、`0.1.0` 与已有标签。
- 不自动升级版本号、自动提交版本变更或自动合并其他会话的工作区改动。
- 不修改 dsh-market 应用、目录生成规则或 DSH 本体。
- 不保证 `awesome-dsh-plugin` 维护者批准 PR；只能保证投稿材料、CI 与已合并后的验证。
- 不恢复 npm provenance 或 CI trusted publishing；选择本机发布意味着接受这一取舍。
- 不以发布流程为理由修改 Boost/Teamwork 的运行时编排、权限、合并或清理规则。

## 3. 用户与场景

1. **维护者准备发版**：改版本与 CHANGELOG、提交并推送 `main`，先运行无副作用的预检，看到哪些不可逆错误会阻止发布。
2. **维护者执行发布**：运行一条本机命令。它在 npm 校验和传播等待后返回；只有全部通过才推送标签。中途网络或进程中断后，再次运行不会重复发布。
3. **维护者处理失败**：npm 已接受但 tarball 尚未可读时，工具不把传播延迟报成成功，也不把明确内容不一致报成延迟；失败不会产生标签。
4. **市场审核者查看投稿**：只看到一个新增目录条目和真实可安装的 npm/Release/GitHub 仓库，贡献说明与截图对应当前界面。
5. **用户寻找插件**：在 dsh-market 中搜索到并安装。刚发布时精确版本安装立即可用，不带版本的解析受 pnpm 24 小时年龄规则影响，需要单独观察。

## 4. 需求与验收

| 编号 | 需求 | 验收方式 |
|---|---|---|
| R1 | npm 只由本机 `release:publish` 写入 | 检查 CI 工作流无 npm 写权限、无 publish 命令；真实发布产生 npm 版本并记录命令输出 |
| R2 | 发布前拒绝版本回退与已发布版本 | 模拟注册表含 `0.1.0`、`0.0.1` 时，候选 `0.0.1`/`0.1.0` 失败，`0.1.1` 通过 |
| R3 | 标签、CHANGELOG、README/安装脚本版本一致 | 合成仓库分别制造重复标签、缺版本段、错误版本引用和非最新发布段，预检逐一拒绝 |
| R4 | 发布提交是可追踪的已推送干净提交 | 未提交、未跟踪、HEAD 不在远端 `main` 历史中的候选被拒绝 |
| R5 | 发布后必须看到可下载内容才算已发布 | 模拟 npm 先接受、后可见及超时；明确内容不一致立即失败，绝不重发 |
| R6 | 幂等重跑不会重复发布 | 精确版本已存在且内容匹配时跳过 npm 并继续验证；不匹配、不可读或未知时停止 |
| R7 | 只有真实 DSH 安装验证通过才允许打标签 | 隔离沙箱用精确 registry 版本安装并检查状态接口；失败时没有新标签 |
| R8 | GitHub Release 不在 CI 重新写 npm | 标签工作流只核对注册表内容、提取 CHANGELOG、发布版本化与稳定别名资产 |
| R9 | 市场检查能区分已收录、缺失与未知 | 模拟官方目录、缺失与网络错误；真实查询必须报告当前缺席，合并后报告已收录 |
| R10 | 市场入口与发布资产一致 | 目录条目使用仓库地址、`workflow` 分类、GitHub 托管图标与 `releases/latest/download/dsh-boost-teamwork.tgz`；该 URL 在 `0.1.1` 返回与 npm 相同的 tarball |
| R11 | 市场素材对应当前 UI 且不篡改验证证据 | 新建五张 `market-*.png` 展示当前界面与工作台，`screenshots.json` 列出一至八张真实存在的位图，历史验证记录引用的旧文件保持不变 |
| R12 | 未收录前不虚假宣传 | 目录合并前 README/安装文档不写可直接从 dsh-market 安装；合并并验证后才恢复 |

## 5. 设计

### 5.1 责任边界

- `tools/release/publish.mjs`：唯一 npm 写入者，负责发布状态机、传播等待、安装验证和可选标签推送。
- `tools/release/preflight.mjs`：只读出发布前条件，不写 npm、标签或远端。
- `.github/workflows/release.yml`：标签触发的 GitHub Release 发布者，只获得 `contents: write`，没有 npm 凭据与 OIDC 权限。
- `tools/release/check-market.mjs`：只读查询官方目录与本项目上架素材，不创建 PR。
- 上游 `awesome-dsh-plugin`：保存市场条目；本项目不把生成的目录 README 当第二份数据源。

### 5.2 命令接口

```text
pnpm release:preflight --tag vX.Y.Z [--dist-tag latest] [--json]
pnpm release:publish:dry [--tag vX.Y.Z]
pnpm release:publish [--tag vX.Y.Z]
pnpm release:market-check [--version X.Y.Z] [--json]
```

`release:publish` 默认不做 git 写入；通过内部 `--push-tag` 或专用 `release:publish:tag` 开关，只有前面的 npm 与安装验证全部成功后才创建并推送标签。`--dry-run` 不发布也不推送，不要求 npm 写凭据。未知参数失败，不隐式忽略。

版本、CHANGELOG 和提交由维护者先完成；工具不修改版本，不提交，不自动推进 `main`。

### 5.3 预检

预检分为可在首次发布前执行的“候选版本检查”和发布命令复用的纯本地检查；幂等恢复不能拿首次发布的“版本必须不存在”规则拒绝一个已经成功发布的同一版本。

静态检查包括：

- `package.json` 版本、`src/host/index.js` 的 `VERSION`、标签与显式 dist-tag 一致。
- README、README.zh、安装文档和安装脚本中的精确版本引用与候选一致；CHANGELOG 顶部存在该版本的非空段，且没有 `Unreleased` 在其上方。
- 文档门禁、完整测试、重新打包与 tarball 白名单通过。
- `icon-180.png` 存在；`screenshots.json` 列出一至八张仓库内存在、可解码的位图，路径不逃逸仓库。
- 本地与 `origin` 都不存在候选标签；候选提交在远端 `main` 历史中。

网络检查包括：

- 精确版本不存在；注册表查询明确不存在与网络失败分开。
- 候选版本按 SemVer 优先级高于注册表上所有已发布版本，不只是高于 `latest`。构建元数据不参与排序，预发布按 SemVer 规则比较。
- 稳定版只允许 `latest`；预发布必须显式指定非 `latest` 的 dist-tag。

预检发现未知/不可达时返回明确的环境失败，不输出成功，不生成发布凭据。

### 5.4 发布状态机

发布命令对当前版本按以下顺序决定：

1. 检查本地候选与注册表精确版本。不存在时走首次发布；存在但 tarball 可读时进入恢复核对；存在但不可读或查询未知立即停止。
2. 首次发布运行完整预检并生成唯一 tarball。恢复路径验证当前干净提交生成的包与注册表已有内容一致，只在一致时跳过 npm。
3. 调用 npm 发布该 tarball，使用命令当前可用的认证。若提供 `NPM_TOKEN`，只放在子进程环境，不写入 `.npmrc`、输出或参数；也允许 npm 已配置的本地凭据。无人值守需要支持绕过 2FA 的发布凭据，工具不接收命令行一次性验证码。
4. 发布返回后，以十分钟上限轮询两个阶段：元数据出现且给出地址，然后 tarball 可下载。暂时的不存在、不可读和瞬时网络错误可以等待；注册表明确返回不同版本、内容不一致、完整性错误或无效版本立即失败。
5. 下载的 tarball 核对完整性、文件清单和内容；再用隔离 DSH 安装精确版本并检查插件状态接口。没有 `DSH_CLI` 或启动环境不可用属于未完成验证，不写标签。
6. 只有上述全部成功且调用方要求推送标签时，才检查标签不存在、创建版本标签并只推标签。标签已存在且指向同一候选提交且该版本已验证，可报告已完成；指向别处必须停止。

“npm 已接受但十分钟内未完成传播/安装验证”有独立失败状态和非零退出码，不能算成功。此时版本已经不可变，不重发；修复后发布下一个补丁版本。重跑同一版本只能进行内容一致的恢复验证。

### 5.5 CHANGELOG 与发布说明

新增根目录 `CHANGELOG.md`。预检和 Release 工作流共享同一提取实现，接受精确的 `## <version>` 标题，取到下一个同级标题为止；该段必须非空且是文件最上面的发布段。

GitHub Release 的正文来自该段，不再同时保留另一份生成说明。历史标签不要求回填虚构历史；但新流程从 `0.1.1` 起必须存在真实版本段。

### 5.6 CI 的 GitHub Release

标签由本机发布成功后才推送。CI 从标签检出提交：

- 验证标签/版本一致、文档与测试通过。
- 使用已发布 registry 内容与当前标签源码比较，内容不一致就停止，不再把另一个构建好的包当作同一版本发布。文本文件的 CRLF/LF 差异按换行规范化后比较并列出；二进制与其他字节仍然严格相等。仓库用 `.gitattributes` 让新检出使用 LF，避免 Windows 把 CRLF 打进新 tarball。
- 取得经过核对的原 tarball，准备版本化资产与稳定名 `dsh-boost-teamwork.tgz`。
- 从 CHANGELOG 提取正文，创建标签对应的非草稿 GitHub Release；稳定版是 latest，预发布不作为 latest。
- 已有 Release 的资产与所选 tarball 相同则幂等跳过，不同或无法判断就停止。不覆盖、不删除标签。

工作流移除 npm publish、`id-token: write`、`release` 环境依赖与 trusted publisher 说明。GitHub 队列失败只影响 Release 资产，不改变已经验证过的 npm 版本。

### 5.7 dsh-market 收录

dsh-market 的数据源是 `awesome-dsh-plugin` 的 `data/plugins/*.yml`，一次 PR 只新增一个条目。目标文件为 `data/plugins/wooyang2018__dsh-boost-teamwork.yml`，内容为：

```yaml
url: https://github.com/wooyang2018/dsh-boost-teamwork
name: wooyang2018/dsh-boost-teamwork
category: workflow
description:
  en: "Adds /boost reasoning iterations and /teamwork multi-agent runs with isolated Git worktrees, native approval cards, and evidence-checked gates."
  zh: "提供 /boost 迭代推理与 /teamwork 多智能体长任务编排，使用独立 Git worktree、原生审批卡片和证据校验门禁。"
icon: https://raw.githubusercontent.com/wooyang2018/dsh-boost-teamwork/main/icon-180.png
tarball: https://github.com/wooyang2018/dsh-boost-teamwork/releases/latest/download/dsh-boost-teamwork.tgz
```

投稿前必须已经发布并验证 `0.1.1`，npm `latest` 是 `0.1.1`，稳定别名可下载。PR 只新增上述文件，不改上游生成的 README。外部投稿使用维护者身份和独立分支；提交后记录 PR 编号与检查状态。

`check-market` 读取公开目录并给出三态：`listed`、`missing`、`unknown`。它核对仓库 URL、名称、分类、图标、tarball 与 npm 最新版本的关联。它不执行安装，也不把离线猜测当已收录。网络、权限、超时与格式异常是未知。

收录前：

- 从 README、README.zh 与安装文档移除“已经在 dsh-market 可搜索”的完成式表述，只保留真实可用的 npm/GitHub 安装方式。
- 保留已具备的 `dsh-plugin` topic、bundle 声明、图标和截图素材。

PR 合并后：

- 查询官方目录，确认条目出现且稳定别名和 npm 版本可核对。
- 在隔离 DSH 的 dsh-market 中搜索到并安装 `0.1.1`；记录真实目录证据后才恢复 README 的市场安装说明和徽章。
- 目录同步和外部审核时间不保证；PR 未合并不等于流程成功，只报告为等待外部审核。

### 5.8 市场截图

新增五张商店截图：`market-workbench.png`、`market-action-card-before.png`、`market-action-card-after.png`、`market-teamwork-complete.png`、`market-boost-complete.png`。其中工作台图片展示三个互斥分组与被动列表行；单行运行指针出现在真实对话截图里，因为工作台与对话在 DSH 中是互斥主视图，不为截图拼接不存在的布局。全部来自隔离 DSH 与真实浏览器的受控状态，不出现账号、令牌、本机用户名或私人工作区名称。

`screenshots.json` 指向这五张市场图片，保持相对路径。`action-card-before.png`、`action-card-after.png`、`boost-complete.png`、`teamwork-complete.png` 仍是历史验证记录引用的证据，不覆盖它们。预检只验证清单和文件；画面是否代表当前 UI 由真实浏览器验收和发布前复核证明，不能用一个存在性测试冒充视觉正确。

### 5.9 文档与版本

实现后发布指南说明本机 npm 唯一写入、凭据边界、恢复状态、CHANGELOG、标签后的 CI、市场投稿与同步等待。工具 README、AGENTS 验证命令同步为实际入口。

`0.1.1` 的版本引用同步到 package.json、宿主常量、两个 README、安装文档和安装脚本默认值。版本提交只包含发布相关改动，不夹带其他工作区会话的在制品。

## 6. 边界与失败

- npm 认证失败或要求人类交互认证：停止，不重试暴力发布，不把令牌写文件。
- 发布前 registry 查询未知：停止，禁止当作不存在。
- npm 接受后元数据未出现：十分钟内可重试查询；超时报告“已发布但未验证”，不推送标签。
- npm 已有同版本但内容不同：永久停止该版本的后续发布，提示使用新补丁版本。
- GitHub 标签已存在指向不同提交：停止，不移动标签；同一提交且 npm 已验证则视为已完成。
- GitHub Actions 排队或失败：npm 和标签已经分别验证与推送，只重跑 GitHub Release 流程；不得重发 npm。
- DSH 安装验证环境缺失：报告环境失败，不把脚本模型或 fake host 当真实安装证明。
- 市场目录查询失败：未知，不触发重投稿或删除已有条目。
- 上游要求修改描述或拒绝条目：修改 PR 或停止，并保持 README 不做已收录声明。
- 镜像滞后：不影响 npm/主流程完成；上架市场前单独核对镜像 `latest` 与 tarball，不把滞后写成成功。

## 7. 质量属性

- **安全**：npm 与 GitHub 凭据只在进程环境中短暂使用，不出现在命令参数、日志、文件和证据中。测试只使用假 registry、假 npm 与临时仓库。
- **幂等**：同一版本重复运行不会再次调用 npm；Resume 只继续与已发布内容一致的版本。
- **可恢复**：中断后能区分未发布、已接受未传播、已发布已验证、标签待推送四种状态。
- **可审计**：版本、tarball 哈希、内容清单、验证结论、标签和目录 PR 编号都有稳定输出或证据。
- **兼容**：不改变插件运行时接口；新增数据与工具不进入 npm 包白名单。

## 8. 依赖与假设

- 维护者本机有发布 `dsh-boost-teamwork` 权限的 npm 身份；无人值守发布需要能绕过交互式 2FA 的凭据。
- Git 远端为 `origin`，凭据足以读取远端 `main`、推送标签与创建 PR；用户已授权为 `0.1.1` 执行外部发布与投稿。
- GitHub Actions 最终可运行标签工作流；排队时间不影响 npm 状态机。
- 安装验证使用真实可用的 DSH CLI，隔离 home 与 profile 由现有沙箱管理。
- 官方目录格式、托管地址与审核规则以提交时的 `awesome-dsh-plugin` 贡献指南为准；外部维护者可能要求修改文案或分类。
- `pnpm` 的 24 小时发布年龄规则可能让立即执行的不带版本安装选择旧版本；目录收录与精确版本安装不依赖这一等待。

## 9. 方案决策

- **本机发布 npm（已选）**：与 dsh-waypoint 一致，受本地 npm 认证与 2FA 支持，标签后置。拒绝 CI OIDC 作为主通道：首次实发已经证明 runner 队列和外部环境保护配置会让发布卡住，而 npm 是不可逆写入。代价是失去 provenance，接受。
- **CHANGELOG 唯一来源（已选）**：让发布说明在写入不可变版本前可校验。拒绝继续依赖 GitHub 自动生成，因为它无法在发布前发现版本段缺失。
- **版本单调（新增约束）**：候选版本必须高于注册表所有版本，阻止再次出现 `0.1.0` 后发布 `0.0.1`；因此选 `0.1.1` 为下一次发布。
- **先发布再投稿（已选）**：市场审核者应看到已经可安装、latest 正确、素材最新的版本；不用当前版本异常且截图为旧的 `0.0.1` 投稿。
- **CI 只写 GitHub（已选）**：标签在任何 npm 写入前都不存在；CI 不需要 npm 权限，队列故障不会造成重复发布。
- **单一稳定别名（沿用并强化）**：目录与备用安装使用 `releases/latest/download/dsh-boost-teamwork.tgz`，避免版本化资产名在下次发版后静默 404。

## 10. 测试与发布验证

### 10.1 自动化层

- 纯函数测试：SemVer 排序（含预发布和构建元数据）、版本引用、CHANGELOG 提取与顶端校验、市场条目比较、发布状态转换。
- 模拟命令测试：假 npm、假 registry HTTP、假 git 远端、假 DSH 沙箱覆盖未知网络、传播延迟、内容不匹配、不可读 tarball、超时、重复运行、标签已有但指向不同提交。
- 静态工作流测试：CI 不含 npm 写入、环境或 OIDC 权限；标签流程只读 npm、上传版本化与稳定名资产、使用 CHANGELOG 正文。
- 正常测试完全不真实发布，不创建上游 PR，不修改主 profile。

### 10.2 真实发布层

1. 在干净 `0.1.1` 提交上运行预检，确认版本高于 `0.1.0` 且标签不存在。
2. 运行本机发布命令并推送标签，取得 npm 主注册表与镜像的 `latest=0.1.1`。
3. 下载 tarball 核对哈希与内容，运行隔离 DSH 安装，确认状态接口报告 `0.1.1`。
4. 等待标签触发的 GitHub Release，核对版本化资产与稳定别名哈希一致，正文来自 CHANGELOG。
5. 立即用精确版本 `0.1.1` 验证 dsh-market 安装路径；不带版本的安装另按 24 小时规则观察，不把暂时解析到旧版本当产品错误。

### 10.3 市场层

1. 核对仓库 `dsh-plugin` topic、bundle、npm 版本映射、图标、截图和稳定别名。
2. 在 `awesome-dsh-plugin` 创建只含一个新增条目的 PR，运行其本地生成/校验，确认上游 CI 通过。
3. PR 合并后查询官方目录并核对条目与资产；在已安装 dsh-market 中搜索安装 `0.1.1`。
4. 只有上述真实目录证据出现后才更新 README 的市场安装说明。外部审核与同步等待是明确的未决依赖，不用计划或 PR 存在代替已收录。

### 10.4 实施顺序

1. 提交本规格。
2. 扩展 SemVer、CHANGELOG、预检和只读市场检查；增加本机发布状态机与测试。
3. 重写标签触发的 Release 工作流，移除 npm/OIDC/环境保护环境路径；更新工作流测试与发布文档。
4. 更新 `0.1.1` 版本、CHANGELOG、README/安装文档与五张市场截图。
5. 运行完整自动化验证，提交并推送发布提交；执行真实 `0.1.1` 发布与全部发布后验证。
6. 提交目录 PR；等待外部审核，合并后完成市场可见性验证与 README 更新。
