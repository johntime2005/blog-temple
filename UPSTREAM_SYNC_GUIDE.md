# Firefly 主题上游更新同步指南

> 📅 创建日期：2025-11-12
> 🎯 目标：安全地从 Firefly 原主题获取功能更新

---

## 📊 当前状态分析

### 配置信息

- **您的仓库**: `johntime2005/blog` (main 分支)
- **上游主题**: `CuteLeaf/Firefly` (master 分支)
- **差异统计**: 245 个文件存在差异
- **上游新提交**: 今年已有 261+ 个新提交
- **最新上游功能**:
  - 番组（Bangumi）页面
  - APlayer 音乐播放器支持
  - Expressive Code 主题配置改进
  - RSS 功能增强
  - 国际化支持改进

### 主要分歧点

#### 您添加的文件（上游不存在）
```
✅ CLAUDE.md                    # AI 开发文档
✅ DEPLOYMENT.md                # Cloudflare 部署指南
✅ INIT_GUIDE.md                # 初始化向导文档
✅ WORDPRESS_MIGRATION.md       # WordPress 迁移指南
✅ SECURITY_GUIDE.md            # 安全指南
✅ CMS_*.md                     # CMS 相关文档
✅ public/admin/*               # Decap CMS 管理界面
✅ .claude/*                    # Claude AI 配置
```

#### 上游新增的文件（您没有）
```
🆕 public/assets/css/APlayer.*           # 音乐播放器样式
🆕 public/assets/images/sponsor/*        # 赞助商图片
🆕 public/assets/images/loading.gif      # 加载动画
🆕 public/assets/images/cover.webp       # 默认封面
```

#### 双方都修改的关键文件
```
⚠️ astro.config.mjs             # Astro 配置（352 行差异）
⚠️ package.json                 # 依赖配置（45 行差异）
⚠️ pnpm-lock.yaml               # 依赖锁定（3400+ 行差异）
⚠️ README.md                    # 说明文档（183 行差异）
⚠️ .github/workflows/*          # CI/CD 工作流
⚠️ src/config/*                 # 配置文件（需要逐个检查）
⚠️ src/components/*             # 组件（可能有新功能）
```

---

## 🎯 推荐策略：选择性增量同步

由于差异过大，**不推荐直接 merge**。建议采用以下策略：

### 策略 1：手动挑选新功能（推荐⭐）

**适用场景**：您想要保持当前稳定状态，只添加特定的新功能

#### 实施步骤

1. **浏览上游更新日志**
   ```bash
   # 查看上游最近的功能更新
   git log upstream/master --oneline --since="2025-01-01" --grep="feat:"

   # 查看特定时间段的所有提交
   git log upstream/master --oneline --since="2025-10-01"
   ```

2. **创建功能分支**
   ```bash
   # 为每个新功能创建独立分支
   git checkout -b feature/upstream-bangumi
   ```

3. **挑选特定提交**
   ```bash
   # 方法 A：cherry-pick 特定提交
   git cherry-pick d526824  # 番组页面功能

   # 方法 B：复制特定文件
   git checkout upstream/master -- src/pages/anime.astro
   git checkout upstream/master -- src/components/BangumiCard.astro
   ```

4. **解决冲突并测试**
   ```bash
   # 添加并提交
   git add .
   git commit -m "feat: 从 Firefly 主题同步番组页面功能"

   # 测试功能
   pnpm dev
   ```

5. **合并到主分支**
   ```bash
   git checkout main
   git merge feature/upstream-bangumi --no-ff
   git push origin main
   ```

#### 推荐优先同步的功能

**高优先级（建议同步）：**
```bash
# 1. 番组页面（如果您需要）
d526824 - feat: add Bangumi page and related components
40b1fd9 - feat: 更新番组页面以显示数据更新时间
fcfc319 - feat: 添加番组计划组件国际化支持

# 2. Expressive Code 主题改进（代码高亮）
6eac517 - refactor(theme): update expressive code theme configuration

# 3. RSS 功能增强
44e35ec - refactor(rss): enhance RSS copy button functionality

# 4. 安全更新和 Bug 修复
# 查看所有 bug 修复
git log upstream/master --oneline --grep="fix:"
```

