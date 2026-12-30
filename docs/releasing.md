# 发布新版本

本页给维护者使用，说明怎样从源码检出发布 npm 包和 GitHub Release，以及失败后什么时候可以继续、什么时候必须停止。工具入口见 [tools/README.md](../tools/README.md)；安装方式见 [installation.md](installation.md)。发布不是普通测试的一部分，任何检查命令都不会自动升版本、提交、打标签、推送或发布。

## 发布前要确定什么

版本只记录在 [package.json](../package.json) 的 `version`，并由维护者手动修改、提交和打标签；宿主运行时常量 `VERSION` 必须与它一致，预检会拒绝不一致的提交。标签使用 `vX.Y.Z` 或预发布形式 `vX.Y.Z-...`，且必须指向包含该版本的提交。

稳定版发布到 npm 的 `latest` 标签。预发布版本必须明确使用非 `latest` 的 dist-tag，工具不会替维护者选择。未提交改动、未提交文件、标签与版本不一致都不能进入发布。已发布的版本不可覆盖；需要修正内容时发布新版本，不删除或重打已公开的标签。

## 本地先检查什么

从干净检出运行：

```powershell
pnpm install --frozen-lockfile
pnpm check
pnpm pack:verify
node tools/release/preflight.mjs --tag vX.Y.Z --dist-tag latest
```

预检检查版本、标签、宿主常量、dist-tag、Git 状态、文档、测试，并重新打包和核对白名单。`--json` 输出结构化结果；退出码 `0` 是检查通过，`1` 是产品、版本或工作树不符合发布条件，`2` 是所需工具或环境不可用。失败时不要用跳过参数掩盖错误；`--skip-tests` 只在另一个任务已完整运行检查和测试后使用。

registry 查询和已发布文件核对单独运行，不修改注册表：

```powershell
node tools/release/check-registry.mjs --version X.Y.Z --json
node tools/release/check-tarball.mjs --version X.Y.Z --tag vX.Y.Z --json
```

`check-registry` 只有注册表明确回答精确版本不存在才是 `absent`。版本已存在且 tarball 可读仍是 `present`，并不表示可以再次发布；网络、权限、超时和异常回答都是未知，必须停止。退出码 `1` 表示元数据存在但 tarball 不可读，这也不能靠重新发布解决。

`check-tarball` 下载已发布 tarball，与当前源码打包结果比较文件内容并核对完整性。它返回 `match` 才允许跳过 npm 发布并继续 GitHub 发布去向。`package.json` 可以因为打包器重排键而不同，除此之外文件必须逐字节一致；Windows 检出的行尾不能当成 Linux 发布产物，比较应在同一 LF 源码快照上做。

## 工作流怎样写入外部系统

[发布工作流](../.github/workflows/release.yml) 支持版本标签触发，也支持手动触发并指定已存在的标签和 dist-tag。构建任务只读，完成预检后把唯一一份 tarball 传为工作流产物；发布任务不再重新打包，也不使用发布前临时构建的另一个文件。

真正写 npm 和创建 GitHub Release 的任务必须经过仓库环境 `release` 的审批，并且只有该任务获得写入内容和 OIDC 身份令牌的权限。维护者需要在仓库设置中为 `release` 配置审批规则，并在 npmjs.com 为该仓库的 `release.yml` 工作流和环境注册 trusted publisher。首次发布可在 npm 包尚不存在时由维护者手工完成，之后才具备受信任发布关系；这里不提供长期 npm 令牌或一次性验证码参数，也不把它们写进文件。

发布任务在写入前重新查询注册表。只有确认版本不存在才调用 npm 发布已验证的 tarball，并声明 `latest` 或指定的 dist-tag；随后有界轮询，直到元数据可读、tarball 可下载、完整性和文件内容都匹配。轮询无权把明确的内容不一致当作传播延迟继续等待。确认后，GitHub Release 上传与 npm 相同字节的产物及固定名称别名，并再次下载核对哈希。

若 npm 已是同一版本且内容匹配，任务跳过 npm，从注册表取得原始 tarball 作为 GitHub 资产，继续未完成的发布。若已有内容不同、tarball 不可读或注册表状态未知，任务停止，不覆盖、不重发。GitHub Release 已存在时先比较资产：相同则跳过，不同或无法判断则留给维护者，不盲目覆盖。运行失败不会自动删除标签、撤销发布或把旧版本回滚。

## 发布后还要证明什么

自动验证证明注册表能提供文件、内容与源码一致。`tools/release/verify-registry-install.mjs` 再在需要 DSH 的本机验证安装层：

```powershell
$env:DSH_CLI = '<DSH CLI 路径>'
node tools/release/verify-registry-install.mjs --version X.Y.Z
```

它下载精确版本的 registry tarball，核对内容后用全新隔离 home 和专用 profile 通过 DSH CLI 安装，启动回环 Web 并确认插件状态接口可用，然后关闭服务。它不接触主 profile，不在托管 CI 中伪装有 DSH；没有 CLI 时报告环境不满足。真实安装验证失败或尚未运行时，发布说明不得声称该版本已在 DSH 中验证。真实模型和完整用户流程仍需各自的验证记录，脚本模型场景不能代替它们。
