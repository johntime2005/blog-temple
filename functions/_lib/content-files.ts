/**
 * 后台 API 读写仓库里的文章和分类文件时共用的工具：路径校验、按 commit 读取、
 * 文章设置的继承视图（文章覆盖了什么、分类给了什么、最终生效什么）。
 *
 * 继承规则和 frontmatter 修改都直接复用 src/utils 下的同一份实现，与构建端保持一致。
 */

import {
	FrontmatterEditError,
	readFrontmatter,
} from "../../src/utils/frontmatter-edit";
import {
	type CategorySettingFields,
	DEFAULT_POST_SETTINGS,
	getCategoryPostDefaults,
	getPostOverrides,
	type InvalidPostSetting,
	isPostSettingKey,
	normalizeCategoryName,
	POST_SETTING_KEYS,
	POST_SETTING_SPECS,
	type PostSettingKey,
	type PostSettingSource,
	type PostSettings,
	resolvePostSettings,
	validatePostSetting,
} from "../../src/utils/post-settings";
import {
	getPostProtection,
	isPubliclyListed,
	type PostProtection,
} from "../../src/utils/post-visibility";
import type { GitHubConfig } from "./github";
import { type BranchHead, listDirectoryAt, readFileAt } from "./github-commit";

export const POSTS_DIR = "src/content/posts";
export const CATEGORIES_DIR = "src/content/categories";

/** Git submodule 目录无法通过主仓库的 GitHub API 写入（与 src/utils/cms-config.ts 一致） */
const SUBMODULE_DIRS = ["diary"];

/** 请求参数不合法：端点返回 400 */
export class BadRequestError extends Error {
	override name = "BadRequestError";
}

/** 要找的文件不存在：端点返回 404 */
export class NotFoundError extends Error {
	override name = "NotFoundError";
}

