import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";
import { z } from "astro/zod";

/*
 * 文章的可继承设置（见 src/utils/post-settings.ts）：文章里不写（或写 null、空字符串）表示跟随分类，
 * 分类也没写就用全站默认值。所以这些字段不能有 .default()，否则「没写」和「写了默认值」无法区分。
 * 生效值由 src/utils/post-collection.ts 的 getPosts() 算好，不要直接读取 posts 集合的原始值。
 */
// 取值与 src/utils/post-settings.ts 的 POST_SETTING_SPECS 相同（tests/post-settings.test.mjs 检查）。
// 这里写字面量而不是 import：Astro 只按本文件的文本决定内容缓存是否失效，改了引用的常量不会触发重新校验。
const POST_VISIBILITY_VALUES = ["public", "unlisted", "private"] as const;
const POST_ACCESS_LEVEL_VALUES = [
	"public",
	"members-only",
	"restricted",
] as const;

// CMS 的「跟随分类」选项和没填的字段会存成空字符串，与不写同义（只有空白也一样）
const emptyAsUnset = (value: unknown) =>
	typeof value === "string" && value.trim() === "" ? undefined : value;
const inheritableBoolean = z.preprocess(emptyAsUnset, z.boolean().nullish());
const inheritableSettings = {
	visibility: z.preprocess(
		emptyAsUnset,
		z.enum(POST_VISIBILITY_VALUES).nullish(),
	),
	accessLevel: z.preprocess(
		emptyAsUnset,
		z.enum(POST_ACCESS_LEVEL_VALUES).nullish(),
	),
	encrypted: inheritableBoolean,
	// KV 中密码的索引，规则与 post-settings.ts 的 validatePostSetting 一致
	encryptionId: z.preprocess(
		emptyAsUnset,
		z
			.string()
			.regex(
				/^[^\s\p{Cc}]{1,100}$/u,
				"encryptionId 不能含空白或控制字符，最长 100 个字符",
			)
			.nullish(),
	),
	hideFromArchive: inheritableBoolean,
	hideFromSearch: inheritableBoolean,
	showInWidget: inheritableBoolean,
	seoNoIndex: inheritableBoolean,
	seoNoFollow: inheritableBoolean,
	comment: inheritableBoolean,
	syncToPublic: inheritableBoolean,
};

/*
 * 下面几条规则让写作工具写出的正常内容都能通过校验：一篇文章的一个字段不合规，整站构建就会失败。
 * 后台 API 的整篇检查（functions/_lib/content-files.ts 的 validateWholeFrontmatter）按同样的规则放行；
 * tests/content-contract.test.mjs 按 CMS 的实际配置，把它能写出的每种值走一遍「Sveltia 写 → Astro 读 → 这里校验」，
 * 也核对后台的检查与这里一致。改动规则时三处一起改。
 */

/*
 * 没填的可选字段：Sveltia 存成空字符串，YAML 里只写 `key:` 则是 null，都按没写处理（用默认值）。
 * draft 和 password 不放宽：没写等于公开，写成空值多半是漏填，宁可构建失败。
 */
const blankAsUnset = (value: unknown) =>
	value === null || (typeof value === "string" && value.trim() === "")
		? undefined
		: value;
const unsetIfBlank = <T extends z.ZodType>(schema: T) =>
	z.preprocess(blankAsUnset, schema);

/*
 * 文字字段：YAML 会把不加引号的 2024-01-01 读成日期、2024 读成数字。Sveltia 按 YAML 1.2 写文件，
 * 日期样式的字符串不加引号，标题是日期的日记就会让构建失败。这里转回文字：只有日期的写成 YYYY-MM-DD，
 * 带时间的写成 ISO 格式（原来的写法已无从得知）。
 * 文章的分类、密码和加密 ID，分类的名称不这样放宽：Functions 和同步脚本按原样读取，转换后两边会对不上；
 * CMS 用 pattern 挡住日期样式的分类名和加密 ID。
 */
