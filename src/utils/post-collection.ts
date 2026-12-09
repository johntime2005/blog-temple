/**
 * 读取文章的唯一入口：取出 posts 集合，并按所属分类算好每篇文章生效的设置。
 *
 * 文章的可继承设置（见 post-settings.ts）在 frontmatter 里不写表示跟随分类，
 * 直接 getCollection("posts") 拿到的是 undefined，会被当成公开、明文处理，
 * 私密分类下的文章就会被当成公开文章列出。所以 src/ 中凡是要用文章的地方都必须经 getPosts() 取，
 * tests/post-collection-guard.test.mjs 会检查这一点。
 *
 * 返回的 entry 是原 entry 的浅拷贝：data 中可继承的字段换成生效值（一定有值），
 * 其他字段原样保留，render(entry) 照常可用（它只用 id、filePath 和 rendered）。
 */

import { type CollectionEntry, getCollection } from "astro:content";
import {
	normalizeCategoryName,
	type PostSettingKey,
	type PostSettingSource,
	type PostSettings,
	resolvePostSettings,
} from "@/utils/post-settings";
import {
	getPostProtection,
	isPubliclyListed,
	type PostProtection,
} from "@/utils/post-visibility";

type RawPostData = CollectionEntry<"posts">["data"];

/**
 * 生效设置已经算好的文章数据。
 * 用交叉类型而不是 Omit：content.config.ts 的 collections 为了 isolatedDeclarations
 * 标注成了 Record<string, unknown>，Astro 推断出的 data 是 any，Omit<any, K> 会丢掉所有字段。
 */
export type PostData = RawPostData & PostSettings;

/** getPosts() 返回的文章 */
export type PostEntry = Omit<CollectionEntry<"posts">, "data"> & {
	data: PostData;
};

export type CategoryData = CollectionEntry<"categories">["data"];

const warned = new Set<string>();

function warnOnce(key: string, message: string): void {
	if (warned.has(key)) return;
	warned.add(key);
	console.warn(message);
}

/**
 * 按 title 索引分类（去掉首尾空白）。
 * 标题重复时直接让构建失败：构建、后台 API 和公开仓库同步各自读文件的顺序不同，
 * 「取第一个」会让它们对同一篇文章算出不同的设置（例如构建认为私密、同步认为公开）。
 */
export async function getCategoryIndex(): Promise<Map<string, CategoryData>> {
	const index = new Map<string, CategoryData>();
	const files = new Map<string, string>();
	for (const entry of await getCollection("categories")) {
		const title = normalizeCategoryName(entry.data.title);
		if (!title) continue;
		const previous = files.get(title);
		if (previous !== undefined) {
			throw new Error(
				`[分类] ${previous} 和 ${entry.id} 的标题都是「${title}」。` +
					"文章按标题继承分类设置，标题必须唯一，请改掉其中一个。",
			);
		}
		files.set(title, entry.id);
		index.set(title, entry.data);
	}
	return index;
}

const PROTECTION_RANK: Record<PostProtection, number> = {
	none: 0,
	"inline-password": 1,
	"kv-password": 2,
	login: 3,
};