**中优先级（按需同步）：**
```bash
# 查看组件改进
git log upstream/master --oneline -- src/components/

# 查看插件更新
git log upstream/master --oneline -- src/plugins/
```

**低优先级（暂不同步）：**
- 上游的配置文件修改（您已经个性化）
- 上游的 README 修改（您已经定制）
- 上游的工作流修改（除非有 bug 修复）

---

### 策略 2：创建同步分支进行合并测试

**适用场景**：您想尝试完整合并，但不想影响主分支

#### 实施步骤

1. **创建测试分支**
   ```bash
   git checkout -b sync/upstream-test
   ```

2. **尝试合并（使用 ours 策略保护重要文件）**
   ```bash
   # 开始合并
   git merge upstream/master --no-commit --no-ff

   # 对于完全保留自己版本的文件
   git checkout --ours README.md
   git checkout --ours CLAUDE.md
   git checkout --ours DEPLOYMENT.md
   git checkout --ours INIT_GUIDE.md
   git checkout --ours astro.config.mjs
   git checkout --ours .github/workflows/deploy.yml
   git checkout --ours src/config/siteConfig.ts
   git checkout --ours src/config/profileConfig.ts

   # 对于完全接受上游版本的文件
   git checkout --theirs src/components/NewComponent.astro  # 如果是新组件
   git checkout --theirs src/plugins/new-plugin.js  # 如果是新插件

   # 查看剩余冲突
   git status
   ```

3. **手动处理剩余冲突**
   ```bash
   # 使用编辑器逐个处理冲突文件
   code $(git diff --name-only --diff-filter=U)
   ```

4. **测试合并结果**
   ```bash
   # 安装依赖
   pnpm install

   # 运行开发服务器
   pnpm dev

   # 运行构建测试
   pnpm build
   ```

5. **决定是否采用**
   ```bash
   # 如果满意，合并到主分支
   git checkout main
   git merge sync/upstream-test

   # 如果不满意，放弃测试分支
   git checkout main
   git branch -D sync/upstream-test
   ```

---

### 策略 3：保守的依赖更新策略

**适用场景**：只想更新依赖包版本，不改动功能代码

#### 实施步骤

1. **仅更新 package.json 和 pnpm-lock.yaml**
   ```bash
   git checkout upstream/master -- package.json

   # 检查差异
   git diff HEAD package.json

   # 如果有不想要的更改，手动编辑恢复
   ```

2. **重新安装依赖**
   ```bash
   rm -rf node_modules pnpm-lock.yaml
   pnpm install
   ```

3. **测试兼容性**
   ```bash
   pnpm dev
   pnpm build
   ```

---

## 🛠️ 冲突处理工具和技巧

### 查看特定文件的差异

```bash
# 对比您的版本和上游版本
git diff main upstream/master -- src/config/siteConfig.ts

# 只看冲突部分
git diff --diff-filter=U
```

### 使用可视化工具处理冲突

```bash
# 使用 VS Code
code .

# 或使用 Git 内置工具
git mergetool
```

### 部分接受上游更改

```bash
# 交互式地选择要应用的更改块
git checkout -p upstream/master -- src/components/SomeComponent.astro
```

### 撤销操作

```bash
# 如果合并出错，撤销到合并前
git merge --abort

# 如果已经提交，回退提交
git reset --hard HEAD~1

# 如果需要保留工作区更改
git reset --soft HEAD~1
```

---

## 📋 推荐的同步检查清单

在同步任何更新前，确保：

- [ ] **备份当前代码**
  ```bash
  git checkout -b backup/before-sync-$(date +%Y%m%d)
  git push origin backup/before-sync-$(date +%Y%m%d)
  ```

- [ ] **检查本地是否有未提交的更改**
  ```bash
  git status
  ```

- [ ] **阅读上游的更新日志**
  ```bash
  # 查看上游 README 或 CHANGELOG
  git show upstream/master:README.md
  ```

