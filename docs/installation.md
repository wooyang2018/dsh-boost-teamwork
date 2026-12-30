# 安装到 DSH Desktop

本页说明如何把插件安装到 DSH profile：优先使用 dsh-market、npm 或 GitHub Release tarball；也说明如何把当前仓库打包成不可变 tarball，再用 DSH 自带 CLI 安装。背景和 Windows EPERM 原因见 [installation-notes.md](installation-notes.md)。

## 从 dsh-market、npm 或 GitHub Release 安装（推荐）

- **dsh-market**：在 DSH Desktop 中打开 dsh-market，搜索 **Boost + Teamwork** 并安装。
- **DSH Desktop 插件界面**：打开 **Plugins → Add plugin**，输入 `dsh-boost-teamwork`；刚发布时可输入精确版本 `dsh-boost-teamwork@0.0.1`。
- **DSH CLI（npm）**：先完全退出 DSH Desktop，再执行：

  ```powershell
  dsh plugin --profile web add dsh-boost-teamwork@0.0.1
  ```

  把 `web` 换成目标 profile 名。显式写版本可避开 pnpm 对 24 小时内新发布版本的延迟选择。
- **GitHub Release tarball**：先完全退出 DSH Desktop，再执行：

  ```powershell
  dsh plugin --profile web add https://github.com/wooyang2018/dsh-boost-teamwork/releases/latest/download/dsh-boost-teamwork.tgz
  ```

以下各节说明如何从当前仓库打包，以及 Windows 上需要手动清理旧 `link:` 连接时使用的脚本。

## 前置条件

- 在仓库根目录执行命令，`pnpm` 可用。
- 目标 profile 已存在，默认脚本操作 `desktop` profile。
- 安装前完全退出 DSH Desktop。安装脚本会检查 `DeepSeek Harness.exe`，如果它仍在运行，脚本以状态码 2 退出。
- 脚本参数如下，路径按本机安装调整：

| 参数 | 默认值 |
|---|---|
| `Profile` | `desktop` |
| `Tarball` | `%USERPROFILE%\.dsh\boost-teamwork-dist\dsh-boost-teamwork-0.0.1.tgz` |
| `DshCli` | `$env:DSH_CLI`；未设置时取 `PATH` 上的 `dsh` |
| `DshHome` | `%USERPROFILE%\.dsh` |

## 步骤

1. 在仓库根目录打包，产物放在 profile 之外：

   ```powershell
   pnpm pack --pack-destination "$env:USERPROFILE\.dsh\boost-teamwork-dist"
   ```

2. 完全退出 DSH Desktop。

3. 运行安装脚本。脚本会备份 profile 的 `package.json` 与 `pnpm-lock.yaml`，移除旧插件记录，清理从 `link:` 迁移留下的 Junction，再安装 tarball：

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\install\install-desktop.ps1
   ```

   如果 tarball 或 CLI 不在默认位置，显式传入参数：

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\install\install-desktop.ps1 `
     -Tarball "$env:USERPROFILE\.dsh\boost-teamwork-dist\dsh-boost-teamwork-0.0.1.tgz" `
     -DshCli "<DSH 安装目录>\resources\runtime\cli\bin\dsh.cmd"
   ```

4. 脚本最后会核对 profile 的 `package.json`：依赖应以 `file:` 指向 tarball，bundle 列表应包含 `dsh-boost-teamwork`，`node_modules/dsh-boost-teamwork` 应是普通目录，不是 Junction 或符号链接。

5. 启动 DSH Desktop，确认侧栏出现 **Boost + Teamwork**，并检查模型工具列表包含 `bt_status`、`bt_boost_triage`、`bt_boost_verify`、`bt_teamwork_draft`、`bt_submit_report`、`bt_run_command`。

## 手动等价步骤

需要手工排查时，可以按脚本执行的动作逐步运行。`$cli` 指向本机 DSH CLI，`$tgz` 指向打包产物：

```powershell
$cli = "$env:DSH_CLI"   # 或指向 <DSH 安装目录>\resources\runtime\cli\bin\dsh.cmd
& $cli plugin --profile desktop remove dsh-boost-teamwork

# 仅当 node_modules\dsh-boost-teamwork 仍是旧 link 连接时执行。
cmd /c rmdir "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-boost-teamwork"

& $cli plugin --profile desktop add "$env:USERPROFILE\.dsh\boost-teamwork-dist\dsh-boost-teamwork-0.0.1.tgz"
```

从 `link:` 迁移时，`pnpm remove` 可能不删除旧 Junction，`add` 会因 rename 失败而报 EPERM。只删除确认是 Junction 或符号链接的 `node_modules\dsh-boost-teamwork`，不要删除指向的仓库目录。

## 回滚

安装脚本在改动前把 `package.json` 与 `pnpm-lock.yaml` 备份到：

```text
%USERPROFILE%\.dsh\profiles\<profile>\.plugin-manager\boost-teamwork-install-backup-<时间戳>\
```

需要回滚时，先退出 DSH，恢复这两个文件，再重新安装对应版本的 tarball。不要恢复为开发仓库的 `link:` 依赖，除非正在调试未打包的工作树。
