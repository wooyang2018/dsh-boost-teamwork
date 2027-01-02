# 安装到 DSH profile

本页说明怎样从 npm、GitHub Release 或当前源码把插件安装到 DSH profile，以及安装后怎样判断它是否需要加载。这里不再要求先退出 DSH Desktop：本地安装调用 DSH 自己的插件管理路径，应用可以保持运行；安装与激活分开，DSH 决定立即热加载还是提示重启。安装失败后的文件占用原因见 [installation-notes.md](installation-notes.md)。

## 从 npm 或 GitHub Release 安装

- **DSH Desktop 插件界面**：打开 **Plugins → Add plugin**，输入 `dsh-boost-teamwork`；刚发布时可输入精确版本 `dsh-boost-teamwork@0.1.1`。也可以使用 `https://github.com/wooyang2018/dsh-boost-teamwork/releases/latest/download/dsh-boost-teamwork.tgz`。
- **普通 profile 的 DSH CLI**：例如 `web`：

  ```powershell
  dsh plugin --profile web add dsh-boost-teamwork@0.1.1
  ```

  显式写版本可避开 pnpm 对 24 小时内新发布版本的延迟选择。`desktop` 是 DSH 保留的 profile，外部 CLI 不直接管理它；桌面请使用插件界面或下面的本地安装器。

DSH 的文件锁负责串行化 profile 写入。应用在运行时通常可以完成安装，但正在运行的 Host 是否已经加载新模块取决于 DSH 自己的热加载或重启提示；安装成功不等于旧进度页面已经切换成新代码。

## 从当前源码安装

在仓库根目录运行：

```powershell
pnpm desktop:install
```

这个命令会从当前检出（包括未提交改动）打包并检查 tarball，把已校验字节复制到 DSH home 下的本机发行目录，再通过 DSH 原生插件管理器安装或更新 `desktop` profile。DSH Desktop 可以保持运行；命令不会先卸载旧版、删除 `node_modules`、强杀进程或自动重启应用。

其他 profile 使用同一个安装器：

```powershell
node tools\install\install-local.mjs --profile web
```

可选参数：

- `--tarball <path>`：使用已打出的 tarball，不重新打包；包名和版本必须与当前检出一致。
- `--repair`：仅当 profile 记录的本地 tarball 已经消失时，让 DSH 原生插件管理器移除损坏记录后再安装。正常的升级不需要先移除。
- `--dsh-home <dir>`、`--app <exe>`、`--cli-entry <path>`：非默认 home、桌面可执行文件或 asar 内 CLI 入口。也会读取 `DSH_HOME`、`DSH_APP_EXECUTABLE`、`DSH_NODE_EXECUTABLE`、`DSH_APP_ROOT`、`DSH_CLI` 和 `DSH_CLI_ENTRY`。
- `--json`：输出结构化结果；`--help` 列出全部用法。

安装器从不把 profile 指向检出或 `.tmp`。tarball 暂存在 `DSH_HOME\boost-teamwork-install\<profile>\dsh-boost-teamwork-<version>-<内容哈希>.tgz`，即使检出被删除或切换，profile 仍能重新取到同一份字节。普通 profile 调用 DSH 官方 CLI 入口；保留的 `desktop` profile 由应用自己的 Node 运行时导入 DSH 导出的 `runCli` 并传入 `manageDesktopProfile`，和桌面 Host 使用同一套文件锁、兼容检查、安装与 bundle 注册逻辑。

`tools/install/install-desktop.ps1` 仅作为旧命令的兼容封装，转调到同一个 Node 安装器；它不再包含独立的退出检查或手工清理流程。

## 安装后会看到什么

- 安装器成功后核对 profile 的 `file:` 依赖、bundle 列表、安装版本和普通目录形态，并报告“已安装”。它不会声称运行中的 Host 已经加载新代码。
- DSH 若提示插件更新需要重启，按 DSH 的提示处理；若热加载已经生效，页面会直接使用新版本。安装器不会代替 DSH 决定或自动重启。
- 如果 Windows 上 pnpm 因运行中的 Host 持有旧文件而报 `EPERM`/`EBUSY`，原先安装没有被预先移除。确认原因后重试；如果文件锁一直不释放，再由用户按 DSH 提示重新加载或关闭应用，脚本不会自行杀进程。
- 没有备份目录或自动回滚。要回到已提交版本，检出该版本并再次运行安装器，或使用 DSH 的插件管理界面。

## 从 link 开发迁移

目录安装会写入 `link:` 依赖，适合调试工作树；要测试可复现的本机快照，使用上面的 tarball 安装器。旧 `link:` 记录若确实损坏，先用 `--repair` 或 DSH 插件管理界面处理，不要手工删除 `node_modules` 或编辑 profile 清单。背景见 [installation-notes.md](installation-notes.md)。
