# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

johntime 的个人博客，基于 Firefly 主题（源自 Fuwari）二次开发，会不定期合并上游更新（见 `UPSTREAM_SYNC_GUIDE.md`）。技术栈为 Astro 7、Svelte 5 和 Tailwind CSS 4（经 `@tailwindcss/vite` 接入），部署在 Cloudflare Pages：主站 `blog.johntime.top`，国内镜像 `blog-cn.johntime.top`。

> 根目录大量的 `*_GUIDE.md`、`*_SETUP.md`、`*_SUMMARY.md` 写于不同阶段，有不少已经过时。例如：
> - `sakuraConfig.ts` 已并入 `effectsConfig.ts`；
> - Decap CMS 已换成 Sveltia CMS。
>
> 文档与代码冲突时，以代码和配置文件里的注释为准。

## 常用命令

包管理用 pnpm（`packageManager: pnpm@9.14.4`，CI 执行 `pnpm install --frozen-lockfile`）。Node 版本见 `.node-version`（24.12.0；Astro 7 要求 ≥ 22.12）。

> 不要提交 `bun.lock` / `bun.lockb`（已加入 `.gitignore`）。Cloudflare Pages 检测到 bun 的锁文件，就会改用 bun 按冻结的锁文件安装依赖，和 `pnpm-lock.yaml` 不一致时会直接构建失败。`only-allow pnpm` 和删除 jszip 都因此让 Pages 构建失败过。没有 bun 锁文件时，Pages 用 `pnpm-lock.yaml`，和 CI 一致。

| 命令 | 作用 |
|---|---|
| `pnpm dev` | 开发服务器 http://localhost:4321。只跑 Astro 页面，`functions/` 不运行，所以登录、后台和解密都不可用 |
| `pnpm build` | 完整构建：生成图标和 LQIP → `astro build` → 摊平产物 → Pagefind 索引 |
| `pnpm preview` | 预览 `dist/`，同样没有 functions |
| `pnpm check` | `astro check` |
| `pnpm type-check` | `tsc --noEmit --isolatedDeclarations` |
| `pnpm lint` / `pnpm format` | Biome，**带 `--write`，会直接改文件**。只检查、不改文件用 `pnpm exec biome ci ./src`（CI 的检查方式） |
| `pnpm init-site` | 交互式修改 `siteConfig.json` 和 `profileConfig.ts` 里的站点与个人信息，回车保留原值。不是 `pnpm init`，那是 pnpm 自带的命令 |
| `pnpm new-post <路径>` | 在 `src/content/posts/` 下新建带 frontmatter 的 `.md`，路径可以带子目录 |
| `pnpm manage-password` | 管理 KV 中的文章密码，需要 `.env.encryption` 或 `CLOUDFLARE_*` 环境变量 |
| `pnpm migrate-post-settings` | 预览（加 `--write` 写入）可以删掉的多余文章设置：等于全站默认值、删掉后生效值不变的项（多是 CMS 或导入脚本写进去的），删掉后文章跟随分类。不会删起保护作用的值 |

- 以下文件已入库，但都由脚本生成，`pnpm build` 时会重新生成，不要手改：
  - `src/utils/icon-bundle.ts`：由 `bundle_icons.cjs` 生成（prebuild 阶段）
  - `src/constants/icons.ts`：由 `scripts/generate-icons.js` 生成（也可单独跑 `pnpm icons`）
  - `src/constants/lqips.json`：由 `scripts/generate-lqips.ts` 生成（也可单独跑 `pnpm lqips`）
- 本地运行 Functions：先 `pnpm build`，再执行 `npx wrangler pages dev dist --kv POST_ENCRYPTION --binding KEY=VALUE …`，完整参数参考 `tests/auth.test.mjs`。
- CI（`.github/workflows/`）在 Node 22/23 上跑这些检查：`biome ci ./src`、`pnpm astro check`、`pnpm test:unit`、`tsc -p functions/tsconfig.json`、`wrangler pages functions build` 和 `pnpm astro build`（不是完整的 `pnpm build`）。push 到 main 后，CI 还会把文章备份到 KV，并同步公开模板仓库。
- Biome 和 `astro check` 都只覆盖 `src/`。`functions/` 有独立的 `functions/tsconfig.json`（strict + `@cloudflare/workers-types`），CI 单独做类型检查和打包；它引用的 `src/utils` 共享模块（文章设置、frontmatter 修改、密钥派生）不能依赖 `astro:*`、`import.meta.env` 或路径别名。

