/**
 * 文章可见性策略：全站判断「是否生成页面」「能否公开列出」「正文如何保护」的唯一来源。
 *
 * 只依赖 frontmatter 字段，不依赖 astro:content，
 * 构建代码和单元测试（tests/post-visibility.test.mjs）都直接使用它。
 *
 * 传进来的必须是「生效」的设置：文章没写的项跟随分类（见 post-settings.ts），
 * 构建代码经 getPosts()（post-collection.ts）取到的 data 就是算好的。
 * 为防止误传原始 frontmatter，这里一律按「缺省 = 受保护」处理：
 * 只有明确是 public / public / 未加密的文章才能公开列出，保护字段缺省时按「仅站长」输出。
 *
 * 规则：
 * - draft: true：生产环境不生成页面（开发环境照常预览）。
 * - visibility: "private"：生成页面，但正文在构建期加密，只有站长登录后能读；
 *   不出现在任何聚合位置，站长通过私密清单找到它。
 * - visibility: "unlisted"：生成明文页面，知道链接即可访问，但不出现在任何聚合位置。
 * - encrypted: true 或 accessLevel 非 "public"：正文在构建期加密，且不出现在任何聚合位置。
 * - password（上游 Firefly 的密码保护）：正文用该密码加密，文章本身仍公开列出。
 *
 * 「聚合位置」指所有会把文章标题或链接带到别的页面上的地方：
 * 首页/归档/标签/分类/栏目列表、上一篇/下一篇、相关推荐、RSS、sitemap、
 * 站内搜索索引，以及 /admin/ 静态页面。新增这类列表时必须先过 isPubliclyListed()。
 * 例外：站长专用的私密清单（/api/private-manifest.json）是加密输出的，
 * 收录的正是生成了页面、但不能公开列出的那部分文章。
 */

export interface PostVisibilityFields {
	draft?: boolean;
	visibility?: string;
	accessLevel?: string;
	encrypted?: boolean;
	encryptionId?: string;
	password?: string;
	hideFromSearch?: boolean;
}

/**
 * 正文的保护方式（决定文章页用哪个组件输出正文）：
 * - "kv-password"：encrypted + encryptionId。EncryptedPostGuard，
 *   凭 KV 中的文章密码、站长登录或站长生成的分享口令（在密码框输入）解锁。
 * - "login"：visibility 为 private、accessLevel 非 public，或 encrypted 却缺少 encryptionId。
 *   AccessGuard，只有站长登录能解锁（/api/auth/key 也认分享口令，但 AccessGuard 没有输入口令的入口）。
 * - "inline-password"：frontmatter 里的 password。EncryptedContent，访客输入密码在浏览器端解密。
 * - "none"：明文输出。
 */
export type PostProtection =
	| "kv-password"
	| "login"
	| "inline-password"
	| "none";

/** 生产环境是否为这篇文章生成页面：只有草稿不生成 */
export function isPostBuilt(
	data: PostVisibilityFields,
	isProd: boolean,
): boolean {
	if (!isProd) return true;
	return data.draft !== true;
}

/** 文章能否出现在聚合位置（列表、导航、推荐、RSS、sitemap、搜索索引等）；字段缺省时不能 */
export function isPubliclyListed(data: PostVisibilityFields): boolean {
	return (
		data.visibility === "public" &&
		data.accessLevel === "public" &&
		data.encrypted === false
	);
}

/** 文章页能否被站内搜索（Pagefind）收录 */
export function isSearchIndexable(data: PostVisibilityFields): boolean {
	return isPubliclyListed(data) && data.hideFromSearch === false;
}

/** 正文的保护方式，任何「想保护却没配全」的情况（包括字段缺省）都按更严格的方式处理 */
export function getPostProtection(data: PostVisibilityFields): PostProtection {
	if (data.encrypted === true && data.encryptionId) return "kv-password";
	if (
		data.encrypted !== false ||
		(data.visibility !== "public" && data.visibility !== "unlisted") ||
		data.accessLevel !== "public"
	) {
		return "login";
	}
	if (data.password) return "inline-password";
	return "none";
}

/**
 * 为排好序的文章列表（新 → 旧）计算上一篇/下一篇，只在可公开列出的文章之间链接：
 * 文章页的 HTML 是公开的，链到隐藏文章会泄漏它的标题和地址。
 * 返回值与输入一一对应：next 是排在前面（更新）的最近一篇，prev 是排在后面（更早）的最近一篇。
 */
export function findListedNeighbors<T>(
	sortedPosts: readonly T[],
	isListed: (post: T) => boolean,
): { prev?: T; next?: T }[] {
	const neighbors: { prev?: T; next?: T }[] = sortedPosts.map(() => ({}));

	let newer: T | undefined;
	for (let i = 0; i < sortedPosts.length; i++) {
		neighbors[i].next = newer;
		if (isListed(sortedPosts[i])) newer = sortedPosts[i];
	}

	let older: T | undefined;
	for (let i = sortedPosts.length - 1; i >= 0; i--) {
		neighbors[i].prev = older;
		if (isListed(sortedPosts[i])) older = sortedPosts[i];
	}

	return neighbors;
}
