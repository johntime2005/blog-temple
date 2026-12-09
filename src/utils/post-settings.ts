/**
 * 文章设置的继承：分类是这一类文章的「总体设置」，文章自己写了就以文章为准。
 *
 * 每一项设置单独决定取值，优先级从高到低：
 * 1. 文章 frontmatter 里写了这一项（不是 null，字符串也不是空串），用文章自己的值；
 * 2. 文章所属的分类（文章的 category 与分类的 title 去掉首尾空白后相等）写了这一项，用分类的值；
 * 3. 都没写，用全站默认值 DEFAULT_POST_SETTINGS。
 *
 * 于是有两种管理方式：在分类上改一次，该分类下所有没单独设置这一项的文章一起变（快速管理）；
 * 在文章上单独写这一项，只影响这一篇（精细管理）。把文章里的这一项删掉，它就重新跟随分类。
 * 例如分类写了 hideFromSearch: true，文章只写了 comment: false，那么这篇文章的
 * hideFromSearch 来自分类，comment 来自文章，其余各项都是全站默认值。
 *
 * 文章里的显式值总是优先，安全相关的字段也不例外：私密分类下写了 visibility: public、
 * 加密分类下写了 encrypted: false 的文章，就是公开的明文文章（构建时会给出警告）。
 * 反过来，分类的设置也不能放宽文章自己明确写下的「仅站长可见」：文章自己写了
 * visibility: private 或非 public 的 accessLevel，而分类的 encrypted / encryptionId 会让它变成
 * 凭密码就能解锁时，encryptionId 不生效，文章仍只有站长能看（见 resolvePostSettings 的 ignored）。
 * 要让这样的文章用密码解锁，在文章里同时写上 encrypted: true 和 encryptionId。
 * 文章只写 encrypted: true、没写 encryptionId 不算「仅站长」的意思：按第 2 条规则，
 * 没写的 encryptionId 跟随分类，用分类共用的密码；分类也没有密码时才只有站长能看。
 *
 * 取值不合法的项按最严格的值处理（STRICTEST_POST_SETTINGS），不会因为写错而变成公开。
 *
 * 分类上的字段名与文章相同，只有首页一项例外：分类沿用原有的 showInHome（true 表示在首页显示），
 * 对应文章 hideFromHome 的取反。
 *
 * 不能继承的字段（draft、pinned、password 等）不在这里，它们只看文章自己。
 * password 不做继承，是因为行内密码会以明文写在分类文件里，而分类文件可能同步到公开仓库；
 * 想让整个分类共用一个密码，给分类设 encrypted: true 和 encryptionId，密码存在 KV 里。
 *
 * 本文件不依赖 astro:content，也不使用路径别名：构建代码（src/utils/post-collection.ts）、
 * Pages Functions 的后台 API、scripts/ 下的脚本和单元测试都直接引用它，继承规则只有这一份。
 * 新增可继承的设置时，在 POST_SETTING_SPECS 和 PostSettings 里各加一项，
 * 再同步修改 src/content.config.ts 中 posts 和 categories 两个 schema。
 */

import { getPostProtection } from "./post-visibility";

export const POST_VISIBILITY_VALUES = [
	"public",
	"unlisted",
	"private",
] as const;
export const POST_ACCESS_LEVEL_VALUES = [
	"public",
	"members-only",
	"restricted",
] as const;

export type PostVisibility = (typeof POST_VISIBILITY_VALUES)[number];
export type PostAccessLevel = (typeof POST_ACCESS_LEVEL_VALUES)[number];

/** 可以由分类统一设置、也可以由文章单独覆盖的设置（这里都是生效后的值） */
export interface PostSettings {
	/** public 公开；unlisted 不出现在任何列表，知道链接即可访问；private 正文加密，只有站长能看 */
	visibility: PostVisibility;
	/** 非 public 时正文加密，只有站长能看 */
	accessLevel: PostAccessLevel;
	/** 正文加密：配合 encryptionId 用 KV 中的密码解锁，缺 encryptionId 时只有站长能看 */
	encrypted: boolean;
	/** KV 中文章密码的索引；写在分类上时，该分类下的加密文章共用这一个密码 */
	encryptionId: string;
	hideFromHome: boolean;
	hideFromArchive: boolean;
	hideFromSearch: boolean;
	showInWidget: boolean;
	seoNoIndex: boolean;
	seoNoFollow: boolean;
	/** 是否显示评论区（受保护的文章无论如何都不显示） */
	comment: boolean;
	/** 是否同步到公开模板仓库（scripts/sync-public.js），受保护和不公开列出的文章无论如何都不同步 */
	syncToPublic: boolean;
}

export type PostSettingKey = keyof PostSettings;

/** 一项设置的来源：文章自己写的、继承分类的、全站默认 */
export type PostSettingSource = "post" | "category" | "default";

export type PostSettingSpec =
	| { readonly type: "boolean" }
	| { readonly type: "enum"; readonly values: readonly string[] }
	| { readonly type: "string" };