### 测试

**单元测试**：不需要先构建。

```bash
pnpm test:unit                                                                  # 全部单元测试
pnpm exec tsx --test tests/post-visibility.test.mjs                             # 单个文件
pnpm exec tsx --test --test-name-pattern="mirror" tests/oauth-proxy.test.mjs    # 只跑名字匹配的用例
```

- `tests/post-visibility.test.mjs`：文章可见性规则（`src/utils/post-visibility.ts`）。
- `tests/oauth-proxy.test.mjs`：直接调用 functions 的处理函数，覆盖 CDN/反向代理和镜像站下的 OAuth 回跳。
- `tests/cloudflare-pages.test.mjs`：构建后处理（Rocket Loader 豁免、CSP 来源推导），并用真实配置检查 `public/_headers`。
- `tests/content-contract.test.mjs`：写作工具和构建之间的约定（见「内容」一节）。按 CMS 的实际配置，把 Sveltia 能写出的每种值走一遍「Sveltia 写 → Astro 读 → schema 校验」；核对后台的整篇检查与 schema 一致；检查现有的文章和分类都能通过。

必须通过 tsx 运行：functions 里用的是无扩展名的相对导入，直接 `node --test` 会报 `ERR_MODULE_NOT_FOUND`。

**端到端测试**：用 `wrangler pages dev dist` 跑真实的 Pages Functions 运行时，本地 KV 存在 `tests/.wrangler-state/`。

```bash
GITHUB_CLIENT_SECRET=firefly-test-secret pnpm build && pnpm test:auth
```

- `dist/` 必须用这个测试密钥构建，否则脚本会直接退出。
- 默认端口 8791。端口被占用时 wrangler 起不来，请求会打到占用端口的那个服务上，表现为几乎全部用例 404。用 `AUTH_TEST_PORT=<空闲端口> pnpm test:auth` 换端口。

## 架构

### 静态站点 + Pages Functions

- `astro.config.mjs` 设为 `output: "static"`，默认**不挂适配器**，所以 Astro 侧没有任何请求期代码：
  - `src/pages` 里的 API 路由只在构建期预渲染成静态文件；
  - `src/middleware.ts` 只在 dev 和构建期执行；
  - `prerender = false` 的路由不会被部署。

  所有运行时逻辑都写在 `functions/`（Cloudflare Pages Functions，文件即路由）。
- Functions 读不到 Astro 内容集合。运行时需要的文章信息必须在构建期产出为静态文件，例如 `/api/private-manifest.json`。
- 根目录的 `wrangler.toml` 是 Pages 配置，里面有 KV 绑定和 `GITHUB_OWNER/REPO/BRANCH` 等变量；secrets 在 Cloudflare Dashboard 设置。
- `.cloudflare/wrangler.jsonc` 只在设置了 `CF_WORKERS` 环境变量时使用，供 `@astrojs/cloudflare` 适配器走 Workers 路径。
  - **不要在根目录再放 `wrangler.json(c)`**：Wrangler 会优先读 JSON，以前因此出现过整站资源 404。
  - `scripts/flatten-pages-output.js` 是针对这类问题的兜底：如果产物是 `dist/client` 结构，就把它摊平回 `dist/`。
