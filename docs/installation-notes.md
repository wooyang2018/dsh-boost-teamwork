# 本机安装方式：tarball、link 与运行中的应用

本页解释 [installation.md](installation.md) 为什么使用 tarball、本机安装器如何处理运行中的 DSH，以及 Windows 上仍可能出现的 `EPERM`。操作步骤只在安装文档维护。

## `link:` 与 tarball 的区别

- `dsh plugin --profile <p> add <本地目录>` 写入 `link:` 依赖。DSH 直接加载开发仓库工作树，因此未提交改动、半成品和不同进程加载的版本都可能变化。
- 要测试不可变副本，先打包 tarball，再让 DSH 安装这个文件。profile 记录为 `file:...tgz`，`node_modules/dsh-boost-teamwork` 是从 tarball 解出的普通目录。
- `link:` 适合持续调试工作树；tarball 适合验证已提交或待发布的快照。两种方式都不要手工编辑 profile 清单。

## 运行中安装由 DSH 管理

`dsh-waypoint` 和本项目的本机安装器都不以“Desktop 是否在运行”决定能否安装。它们把 `desktop` 这个保留 profile 的修改交回 DSH 自己：

- 普通 profile 通过 DSH 官方插件 CLI 安装。
- `desktop` profile 通过应用自身的 Electron 运行时导入 DSH 导出的 `runCli`，并使用它允许桌面载体管理保留 profile 的 `manageDesktopProfile` 参数。DSH 原生流程负责 profile 文件锁、兼容检查、pnpm 安装和 bundle 注册。
- 安装器不先移除旧插件，不手工删除 `node_modules`，不编辑依赖或 bundle 清单，也不检测到应用进程就退出。
- 文件写入与运行中的模块加载是两件事。安装完成后，DSH 根据自身的热加载能力决定立即生效还是提示重启；安装器不会自动关闭或重启应用，也不把“profile 已写入”说成“运行中的 Host 已加载新代码”。

## Windows 上为什么仍可能 EPERM

pnpm 替换已安装包时采用“临时目录中的新包 → rename 到目标位置”。如果运行中的 DSH 或其 watcher 仍打开目标目录中的文件，Windows 会拒绝对该目录的替换：

```text
EPERM ... <pkg>_tmp_<n>_<n> -> <pkg>
```

这是实际安装时可能遇到的文件锁，不是禁止运行中安装的前置条件。安装器会先让 DSH 尝试原位更新；失败时因为旧版本没有被预先卸载，原安装仍然可用。此时可以重试，或按 DSH 的插件面板提示先重新加载/关闭应用，再重新运行安装器。不要为了绕过报错手工删除整个依赖目录。

旧的 `link:` 迁移若留下 Junction 或损坏记录，使用安装器的 `--repair` 或 DSH 插件管理界面处理，并且只在工具确认记录中的本地目标已经缺失时移除记录；不要直接改 profile 文件。

## 失败后的处理

- 安装器在原生安装前先完成 tarball 校验，并把副本放在 DSH home 内。失败不会让 profile 指向临时打包目录。
- 正常升级路径没有预先卸载步骤，所以安装失败不会留下“旧版已被删、新版没装上”的半状态。
- 安装器固定使用 `file:` tarball，不使用仓库链接，也不会在 `desktop` profile 上调用会拒绝保留 profile 的外部 `dsh plugin` 命令。
- 若要恢复已提交的旧版本，检出对应提交后再次运行本地安装器，或在 DSH 的插件管理界面选择目标版本。

DSH 自身的插件说明把本地目录安装定义为 `link:`，把 tarball 作为不可变交付物；本项目遵循这一边界，只通过 DSH 的原生安装入口写入 profile。
