# Windows 下载页

`public/` 是静态网页和公开展示素材。Cloudflare Pages 在访问首页时从 GitHub 最新正式 Release 读取版本号，确认对应的 Windows x64 安装包已上传后写入下载链接。有效结果在边缘缓存五分钟。GitHub 暂不可用或安装包尚未就绪时，按钮指向官方 Releases 页面。

在本目录运行 `npx wrangler@4 pages dev` 可以预览完整页面，包括版本查询。首次发布时在目标 Cloudflare 账号创建名为 `tarscase` 的 Pages 项目，将生产分支设为 `main`。使用该账号登录 Wrangler 后，在本目录运行 `npx wrangler@4 pages deploy --branch main` 发布。新安装包发布到 GitHub 后，网页会自行获取最新版本。
