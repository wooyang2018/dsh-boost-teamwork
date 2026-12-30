# 桌面安装方式说明：tarball、link 与 Windows EPERM

本页解释 [installation.md](installation.md) 为什么使用 tarball，以及从 `link:` 迁移时为什么需要先退出 DSH Desktop。操作步骤只在 [installation.md](installation.md) 维护。

## `link:` 与 tarball 的区别

- `dsh plugin --profile <p> add <本地目录>` 写入的是 `link:` 依赖。DSH 直接加载开发仓库的工作树，因此未提交改动、半成品和不同进程加载的版本都可能变化。
- 要安装不可变副本，先用 `pnpm pack` 生成 tarball，再让 DSH 安装这个文件。profile 记录为 `file:...tgz`，`node_modules/dsh-boost-teamwork` 是从 tarball 解出的普通目录。
- 需要调试工作树改动时使用 `link:`，需要可复现的桌面安装时使用 tarball。不要用 `link:` 验证已经提交的发布快照。

## Windows 上为什么会 EPERM

- 桌面 profile 中的 `my-trex-skills-*` 是 skills-only bundle。它的 `cordis.patch.yml` 把 `bundledSkillDir` 指向 `node_modules/<包>/skills`。
- DSH 的 `dsh-skill-filesystem` 用 Chokidar 持续监视这些目录（`persistent: true, depth: 1`，见其 `src/index.ts` 的 `openRootWatcher`）。
- pnpm 替换包目录时采用“临时目录 → rename 到目标位置”。目标目录或其中的文件仍被运行中的 DSH 打开时，rename 会失败：

  ```text
  EPERM ... <pkg>_tmp_<n>_<n> -> <pkg>
  ```

- DSH 的 `plugin_manager` 提供 profile 写锁、manifest 与 lockfile 回滚以及 HMR 重载，但不会停掉其它插件的 skill watcher。运行中的 DSH 仍可能占用需要重链接的目录。
- 从 `link:` 切换到 tarball 时，`dsh plugin remove` 还可能留下 `node_modules/<pkg>` 处的旧 Junction。随后安装 tarball 的 rename 会遇到 EPERM。安装脚本只清理确认过的 Junction 或符号链接，再执行 `dsh plugin add`。

## 失败后的清理

- 不要在 DSH Desktop 运行时执行 `dsh plugin add`、`pnpm add` 或手改 profile。
- 如果安装失败后留下 `*_tmp_*` 或损坏的包目录，先退出所有 DSH 进程，再按对应包的 tarball 重新安装。`my-trex` 插件可使用 `%USERPROFILE%\.dsh\trex-skills-dev\<profile>\<plugin>.tgz`。
- 安装脚本会在改动前备份到 `%USERPROFILE%\.dsh\profiles\<profile>\.plugin-manager\boost-teamwork-install-backup-<时间戳>\`。

DSH 官方文档（`@deepseek-ai/dsh/docs/user/develop/basic/publish.zh.md`）也建议：本地目录安装使用 `link:`，交付不可变副本时使用 `pnpm pack` 的 tarball；`dsh plugin --profile <p> remove <pkg>` 同时移除依赖与 bundle 层。
