/**
 * 类别管理 API：POST /api/admin/categories（鉴权由 _middleware.ts 统一处理）
 *
 * 操作: list / create / update / delete / reorder
 *
 * 数据源是仓库内 src/content/categories/<slug>.md —— 这是构建时的唯一事实来源
 * （Astro content collection + Sveltia categories collection）。改动通过 GitHub API
 * 提交到仓库，Pages 重新构建后生效。
 *
 * 分类同时是这一类文章的「总体设置」（规则见 src/utils/post-settings.ts）：
 * visibility、accessLevel、encrypted、encryptionId、hideFromArchive、hideFromSearch、
 * showInWidget、seoNoIndex、seoNoFollow、comment、syncToPublic，以及 showInHome
 * （对应文章 hideFromHome 的取反）。分类下没有单独设置这些项的文章都跟随分类，
 * 单独设置了的文章不受影响。值为 null 表示删掉分类上的这一项，改用全站默认值。
 * 为了与文章设置共用一套表单，也接受 hideFromHome，写入时换算成 showInHome。
 *
 * update 只修改请求里出现的字段，其他字段和注释原样保留。后台的分类管理
 * （CategoryManager.svelte）只发改动过的字段，并用顶层的 slug 定位文件；
 * 旧版会把整个分类对象发过来，其中不认识的字段（id、postCount 等）直接忽略。
 * 改名、删除带保护设置的分类要 confirm: true；去掉分类的保护时在返回的 message 里提醒。
 */

import {
	BadRequestError,
	CATEGORIES_DIR,
	type CategoryFile,
	categoryProtects,
	loadCategoryFilesAt,
	NotFoundError,
} from "../../_lib/content-files";
import type { Env } from "../../_lib/env";
import { getGitHubConfig, type GitHubConfig } from "../../_lib/github";
import {
	commitFiles,
	type FileChange,
	GitHubConflictError,
	getBranchHead,
	readFileAt,
} from "../../_lib/github-commit";
import { error, ok } from "../../_lib/response";
import {
	editFrontmatter,
	FrontmatterEditError,
	isYamlTimestamp,
	stringifyFrontmatter,
} from "../../../src/utils/frontmatter-edit";
import {
	getCategoryPostDefaults,
	normalizeCategoryName,
	type PostSettingKey,
	validatePostSetting,
} from "../../../src/utils/post-settings";

const REBUILD_HINT = "已提交到仓库，站点重新构建后生效（约 2-3 分钟）";

/** 分类上可以设置的文章默认值（字段名与文章相同；首页一项用 showInHome） */
const POST_DEFAULT_FIELDS: readonly Exclude<PostSettingKey, "hideFromHome">[] = [
	"visibility",
	"accessLevel",
	"encrypted",
	"encryptionId",
	"hideFromArchive",
	"hideFromSearch",
	"showInWidget",
	"seoNoIndex",
	"seoNoFollow",
	"comment",
	"syncToPublic",
];

type CategoryInput = Record<string, unknown>;

interface CategoryRequest {
	token?: string;
	action: string;
	category?: CategoryInput;
	/** 定位分类：title（后台的 id 就是 title） */
	categoryId?: string;
	/** 定位分类：文件名（不含 .md），优先于 categoryId */
	slug?: string;
	categories?: CategoryInput[];
	/** 确认改名或删除一个带保护设置的分类（其下跟随分类的文章会变成公开） */
	confirm?: boolean;
}

class ConfigError extends Error {
	override name = "ConfigError";
}

function requireConfig(env: Env): GitHubConfig {
	const config = getGitHubConfig(env);
	if (!config) {
		throw new ConfigError(
			"未配置 GITHUB_PAT，无法写入仓库；请在 Dashboard 配置后重试",
		);
	}
	return config;
}

/** 分类文件名（不含 .md）：只允许字母（含中文）、数字、下划线和连字符 */
function assertFileSlug(slug: unknown): string {
	if (typeof slug !== "string") throw new BadRequestError("缺少分类标识（slug）");
	const trimmed = slug.trim();
	if (!/^[\p{L}\p{N}_-]+$/u.test(trimmed)) {
		throw new BadRequestError(
			`分类标识只能包含字母、数字、下划线和连字符：${slug}`,
		);
	}
	return trimmed;
}

