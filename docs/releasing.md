# 发布新版本

本页给维护者使用，说明怎样发布 npm 包、生成 GitHub Release，以及怎样向 dsh-market 的目录投稿。工具入口见 [tools/README.md](../tools/README.md)，安装方式见 [installation.md](installation.md)。普通测试、日常检查和打包都不会发布版本；向 npm 写入和推送标签只发生在维护者显式运行发布命令时。

## 发布顺序与所有权

npm 只由维护者的本机命令写入。CI 不持有 npm 凭据，也不使用 trusted publishing：npm 版本、tarball 和隔离 DSH 安装都验证通过之后，才创建公开标签；标签触发的 GitHub Actions 只核对同一个 npm 版本并创建 GitHub Release。

这样，GitHub runner 排队或失败不会让 npm 进入一半状态。反过来，npm 已经接受但尚未验证的版本也绝不获得标签。已发布版本不可覆盖；需要修正时发布更高的补丁版本，不删除或重打标签。

版本只记录在 [package.json](../package.json) 的 `version`，由维护者手动修改并提交。宿主常量 `VERSION`、两个 README、安装文档和安装脚本中的精确版本引用必须同时更新，预检会拒绝不一致。候选版本必须高于注册表上所有已发布版本，而不只是高于 `latest`；因此曾发布过的版本号不能再次使用。

## 先准备版本与发布说明

发布说明的唯一来源是根目录 [CHANGELOG.md](../CHANGELOG.md)。在文件顶部写入非空且标题精确为 `## X.Y.Z` 的段落；上面不能还留有 `## Unreleased`。GitHub Release 正文直接取这一段，不另生成一套说明。

准备完成后：

1. 只提交发布相关改动，确认工作树干净。
2. 把版本提交推到 `origin/main`。预检要求 `HEAD` 已经在远端 `main` 的历史中；工具不替维护者提交或推进主分支。

## 本地检查

先在干净提交上运行候选版本预检：

```powershell
pnpm install --frozen-lockfile
pnpm release:preflight -- --tag vX.Y.Z --dist-tag latest
```

预检包括：版本、标签与 dist-tag；CHANGELOG 顶部版本段；README、安装文档和安装脚本的版本引用；本地与远端标签占用；精确版本是否已发布；候选版本是否高于所有已发布版本；Git 状态与提交可达性；文档、测试、打包白名单；以及市场图标和截图清单。

退出码 `0` 是候选可以发布，`1` 是产品、版本、文档或仓库条件不符合，`2` 是工具、网络或远端环境无法回答。注册表或远端查询失败不能被当作“版本不存在”。`--skip-tests` 只用于另一个任务已经完整运行检查的情况，不会跳过版本、打包或发布说明检查。

## 发布、验证与标签

正式发布使用本机 npm 认证：

```powershell
# 只显示计划与检查结果，不写 npm、不推送标签，也不需要 npm 写凭据
pnpm release:publish:dry

# 发布并验证；成功后创建并推送版本标签
pnpm release:publish:tag
```

也可以直接运行底层命令传入 `--tag`、`--dist-tag`、`--push-tag` 或 `--json`。发布命令按当前版本分三种情况处理：

- **尚未发布**：通过候选预检，生成唯一 tarball，发布精确文件，然后等待验证。稳定版使用 `latest`；预发布必须显式使用非 `latest` 的 dist-tag。
- **已经发布且内容一致**：跳过 npm 写入，继续下载、隔离安装和标签步骤。这是中断后的安全恢复，不会重发同一版本。
- **已存在但内容不同、tarball 不可读，或发布前状态未知**：立即停止，不覆盖，也不创建标签。

发布凭据可以来自本机 npm 的既有登录，也可以由进程环境提供 `NPM_TOKEN`。工具不把令牌写入任何配置文件、命令参数或日志。无人值守发布需要支持绕过交互式二次验证的发布凭据；工具不接收命令行一次性验证码。令牌被拒绝或需要人工交互时按认证失败处理。