/** 每项设置的取值类型，后台 API 写入前据此校验：写进仓库的值不合法，整站构建都会失败 */
export const POST_SETTING_SPECS: {
	readonly [K in PostSettingKey]: PostSettingSpec;
} = {
	visibility: { type: "enum", values: POST_VISIBILITY_VALUES },
	accessLevel: { type: "enum", values: POST_ACCESS_LEVEL_VALUES },
	encrypted: { type: "boolean" },
	encryptionId: { type: "string" },
	hideFromHome: { type: "boolean" },
	hideFromArchive: { type: "boolean" },
	hideFromSearch: { type: "boolean" },
	showInWidget: { type: "boolean" },
	seoNoIndex: { type: "boolean" },
	seoNoFollow: { type: "boolean" },
	comment: { type: "boolean" },
	syncToPublic: { type: "boolean" },
};

export const POST_SETTING_KEYS: readonly PostSettingKey[] = Object.keys(
	POST_SETTING_SPECS,
) as PostSettingKey[];

/** 文章和分类都没写时的取值 */
export const DEFAULT_POST_SETTINGS: Readonly<PostSettings> = {
	visibility: "public",
	accessLevel: "public",
	encrypted: false,
	encryptionId: "",
	hideFromHome: false,
	hideFromArchive: false,
	hideFromSearch: false,
	showInWidget: true,
	seoNoIndex: false,
	seoNoFollow: false,
	comment: true,
	syncToPublic: false,
};

/**
 * 取值不合法时使用的值：每一项都取最不公开的一侧。
 * 构建时 zod 会先报错，这里主要保护读原始 frontmatter 的后台 API 和脚本。
 */
export const STRICTEST_POST_SETTINGS: Readonly<PostSettings> = {
	visibility: "private",
	accessLevel: "restricted",
	encrypted: true,
	encryptionId: "",
	hideFromHome: true,
	hideFromArchive: true,
	hideFromSearch: true,
	showInWidget: false,
	seoNoIndex: true,
	seoNoFollow: true,
	comment: false,
	syncToPublic: false,
};

/** 文章 frontmatter 中的设置字段（原始值，可能缺省、为 null 或不合法） */
// 注意：本文件只能引用同目录下同样纯粹的 post-visibility.ts，供构建、Functions、脚本共用
export type PostSettingFields = { readonly [K in PostSettingKey]?: unknown };

/**
 * 分类 frontmatter 中与文章设置有关的字段（原始值）。
 * 首页一项用 showInHome，分类上的 hideFromHome 不起作用。
 */
export type CategorySettingFields = {
	readonly [K in Exclude<PostSettingKey, "hideFromHome">]?: unknown;
} & { readonly showInHome?: unknown };

export interface InvalidPostSetting {
	key: PostSettingKey;
	from: "post" | "category";
	value: unknown;
	message: string;
}

/** 写了、取值也合法，但按规则没有生效的项 */
export interface IgnoredPostSetting {
	key: PostSettingKey;
	from: "post" | "category";
	value: unknown;
	reason: string;
}

export interface ResolvedPostSettings {
	/** 生效的设置 */
	settings: PostSettings;
	/** 每一项的来源（某项被 ignored 时，指的是被忽略的那个值的来源） */
	sources: Record<PostSettingKey, PostSettingSource>;
	/**
	 * 写了但取值不合法的项，按 STRICTEST_POST_SETTINGS 处理。构建时 zod 会先报错，
	 * 这里主要给读原始 frontmatter 的后台 API 和脚本用，它们应当拒绝处理这类文章。
	 */
	invalid: InvalidPostSetting[];
	/** 写了、取值合法，但没有生效的项（目前只有被更严格的限制挡住的继承密码） */
	ignored: IgnoredPostSetting[];
}

export function isPostSettingKey(key: string): key is PostSettingKey {
	return Object.hasOwn(POST_SETTING_SPECS, key);
}

/** frontmatter 里的值算不算「写了」：缺省、null 和空白字符串都算没写（CMS 常把没填的字段存成空串） */
export function isSettingValueSet(value: unknown): boolean {
	if (typeof value === "string") return value.trim() !== "";
	return value !== undefined && value !== null;
}

/** encryptionId 是 KV 中密码的索引：不能含空白和控制字符，最长 100 个字符 */
const ENCRYPTION_ID_RE = /^[^\s\p{Cc}]{1,100}$/u;

/** 校验一项设置的取值：合法返回 null，不合法返回原因 */
export function validatePostSetting(
	key: string,
	value: unknown,
): string | null {
	if (!isPostSettingKey(key)) return `未知的设置项：${key}`;
	const spec = POST_SETTING_SPECS[key];
	switch (spec.type) {
		case "boolean":
			return typeof value === "boolean" ? null : `${key} 只能是 true 或 false`;
		case "enum":
			return typeof value === "string" && spec.values.includes(value)
				? null
				: `${key} 只能是 ${spec.values.join(" / ")}`;
		case "string":
			if (typeof value !== "string") return `${key} 只能是字符串`;
			if (key === "encryptionId" && !ENCRYPTION_ID_RE.test(value)) {
				return "encryptionId 不能含空白或控制字符，最长 100 个字符";
			}
			return null;
	}
}