function isSafeRelativePath(path: string): boolean {
	if (!path || path.startsWith("/") || /[\\\0]/.test(path)) return false;
	return path
		.split("/")
		.every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function isInSubmodule(relativeToPosts: string): boolean {
	const first = relativeToPosts.split("/")[0].toLowerCase();
	return SUBMODULE_DIRS.includes(first);
}

/**
 * 校验文章 slug（相对 src/content/posts、不带扩展名，通常就是 entry.id）。
 * 带了 .md/.mdx 扩展名的也接受。不合法时抛出 BadRequestError。
 */
export function normalizePostSlug(slug: unknown): string {
	if (typeof slug !== "string") throw new BadRequestError("缺少文章 slug");
	const trimmed = slug.trim().replace(/\.mdx?$/, "");
	if (!isSafeRelativePath(trimmed)) {
		throw new BadRequestError(`文章 slug 不合法：${slug}`);
	}
	if (isInSubmodule(trimmed)) {
		throw new BadRequestError(
			"日记在单独的 Git 子模块里，后台无法修改，请在 blog-diary-private 仓库中编辑",
		);
	}
	return trimmed;
}

/**
 * 校验客户端直接给出的仓库路径（src/content/posts/... .md/.mdx）。
 * Astro 的 entry.id 会把文件名转成小写、去掉部分符号，这种文章只能用路径定位。
 */
export function normalizePostPath(path: unknown): string {
	if (typeof path !== "string") throw new BadRequestError("文章路径不合法");
	const trimmed = path.trim();
	const prefix = `${POSTS_DIR}/`;
	if (!trimmed.startsWith(prefix) || !/\.mdx?$/.test(trimmed)) {
		throw new BadRequestError(`文章路径必须是 ${prefix}… 下的 .md/.mdx 文件`);
	}
	const relative = trimmed.slice(prefix.length);
	if (!isSafeRelativePath(relative)) {
		throw new BadRequestError(`文章路径不合法：${path}`);
	}
	if (isInSubmodule(relative)) {
		throw new BadRequestError(
			"日记在单独的 Git 子模块里，后台无法修改，请在 blog-diary-private 仓库中编辑",
		);
	}
	return trimmed;
}

/** 由 slug 推出可能的文件路径：先 .md 后 .mdx */
export function postPathCandidates(slug: string): string[] {
	return [`${POSTS_DIR}/${slug}.md`, `${POSTS_DIR}/${slug}.mdx`];
}

/** 由文件路径反推 slug（与 Astro 的 entry.id 一致的前提是文件名本身就是小写、不含特殊符号） */
export function slugFromPath(path: string): string {
	return path.slice(POSTS_DIR.length + 1).replace(/\.mdx?$/, "");
}

export interface PostTarget {
	slug?: unknown;
	path?: unknown;
}

export interface PostFile {
	slug: string;
	path: string;
	raw: string;
}

/** 按 path（优先）或 slug 在指定 commit 上读取文章；找不到抛出 NotFoundError */
export async function readPostAt(
	config: GitHubConfig,
	head: BranchHead,
	target: PostTarget,
): Promise<PostFile> {
	if (target.path !== undefined && target.path !== null && target.path !== "") {
		const path = normalizePostPath(target.path);
		const raw = await readFileAt(config, path, head.commitSha);
		if (raw === null) throw new NotFoundError(`文章文件 ${path} 不存在`);
		return { slug: slugFromPath(path), path, raw };
	}

	const slug = normalizePostSlug(target.slug);
	for (const path of postPathCandidates(slug)) {
		const raw = await readFileAt(config, path, head.commitSha);
		if (raw !== null) return { slug, path, raw };
	}
	throw new NotFoundError(
		`找不到文章 "${slug}"（如果文件名含大写字母或特殊符号，请改用 path 参数传文件路径）`,
	);
}

/** 解析 frontmatter；没有或不合法时抛出 BadRequestError，不让后续流程写坏文件 */
export function parsePostFrontmatter(file: {
	path: string;
	raw: string;
}): Record<string, unknown> {
	try {
		const parsed = readFrontmatter(file.raw);
		if (!parsed) throw new BadRequestError(`${file.path} 没有 frontmatter`);
		return parsed.data;
	} catch (err) {
		if (err instanceof FrontmatterEditError) {
			throw new BadRequestError(`${file.path}：${err.message}`);
		}
		throw err;
	}
}

export interface CategoryFile {
	path: string;
	/** 文件名去掉 .md */
	fileSlug: string;
	raw: string;
	data: Record<string, unknown>;
	title: string;
}

/** 读取指定 commit 上的全部分类文件（frontmatter 不合法的跳过） */
export async function loadCategoryFilesAt(
	config: GitHubConfig,
	head: BranchHead,
): Promise<CategoryFile[]> {
	const entries = await listDirectoryAt(config, CATEGORIES_DIR, head.commitSha);
	const files = entries.filter(
		(entry) => entry.type === "file" && entry.name.endsWith(".md"),
	);
	const results = await Promise.all(
		files.map(async (entry) => {
			const raw = await readFileAt(config, entry.path, head.commitSha);
			if (raw === null) return null;
			let data: Record<string, unknown>;
			try {
				const parsed = readFrontmatter(raw);
				if (!parsed) return null;
				data = parsed.data;
			} catch {
				return null;
			}
			return {
				path: entry.path,
				fileSlug: entry.name.replace(/\.md$/, ""),
				raw,
				data,
				title: normalizeCategoryName(data.title),
			} satisfies CategoryFile;
		}),
	);
	return results
		.filter((file): file is CategoryFile => file !== null)
		.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * 按文章的 category 找分类文件（与构建端一致：title 去掉首尾空白后相等）。
 * 标题重复时构建会失败（src/utils/post-collection.ts），这里也拒绝处理，不猜用哪一个。
 */
export function findCategoryByTitle(
	categories: CategoryFile[],
	name: unknown,
): CategoryFile | undefined {
	const title = normalizeCategoryName(name);
	if (!title) return undefined;
	const matches = categories.filter((category) => category.title === title);
	if (matches.length > 1) {
		throw new BadRequestError(
			`${matches.map((m) => m.path).join(" 和 ")} 的标题都是「${title}」，请先改掉其中一个`,
		);
	}
	return matches[0];
}

/** 分类是否给文章设了保护（私密、非公开访问级别或加密）：改名、删除会让这些文章变成公开 */
export function categoryProtects(category: CategoryFile): boolean {
	const defaults = getCategoryPostDefaults(
		category.data as CategorySettingFields,
	);
	return (
		(defaults.visibility !== undefined && defaults.visibility !== "public") ||
		(defaults.accessLevel !== undefined && defaults.accessLevel !== "public") ||
		defaults.encrypted === true
	);
}

export interface PostSettingsView {
	slug: string;
	path: string;
	/** 文章的分类名（去掉首尾空白，没有分类为空串） */
	category: string;
	/** 分类文件路径；文章没有分类或分类文件不存在时为 null（此时只有全站默认值） */
	categoryFile: string | null;
	/** 文章自己写了的设置 */
	overrides: Partial<PostSettings>;
	/** 分类给的默认值 */
	categoryDefaults: Partial<PostSettings>;
	/** 最终生效的设置 */
	effective: PostSettings;
	/** 每一项的来源 */
	sources: Record<PostSettingKey, PostSettingSource>;
	/** 写了但不合法的项（构建会失败，需要修正） */
	invalid: InvalidPostSetting[];
	/** 正文的保护方式（与文章页一致） */
	protection: PostProtection;
	/** 能否出现在首页、归档、RSS 等聚合位置 */
	listed: boolean;
}

/** 计算一篇文章的设置视图 */
export function buildSettingsView(
	file: { slug: string; path: string },
	frontmatter: Record<string, unknown>,
	category: CategoryFile | undefined,
): PostSettingsView {
	const categoryData = category?.data as CategorySettingFields | undefined;
	const { settings, sources, invalid } = resolvePostSettings(
		frontmatter,
		categoryData,
	);
	const password =
		typeof frontmatter.password === "string" ? frontmatter.password : "";
	return {
		slug: file.slug,
		path: file.path,
		category: normalizeCategoryName(frontmatter.category),
		categoryFile: category?.path ?? null,
		overrides: getPostOverrides(frontmatter),
		categoryDefaults: getCategoryPostDefaults(categoryData),
		effective: settings,
		sources,
		invalid,
		protection: getPostProtection({ ...settings, password }),
		listed: isPubliclyListed(settings),
	};
}

/** 空白字符串与 null 同义：「跟随分类」（CMS 的下拉框就是这样存的） */
function isUnsetValue(value: unknown): boolean {
	return value === null || (typeof value === "string" && value.trim() === "");
}

/**
 * 校验「设置补丁」：只能是可继承的设置项，值为 null（或空字符串）表示删掉文章里的这一项（改为跟随分类）。
 * 返回可直接交给 editFrontmatter 的补丁；不合法时抛出 BadRequestError。
 */
export function validateSettingsPatch(
	settings: unknown,
): Record<PostSettingKey, unknown> {
	if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
		throw new BadRequestError("settings 必须是对象，例如 { \"comment\": false }");
	}
	const patch = {} as Record<PostSettingKey, unknown>;
	const errors: string[] = [];
	for (const [key, value] of Object.entries(settings as Record<string, unknown>)) {
		if (!isPostSettingKey(key)) {
			errors.push(
				`${key} 不是可继承的设置项（可用：${POST_SETTING_KEYS.join(", ")}）`,
			);
			continue;
		}
		if (isUnsetValue(value)) {
			patch[key] = null;
			continue;
		}
		const message = validatePostSetting(key, value);
		if (message) errors.push(message);
		else patch[key] = value;
	}
	if (errors.length) throw new BadRequestError(errors.join("；"));
	if (Object.keys(patch).length === 0) {
		throw new BadRequestError("settings 里没有要修改的项");
	}
	return patch;
}

const DATE_VALUE_RE =
	/^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})?)?$/;