/** 构建时提示可能出乎意料的设置组合（每篇文章、每个分类只提示一次） */
function warnAboutSettings(
	entry: CollectionEntry<"posts">,
	categoryName: string,
	category: CategoryData | undefined,
	resolved: ReturnType<typeof resolvePostSettings>,
): void {
	const { settings, sources, ignored } = resolved;
	const password = entry.data.password;

	if (categoryName && !category) {
		warnOnce(
			`unknown-category:${categoryName}`,
			`[分类] 文章引用的分类「${categoryName}」没有对应的分类文件（src/content/categories/），` +
				"这些文章只用全站默认设置。",
		);
	}

	// 文章自己的设置让它比分类要求的更公开：多半是有意的（精细管理），但也可能是工具写进去的默认值
	if (category) {
		const categoryOnly = resolvePostSettings({}, category).settings;
		const categoryProtection = getPostProtection({ ...categoryOnly, password });
		const protection = getPostProtection({ ...settings, password });
		const loosened =
			PROTECTION_RANK[protection] < PROTECTION_RANK[categoryProtection] ||
			(isPubliclyListed(settings) && !isPubliclyListed(categoryOnly));
		if (loosened) {
			const ownKeys = (
				["visibility", "accessLevel", "encrypted", "encryptionId"] as const
			).filter((key) => sources[key] === "post");
			const result =
				protection === "kv-password"
					? "改成了凭它自己的密码解锁"
					: protection === "inline-password"
						? "是公开列出的，只用行内密码保护正文"
						: isPubliclyListed(settings)
							? "是公开的明文文章，会出现在首页、归档、RSS 和搜索里"
							: "正文是明文（知道链接就能看）";
			warnOnce(
				`loosened:${entry.id}`,
				`[文章设置] ${entry.id} 所在的分类「${categoryName}」要求更严格的保护，` +
					`但文章自己写了 ${ownKeys.join("、") || "保护相关的设置"}，所以它${result}。` +
					"如果这不是有意的，删掉文章里的这些字段让它跟随分类。",
			);
		}
	}

	for (const item of ignored) {
		warnOnce(
			`ignored:${entry.id}:${item.key}`,
			`[文章设置] ${entry.id}：${item.reason}`,
		);
	}

	// 想加密却没有可用的密码：按「仅站长」处理（见 post-visibility.ts）
	if (settings.encrypted && !settings.encryptionId && ignored.length === 0) {
		if (sources.encrypted === "category" && sources.encryptionId !== "post") {
			warnOnce(
				`encrypted-category:${categoryName}`,
				`[加密分类] 分类「${categoryName}」设置了 encrypted: true 但没有 encryptionId，` +
					"其中没有单独设置密码的文章只有站长登录能看。",
			);
		} else {
			warnOnce(
				`encrypted-post:${entry.id}`,
				`[加密文章] ${entry.id} 设置了 encrypted: true 但缺少 encryptionId，` +
					"无法用密码解锁，已改为仅站长登录可读。",
			);
		}
	}

	// 写了密码却没加密：这个密码不起作用（例如删除密码时只把 encrypted 改成了 false）
	if (
		!settings.encrypted &&
		settings.encryptionId &&
		sources.encryptionId === "post"
	) {
		warnOnce(
			`unused-password:${entry.id}`,
			`[加密文章] ${entry.id} 写了 encryptionId 但没有加密（encrypted 为 false），这个密码不起作用。`,
		);
	}
}

const sourcesByData = new WeakMap<
	PostData,
	Record<PostSettingKey, PostSettingSource>
>();

/** 每项设置的来源（文章自己写的 / 继承分类 / 全站默认）；只认 getPosts() 返回的 data */
export function getPostSettingSources(
	data: PostData,
): Record<PostSettingKey, PostSettingSource> | undefined {
	return sourcesByData.get(data);
}

/** 按分类算好一篇文章的生效设置 */
export function resolvePostEntry(
	entry: CollectionEntry<"posts">,
	categories: Map<string, CategoryData>,
): PostEntry {
	const categoryName = normalizeCategoryName(entry.data.category);
	const category = categoryName ? categories.get(categoryName) : undefined;
	const resolved = resolvePostSettings(entry.data, category);
	warnAboutSettings(entry, categoryName, category, resolved);

	const data: PostData = { ...entry.data, ...resolved.settings };
	sourcesByData.set(data, resolved.sources);
	return { ...entry, data };
}

/**
 * 取出全部文章（包括草稿，按需用 isPostBuilt 过滤），可继承的设置已按分类算好。
 * filter 收到的也是算好的数据。
 */
export async function getPosts(
	filter?: (entry: PostEntry) => boolean,
): Promise<PostEntry[]> {
	const [entries, categories] = await Promise.all([
		getCollection("posts"),
		getCategoryIndex(),
	]);
	const posts = entries.map((entry) => resolvePostEntry(entry, categories));
	return filter ? posts.filter(filter) : posts;
}