/** 改名或删除一个带保护设置的分类前必须确认 */
function protectedCategoryError(file: CategoryFile, what: string): Response {
	return error(
		`分类「${file.title}」设置了私密、非公开访问级别或加密，${what}后，` +
			"所有跟随这个分类的文章（包括后台改不到的日记子模块）在下次构建后会变成公开的明文文章。" +
			"请先把这些文章改到别的受保护分类，或在文章里写上自己的保护设置；确认要这样做请带上 confirm: true",
		409,
	);
}

/**
 * 把请求里的分类字段换算成 frontmatter 补丁（只含请求里出现的字段，null 表示删除）。
 * @param creating 新建时 title、description 必须给
 */
function toFrontmatterPatch(
	input: CategoryInput,
	creating: boolean,
): Record<string, unknown> {
	const patch: Record<string, unknown> = {};
	const errors: string[] = [];
	const has = (key: string) => Object.hasOwn(input, key) && input[key] !== undefined;

	if (has("name") || creating) {
		const name = normalizeCategoryName(input.name);
		if (!name) errors.push("分类名称不能为空");
		// CMS 给文章选分类时，分类名不加引号写进文章：日期样式的名称会被读成日期，文章就对不上这个分类了
		else if (isYamlTimestamp(name)) {
			errors.push("分类名称不能是日期格式（例如 2024-01-01）");
		} else patch.title = name;
	}
	if (has("description") || creating) {
		const description = input.description ?? "";
		if (typeof description !== "string") errors.push("description 应为字符串");
		else patch.description = description;
	}
	if (has("slug")) {
		if (input.slug === null || input.slug === "") patch.slug = null;
		else if (typeof input.slug !== "string") errors.push("slug 应为字符串");
		else patch.slug = input.slug.trim();
	}
	if (has("order")) {
		if (typeof input.order !== "number" || !Number.isFinite(input.order)) {
			errors.push("order 应为数字");
		} else patch.order = input.order;
	}
	for (const key of ["icon", "color", "customLink"] as const) {
		if (!has(key)) continue;
		const value = input[key];
		if (value === null || value === "") patch[key] = null;
		else if (typeof value !== "string") errors.push(`${key} 应为字符串`);
		else patch[key] = value;
	}
	if (has("showInNavbar")) {
		if (typeof input.showInNavbar !== "boolean") {
			errors.push("showInNavbar 只能是 true 或 false");
		} else patch.showInNavbar = input.showInNavbar;
	}

	// 首页：showInHome，或与文章同名的 hideFromHome（取反）
	if (has("showInHome")) {
		if (input.showInHome === null) patch.showInHome = null;
		else if (typeof input.showInHome !== "boolean") {
			errors.push("showInHome 只能是 true 或 false");
		} else patch.showInHome = input.showInHome;
	}
	if (has("hideFromHome")) {
		const hide = input.hideFromHome;
		const showInHome = hide === null ? null : typeof hide === "boolean" ? !hide : undefined;
		if (showInHome === undefined) errors.push("hideFromHome 只能是 true 或 false");
		else if (has("showInHome") && patch.showInHome !== showInHome) {
			errors.push("showInHome 与 hideFromHome 相互矛盾");
		} else patch.showInHome = showInHome;
	}

	// 文章默认设置
	for (const key of POST_DEFAULT_FIELDS) {
		if (!has(key)) continue;
		const value = input[key];
		if (value === null || value === "") {
			patch[key] = null;
			continue;
		}
		const message = validatePostSetting(key, value);
		if (message) errors.push(message);
		else patch[key] = value;
	}

	if (errors.length) throw new BadRequestError(errors.join("；"));
	return patch;
}

/** 返回给前端的分类：原有字段（带默认值）+ 分类上写了的文章默认设置 + 汇总的 postDefaults */
function toCategoryView(file: CategoryFile): Record<string, unknown> {
	const { data } = file;
	const view: Record<string, unknown> = {
		id: file.title || file.fileSlug,
		name: file.title || file.fileSlug,
		slug: typeof data.slug === "string" && data.slug ? data.slug : file.fileSlug,
		file: file.path,
		description: typeof data.description === "string" ? data.description : "",
		order: typeof data.order === "number" ? data.order : 99,
		icon: typeof data.icon === "string" ? data.icon : "material-symbols:folder",
		color: typeof data.color === "string" ? data.color : "#3b82f6",
		showInHome: data.showInHome !== false,
		showInNavbar: data.showInNavbar === true,
		syncToPublic: data.syncToPublic === true,
		encrypted: data.encrypted === true,
		customLink: typeof data.customLink === "string" ? data.customLink : undefined,
		/** 分类给文章的默认设置（只含分类上写了的项；hideFromHome 由 showInHome 换算） */
		postDefaults: getCategoryPostDefaults(data),
	};
	for (const key of POST_DEFAULT_FIELDS) {
		if (!(key in view) && data[key] !== undefined && data[key] !== null) {
			view[key] = data[key];
		}
	}
	return view;
}