/** 文章的 category 字段与分类 title 比较前的规范化：去掉首尾空白，非字符串当作没有分类 */
export function normalizeCategoryName(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

/** 分类上写的某一项（首页一项由 showInHome 取反得到） */
function readCategoryValue(
	category: CategorySettingFields,
	key: PostSettingKey,
): unknown {
	if (key === "hideFromHome") {
		const show = category.showInHome;
		return typeof show === "boolean" ? !show : show;
	}
	return category[key];
}

/**
 * 计算一篇文章生效的设置。
 * @param post 文章 frontmatter（或其中的设置字段）
 * @param category 文章所属分类的 frontmatter；文章没有分类或分类不存在时传 undefined
 */
export function resolvePostSettings(
	post: PostSettingFields | null | undefined,
	category?: CategorySettingFields | null,
): ResolvedPostSettings {
	const { values, sources, invalid } = resolveValues(post, category);
	const settings = values as unknown as PostSettings;
	const ignored: IgnoredPostSetting[] = [];
	keepOwnRestriction(post, settings, sources, ignored);
	return { settings, sources, invalid, ignored };
}

/** 逐项取值：文章 → 分类 → 全站默认；不合法的按最严格的值 */
function resolveValues(
	post: PostSettingFields | null | undefined,
	category: CategorySettingFields | null | undefined,
): {
	values: Record<string, unknown>;
	sources: Record<PostSettingKey, PostSettingSource>;
	invalid: InvalidPostSetting[];
} {
	const values: Record<string, unknown> = {};
	const sources = {} as Record<PostSettingKey, PostSettingSource>;
	const invalid: InvalidPostSetting[] = [];

	for (const key of POST_SETTING_KEYS) {
		const candidates: Array<["post" | "category", unknown]> = [
			["post", post?.[key]],
			["category", category ? readCategoryValue(category, key) : undefined],
		];
		const found = candidates.find(([, value]) => isSettingValueSet(value));
		if (!found) {
			values[key] = DEFAULT_POST_SETTINGS[key];
			sources[key] = "default";
			continue;
		}

		const [from, value] = found;
		sources[key] = from;
		const message = validatePostSetting(key, value);
		if (message === null) {
			values[key] = value;
		} else {
			// 写错了不退回分类或默认值（多半是公开），而是按最严格的值处理
			values[key] = STRICTEST_POST_SETTINGS[key];
			invalid.push({ key, from, value, message });
		}
	}

	return { values, sources, invalid };
}

/**
 * 分类的设置不能放宽文章自己明确写下的「仅站长可见」（visibility: private 或非 public 的 accessLevel）：
 * 分类的 encrypted / encryptionId 会让这样的文章变成凭密码可解锁时，encryptionId 不生效。
 * 否则知道分类密码的人就能读到文章自己标成私密的内容。
 * 文章自己同时写了 encrypted: true 和 encryptionId，就是有意用这个密码，不受影响。
 */
function keepOwnRestriction(
	post: PostSettingFields | null | undefined,
	settings: PostSettings,
	sources: Record<PostSettingKey, PostSettingSource>,
	ignored: IgnoredPostSetting[],
): void {
	if (getPostProtection(settings) !== "kv-password") return;
	const own = resolveValues(post, undefined).values as unknown as PostSettings;
	if (getPostProtection(own) === "kv-password") return;
	const ownOwnerOnly =
		own.visibility === "private" || own.accessLevel !== "public";
	if (!ownOwnerOnly) return;

	ignored.push({
		key: "encryptionId",
		from: sources.encryptionId === "post" ? "post" : "category",
		value: settings.encryptionId,
		reason:
			"文章自己设了仅站长可见（visibility: private 或非公开的 accessLevel），分类的设置不能让它变成凭密码可读，" +
			"这篇文章仍只有站长能看。要让它用密码解锁，在文章里同时写上 encrypted: true 和 encryptionId。",
	});
	settings.encryptionId = "";
}

/** 分类给它下面的文章提供的默认值：只含分类上写了的项（不合法的按最严格的值） */
export function getCategoryPostDefaults(
	category: CategorySettingFields | null | undefined,
): Partial<PostSettings> {
	const { settings, sources } = resolvePostSettings(undefined, category);
	const defaults: Partial<Record<PostSettingKey, unknown>> = {};
	for (const key of POST_SETTING_KEYS) {
		if (sources[key] === "category") defaults[key] = settings[key];
	}
	return defaults as Partial<PostSettings>;
}

/** 文章自己写了的设置（合法的覆盖项） */
export function getPostOverrides(
	post: PostSettingFields | null | undefined,
): Partial<PostSettings> {
	const overrides: Partial<Record<PostSettingKey, unknown>> = {};
	for (const key of POST_SETTING_KEYS) {
		const own = post?.[key];
		if (isSettingValueSet(own) && validatePostSetting(key, own) === null) {
			overrides[key] = own;
		}
	}
	return overrides as Partial<PostSettings>;
}