type FieldCheck = (value: unknown) => boolean;
const isString = (v: unknown): v is string => typeof v === "string";
const isDate = (v: unknown): v is Date =>
	v instanceof Date && !Number.isNaN(v.getTime());
const isBoolean: FieldCheck = (v) => typeof v === "boolean";
const isStringArray: FieldCheck = (v) =>
	Array.isArray(v) && v.every((item) => typeof item === "string");
const isFiniteNumber = (v: unknown): boolean =>
	typeof v === "number" && Number.isFinite(v);
/** columnConfig：{ 栏目名: { order?: number, featured?: boolean, customTitle?: string } } */
/** YAML 的映射读出来是普通对象；Date（不加引号的日期）、数组也是 object，schema 不接受 */
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
	!!v &&
	typeof v === "object" &&
	(Object.getPrototypeOf(v) === Object.prototype ||
		Object.getPrototypeOf(v) === null);
const isColumnConfig: FieldCheck = (v) =>
	isPlainObject(v) &&
	Object.values(v).every((entry) => {
		if (!isPlainObject(entry)) return false;
		const { order, featured, customTitle } = entry as Record<string, unknown>;
		return (
			(order === undefined || isFiniteNumber(order)) &&
			(featured === undefined || typeof featured === "boolean") &&
			(customTitle === undefined || typeof customTitle === "string")
		);
	});

/**
 * 文章 frontmatter 中非继承字段的类型检查（对照 src/content.config.ts 的 posts schema）。
 * 写进仓库的值类型不对，整站构建都会失败，所以后台写入前先拦下来。
 */