- Functions 只绑定了一个 KV，叫 `POST_ENCRYPTION`（名字有误导性），所有运行时状态都存在里面：session、管理 token、文章密码哈希、分享令牌和配置覆盖。环境变量类型定义在 `functions/_lib/env.ts`。
- 另有一个 Workers AI 绑定 `AI`，只配在 `[env.production.ai]`，供看板娘聊天 `functions/api/kanban/chat.ts` 使用：
  - 本地 `wrangler pages dev` 和预览部署没有这个绑定，接口返回 503，看板娘只轮播台词。
  - 文章点评不信任前端提交的正文：服务端按路径用 `env.ASSETS` 读取构建好的页面，只取带 `data-kanban-article` 的元素里的文字。这个属性由 `src/pages/posts/[...slug].astro` 只加在 `protection === "none"` 的文章上，**不要加到加密或私密文章上**，否则正文会被送给模型。
  - 调用模型的次数按 IP 和全站限流（`_lib/rate-limit.ts` 的 `KANBAN_*` 规则），文章点评按「路径 + 正文」缓存在 Cache API 里。
- 生产环境的 CSP 分两部分，dev 环境都不应用，本地看不出问题：
  - `public/_headers` 只放与配置无关的固定来源（统计、CMS、CDN 等）。
  - 随配置变化的域名（评论后端、番组 API、Meting、Umami 等）由 `src/integrations/csp.mjs` 在构建时从配置推导，合并进 `dist/_headers`。新功能要请求配置里的外部域名时，在这里补推导规则，不要往 `_headers` 里硬写。
- 构建结束时 `src/integrations/cloudflare-pages.mjs` 还会给所有 `<script>` 加 `data-cfasync="false"`，让 Cloudflare Rocket Loader 跳过它们。Rocket Loader 会改写 script 的 type，导致 Swup 换页后脚本不再执行，主题脚本也被推迟（深色模式闪白）。

### 认证

- 身份校验统一走 `functions/_lib/session.ts` 的 `authenticate()`，它接受三种凭证：
  - GitHub OAuth session（KV `session:<token>`）；
  - 用 `ADMIN_PASSWORD` 换来的管理 token（KV `admin:token:<token>`）；
  - 遗留的 GitHub token。

  GitHub 用户名等于 `GITHUB_OWNER_USERNAME`（未设置时回退到 `GITHUB_OWNER`）的用户就是 admin。
- `/api/admin/*` 的鉴权只在 `functions/api/admin/_middleware.ts` 做，`/api/admin/login` 除外。各端点从 `context.data.auth` 读取身份，不要在端点里重复校验 token。
- 管理员身份可以来自 SameSite=Lax 的 cookie，所以写请求要防 CSRF（`functions/_lib/csrf.ts`）：Content-Type 的媒体类型必须正好是 `application/json`，浏览器带的 `Sec-Fetch-Site` 必须是 same-origin。admin 中间件和 `/api/share/create` 都用它；新增凭 cookie 鉴权的写接口也要用。
- OAuth 流程是 `/auth/login/` → GitHub → `/auth/callback/`：
  - state 用 HMAC 签名，并与 cookie 双重提交校验。
  - GitHub OAuth App 只注册了主站的回调地址。发起登录的域名先经 `ALLOWED_ORIGINS` 白名单校验，再随签名 state 传递，登录完成后跳回该域名。
  - 经 CDN 或反向代理访问时，请求 Host 可能是 `*.pages.dev`，但回调和回跳仍必须指向公开域名。`tests/oauth-proxy.test.mjs` 覆盖了这些情况。
- 只有站长会在登录成功页拿到真实的 GitHub token，供 Sveltia CMS 使用。
- 密码类接口按 IP 限制失败次数：`/api/admin/login`、`/api/auth/login` 是 15 分钟 10 次，`/api/verify-password` 和 `/api/auth/key` 的分享口令共用 15 分钟 20 次，超过后返回 429。计数存在 Cache API 而不是 KV（KV 写入有每日额度），只在单个数据中心内有效，见 `functions/_lib/rate-limit.ts`。

### 文章设置的继承（分类 → 文章）

分类是这一类文章的「总体设置」，文章自己写了就以文章为准。规则只有一份，在 `src/utils/post-settings.ts`（纯函数，构建、Functions、脚本和测试共用）：

