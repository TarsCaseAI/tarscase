# tarscase

一个独立实现的 Windows 本地编码工作台。打开 Git 项目，为每项任务创建独立分支和工作树，在其中运行已安装的 Codex CLI，审阅后再合并到目标分支。

## 在 Windows 启动

需要 Git、Node.js 22.13 或更高版本以及 npm。在仓库中运行：

```powershell
npm ci
npm test
npm start
```

`npm run build:win` 生成 `dist\tarscase-0.1.0-x64-setup.exe` 和可直接运行的 `dist\win-unpacked\tarscase.exe`。构建工具和 Electron 版本锁定在 package-lock.json。使用 Codex 还需要在本机完成其 CLI 登录。

## 使用

1. 打开已有至少一个提交的本地 Git 仓库，切到要接收改动的分支。
2. 输入任务名称，创建独立工作树。可以在资源管理器中打开它并手工编辑。
3. 选择本机的 `codex.exe`，或使用 PATH 上的同名程序。输入指令，点击「运行 Codex」。程序在任务工作树中通过标准输入调用 `codex exec --sandbox workspace-write -`。模型连接与身份验证由本机 Codex 负责。
4. 「生成审阅版本」会提交任务树中当前的已跟踪改动和未忽略的新文件，并展示相对任务起点的差异。请先检查将要包含的文件。Git 需要有效的作者姓名与邮箱。
5. 「合并审阅版本」只在目标分支干净、仍处于任务起点且审阅版本仍有效时快进。目标分支已前进时，请使用 Git 手动整合。「放弃任务」会保留分支和工作树，可继续用 Git 取回内容。

项目、任务和运行状态保存在本机 `%APPDATA%\tarscase-studio\studio.sqlite`。工作树位于同目录的 `trees`，Codex 输出位于 `logs`。程序不会自动推送到远端。

## 许可证

tarscase 原创代码采用 [Apache License 2.0](LICENSE)。版权声明见 [NOTICE](NOTICE)。Windows 安装包在 `resources/legal/` 中附带这两份文件。Electron 和其他第三方组件遵循各自的许可证。