const POST_FIELD_CHECKS: Record<
	string,
	{
		check: FieldCheck;
		expect: string;
		/** schema 要求必须有 */
		required?: boolean;
		/** schema 允许写成 null（其余字段写 null 会让构建失败） */
		nullable?: boolean;
	}
> = {
	title: { check: (v) => isString(v) && v.trim() !== "", expect: "非空字符串", required: true },
	published: {
		check: (v) => isString(v) && DATE_VALUE_RE.test(v),
		expect: "日期（YYYY-MM-DD）",
		required: true,
	},
	updated: {
		check: (v) => isString(v) && DATE_VALUE_RE.test(v),
		expect: "日期（YYYY-MM-DD）",
	},
	draft: { check: isBoolean, expect: "true 或 false" },
	pinned: { check: isBoolean, expect: "true 或 false" },
	description: { check: isString, expect: "字符串" },
	image: { check: isString, expect: "字符串" },
	tags: { check: isStringArray, expect: "字符串数组" },
	category: { check: isString, expect: "字符串", nullable: true },
	lang: { check: isString, expect: "字符串" },
	author: { check: isString, expect: "字符串" },
	sourceLink: { check: isString, expect: "字符串" },
	licenseName: { check: isString, expect: "字符串" },
	licenseUrl: { check: isString, expect: "字符串" },
	password: { check: isString, expect: "字符串" },
	passwordHint: { check: isString, expect: "字符串" },
	featuredLevel: {
		check: (v) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 5,
		expect: "0 到 5 的整数",
	},
	customOrder: { check: isFiniteNumber, expect: "数字", nullable: true },
	postLayout: {
		check: (v) => ["default", "wide", "fullscreen", "no-sidebar"].includes(v as string),
		expect: "default / wide / fullscreen / no-sidebar",
	},
	columns: { check: isStringArray, expect: "字符串数组" },
	columnConfig: {
		check: isColumnConfig,
		expect: "{ 栏目: { order?: 数字, featured?: true/false, customTitle?: 字符串 } }",
	},
	prevTitle: { check: isString, expect: "字符串" },
	prevSlug: { check: isString, expect: "字符串" },
	nextTitle: { check: isString, expect: "字符串" },
	nextSlug: { check: isString, expect: "字符串" },
};

/*
 * schema 对写作工具写出的值的两条放宽规则（src/content.config.ts 的 blankAsUnset、asText），
 * 这里照样放行，否则 CMS 存的文件后台改不了。tests/content-contract.test.mjs 核对两边一致。
 */

/** 空值（null、空白字符串）等于没写、构建时用默认值的字段 */
const BLANK_MEANS_UNSET: ReadonlySet<string> = new Set([
	"updated",
	"description",
	"image",
	"tags",
	"lang",
	"pinned",
	"author",
	"sourceLink",
	"licenseName",
	"licenseUrl",
	"passwordHint",
	"customOrder",
	"featuredLevel",
	"postLayout",
]);

/** 写成日期、数字或布尔值时构建会转成文字的字段（YAML 会把不加引号的 2024-01-01 读成日期） */
const TEXT_FIELDS: ReadonlySet<string> = new Set([
	"title",
	"description",
	"lang",
	"author",
	"sourceLink",
	"licenseName",
	"licenseUrl",
	"passwordHint",
]);

/** 与 content.config.ts 的 asText 相同 */
function toText(value: unknown): unknown {
	if (isDate(value)) {
		const iso = value.toISOString();
		return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso;
	}
	return typeof value === "number" || typeof value === "boolean"
		? String(value)
		: value;
}

/** 按构建时的放宽规则整理整篇 frontmatter：去掉等于没写的空值，把文字字段转成文字，标签去掉空项 */
function normalizeLikeBuild(
	data: Record<string, unknown>,
): Record<string, unknown> {
	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(data)) {
		if (BLANK_MEANS_UNSET.has(key) && isUnsetValue(value)) continue;
		if (TEXT_FIELDS.has(key)) result[key] = toText(value);
		else if (key === "tags" && Array.isArray(value)) {
			result[key] = value
				.map(toText)
				.filter((tag) => !(tag === undefined || isUnsetValue(tag)));
		} else result[key] = value;
	}
	return result;
}

/** slug 会被 Astro 当作文章 id，决定文章地址和加密密钥，重复时还会互相覆盖；后台不改它 */
const SLUG_MESSAGE = "slug 决定文章的地址和加密密钥，后台不支持新增或修改，请直接编辑文件";