- [ ] **了解破坏性更改（Breaking Changes）**
  ```bash
  git log upstream/master --grep="BREAKING" --grep="breaking"
  ```

- [ ] **在测试分支操作**
  ```bash
  git checkout -b test/upstream-sync
  ```

- [ ] **同步后全面测试**
  - [ ] 本地开发服务器运行正常 (`pnpm dev`)
  - [ ] 构建成功 (`pnpm build`)
  - [ ] 预览构建结果 (`pnpm preview`)
  - [ ] 检查关键页面（首页、文章页、归档页等）
  - [ ] 检查个性化配置是否保留
  - [ ] 测试 CMS 功能（如果使用）

---

## 🔍 具体文件处理建议

### 配置文件处理

#### `astro.config.mjs`
```bash
# 策略：保留您的版本，但检查上游的插件更新
git diff main upstream/master -- astro.config.mjs

# 手动添加上游新增的有用插件
# 例如：新的 Remark/Rehype 插件
```

#### `src/config/siteConfig.ts`
```bash
# 策略：完全保留您的个性化配置
# 但检查上游是否新增了配置选项
git diff main upstream/master -- src/config/siteConfig.ts

# 如果有新字段，手动添加到您的配置中
```

#### `package.json`
```bash
# 策略：对比依赖版本，选择性更新
# 重点关注：
# - Astro 版本（可能有重要功能或修复）
# - 插件版本（可能有兼容性改进）
# - 开发依赖版本（影响较小，可以更新）

# 查看依赖差异
npm-diff package.json upstream/master:package.json
```

### 组件文件处理

#### 新组件（上游有，您没有）
```bash
# 策略：直接采用
git checkout upstream/master -- src/components/NewComponent.astro

# 然后根据需要调整引入路径和配置
```

#### 修改的组件（双方都有但不同）
```bash
# 策略：三方对比
# 1. 查看上游改了什么
git diff upstream/master~1 upstream/master -- src/components/Footer.astro

# 2. 查看您改了什么
git diff $(git merge-base main upstream/master) main -- src/components/Footer.astro

# 3. 决定保留哪些更改
# - 如果上游是 bug 修复：接受上游
# - 如果是您的个性化：保留您的
# - 如果都重要：手动合并
```

### 内容文件处理

#### `src/content/posts/*`
```bash
# 策略：完全保留您的文章
# 上游的示例文章可以忽略
```

#### `public/assets/*`
```bash
# 策略：保留您的资源，添加上游的新资源
# 例如，上游添加了音乐播放器样式
git checkout upstream/master -- public/assets/css/APlayer.*
```

---

## 🚨 常见问题和解决方案

### Q1: 合并后网站无法启动

**可能原因**：
- 依赖版本冲突
- 配置文件格式错误
- 缺少必需的文件

**解决方案**：
```bash
# 1. 清理并重新安装依赖
rm -rf node_modules pnpm-lock.yaml .astro
pnpm install

# 2. 检查配置文件语法
pnpm astro check

# 3. 查看详细错误信息
pnpm dev --verbose
```

### Q2: 样式显示异常

**可能原因**：
- Tailwind 配置差异
- CSS 文件冲突

**解决方案**：
```bash
# 对比 tailwind.config.cjs
git diff main upstream/master -- tailwind.config.cjs

# 清理缓存
rm -rf .astro dist
pnpm dev
```

### Q3: 新功能无法使用

**可能原因**：
- 缺少配置
- 缺少依赖
- 环境变量未设置

**解决方案**：
```bash
# 1. 检查上游该功能的完整提交
git show <commit-hash>

# 2. 确保复制了所有相关文件
git diff main upstream/master --stat | grep "功能相关路径"

# 3. 检查是否需要新的环境变量
git diff main upstream/master -- .env.example
```

### Q4: Git 冲突太多无法处理

**解决方案**：
```bash
# 放弃当前合并
git merge --abort

# 改用策略 1（手动挑选）
# 或者创建全新分支从头开始
git checkout -b rebuild/with-upstream upstream/master

# 将您的个性化文件复制过来
git checkout main -- CLAUDE.md
git checkout main -- DEPLOYMENT.md
git checkout main -- src/config/siteConfig.ts
# ... 复制其他个性化文件

git commit -m "chore: 基于最新 upstream 重建，保留个性化配置"
```

