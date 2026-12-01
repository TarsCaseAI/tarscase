# tarscase 官网

`public/` 包含 Agent 开发平台的首页、品牌插画和工作台截图。Cloudflare Pages 在访问首页时从 GitHub 最新正式 Release 读取版本号，确认对应的 Windows x64 安装包已上传后写入下载链接。有效结果在边缘缓存五分钟。GitHub 暂不可用或安装包尚未就绪时，按钮指向官方 Releases 页面。

在本目录运行 `npx wrangler@4 pages dev` 可以预览完整页面，包括版本查询。首次发布时在目标 Cloudflare 账号创建名为 `tarscase` 的 Pages 项目，将生产分支设为 `main`。使用该账号登录 Wrangler 后，在本目录运行 `npx wrangler@4 pages deploy --branch main` 发布。新安装包发布到 GitHub 后，网页会自行获取最新版本。

## 品牌插画

首页插画由内置 ImageGen 生成，浏览器按展示宽度选取 WebP 文件。[1600 像素版](public/assets/expedition-1600.webp) · [800 像素版](public/assets/expedition-800.webp)

<details>
<summary>生成提示词</summary>

```text
Create an original cinematic editorial landscape cover for the open-source tarscase Agent development platform website. Ultra-wide horizontal panorama, roughly 2.6:1 aspect ratio. Broad ochre sand plain with sculptural wind-carved sandstone ridges sweeping in from the left, distant layered copper and dusty-rose mountains, hazy peach sky, a small pale sun toward the left. Two clearly legible modular exploration robots in the right half at 73 and 85 percent horizontal position, on the middle plane, their long sharp shadows crossing the sand to the left. They are made of three or four connected brushed-silver rectangular bars, precise engineered joints, like articulated architectural monoliths. One tall upright, the other shorter in a mid-stride pose. Original industrial design, no faces or text. Strong sculptural silhouettes, robots occupying about 42% and 24% of image height; leave negative space around them. Warm editorial travel photography on fine-grained matte 35mm film, sunlit alloy catching warm highlights, earthy muted gold/tan/terracotta tones, subtle atmospheric depth. The left half is for the landscape, broad imagery with abstracted dune contours rather than empty flat color. Large graphic shapes that still read in a narrow crop. No typography, letters, labels, user interface, borders, logos, humans or watermark.
```

</details>
