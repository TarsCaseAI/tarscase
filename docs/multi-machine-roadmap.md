# 多机器开发与 Git 交付计划

以两台 Windows 电脑验收。用户在工作站 B 打开仓库，在笔记本 A 选择 B 的项目，发起任务并审阅工作树。任务、引擎凭据和 Git 工作树都属于 B。A 的输入框显示执行机器和项目，Git 面板显示所选工作树的实际分支。

## 0.1.2　让用户连上第二台电脑

| 环节 | 用户能做什么 | 验收方式 |
| --- | --- | --- |
| 首次连接 | 在两台电脑登录同一个 GitHub 账号，各自点击「连接设备目录」。可直接使用安装包的默认地址，也可填写同一个自建地址。连接前可看到会同步哪些数据。 | 带有默认地址的两个干净配置无需填写 URL 即可互相发现。以另一个账号登录时，只能看见该账号的机器。 |
| 识别与重连 | 侧栏按机器展示项目和对话。重命名、重启或网络切换后，同一台设备沿用原身份。 | 断开 B 后，A 可读已同步的历史、编辑草稿。重连后，用户按发送，消息在原任务上执行一次。 |
| 升级已有安装 | 已设置自建目录的用户继续使用原目录。已有任务、分支和发送回执能在升级后打开。 | 用正式版 0.1.1 安装包和候选版验证跨版本互通、升级及回滚，再用两台新版客户端检查远端 Git。 |

**上线顺序**

1. 为设备目录配置固定 HTTPS 地址、持久化 SQLite 和 GitHub OAuth 服务端凭据。验证真实账号可登录、另一账号看不到这些设备、服务重启后历史仍可读。下载站继续提供安装包链接。
2. 在候选安装包中配置通过验证的地址。核对文件名、应用内版本、设备目录压缩包和 SHA-256 清单。使用安装包跑完上表的场景。
3. 发布 GitHub 正式版，核对官网下载按钮指向新安装包。已安装 0.1.1 的用户需手动升级一次。含更新检查的版本从后续正式版开始提示更新。[0.1.2 发布核对](releases/0.1.2.md)

目录会持久保存已同步的对话，并在用户查看时转发 Git 差异。服务端 OAuth 密钥由部署环境管理。[设备目录部署说明](../server/README.md)

## 0.1.2　选择执行机器上的分支，接着写草稿

| 步骤 | 产品行为 | 验收方式 |
| --- | --- | --- |
| 选择起点 | A 打开 B 的项目时读取本地分支。发送后 B 从选定分支创建独立工作树，保留该分支为合并目标。 | 在 B 创建一个含独有提交的开发分支，验证新任务的基准提交和合并目标。分支已删除时提示重选，旧端按原方式新建任务。 |
| 审阅与推送 | A 的 Git 面板按文件查看 B 的差异。需要提交或推送时，在对话中让 B 上的 Agent 执行。 | 远端面板显示任务工作树的实际分支、合并目标和文件差异。Git 命令使用执行机器的仓库和凭据。 |
| 新会话草稿 | 文字按账号保存在本机。切换目标机器、项目和窗口时共享同一份新会话草稿。 | 在 A 写好文字后选 B 的项目，关闭再打开 A，文字仍在。清空或发送成功时清理对应草稿，旧请求的回执保留后来输入的新文字。 |
| 新对话的默认目标 | 新建页会选中当前账号在这台电脑上一次成功新建对话时使用的机器和项目。 | 从 A 在 B 的项目成功发起任务，再浏览另一个项目。点「新对话」或重启空闲客户端后，输入框仍显示 B 的原项目。移除该项目后回到本机普通对话。 |
| 已有对话 | 各个对话在当前窗口分别保留输入中的文字，切回对话可继续输入。 | 从新建页打开一个已有对话，两边的输入互不覆盖。 |

Lody 的本地项目在新建会话时选择执行机器上的分支，并支持通过 Agent 完成 Git 操作。[项目分支选择实现](https://github.com/LodyAI/Lody/blob/3647ed983f49b8b62cc4e8617359f93408009c31/packages/components/src/lib/chat-landing-git-state.ts) · [分支选择测试](https://github.com/LodyAI/Lody/blob/3647ed983f49b8b62cc4e8617359f93408009c31/packages/components/tests/chat-landing-defaults.test.ts) · [本地项目说明](https://github.com/LodyAI/Lody/blob/3647ed983f49b8b62cc4e8617359f93408009c31/site-docs/content/docs/zh/%28core-concepts%29/local-project.mdx)

Lody 的新建页按工作区持久保存文本，各窗口共用。已有会话的普通文字由会话内存缓存保存。tarscase 的账号各有独立工作区，沿用同样的草稿范围。[新建页存储](https://github.com/LodyAI/Lody/blob/3647ed983f49b8b62cc4e8617359f93408009c31/packages/components/src/atoms/local-storage-cache.ts) · [跨窗口草稿测试](https://github.com/LodyAI/Lody/blob/3647ed983f49b8b62cc4e8617359f93408009c31/packages/components/tests/chat-landing-draft-persistence.test.tsx) · [会话文字缓存](https://github.com/LodyAI/Lody/blob/3647ed983f49b8b62cc4e8617359f93408009c31/packages/components/src/lib/session-text-draft-cache.ts)

Lody 在新任务被接收后记录目标，并用机器和项目的 ID 恢复选择。tarscase 从当前账号的本机发送记录和远端回执中读取这个目标。[发送目标记录](https://github.com/LodyAI/Lody/blob/a9aea55cfa7bb7a720e678597a43f8271fe9bddf/packages/components/src/lib/chat-landing-defaults.ts) · [目标恢复测试](https://github.com/LodyAI/Lody/blob/a9aea55cfa7bb7a720e678597a43f8271fe9bddf/packages/components/tests/mobile-new-chat-project-options.test.ts)