---

## 同步记录 - 2026-12-06

审阅范围：上游 `7906ec46..5de25c40`（上次合并点 → 上游 v6.17.0，共 424 个提交）。按策略 1 手动挑选：能直接套用的用 `git diff-tree -p <提交> | git apply`，有冲突的逐文件三方合并（`git merge-file`）后人工调整。共移植 43 个提交。

### 已移植

- **安全与正确性**：`ef801642` noReferrer 通配符的正则注入；`080b8153` 生产构建保留 console.warn/error；`3fd2b779`、`fa9c5987` 删除 Layout 里无用的 banner 代码；`fcee670b` 更多标签链接走 `url()`；`2f2ea34f` 未分类文章的 aria-label；`53fad2d7` Profile 组件接收 class/style（侧栏的 showOnPostPage 对它之前不生效）。
- **样式与交互修复**：导航栏 `35cd4691` `b0c3c816` `5ea9906a`；壁纸、水波纹与主内容定位 `11ed00d8` `f63e86ee` `3461d887` `35a53931` `1289c2ce` `66003c2a`；分页 `2a645f1a` `8ea63288` `5c901665`（`Pagination.astro` 本仓库从未改过，直接取上游 5c901665 时的版本）；相册 `c5ff5f30` `562e0081` `48890397`；分类栏滚轮 `0f2fab60`；悬浮目录裁剪 `ca61cd93`（本仓库的目录面板保留了标题栏，滚动区按 5rem 预留）；日历热力图 `55d44ac2`；视频间距 `a6590961`；行内代码空格 `994c0b8d`；spoiler 中的 emoji `27436b3f`；灯箱 SVG `11c2e981`；图表触控 `ffea25cd`、背景闪烁 `845a2ed0`、PlantUML 缩放模糊 `bfbfbf0e`（只取 PlantUML 部分）；admonition 内的图片 grid `239c79eb`。
- **音乐与番组**：播放失败自动下一首 `1c5c1180`、误自动播放 `78b14870`；番组加载状态与封面 `72cad616` `01c4b90f` `0724e78e`。
- **其他**：「最后活动」取 published/updated 较新者 `c05d6187`；分享海报优先用文章 author `dd48f0b2`。
- **新功能（按本仓库约束改写）**：
  - `dc01d46e` Schema.org 结构化数据：首页输出 WebSite + Person + Organization，`/about/` 输出 ProfilePage，文章页改为 BlogPosting + 作者 + 发布者 + 面包屑的 `@graph`（`src/utils/schema-utils.ts`、`schema-image.ts`）。og:image 沿用本仓库已有的处理，`generateOgImages` 不改。
  - `3a6f9f5d` Atom 订阅（`/atom.xml`）和 `/llms.txt`：订阅源公共逻辑在 `src/utils/feed-utils.ts`。与上游的区别：只输出摘要（f87b1e48 因 Cloudflare 构建不稳定去掉了全文渲染，这里不引入 AstroContainer）；条目一律先过 `isPubliclyListed()`；llms.txt 另外排除 `seoNoIndex` 的文章，用 `_headers` 声明 UTF-8 而不是加 BOM；没有加 `/atom/` 介绍页。
  - `e7b9e8f2` 底部悬浮歌词（`FloatingLyrics.astro`，`musicConfig.showFloatingLyrics` 开关），连同 MusicManager 里「切歌后丢弃过期歌词请求」的修复。

### 未移植及原因

