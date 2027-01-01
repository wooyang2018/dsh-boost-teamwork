# acceptance/ — 可复跑验收与证据

本目录给维护者使用：在隔离 DSH Home 中安装打包后的插件，用真实 Chromium 操作界面，按场景决定是否接入本机脚本模型。场景代码放在 `scenarios/`；runner 只负责隔离边界、证据清单、判定一致性和退出码。

## 运行

先准备打包后的插件、DSH CLI 和本机 Chromium，再运行一个场景：

```powershell
$env:DSH_CLI = '<DSH CLI 路径>'
pnpm acceptance -- --scenario scripted-model-smoke
```

`scripted-model-smoke` 通过真实 DSH、真实浏览器和回环脚本模型完成一次工具调用，证明插件工具已注册、宿主把工具结果送回模型、页面渲染最终回答。它的模型类别是 `scripted`，**不是真实模型**，不能替代真实模型验证记录。没有 DSH 或浏览器时 runner 报告 `environment-invalid`，不把它算作产品缺陷，也不虚报通过。

`--tarball` 可检查并使用已有 tarball；不传时重新打包并先做完整性/白名单检查。`--out` 必须指向尚不存在的新目录。可用 `node tools/acceptance/run.mjs --list` 列出发现的场景；发布版不包含本目录。

当前场景按证明目标分开：

- `scripted-model-smoke`：真实 DSH、真实 Chromium 和脚本模型的最小工具调用闭环。
- `teamwork-spec-ledger`：在临时 Git 仓库提交 `/teamwork`，只在浏览器点击批准，核对真实 worktree、产品写出的 `SPEC.md`、规格评审与重排、宿主记录的命令账本、最终树门禁和完成状态。
- `teamwork-victory-gate`：开启 Victory Auditor，先提交无宿主命令证据的通过报告并被真实校验拒绝，再以真实命令证据通过审核并完成。
- `teamwork-merge-cleanup`：确定性种子加真实浏览器按钮，验证合并提交、只清理已合并 worktree、脏工作树和未合并分支拒绝清理。模型类别是 `none`，不证明模型编排。
- `workbench-ui`：确定性种子加真实浏览器，验证侧栏单色图标、严格互斥的待处理/进行中/已结束分组、被动列表行、单行运行指针、摘要优先的可折叠详情（含草案默认展开与门禁证据折叠）、从详情执行动作与安静进度行。模型类别是 `none`。

前两个脚本模型场景证明真实宿主、校验器、工作树和浏览器行为，但模型响应是预定的，不能证明真实模型的判断质量。合并场景的状态是确定性种子；真实模型和完整实机组合仍需单独执行。

## 结果与证据

`verdict.json` 和 `evidence-manifest.json` 写到本轮唯一目录。每个通过检查必须引用本次目录内的相对文件；runner 校验路径、字节数、SHA-256 和 JSON 事件序号后才写入 verdict。校验可以拒绝缺失、哈希变化、重复路径和路径逃逸，但不能证明断言在采集之后仍然为真，也不是防本机恶意重写全部文件与哈希的签名系统。

```powershell
node tools/acceptance/validate.mjs <本轮目录>
```

验证器只复核 verdict 的结构、证据引用和哈希，不重新执行断言。`pass`、`fail`、`environment-invalid`、`inconclusive` 分别映射为退出码 `0`、`1`、`2`、`3`；没有 verdict 的中断不是通过。失败场景保留运行目录和夹具供排查。

场景可以登记清理函数，runner 以 LIFO 顺序执行。产品应拒绝的合并或清理必须由 Git 与工作区事实证明，测试的后备清理不能掩盖产品缺陷。清理失败会追加失败检查，不覆盖已有断言。

## 模型与隐私边界

脚本模型通过 DSH 支持的 profile patch 指向 `127.0.0.1` 端点，只使用临时 home 与占位密钥；不读取真实凭据，不修改 DSH 安装。模型事实只保留请求类型、模型名、提供的工具名、工具调用 ID、结果是否报错和标记匹配情况，不保存 prompt、完整响应、工具结果正文、请求头或 Cookie。

证据只写白名单字段。启动 token、已知密钥和形似密钥的文本在落盘前脱敏，页面截图只截取必要区域；默认不保存页面 HTML、完整网络响应或请求头。脱敏是防止误写的最后防线，不是采集秘密后再删除的许可。

真实模型场景必须另行标记 `real` 并使用真实环境，不能把脚本响应或确定性种子包装成真实模型证据。DSH Desktop 外壳与不同操作系统的真实浏览器行为也不在 Web 场景的证明范围内。
