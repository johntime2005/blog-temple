# Firefly 博客初始化指南

## 🚀 快速开始

部署好之后，把站点信息和个人资料换成你自己的。所有个性化配置都在 `src/config/` 下，改完提交到 GitHub，Cloudflare Pages 会自动重新部署。

有两种方式：运行初始化脚本，或者直接手动编辑配置文件。

### 方法 1：初始化脚本（推荐）

```bash
pnpm install
pnpm init-site
```

> 注意命令是 `pnpm init-site`，不是 `pnpm init`：后者是 pnpm 自带的、用来创建 package.json 的命令，不会运行本项目的脚本。

脚本会依次询问下面这些信息，**每一项直接回车都表示保持当前值**，所以可以随时重复运行，只改其中几项：

| 询问项 | 写入位置 |
|---|---|
| 网站 URL（如 `https://blog.example.com`，末尾的 `/` 会被去掉） | `siteConfig.json` → `site_url` |
| 网站标题 | `siteConfig.json` → `title`（导航栏标题如果原本和站点标题相同，也一并更新） |
| 网站副标题、网站描述 | `siteConfig.json` → `subtitle`、`description` |
| 你的名字/昵称、个人简介 | `profileConfig.ts` → `name`、`bio` |
| GitHub 用户名、Bilibili UID | `profileConfig.ts` → 对应社交链接的 `url` |
| Bangumi 用户 ID（用于追番页） | `siteConfig.json` → `bangumi.userId` |
| 主题色色相（0-360 的整数：0 红色系，155 绿色系，200 蓝色系，240 深蓝色系，345 粉色系） | `siteConfig.json` → `themeColor.hue` |

脚本只改这两个文件。找不到要替换的位置（比如你已经删掉了 Bilibili 链接）时会提示你手动修改，不会假装成功。

改完后用 `pnpm dev` 本地预览，确认无误再提交：

```bash
git add src/config/siteConfig.json src/config/profileConfig.ts
git commit -m "chore: 完成初始化配置"
git push
```

Cloudflare Pages 检测到提交后会自动重新部署，通常几分钟后生效。

### 方法 2：手动配置

#### 1. 站点信息：`src/config/siteConfig.json`

站点级设置只有这一个来源（`siteConfig.ts` 只是把它和字体配置合并后导出，不用改）。常改的字段：

```json
{
	"title": "你的博客名称",
	"subtitle": "你的副标题",
	"site_url": "https://你的域名.com",
	"description": "你的博客描述（用于 SEO）",
	"keywords": ["你的", "关键词", "列表"],
	"themeColor": {
		"hue": 155
	},
	"navbar": {
		"title": "导航栏显示的标题"
	},
	"bangumi": {
		"userId": "你的 Bangumi ID"
	}
}
```

（这里只列出了要改的字段，实际文件里还有很多其他设置，保留即可。）

`site_url` 就是网站地址：Astro 的 `site`、`robots.txt` 和 sitemap 都从它派生（`robots.txt` 由 `src/pages/robots.txt.ts` 在构建时生成），不需要再单独修改 `astro.config.mjs` 或创建 `public/robots.txt`。

#### 2. 个人资料：`src/config/profileConfig.ts`

```typescript
export const profileConfig: ProfileConfig = {
	avatar: "/assets/images/avatar.webp", // 替换为你的头像
	name: "你的名字",
	bio: "你的个人简介",
	links: [
		{
			name: "GitHub",
			icon: "fa6-brands:github",
			url: "https://github.com/你的用户名",
		},
		{
			name: "Bilibili",
			icon: "fa6-brands:bilibili",
			url: "https://space.bilibili.com/你的UID",
		},
		// 可以添加更多社交链接
	],
};
```

> 💡 站长登录后台后，也可以在后台修改站点、资料、导航栏等配置。后台的修改保存在 Cloudflare KV 里，运行时覆盖上面这些静态配置，不会写回仓库文件。

## 📝 其他个性化配置

### 更换图片资源

替换 `public/assets/images/` 目录下的文件：

