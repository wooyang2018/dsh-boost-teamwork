# 本地打包安装（不使用 link）与 Windows EPERM 说明

## 为什么不再使用 `link:`

- `dsh plugin --profile <p> add <本地目录>` 安装的是 `link:` 依赖：DSH 直接加载开发仓库工作树。
  工作树中未提交/半成品改动会被 desktop 直接看到，且不同进程可能加载不同版本。
- desktop 要消费的是一个**不可变快照**：用 `pnpm pack` 打出 tarball，再用 DSH 自己的
  `dsh plugin --profile <p> add <tarball>` 安装。profile 中记录为 `file:...tgz`，
  `node_modules/dsh-boost-teamwork` 是拷贝出来的普通目录。

## 推荐流程（DSH 官方方式）

```powershell
# 1. 在仓库中打包（产物放到 profile 之外）
pnpm pack --pack-destination "$env:USERPROFILE\.dsh\boost-teamwork-dist"

# 2. 完全退出 DSH Desktop（DeepSeek Harness.exe 不再运行）

# 3. 使用 DSH 自带 CLI 替换（remove 旧记录 -> 清理 link 残留 -> add tarball）
#    可直接运行本仓库的脚本（内含运行中守卫与残留 Junction 清理）：
powershell -NoProfile -ExecutionPolicy Bypass -File E:\Workspace\Developing\boost-teamwork\tools\install-desktop.ps1
```

等价命令（手工执行时注意清理残留 Junction）：

```powershell
$cli = 'D:\deepseek-harness\resources\runtime\cli\bin\dsh.cmd'
& $cli plugin --profile desktop remove dsh-boost-teamwork
# 从 link 迁移时 pnpm remove 不会删除旧的 link 连接，需要手动移除（只删 Junction，不动仓库）
if (Test-Path "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-boost-teamwork") {
  cmd /c rmdir "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-boost-teamwork"
}
& $cli plugin --profile desktop add "$env:USERPROFILE\.dsh\boost-teamwork-dist\dsh-boost-teamwork-0.1.0.tgz"
```

重新打开 DSH Desktop，确认 profile `package.json` 中依赖为 `file:...tgz`、bundle 列表包含
`dsh-boost-teamwork`，且侧栏「Boost + Teamwork」与 Host 工具（5 个 `bt_*`：`bt_status`、`bt_boost_triage`、`bt_boost_verify`、`bt_teamwork_draft`、`bt_submit_report`）正常。

DSH 官方文档（`@deepseek-ai/dsh/docs/user/develop/basic/publish.zh.md`）明确推荐：
本地目录安装是 `link:`；要交付不可变副本时用 `pnpm pack` 后的 tarball；
`dsh plugin --profile <p> remove <pkg>` 同时移除依赖和 bundle 层。

## 为什么会 EPERM（已排查）

- desktop 里安装的 `my-trex-skills-*` 是 skills-only bundle，其 `cordis.patch.yml` 把
  `bundledSkillDir` 指向 `node_modules/<包>/skills`。DSH 的 `dsh-skill-filesystem`
  通过 Chokidar（`persistent: true, depth: 1`，见其 `src/index.ts` 的 `openRootWatcher`）
  持续监视这些目录。
- Windows 下 pnpm 替换包目录时使用「临时目录 → rename 到目标目录」。若目标目录被运行中的
  DSH 监视/打开，rename 报 `EPERM ... <pkg>_tmp_<n>_<n> -> <pkg>`。`my-trex-skills/README.md`
  也写明「安装前需退出占用插件文件的 DSH 进程，否则 pnpm 重命名目录可能报 EPERM」。
- 因此：**不要在 DSH Desktop 运行时对它执行 `dsh plugin add` / `pnpm add` / 手改 profile**。
  DSH 的 `plugin_manager` 仍调用 pnpm，它提供 profile 写锁、manifest/lockfile 回滚和 HMR
  重载，但不会停掉其它插件的 skill watcher；有被监视包需要重链接时仍可能撞 EPERM。
- 从 `link:` 切换为 tarball 时，`dsh plugin remove` 可能留下 `node_modules/<pkg>` 的旧 Junction；
  随后 add 的 rename 会直接 EPERM。安装脚本会只清理这个残留连接（`rmdir` 只删 Junction，
  不动指向的仓库目录），再执行 add。
- 如果失败留下了 `*_tmp_*` 或损坏的包目录：关闭所有 DSH 进程后，按对应包的 tarball
  重新安装（my-trex 插件可用 `$env:USERPROFILE\.dsh\trex-skills-dev\<profile>\<plugin>.tgz`），
  配置文件备份在 profile 的 `.plugin-manager/` 下。