- **与本仓库定制冲突或依赖上游重构**：壁纸/导航栏/布局的大规模重写；Merman 构建期 Mermaid 渲染（`957ca0b2` 依赖它，本仓库在客户端渲染）；Astro Font API（本仓库有自己的 FontManager）；Takumi OG 图；`7a80bcf0`（修的是上游重写后的 `computeGridColumns`，本仓库两侧都有组件，不会触发）；`75f059ce`（本仓库 PostCard 没有 `showNoTags`）；`fe53b80f` 页脚排版；`1a00bd3e` 模板默认侧栏配置。
- **会改变文章 URL 或绕过可见性规则**：自定义 slug（URL 和加密密钥都由 `entry.id` 决定）；系列文章、wiki 链接（会把文章聚合到别的页面，需要先接入 `isPubliclyListed()`，目前也没用到）。
- **用不到**：动态页/memos、VNDB、MyAnimeList、TMDB、沉浸式阅读、TabGroup（`704ff805`）、新 admonition 语法（本仓库用 rehype-callouts）、分页跳页（`62dc05bd`，目前只有 3 页）、樱花相关（`aca10492`，樱花已关闭）、韩语/西班牙语翻译、`e5c80659` 占位文件。
- **需要你决定**：Twikoo 前端 1.7.12/1.7.13（`3ff35751` `453e3286`），前端版本应与 Twikoo 云函数一致，升级后端后再改 `commentConfig.ts` 的 `jsUrl`；GitHub 卡片构建期缓存（`522cf585`），会在构建时请求 GitHub API，目前只有教程和示例文章用到卡片；`230b0cf9` 的 `preload.visible` 会预取视口内所有链接，移动端流量开销大；`af8e98fd` 时区统一（本仓库日期工具已按 `siteConfig.timezone` 格式化，UTC+8 下纯日期不会漂移）；`b29e6867`（X-Frame-Options 改为 SAMEORIGIN，本仓库用更严格的 DENY）。
- **依赖升级**（pnpm 12、Astro 7.4.13 等）：交给 dependabot 单独处理。

### 验证

- `biome ci ./src`：只剩 5 个既有错误（CategoryManager.svelte、Navbar.astro、friends.json、remark-obsidian-image.js、icon-bundle.ts）。
- `astro check`、`pnpm test:unit`、`pnpm test:auth` 通过；用临时 fixture 文章构建，确认 RSS、Atom、llms.txt、sitemap、Pagefind、allPostMeta、后台静态页都不含隐藏文章，结构化数据是合法 JSON。

---

## 📝 同步记录模板

建议在每次同步后记录：

```markdown
## 同步记录 - 2025-XX-XX

### 同步内容
- [ ] 功能 1：番组页面
- [ ] 功能 2：RSS 增强
- [ ] 依赖更新：Astro 5.14.7 → 5.15.5

### 使用的策略
- [x] 策略 1：选择性增量同步
- [ ] 策略 2：完整合并测试
- [ ] 策略 3：仅依赖更新

### 遇到的问题
1. **问题**：配置文件冲突
   **解决**：保留本地配置，手动添加新选项

### 测试结果
- [x] 本地开发正常
- [x] 构建成功
- [x] 功能测试通过
- [x] 个性化配置完整

### 下次同步建议
- 关注上游的 xxx 功能更新
- 考虑升级 Astro 到下一个大版本
```

---

## 🔗 相关资源

- **上游仓库**: https://github.com/CuteLeaf/Firefly
- **上游文档**: https://docs-firefly.cuteleaf.cn/
- **Git 合并文档**: https://git-scm.com/docs/git-merge
- **冲突解决指南**: https://git-scm.com/book/zh/v2/Git-%E5%88%86%E6%94%AF-%E5%88%86%E6%94%AF%E7%9A%84%E6%96%B0%E5%BB%BA%E4%B8%8E%E5%90%88%E5%B9%B6

---

## 💡 最佳实践建议

1. **定期小步同步** > 大量积压后一次性合并
2. **保持测试分支**：随时可以安全地实验
3. **文档先行**：同步前先阅读上游的更新说明
4. **备份重要**：在任何重大操作前创建备份分支
5. **功能独立**：每次只同步一个功能，便于回退
6. **充分测试**：本地测试通过后再部署到生产环境

---

**祝同步顺利！🎉**

如有疑问，请参考 [Git 官方文档](https://git-scm.com/doc) 或在 [GitHub Issues](https://github.com/johntime2005/blog/issues) 中提问。