- `avatar.webp`：你的头像图片
- `favicon.ico`：网站图标
- `LiuYingPure3.svg`：网站 Logo（或使用你自己的）
- `d1.webp`：桌面背景图
- `m1.webp`：移动背景图

### 配置导航栏

编辑 `src/config/navBarConfig.ts`：

```typescript
export const navBarConfig: NavBarConfig = {
  links: [
    { name: "首页", url: "/" },
    { name: "归档", url: "/archive" },
    { name: "友链", url: "/friends" },
    // 添加更多菜单项
  ],
};
```

### 配置评论系统

如果要启用 Twikoo 评论，编辑 `src/config/commentConfig.ts`：

```typescript
export const commentConfig: CommentConfig = {
  enable: true,
  type: 'twikoo',
  envId: '你的Twikoo环境ID',  // 从 Twikoo 控制台获取
};
```

### 禁用不需要的页面

编辑 `src/config/siteConfig.json` 里的 `pages`：

```json
"pages": {
	"friends": true,
	"anime": true,
	"sponsor": false,
	"guestbook": true,
	"bangumi": true,
	"gallery": true,
	"projects": true,
	"timeline": true,
	"skills": true
}
```

将不需要的页面设为 `false`。

### 配置看板娘

如果不需要看板娘，编辑 `src/config/pioConfig.ts`：

```typescript
export const spineModelConfig: ModelConfig = {
  enable: false,  // 禁用 Spine 看板娘
};

export const live2dModelConfig: ModelConfig = {
  enable: false,  // 禁用 Live2D 看板娘
};
```

## 🚀 部署到 Cloudflare Pages

### 1. 通过 GitHub 自动部署

1. 将代码推送到 GitHub 仓库
2. 访问 [Cloudflare Pages](https://pages.cloudflare.com/)
3. 连接你的 GitHub 仓库
4. 配置构建设置：
   - **构建命令**：`pnpm build`
   - **构建输出目录**：`dist`
   - **Node 版本**：18 或以上

### 2. 一键部署按钮

在你的 GitHub 仓库 README 中添加部署按钮：

```markdown
[![Deploy to Cloudflare Pages](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/你的用户名/你的仓库)
```

### 3. 配置自定义域名

在 Cloudflare Pages 项目设置中：
1. 进入"自定义域"标签
2. 添加你的域名
3. 按照提示配置 DNS

## 🛠️ 开发流程

```bash
# 安装依赖
pnpm install

# 运行初始化脚本（首次配置）
pnpm init-site

# 启动开发服务器
pnpm dev

# 创建新文章
pnpm new-post 文章标题

# 构建生产版本
pnpm build

# 预览生产版本
pnpm preview
```

## 📚 更多文档

- [项目架构文档](./CLAUDE.md)
- [部署指南](./DEPLOYMENT.md)

## ❓ 常见问题

### Q: 如何重新运行初始化脚本？

A: 直接再运行一次 `pnpm init-site`。每一项直接回车都会保持当前值，所以只填想改的那几项就行。

### Q: 部署后网站样式异常，或链接指向了错误的域名？

A: 检查 `src/config/siteConfig.json` 里的 `site_url` 是否是你的实际网站地址（Astro 的 `site` 由它派生）。

### Q: RSS 订阅地址在哪里？

A: 部署后访问 `https://你的域名.com/rss.xml`

### Q: 初始化脚本会影响已有内容吗？

A: 不会。脚本只修改 `src/config/siteConfig.json` 和 `src/config/profileConfig.ts`，不会动你的文章和其他数据。

## 💡 提示

1. **Git 管理**：建议使用 Git 管理配置文件，方便回滚和版本控制
2. **图片优化**：使用 WebP 格式可以大幅减小图片体积
3. **SEO 优化**：填写完整的网站描述和关键词，有助于搜索引擎收录
4. **定期备份**：定期备份 `src/content/posts/` 目录下的文章

## 🎉 开始创作

完成初始化后，你可以：

1. 在 `src/content/posts/` 目录下创建你的第一篇文章
2. 运行 `pnpm dev` 预览效果
3. 运行 `pnpm build` 构建并部署

祝你创作愉快！✨