- 可继承的设置：`visibility`、`accessLevel`、`encrypted`、`encryptionId`、`hideFromHome`、`hideFromArchive`、`hideFromSearch`、`showInWidget`、`seoNoIndex`、`seoNoFollow`、`comment`、`syncToPublic`。`draft`、`pinned`、`password` 等只看文章自己（`password` 不继承：行内密码会明文写进分类文件；整类共用密码用分类的 `encrypted` + `encryptionId`）。
- 每一项单独取值：文章写了（不是 null、空白字符串）用文章的；否则用分类（文章的 `category` 与分类 `title` 去掉首尾空白后相等）写的；都没写用 `DEFAULT_POST_SETTINGS`。分类字段名与文章相同，只有首页一项用 `showInHome`（对应文章 `hideFromHome` 取反）。
- 文章的显式值总是优先，安全相关的也一样：私密分类下写了 `visibility: public` 的文章就是公开的（构建时警告）。反过来，分类不能放宽文章自己明确写下的「仅站长可见」：文章自己写了 `visibility: private` 或非 public 的 `accessLevel` 时，分类的 `encrypted`/`encryptionId` 不会把它变成凭密码可读（`encryptionId` 不生效，结果里的 `ignored` 会说明）；文章只写 `encrypted: true` 不算，没写的 `encryptionId` 照常跟随分类。取值不合法的项按 `STRICTEST_POST_SETTINGS` 处理，不会因为写错变公开。
- 因此 posts 集合里这些字段**不能有 zod 默认值**（`content.config.ts` 里是 `.nullish()`，空字符串当作没写），否则「没写」和「写了默认值」无法区分。生效值由 `src/utils/post-collection.ts` 的 `getPosts()` 算好：它返回 entry 的浅拷贝，`data` 中这些字段一定有值，`render()` 照常可用。
- **`src/` 里只有 `post-collection.ts` 能直接读 posts 集合**，其余地方一律用 `getPosts()` 或基于它的 `getSortedPosts()` 等。直接读到的原始数据里没写的项是 undefined，私密分类下的文章会被当成公开文章。`src/integrations/post-access-guard.mjs` 在每次 dev/build 开始时检查这一点，违反就报错（Pages 不看 CI 结果，所以放在构建里）；`tests/post-collection-guard.test.mjs` 复用同一检查。
- 构建时还会：分类标题重复时直接失败（构建、后台 API、公开同步读文件的顺序不同，不能「取第一个」）；分类 schema 是严格模式，写错字段名（例如分类上写 `hideFromHome`）直接失败；对引用了不存在分类的文章、比分类更公开的文章、不生效的密码给出警告。
- 继承只发生在构建期，只读 `src/content/categories/**/*.md`，不读 KV 的 `config:categories`。
- **分类被删除或改名后，跟随它的文章会退回全站默认值（公开）**，构建只会警告「引用的分类没有对应的分类文件」。所以 Sveltia 的分类集合关掉了删除（`delete: false`），标题字段的提示写明了改名的后果；后台 API 对带保护设置的分类改名、删除要求 `confirm: true`。在 Sveltia 里改名、在 git 里直接删改分类文件仍然拦不住，要靠分类保护的内容，最好在文章里也写上保护设置（迁移脚本不会删这些值）。
- 管理入口：
  - 快速管理：`/api/admin/categories` 的 update 只改请求里出现的字段（null 删掉分类上的这一项），后台每次只发改动的字段。带保护设置（私密、非公开访问级别、加密）的分类，改名或删除要带 `confirm: true`，否则返回 409：文章按名称引用分类，改名或删除后它们会变成公开。
  - 精细管理：`/api/admin/posts` 的 `get-settings` 返回文章自己覆盖的项、分类给的默认值、生效值和每项来源；`set-settings` / `batch-set-settings` 修改设置，值为 null 表示删掉文章里的这一项、改为跟随分类，返回里说明保护方式是否因此变宽松。
  - 写仓库都经 `src/utils/frontmatter-edit.ts`（只改目标字段，改完复核，改不安全就拒绝）和 `functions/_lib/github-commit.ts`（一次请求一个 commit；读写之间分支有了新提交返回 409）。
- Sveltia CMS 0.176 的布尔开关没有「未设置」状态，所以可继承的布尔项在 CMS 里是只有「是 / 否」两个选项的下拉框，不选就不写入；选过之后在 CMS 里改不回「跟随分类」，要删掉文件里的那一行，或用 `/api/admin/posts` 的 `set-settings` 把它设成 null（后台还没有对应的界面）。`omit_empty_optional_fields` 必须写在 `output:` 下面才生效。