const asText = (value: unknown) => {
	if (value instanceof Date && !Number.isNaN(value.getTime())) {
		const iso = value.toISOString();
		return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso;
	}
	return typeof value === "number" || typeof value === "boolean"
		? String(value)
		: value;
};
const text = z.preprocess(asText, z.string());
const optionalText = z.preprocess(
	(value) => asText(blankAsUnset(value)),
	z.string().optional().default(""),
);

const postsCollection = defineCollection({
	loader: glob({ pattern: "**/*.{md,mdx}", base: "./src/content/posts" }),
	schema: z.object({
		title: text,
		published: z.date(),
		updated: unsetIfBlank(z.date().optional()),
		draft: z.boolean().optional().default(false),
		description: optionalText,
		image: unsetIfBlank(z.string().optional().default("")),
		// 空的标签（列表里多出的空项）直接去掉
		tags: unsetIfBlank(
			z
				.array(z.preprocess(asText, z.string().nullish()))
				.optional()
				.default([])
				.transform((tags) =>
					tags.filter(
						(tag): tag is string =>
							typeof tag === "string" && tag.trim() !== "",
					),
				),
		),
		category: z.string().optional().nullable().default(""),
		lang: optionalText,
		pinned: unsetIfBlank(z.boolean().optional().default(false)),
		author: optionalText,
		sourceLink: optionalText,
		licenseName: optionalText,
		licenseUrl: optionalText,
		password: z.string().optional().default(""),
		passwordHint: optionalText,

		/* 可继承的设置（不写表示跟随分类，见文件开头） */
		...inheritableSettings,
		hideFromHome: inheritableBoolean,

		/* Advanced features */
		customOrder: unsetIfBlank(z.number().nullable().optional()),
		featuredLevel: unsetIfBlank(z.number().min(0).max(5).optional().default(0)),
		postLayout: unsetIfBlank(
			z
				.enum(["default", "wide", "fullscreen", "no-sidebar"])
				.optional()
				.default("default"),
		),

		/* For internal use */
		prevTitle: z.string().default(""),
		prevSlug: z.string().default(""),
		nextTitle: z.string().default(""),
		nextSlug: z.string().default(""),

		/* Columns */
		columns: z.array(z.string()).optional().default([]),
		columnConfig: z
			.record(
				z.string(),
				z.object({
					order: z.number().optional(),
					featured: z.boolean().optional(),
					customTitle: z.string().optional(),
				}),
			)
			.optional(),
	}),
});

const specCollection = defineCollection({
	loader: glob({ pattern: "**/*.{md,mdx}", base: "./src/content/spec" }),
	schema: z.object({}),
});

const categoriesCollection = defineCollection({
	loader: glob({ pattern: "**/*.md", base: "./src/content/categories" }),
	// 严格模式：分类上写错的字段名（例如 visiblity: private，或误用文章的 hideFromHome）
	// 直接让构建失败，而不是被悄悄忽略、让本该受保护的文章变成公开
	schema: z.strictObject({
		// 分类名不放宽（见 asText 的说明）：文章按它引用分类、继承保护设置
		title: z.string(),
		slug: z.preprocess(
			(value) => asText(blankAsUnset(value)),
			z.string().optional(),
		), // Optional custom slug
		description: text,
		showInNavbar: z.boolean().default(false),
		order: unsetIfBlank(z.number().default(99)),
		color: unsetIfBlank(z.string().optional().default("#3b82f6")),
		icon: z.preprocess(
			(value) => asText(blankAsUnset(value)),
			z.string().optional().default("material-symbols:folder"),
		),
		customLink: z.preprocess(
			(value) => asText(blankAsUnset(value)),
			z.string().optional(),
		), // Optional custom link override

		/*
		 * 该分类下文章的默认设置：文章自己写了以文章为准，分类不写用全站默认值。
		 * 字段名与文章相同，只有首页一项用 showInHome（true 表示在首页显示，对应文章 hideFromHome 取反）。
		 * syncToPublic 同时决定分类文件本身是否同步到公开仓库。
		 */
		showInHome: inheritableBoolean,
		...inheritableSettings,
	}),
});

export const collections: Record<string, unknown> = {
	posts: postsCollection,
	spec: specCollection,
	categories: categoriesCollection,
};