npm 接受上传后，工具以十分钟为上限等待两个独立阶段：版本元数据可读，以及 tarball 可下载。只有元数据已经出现但下载暂时不可读、或瞬时网络异常才继续等待；明确版本不同、内容不匹配、完整性错误或无效归档立即失败。下载后核对文件内容与完整性，再在全新隔离 home/profile 中安装精确版本、启动 DSH Web 并确认插件状态接口返回该版本。没有真实 DSH CLI 是未完成验证，不是通过。

只有验证全部成功，且命令带 `--push-tag`（或使用 `release:publish:tag`）时，工具才创建并推送版本标签；默认不写 Git 标签或分支。标签已存在且指向同一候选提交时视为已经完成，指向别处则停止，绝不移动或删除标签。

若 npm 已接受但十分钟内仍无法完成传播或安装验证，命令返回独立的非零结果“已发布但未验证”，不推送标签。该版本已不可变，修复原因后准备更高的补丁版本，不重新发布原版本。

## 标签之后会发生什么

[发布工作流](../.github/workflows/release.yml) 在版本标签出现后运行，只获得 `contents: write`，没有 npm 发布、OIDC 身份令牌或受保护环境权限。它：

1. 检出准确标签，确认 `HEAD`、标签和包版本一致，运行文档与测试。
2. 用 `check-tarball` 核对 npm 上该版本与标签源码逐文件一致。
3. 用 `release-notes` 从 CHANGELOG 提取版本正文。
4. 取得已经发布的那份 registry tarball，上传版本化文件和稳定别名 `dsh-boost-teamwork.tgz`，并核对哈希。
5. 创建非草稿 Release；稳定版设为最新，预发布不设为最新。已有资产的哈希一致时安全跳过，不同或无法判断时停止，不覆盖资产、不移动标签。

工作流排队或失败不会写入 npm；npm 与标签已经分别验证，只需重新运行 Release 工作流或处理 GitHub 资产。`--skip-tests` 和 CI 的检查不会替代本机发布验证。

跨平台发布时，文本文件（如 Markdown、JSON、JavaScript、YAML、SVG 和许可证）允许只存在 CRLF 与 LF 的差异：比较器先把 CRLF 规范为 LF，再核对内容和摘要，并在结果中列出被规范化的文件。二进制文件和任何其他字节变化仍然逐字节失败。仓库用 `.gitattributes` 要求新检出使用 LF，避免 Windows 上再次把 CRLF 打包进发布版本。

## 发布后检查

本机结果应确认 npm 主注册表可下载、tarball 内容与发布提交一致，隔离 DSH 安装验证通过，标签及 GitHub Release 都已出现。随后检查消费者实际会经过的镜像；镜像同步可能滞后，不把它当作 npm 发布失败，但在向市场投稿前必须单独确认。

pnpm 对发布时间不足 24 小时的版本有最小年龄规则，立即执行不带版本的安装可能暂时选到较旧版本。新发布期应使用精确版本验证；24 小时后再单独检查不带版本的安装。这属于包管理器延迟，不是插件加载失败。

## 收录到 dsh-market

dsh-market 应用读取的是 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 精选目录，不是 GitHub topic 或 npm 包本身。上架需要向上游提交一个只新增一项的 YAML 文件；目录合并后站点与 dsh-market 自动同步。完整字段规则以该仓库的贡献指南为准。

本项目目标文件为 `data/plugins/wooyang2018__dsh-boost-teamwork.yml`：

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

投稿前先用只读检查确认目录状态、npm 版本关联和本地素材：

```powershell
pnpm release:market-check
```

它区分 `listed`、`missing` 和 `unknown`；只有 `listed` 才证明已被收录，查询成功但没有条目是缺失，网络或格式异常是无法判断。投稿 PR 只新增上述文件，不修改上游生成的 README。PR 合并前，README 和安装文档不能声称已经可以从 dsh-market 安装；合并后先查询官方目录，并在隔离 DSH 的 dsh-market 中实际搜索和安装目标版本，确认后才恢复安装说明与徽章。

市场截图在仓库根 [screenshots.json](../screenshots.json) 中声明，由目录读取。界面可见变化后重拍并验收真实画面，不把文件存在性当成截图仍然准确的证明。截图只来自隔离环境和受控示例数据，不含账号、令牌、本机用户名或私人工作区。