### 文章可见性与加密

规则都在 `src/utils/post-visibility.ts`（纯函数，不依赖 `astro:content`）。所有枚举文章的地方都用它，不要再各写一套判断。传进去的必须是 `getPosts()` 算好的生效设置；字段缺省时这些函数一律按受保护处理（不列出、仅站长），防止误传原始数据时变公开：

- `isPostBuilt()`：生产环境只有 `draft: true` 不生成页面，`visibility: private` 也照常生成（正文加密）。
- `isPubliclyListed()`：`visibility` 为 private/unlisted、`accessLevel` 非 public、`encrypted: true` 的文章不能出现在任何"聚合位置"，也就是任何会把文章标题或链接带到别的页面上的地方：
  - 首页、归档、标签、分类、栏目和侧边栏；
  - 上一篇/下一篇（`findListedNeighbors()` 跳过隐藏文章）和相关推荐；
  - RSS、Atom、`/llms.txt`、sitemap、Pagefind 索引和 `/api/allPostMeta.json`（RSS 和 Atom 的条目统一由 `src/utils/feed-utils.ts` 的 `getFeedEntries()` 过滤）；
  - `/admin/` 静态页：传给 `client:load` 组件的 props 会序列化进公开 HTML。

  新增这类列表时必须先过它。
- `getPostProtection()` 决定文章页怎么输出正文。保护没配全时，一律按更严格的方式处理，绝不退回明文。下表的条件都指生效值（含继承自分类的）：

  | 条件（按优先级） | 方式 | 谁能解锁 |
  |---|---|---|
  | `encrypted: true` + `encryptionId` | `kv-password` → `EncryptedPostGuard` | KV 里的文章密码、站长登录、站长生成的分享口令 |
  | `visibility: private`、`accessLevel` 非 public，或 `encrypted: true` 却缺 `encryptionId`（构建时会警告） | `login` → `AccessGuard` | 只有站长登录 |
  | `password` | `inline-password` → 上游的 `EncryptedContent.astro`（PBKDF2 + AES-GCM），文章仍公开列出 | 输入该密码的人 |
  | 其他（含 unlisted） | `none`，明文 | 所有人 |

- 受保护文章不输出评论区和目录；列表卡片的摘要换成加密提示，因为 `remarkPluginFrontmatter.excerpt` 就是正文开头。
- 不能公开列出的文章页带 `noindex`。`astro.config.mjs` 的 sitemap `filter` 会读取构建产物，凡是带 `noindex` 的页面都不进 sitemap。
- Pagefind 只索引带 `data-pagefind-body` 的元素（全站只要有一个页面用了这个属性就是这样）。文章页的标题和 `Markdown.astro`（`searchable` 参数）按 `isSearchIndexable()` 决定加不加这个属性，`hideFromSearch` 就是靠这个生效的。

`kv-password` 和 `login` 两种方式的处理分为下面四步，构建端、Functions 和客户端三方的密钥派生方式必须保持一致：

1. **构建期加密**（`src/pages/posts/[...slug].astro`）：先用 `marked` 把正文渲染成 HTML，再派生密钥做 AES 加密（`src/utils/security.ts`），密文嵌进公开 HTML。主密钥是 `SITE_SECRET || GITHUB_CLIENT_SECRET`：
   - `login` 文章：`hmacSha256(主密钥, entry.id)`；
   - `kv-password` 文章：`hmacSha256(主密钥, kvPostKeyMessage(encryptionId, entry.id))`（`src/utils/post-keys.ts`，即 `["kv-post/v1", encryptionId, entry.id]` 的 JSON）。与 `login` 文章和私密清单分属不同的域，凭某个 `encryptionId` 的密码只能换到用这个 `encryptionId` 的文章的密钥。
   - 这条路径不经过 remark/rehype 插件链，所以 KaTeX、Mermaid、callout 和自定义指令在这两种文章里都不生效（`inline-password` 走正常管线，不受影响）。
   - 构建时读不到主密钥，就干脆不输出密文。这是有意的设计，不要改成回退到硬编码密钥。Cloudflare 上这个 secret 必须同时勾选 Build 和 Runtime。