/**
 * 校验通用的 frontmatter 补丁（update-frontmatter / batch-update / create 用）：
 * 可继承的设置按 post-settings 校验，其余已知字段做类型检查，必填字段不能删除。
 * 未知字段原样放行（schema 会忽略它们）。
 */
export function validateFrontmatterPatch(
	patch: unknown,
): Record<string, unknown> {
	if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
		throw new BadRequestError("frontmatter 必须是对象");
	}
	const result: Record<string, unknown> = {};
	const errors: string[] = [];
	for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
		result[key] = value;
		if (value === undefined) continue;
		if (key === "slug") {
			errors.push(SLUG_MESSAGE);
			continue;
		}
		if (isPostSettingKey(key)) {
			// 可继承设置的空值与 null 同义：删掉这一项，改为跟随分类
			if (isUnsetValue(value)) {
				result[key] = null;
				continue;
			}
			const message = validatePostSetting(key, value);
			if (message) errors.push(message);
			continue;
		}
		const rule = POST_FIELD_CHECKS[key];
		if (!rule) continue;
		if (value === null) {
			if (rule.required) errors.push(`${key} 是必填项，不能删除`);
			continue;
		}
		if (!rule.check(value)) errors.push(`${key} 应为${rule.expect}`);
	}
	if (errors.length) throw new BadRequestError(errors.join("；"));
	return result;
}

/**
 * 整篇 frontmatter 的检查（新建、整篇覆盖时用）：必填字段要在，已有字段类型要对。
 * data 是 js-yaml 解析的结果（与 Astro 一致）：日期字段必须已经被读成 Date，
 * 加了引号或格式不对（例如时间缺秒）的会是字符串，Astro 的 z.date() 会拒绝。
 * 先按构建时的放宽规则整理（normalizeLikeBuild）：可选字段的空值等于没写，文字字段可以是日期或数字；
 * 剩下写成空值（null）的字段只有 schema 允许 null 的才行（title、draft、password 等写成空值会让构建失败）。
 * @param previous 覆盖前文件的 frontmatter（新建时不传）：slug 不能新增或改变
 */
export function validateWholeFrontmatter(
	data: Record<string, unknown>,
	previous?: Record<string, unknown>,
): void {
	const fields = normalizeLikeBuild(data);
	const missing = Object.entries(POST_FIELD_CHECKS)
		.filter(([key, rule]) => rule.required && !(key in fields))
		.map(([key]) => key);
	if (missing.length) {
		throw new BadRequestError(`缺少必填字段：${missing.join(", ")}`);
	}
	if (JSON.stringify(data.slug) !== JSON.stringify(previous?.slug)) {
		throw new BadRequestError(SLUG_MESSAGE);
	}
	const nulls = Object.entries(fields)
		.filter(
			([key, value]) =>
				value === null &&
				!isPostSettingKey(key) &&
				key in POST_FIELD_CHECKS &&
				!POST_FIELD_CHECKS[key].nullable,
		)
		.map(([key]) => key);
	if (nulls.length) {
		throw new BadRequestError(`${nulls.join("、")} 不能写成空值`);
	}
	const notDates = DATE_FIELDS.filter(
		(key) =>
			fields[key] !== undefined && fields[key] !== null && !isDate(fields[key]),
	);
	if (notDates.length) {
		throw new BadRequestError(
			`${notDates.join("、")} 必须是不加引号的日期，例如 2024-01-01 或 2024-01-01T10:00:00+08:00`,
		);
	}
	validateFrontmatterPatch(
		Object.fromEntries(
			Object.entries(fields).filter(
				([key, value]) =>
					value !== null && key !== "slug" && !DATE_FIELDS.includes(key),
			),
		),
	);
}

const DATE_FIELDS: readonly string[] = ["published", "updated"];

/** 给前端渲染设置表单用的说明 */
export function getSettingsMeta(): {
	keys: readonly PostSettingKey[];
	specs: typeof POST_SETTING_SPECS;
	defaults: Readonly<PostSettings>;
	categoryFieldOf: Record<PostSettingKey, string>;
} {
	const categoryFieldOf = {} as Record<PostSettingKey, string>;
	for (const key of POST_SETTING_KEYS) {
		categoryFieldOf[key] = key === "hideFromHome" ? "showInHome（取反）" : key;
	}
	return {
		keys: POST_SETTING_KEYS,
		specs: POST_SETTING_SPECS,
		defaults: DEFAULT_POST_SETTINGS,
		categoryFieldOf,
	};
}