/** 定位分类文件：先按文件名（slug），再按 title / frontmatter 里的 slug */
function findCategory(
	categories: CategoryFile[],
	idOrTitle: unknown,
	slug: unknown,
): CategoryFile | undefined {
	const bySlug = typeof slug === "string" && slug.trim() ? slug.trim() : undefined;
	if (bySlug) {
		const found = categories.find(
			(file) => file.fileSlug === bySlug || file.data.slug === bySlug,
		);
		if (found) return found;
	}
	const key = normalizeCategoryName(idOrTitle);
	if (!key) return undefined;
	return categories.find(
		(file) => file.title === key || file.fileSlug === key || file.data.slug === key,
	);
}

function renderCategoryFile(frontmatter: Record<string, unknown>): string {
	try {
		return stringifyFrontmatter(frontmatter);
	} catch (err) {
		if (err instanceof FrontmatterEditError) throw new BadRequestError(err.message);
		throw err;
	}
}

function applyPatch(file: CategoryFile, patch: Record<string, unknown>): string {
	try {
		return editFrontmatter(file.raw, patch);
	} catch (err) {
		if (err instanceof FrontmatterEditError) {
			throw new BadRequestError(`${file.path}：${err.message}`);
		}
		throw err;
	}
}

async function handle(body: CategoryRequest, env: Env): Promise<Response> {
	const config = requireConfig(env);

	switch (body.action) {
		case "list": {
			const head = await getBranchHead(config);
			const files = await loadCategoryFilesAt(config, head);
			const list = files
				.map(toCategoryView)
				.sort((a, b) => (a.order as number) - (b.order as number));
			return ok(list);
		}

		case "create": {
			if (!body.category) return error("缺少类别数据");
			const patch = toFrontmatterPatch(body.category, true);
			const slug = assertFileSlug(
				body.category.slug ||
					body.category.id ||
					String(patch.title).toLowerCase().replace(/\s+/g, "-"),
			);
			const path = `${CATEGORIES_DIR}/${slug}.md`;

			const head = await getBranchHead(config);
			if ((await readFileAt(config, path, head.commitSha)) !== null) {
				return error(`分类文件 ${slug}.md 已存在`, 409);
			}
			const existing = await loadCategoryFilesAt(config, head);
			if (existing.some((file) => file.title === patch.title)) {
				return error(`已经有名为「${patch.title}」的分类`, 409);
			}

			// 字段顺序与 Sveltia 的分类表单一致：基本信息在前，文章默认设置在后
			const frontmatter: Record<string, unknown> = {
				title: patch.title,
				slug,
				description: patch.description,
				order: patch.order ?? 99,
				icon: patch.icon ?? "material-symbols:folder",
				color: patch.color ?? "#3b82f6",
			};
			for (const key of [
				"showInNavbar",
				"customLink",
				"showInHome",
				...POST_DEFAULT_FIELDS,
			]) {
				if (patch[key] !== undefined && patch[key] !== null) {
					frontmatter[key] = patch[key];
				}
			}
			const { commitSha } = await commitFiles(
				config,
				head,
				[{ path, content: renderCategoryFile(frontmatter) }],
				`chore(admin): 新建分类 ${patch.title}`,
			);
			return ok({ ...frontmatter, file: path, commitSha }, `分类已创建，${REBUILD_HINT}`);
		}

		case "update": {
			if (!body.category || !body.categoryId) return error("缺少类别数据或 ID");
			const patch = toFrontmatterPatch(body.category, false);

			const head = await getBranchHead(config);
			const categories = await loadCategoryFilesAt(config, head);
			const file = findCategory(
				categories,
				body.categoryId,
				body.slug ?? body.category.slug,
			);
			if (!file) return error(`未找到分类 "${body.categoryId}" 的文件`, 404);

			// 旧版后台会把 slug 原样带回来：与文件现有的标识相同就不改
			if (patch.slug === ((file.data.slug as string | undefined) ?? file.fileSlug)) {
				delete patch.slug;
			}

			const renamed =
				typeof patch.title === "string" && patch.title !== file.title
					? { from: file.title, to: patch.title }
					: null;
			if (renamed && categories.some((c) => c !== file && c.title === renamed.to)) {
				return error(`已经有名为「${renamed.to}」的分类`, 409);
			}
			if (renamed && categoryProtects(file) && body.confirm !== true) {
				return protectedCategoryError(file, "改名");
			}

			const updated = applyPatch(file, patch);
			if (updated === file.raw) {
				return ok({ ...toCategoryView(file), changed: false }, "分类没有变化");
			}
			const { commitSha } = await commitFiles(
				config,
				head,
				[{ path: file.path, content: updated }],
				`chore(admin): 更新分类 ${renamed ? renamed.to : file.title}`,
			);
			const updatedFile: CategoryFile = {
				...file,
				raw: updated,
				data: { ...file.data, ...patch },
				title: renamed ? renamed.to : file.title,
			};
			const view = toCategoryView(updatedFile);
			const unprotectHint =
				categoryProtects(file) && !categoryProtects(updatedFile)
					? "。注意：这个分类不再设置私密、非公开访问级别或加密，" +
						"其中跟随分类的文章会在下次构建后变成公开的明文文章"
					: "";
			const renameHint = renamed
				? `。注意：分类名从「${renamed.from}」改成了「${renamed.to}」，文章是按名称引用分类的，` +
					"仍写着旧名称的文章不会自动改过来，也就不再继承这个分类的设置"
				: "";
			return ok(
				{ ...view, changed: true, commitSha, renamed },
				`分类已更新，${REBUILD_HINT}${unprotectHint}${renameHint}`,
			);
		}

		case "delete": {
			if (!body.categoryId && !body.slug) return error("缺少类别 ID");
			const head = await getBranchHead(config);
			const categories = await loadCategoryFilesAt(config, head);
			const file = findCategory(categories, body.categoryId, body.slug);
			if (!file) return error(`未找到分类 "${body.categoryId}" 的文件`, 404);
			if (categoryProtects(file) && body.confirm !== true) {
				return protectedCategoryError(file, "删除");
			}

			const { commitSha } = await commitFiles(
				config,
				head,
				[{ path: file.path, content: null }],
				`chore(admin): 删除分类 ${file.title}`,
			);
			return ok(
				{ commitSha },
				`分类已删除，${REBUILD_HINT}。该分类下的文章不再继承它的设置`,
			);
		}

		case "reorder": {
			if (!body.categories?.length) return error("缺少类别列表");
			const head = await getBranchHead(config);
			const categories = await loadCategoryFilesAt(config, head);

			const changes: FileChange[] = [];
			const seen = new Set<string>();
			body.categories.forEach((input, index) => {
				const file = findCategory(categories, input.id ?? input.name, input.slug);
				if (!file || seen.has(file.path)) return;
				seen.add(file.path);
				const updated = applyPatch(file, { order: index });
				if (updated !== file.raw) changes.push({ path: file.path, content: updated });
			});

			if (changes.length === 0) return ok(body.categories, "顺序没有变化");
			const { commitSha } = await commitFiles(
				config,
				head,
				changes,
				"chore(admin): 调整分类顺序",
			);
			return ok(body.categories, `顺序已保存（${commitSha.slice(0, 7)}），${REBUILD_HINT}`);
		}

		default:
			return error(`未知操作: ${body.action}`);
	}
}

export const onRequestPost: PagesFunction<Env> = async (context) => {
	let body: CategoryRequest;
	try {
		body = (await context.request.json()) as CategoryRequest;
	} catch {
		return error("请求体不是合法的 JSON");
	}

	try {
		return await handle(body, context.env);
	} catch (err) {
		if (err instanceof BadRequestError) return error(err.message, 400);
		if (err instanceof NotFoundError) return error(err.message, 404);
		if (err instanceof GitHubConflictError) return error(err.message, 409);
		if (err instanceof ConfigError) return error(err.message, 500);
		console.error("[categories] GitHub 操作失败:", err);
		// 不用 502：生产环境里 Cloudflare 会把 Pages Function 返回的 502/504 响应体换成它自己的错误页，
		// 前端就看不到原因了（tests/kanban-chat.test.mjs 记录过同样的问题）
		return error(
			`写入仓库失败：${err instanceof Error ? err.message : "未知错误"}`,
			500,
		);
	}
};