2. **运行时下发密钥**：Functions 用同样的方式派生密钥。
   - `functions/api/verify-password.ts` 处理文章密码和分享口令。密码以 `encryptionId` 为键存在 KV，用 `pnpm manage-password` 或后台管理。密码正确时只派生刚验证过的那个 `encryptionId` 下的 kv 密钥；成功不会清零失败计数。
   - `functions/api/auth/key.ts` 处理站长 session 和 `share:` 分享口令。请求带 `encryptionId` 时按 kv 域派生（`EncryptedPostGuard` 会带），不带时派生 `hmacSha256(主密钥, slug)`（`AccessGuard` 和私密清单）。Functions 读不到文章的权限设置，所以身份验证这条路只放行站长，members-only 对普通登录用户也不开放。`AccessGuard` 只发送登录 token，没有输入口令的地方，所以分享口令实际上只对 `kv-password` 文章有用。
3. **客户端解密**：`EncryptedPostGuard.svelte`、`AccessGuard.svelte` 和 `PrivatePostList.svelte` 拿到密钥后在浏览器本地解密。
4. **私密文章清单**：`/api/private-manifest.json` 收录生成了页面但不能公开列出的全部文章（private、unlisted、加密、非公开访问级别），在构建期加密，密钥是 `hmacSha256(主密钥, "system:private-manifest")`。站长登录后，首页的 `PrivatePostList` 和后台的 `UnifiedAdmin` 解密它来补全列表，后台的分类计数也是在这时补上的。

### 配置

- 所有配置都从 `@/config`（即 `src/config/index.ts`）导入，类型定义在 `src/types/config.ts`。`siteConfig.ts` 只是把 `siteConfig.json` 和 `fontConfig` 合在一起，站点级设置直接改 `siteConfig.json`。
- 运行时覆盖层：
  - 后台 API 把覆盖值写进 KV 的 `config:*` 键。键名定义在 `functions/_lib/env.ts` 的 `KV_KEYS`，必须和 `src/types/admin.ts` 保持一致。
  - 公开接口 `GET /api/config/[name]` 读出这些值。客户端的 `loadDynamicConfig()`（`src/utils/dynamic-config.ts`）拿到 `null` 时，回退到构建期的静态配置。
  - 因此公告、友链、资料、站点、导航栏和分类这几类配置，都要同时考虑静态值和 KV 覆盖两条路径。
- 增删改文章有两个入口，都直接改 GitHub 仓库：
  - 后台 `functions/api/admin/posts.ts`：通过 GitHub Contents API 提交（`functions/_lib/github.ts`，使用 `GITHUB_PAT`），可以顺带调用 `DEPLOY_HOOK_URL` 触发重新部署。
  - Sveltia CMS（`/admin/cms/`，版本号钉在 `src/pages/admin/cms/index.astro`）：它读取的 `/admin/config.yml` 由 `src/pages/admin/config.yml.ts` 在构建期按文章目录生成。字段定义在 `src/utils/cms-config.ts`，这个文件不依赖 `astro:*`，测试会直接调用它。

### 内容

- 内容集合定义在 `src/content.config.ts`（不是 `src/content/config.ts`），frontmatter 以这里的 zod schema 为准：
  - `posts`：`src/content/posts/**/*.{md,mdx}`；
  - `spec`：about、friends、guestbook 页的正文；
  - `categories`：分类元数据，以及该分类下文章的默认设置（见「文章设置的继承」），严格模式，不认识的字段直接报错。
