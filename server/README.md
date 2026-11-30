# tarscase 设备目录

两台电脑需要能访问同一个目录服务。服务端使用 Node.js 22.13 或更高版本，在 Linux、macOS 或 Windows 上均可运行。

1. 解压服务包，在包含 `directory.cjs` 的目录运行 `npm ci --omit=dev`。从源码部署时，该目录是 `server`。
2. 根据启用的登录方式设置服务进程的环境变量。GitHub 需要桌面应用对应的 `GITHUB_CLIENT_ID` 和 `GITHUB_CLIENT_SECRET`。Google 需要桌面 OAuth 客户端的 `GOOGLE_CLIENT_ID`。GitHub secret 仅配置在服务端。服务端向 GitHub 验证令牌归属，或通过 Google 官方库验证 ID token 的签名、受众和有效期。[GitHub 令牌核验](https://docs.github.com/en/rest/apps/oauth-applications#check-a-token) · [Google 身份核验](https://developers.google.com/identity/sign-in/web/backend-auth)
3. 运行 `npm start`。默认监听 `127.0.0.1:8787`。可用 `PORT` 和 `TARSCASE_BIND` 更改监听地址。`TARSCASE_DIRECTORY_DB` 指定持久化 SQLite 文件，默认是当前目录的 `machine-directory.sqlite`。单个服务进程管理一个数据库。
4. 通过自己的 HTTPS 反向代理将此服务提供给两台电脑。客户端仅对回环地址允许 HTTP。配置目录服务意味着信任该地址的运营方核验账号并保存同步的对话内容。
5. 两台电脑分别登录同一个 GitHub 账号。在侧栏点击「添加或管理机器」，填写同一个 HTTPS 目录地址并保存。发行方可通过包元数据 `tarscaseSyncUrl` 或环境变量 `TARSCASE_SYNC_URL` 提供默认地址；用户也可在自己的机器设置中更改。

当前桌面登录页提供 GitHub 登录。旧版保存的有效 Google 会话带有 ID token 时，仍可同步原账号的设备目录。

登录后，侧栏机器名旁的刷新按钮可立即同步。设备目录会话最长 30 分钟，桌面端在有效登录期内自动续期。开启远程执行的设备定期领取同账号发来的新对话和续聊请求。目录保存请求直到执行机器确认接收，然后清除请求正文，保留回执。开启远程执行意味着信任所配置的目录运营方转发任务。引擎使用执行机器上的配置和凭据。

跨机查看进展和批准需要两端客户端和设备目录均升级。执行机器在「我的机器」中开启「允许同账号设备查看本机运行进展并处理批准」后，同账号设备打开对应对话即可查看进展和处理当前请求。运行中每约 2 秒同步一次。服务器在内存中保存进展，15 秒未更新即失效。批准决定等待执行机器领取的期限为 15 秒，回执持久保存于目录 SQLite，记录决定来源设备。服务重启时尚未领取的决定过期，执行机器可以补交原决定的处理回执。已完成对话仍按原方式保存在 SQLite。

0.1.1 设备目录支持核对本机已上传的轮次。旧备份缺失的历史会重新上传。目录重启后，原发送端须再次确认仍在等待的任务，执行端才可领取。「撤销设备」按账号撤销设备密钥、会话、待投递任务和等待中的批准。旧版目录可继续提供基础同步，桌面端「我的机器」列出当前服务支持的扩展能力。