- 只要有一篇文章的 frontmatter 不合规，整站构建就会失败（Pages 上仍是上一次成功的版本，新文章发不出去）。所以写作工具写出的正常值，schema 都要能接受：
  - 没填的可选字段按没写处理（用默认值）。Sveltia 会把它们存成空字符串，只写了 `key:` 的则是 null。
  - 标题、描述、作者这类文字字段，读出来是日期或数字时转回文字。原因是两边的 YAML 版本不同：Sveltia 按 YAML 1.2 写文件，`2024-01-01` 这样的字符串不加引号；Astro 用 js-yaml（YAML 1.1）读，会把它读成日期。
  - 以下字段不放宽，写错照样构建失败：`draft`、`password`、文章的 `category`、分类的 `title`、`encryptionId`。Functions 和同步脚本按原样读取这些字段，构建端转换了两边就会对不上。日期样式的分类名由 CMS 的 `pattern` 和后台 API 拦下。
- 这套规则分别写在三处：schema（`src/content.config.ts`）、CMS 字段（`src/utils/cms-config.ts`）、后台的整篇检查（`functions/_lib/content-files.ts` 的 `validateWholeFrontmatter`）。改其中一处要三处一起改，`tests/content-contract.test.mjs` 会核对三者是否一致。`content.config.ts` 不能 import 共享的规则，因为 Astro 只按这个文件的文本判断内容缓存是否失效。
- 文章 URL（`/posts/<entry.id>/`）和加密密钥都由 `entry.id` 决定。`entry.id` 来自文件相对 `src/content/posts/` 的路径，例如 `diary/2024-01-01-日记`。所以子目录会出现在 URL 里，移动或重命名文件会同时改变 URL 和密钥。
- `src/content/posts/diary` 是一个 git submodule，指向私有仓库 `blog-diary-private`，本地通常没有检出（`git submodule status` 显示 `-`）。构建不依赖它，不要在里面新建文件，CMS 也会排除这个目录。
- Markdown 管线：`src/plugins/` 下的 remark/rehype 插件在 `astro.config.mjs` 的 `markdown` 段注册，注册顺序会影响结果。代码块由 Expressive Code 渲染，配置在 `src/config/expressiveCodeConfig.ts`。
- `rehype-mermaid`、`rehype-plantuml` 用 `?raw` 把渲染脚本原样注入文章。Astro 的内容缓存（`node_modules/.astro`）只在 Astro 配置、`src/content.config.ts` 或 Astro 版本变化时清空，其中 Astro 配置按 JSON 序列化比较，插件函数不参与：只改这类被注入的文件，已缓存的文章仍是旧内容。所以 `astro.config.mjs` 把脚本内容的哈希作为插件参数传入，新增同类插件时照此处理。

### 前端

- 根布局是 `src/layouts/Layout.astro`，主栅格布局是 `MainGridLayout.astro`（左侧栏 + 正文 + 右侧栏）。
- 页面切换用 Swup，只替换 `astro.config.mjs` 中 `containers` 列出的容器（`#swup-container`、左右侧栏、浮动 TOC 等），其余 DOM 跨页面保留。每页都要重新初始化的脚本，必须注册到 `window.swup.hooks.on("content:replace", …)`，不能只在首次加载时执行一次，写法参考 `Layout.astro`。
- 反过来，`@swup/scripts-plugin` 每次换页都会把**整个文档**里没有 `data-swup-ignore-script` 的脚本重新执行一遍，容器外的也不例外（带 `src` 的 module 脚本除外）。要注意五点：
  - Cloudflare 在边缘注入的脚本也会被重跑，比如 body 末尾的机器人检测（JS Detections）脚本，每跑一次就多一个隐藏 iframe。这类脚本不在构建产物里，本地看不到，由 `src/utils/edge-scripts.ts` 在页面加载时打上 `data-swup-ignore-script`。发现新的边缘注入脚本时，把特征加进它的 `RUN_ONCE_MARKERS`。
  - `define:vars` 会让 Astro 丢掉 script 上的其他属性，`data-swup-ignore-script` 也会被丢掉，加了不起作用。
  - 脚本里往 `window`/`document` 注册监听、包装全局函数时，要用 `window.__firefly…` 之类的标记保证只做一次（参考 `BackToTop.astro`、`FloatingTOC.astro`），也不要在顶层把已有的全局状态重置掉。否则每换一页就多叠加一组，处理次数越来越多。容器里的元素换页后会被整个替换，绑在旧元素上的 `setTimeout`/`requestAnimationFrame` 循环也一样会越积越多，要能自己停下（检查 `isConnected`，参考 `features/TypewriterText.astro`）。
  - 重跑时 `DOMContentLoaded` 早已触发过，无条件注册它的监听永远不会执行，只会越积越多。只需初始化一次的，写成「标记 + `document.readyState` 判断」（参考 `layout/DropdownMenu.astro`）。
  - Swup 4 只派发 `swup:content:replace`、`swup:page:view` 这类 `swup:<hook>` 事件，旧写法 `swup:contentReplaced` 永远不会触发。
- 页面文件里写在 `</MainGridLayout>` 之后的内容（包括 `<script>`）会落到 `<body>` 末尾、换页容器之外：从别的页面换页进来时不会被插入，直接打开那一页后又会一直留在文档里、每次换页都重跑。页面自己的脚本要写在布局里面（参考 `pages/anime.astro`）。
- 页面脚本要改地址栏（筛选、翻页、切标签页）时，不要用 `pushState(null, …)` 或 `replaceState(null, …)`。Swup 只处理 `state.source` 为 `"swup"` 的历史记录，state 为 null 的记录在后退/前进时会被跳过，结果是地址变了，页面内容却不变。应该用 `replaceState` 保留原有 state，并写入 `source: "swup"`；改了路径或查询参数时还要同步 `swup.location`（参考 `pages/anime.astro`、`components/pages/bangumi/TabNav.svelte`）。
- `astro.config.mjs` 里 `swup({...})` 只接受 @swup/astro 自己的选项，`resolveUrl`、`skipPopStateHandling` 这类 Swup 原生选项写在那里会被直接丢掉。
- 音乐播放器的视图逻辑在 `src/utils/music-player-view.ts`，整页只加载一份，按 `data-music-view` 初始化每个组件；`MusicPlayer.astro` 只负责模板。
- Svelte 组件用 Svelte 5 runes（`$props()`、`$state`、`$derived`）。少数旧组件还在用 `export let`，新代码不要再用。
- `src/components/` 根目录和子目录（`controls/`、`layout/`）里有几组同名组件。有的根目录副本已经没人引用，比如 `ArchivePanel.svelte`、`Search.svelte`、`LightDarkSwitch.svelte`、`PostPage.astro`；有的两份都在用，比如 `PostCard.astro`、`PostMeta.astro`。改之前先 grep 实际的 import 路径。
- 界面文案走 i18n，步骤如下：
  1. 在 `src/i18n/i18nKey.ts` 加 key；
  2. 在 `src/i18n/languages/` 的每个语言文件里补上译文（`Translation` 类型要求 key 齐全）；
  3. 用 `i18n(I18nKey.xxx)` 取值。

## 约定

- Biome：Tab 缩进，双引号。
- `src/` 中导出的函数和常量都写明类型（显式返回类型、`export const x: Type`），以满足 `--isolatedDeclarations`。新代码保持一致。
- 路径别名：`@/*`、`@components/*`、`@utils/*`、`@i18n/*`、`@layouts/*`、`@constants/*`、`@assets/*`。
- 提交信息用 Conventional Commits 前缀（`feat(auth): …`、`fix: …`、`chore(build): …`），描述以中文为主。
- `dist-public/` 是本地运行 `scripts/sync-public.js` 时的默认输出目录（公开模板仓库的整仓副本），已在 `.gitignore` 中，不是源码。
- 真正的公开同步由 `.github/workflows/sync-public.yml` 完成：push 到 main 后，用 `pnpm exec tsx scripts/sync-public.js` 把项目和文章同步到公开模板仓库 `johntime2005/blog-temple`。
  - 文章按生效的 `syncToPublic` 挑选（文章自己写了用文章的，没写跟随分类），但草稿、不公开列出的、任何受保护的（含行内密码）一律不同步，因为同步的是 Markdown 原文。分类文件只看分类自己的 `syncToPublic`。
  - 公开仓库里的 `src/content/posts`、`src/content/categories` 每次先清空再写入，不再符合条件的文章会被删掉（git 历史里仍有旧版本）。分类文件解析失败或标题重复时同步中止。
