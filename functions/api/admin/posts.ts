/**
 * 文章管理 API：POST /api/admin/posts（鉴权由 _middleware.ts 统一处理）
 *
 * 文章设置的继承（src/utils/post-settings.ts）：可见性、加密、首页/归档/搜索隐藏、评论、
 * SEO、同步到公开仓库等设置，文章自己写了用文章的，没写跟随所属分类
 * （src/content/categories/*.md，按 title 匹配），分类也没写就用全站默认值。
 * 快速管理改分类（/api/admin/categories），精细管理改单篇文章（本接口的 set-settings）。
 *
 * 操作（body.action）：
 * - list：按条件筛选前端传入的文章列表（不读仓库）
 * - get：读取文章原文和 frontmatter
 * - create / update / delete：新建、整篇覆盖、删除文章
 * - update-frontmatter：修改 frontmatter 的若干字段，值为 null 表示删除该字段
 * - batch-update：对多篇文章做同样的 frontmatter 修改
 * - settings-meta：可继承设置的清单、取值范围和全站默认值
 * - get-settings：一篇文章的设置视图——自己覆盖了哪些、分类给了哪些、最终生效值和每项来源
 * - set-settings：修改一篇文章的设置，值为 null 表示删掉覆盖、改为跟随分类
 * - batch-set-settings：对多篇文章做同样的设置修改，
 *   例如 { slugs: 某分类下的全部文章, settings: { hideFromSearch: null } } 让它们都跟随分类
 *
 * 文章用 slug（entry.id，例如 tutorials/guide）或 path（src/content/posts/xxx.md）定位；
 * 批量操作的 slugs 里两种写法都可以。
 *
 * 写操作的共同约定：
 * - 只改动目标字段，其余内容（顺序、注释、正文）原样保留（src/utils/frontmatter-edit.ts）；
 * - 写入前校验取值，值写错会让整站构建失败；
 * - 一次请求只产生一个 commit（批量也一样），Pages 只重新构建一次；
 * - 读写之间仓库有了别的提交时返回 409，不会覆盖别人的修改；
 * - 内容没有变化时不提交，返回 changed: false。
 */

import {
	BadRequestError,
	buildSettingsView,
	type CategoryFile,
	findCategoryByTitle,
	getSettingsMeta,
	loadCategoryFilesAt,
	NotFoundError,
	normalizePostPath,
	normalizePostSlug,
	POSTS_DIR,
	type PostTarget,
	parsePostFrontmatter,
	postPathCandidates,
	readPostAt,
	validateFrontmatterPatch,
	validateSettingsPatch,
	validateWholeFrontmatter,
} from "../../_lib/content-files";
import type { Env } from "../../_lib/env";
import { getGitHubConfig, type GitHubConfig, triggerDeploy } from "../../_lib/github";
import {
	type BranchHead,
	commitFiles,
	type FileChange,
	GitHubConflictError,
	getBranchHead,
	readFileAt,
} from "../../_lib/github-commit";
import { error, ok } from "../../_lib/response";
import {
	editFrontmatterWithData,
	FrontmatterEditError,
	readFrontmatter,
	stringifyFrontmatter,
} from "../../../src/utils/frontmatter-edit";

// ── 类型定义 ──────────────────────────────────────────────

interface PostListItem {
	slug: string;
	title: string;
	published: string;
	updated?: string;
	category?: string;
	tags: string[];
	encrypted: boolean;
	draft: boolean;
	visibility: "public" | "unlisted" | "private";
	hideFromHome: boolean;
	featuredLevel: number;
	series?: string;
}

interface PostAPIRequest {
	token?: string;
	action: string;
	// list
	posts?: PostListItem[];
	filters?: Record<string, unknown>;
	// 单篇：slug 或 path
	slug?: string;
	path?: string;
	// 批量：每项是 slug 或 path
	slugs?: string[];
	// create / update
	content?: string;
	/** update：get 时拿到的 contentHash；给了就检查文件在这期间没被改过 */
	baseContentHash?: string;
	frontmatter?: Record<string, unknown>;
	// set-settings / batch-set-settings
	settings?: Record<string, unknown>;
	// batch-update
	batchUpdate?: {
		slugs: string[];
		updates: Record<string, unknown>;
	};
	// 写入后是否额外触发 Deploy Hook（push 到 main 本身就会触发 Pages 构建）
	triggerDeploy?: boolean;
}

/**
 * 批量操作一次最多处理的文章数。子请求预算（Workers 免费计划每次 50 个）：
 * 中间件验证遗留 GitHub token 最多 1 个 + 读分支 2 个 + 每篇最多 2 个（用 slug 时先试 .md 再试 .mdx，
 * 用 path 时 1 个）+ 列分类目录 1 个 + 每个分类文件 1 个 + 提交 3 个 + Deploy Hook 1 个。
 * 12 篇时，分类文件不超过 16 个都在预算内。CPU 时间（免费计划每次 10ms）也随篇数增长，不要随意调大。
 */
const MAX_BATCH_POSTS = 12;

// ── 筛选文章（list） ──────────────────────────────────────

function filterPosts(
	posts: PostListItem[],
	filters?: Record<string, unknown>,
): PostListItem[] {
	if (!filters) return posts;

	let result = posts;

	if (filters.search && typeof filters.search === "string") {
		const query = filters.search.toLowerCase();
		result = result.filter(
			(p) =>
				p.title.toLowerCase().includes(query) ||
				p.slug.toLowerCase().includes(query) ||
				p.category?.toLowerCase().includes(query) ||
				p.tags.some((tag) => tag.toLowerCase().includes(query)),
		);
	}

	if (filters.category && typeof filters.category === "string") {
		result = result.filter((p) => p.category === filters.category);
	}

	if (Array.isArray(filters.tags) && filters.tags.length > 0) {
		result = result.filter((p) =>
			(filters.tags as string[]).some((tag) => p.tags.includes(tag)),
		);
	}

	if (typeof filters.encrypted === "boolean") {
		result = result.filter((p) => p.encrypted === filters.encrypted);
	}

	if (typeof filters.draft === "boolean") {
		result = result.filter((p) => p.draft === filters.draft);
	}

	if (filters.visibility && typeof filters.visibility === "string") {
		result = result.filter((p) => p.visibility === filters.visibility);
	}

	if (typeof filters.hideFromHome === "boolean") {
		result = result.filter((p) => p.hideFromHome === filters.hideFromHome);
	}

	if (filters.series && typeof filters.series === "string") {
		result = result.filter((p) => p.series === filters.series);
	}

	return result;
}

// ── 工具 ──────────────────────────────────────────────────

class ConfigError extends Error {
	override name = "ConfigError";
}

function requireConfig(env: Env): GitHubConfig {
	const config = getGitHubConfig(env);
	if (!config) {
		throw new ConfigError("未配置 GITHUB_PAT，无法读写仓库；请在 Dashboard 配置后重试");
	}
	return config;
}


/** 批量参数里的一项：src/content/posts/ 开头的当作路径，否则当作 slug */
function toTarget(item: unknown): PostTarget {
	if (typeof item === "string" && item.startsWith(`${POSTS_DIR}/`)) {
		return { path: item };
	}
	return { slug: item };
}

function requireBatch(items: unknown): unknown[] {
	if (!Array.isArray(items) || items.length === 0) {
		throw new BadRequestError("缺少要处理的文章列表（slugs）");
	}
	if (items.length > MAX_BATCH_POSTS) {
		throw new BadRequestError(
			`一次最多处理 ${MAX_BATCH_POSTS} 篇文章（Cloudflare 免费计划的子请求上限），请分批提交`,
		);
	}
	return items;
}

/**
 * 整篇内容的检查：必须有 frontmatter，字段类型正确，日期不能加引号；返回解析出的 frontmatter。
 * @param previous 覆盖前的 frontmatter（新建时不传），用来确认 slug 没有被新增或修改
 */
function validateWholeContent(
	path: string,
	content: unknown,
	previous?: Record<string, unknown>,
): { content: string; frontmatter: Record<string, unknown> } {
	if (typeof content !== "string" || content.trim() === "") {
		throw new BadRequestError("缺少文章内容");
	}
	const parsed = (() => {
		try {
			return readFrontmatter(content);
		} catch (err) {
			throw new BadRequestError(
				`${path}：${err instanceof Error ? err.message : String(err)}`,
			);
		}
	})();
	if (!parsed) throw new BadRequestError(`${path} 缺少 frontmatter`);
	validateWholeFrontmatter(parsed.data, previous);
	return { content, frontmatter: parsed.data };
}

async function maybeDeploy(env: Env, body: PostAPIRequest): Promise<boolean> {
	if (body.triggerDeploy && env.DEPLOY_HOOK_URL) {
		await triggerDeploy(env.DEPLOY_HOOK_URL);
		return true;
	}
	return false;
}

/** 文件内容的 SHA-256（十六进制），供整篇覆盖时检查文件是否被别人改过 */
async function contentHash(text: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(text),
	);
	return Array.from(new Uint8Array(digest), (b) =>
		b.toString(16).padStart(2, "0"),
	).join("");
}

function describeKeys(patch: Record<string, unknown>): string {
	return Object.keys(patch).join("、");
}

/** 读一篇文章并套用 frontmatter 补丁；内容不变时 change 为 null */
async function preparePatch(
	config: GitHubConfig,
	head: BranchHead,
	target: PostTarget,
	patch: Record<string, unknown>,
): Promise<{
	slug: string;
	path: string;
	previous: Record<string, unknown>;
	frontmatter: Record<string, unknown>;
	change: FileChange | null;
}> {
	const file = await readPostAt(config, head, target);
	// 每个文件只解析两次（改前、改后），Workers 免费计划的 CPU 时间很紧
	let edited: ReturnType<typeof editFrontmatterWithData>;
	try {
		edited = editFrontmatterWithData(file.raw, patch);
	} catch (err) {
		if (err instanceof FrontmatterEditError) {
			throw new BadRequestError(`${file.path}：${err.message}`);
		}
		throw err;
	}
	return {
		slug: file.slug,
		path: file.path,
		previous: edited.before,
		frontmatter: edited.after,
		change:
			edited.content === file.raw
				? null
				: { path: file.path, content: edited.content },
	};
}

/** 「这次修改让文章变公开了」的提示 */
function describeLoosened(change: ReturnType<typeof protectionChange>): string {
	const label = (s: { protection: string; listed: boolean }) =>
		`${s.protection}${s.listed ? "、公开列出" : "、不公开列出"}`;
	return `。注意：这篇文章从「${label(change.before)}」变成了「${label(change.after)}」`;
}

/** 修改前后的保护方式和是否公开列出，方便前端提示「这次修改让文章变公开了」 */
function protectionChange(
	prepared: { slug: string; path: string; previous: Record<string, unknown>; frontmatter: Record<string, unknown> },
	categories: CategoryFile[],
): {
	before: { protection: string; listed: boolean };
	after: { protection: string; listed: boolean };
	loosened: boolean;
} {
	const rank: Record<string, number> = {
		none: 0,
		"inline-password": 1,
		"kv-password": 2,
		login: 3,
	};
	const view = (frontmatter: Record<string, unknown>) => {
		const v = buildSettingsView(
			prepared,
			frontmatter,
			findCategoryByTitle(categories, frontmatter.category),
		);
		return { protection: v.protection, listed: v.listed };
	};
	const before = view(prepared.previous);
	const after = view(prepared.frontmatter);
	return {
		before,
		after,
		loosened:
			rank[after.protection] < rank[before.protection] ||
			(after.listed && !before.listed),
	};
}

// ── 各操作 ────────────────────────────────────────────────

async function handle(body: PostAPIRequest, env: Env): Promise<Response> {
	switch (body.action) {
		case "list": {
			if (!body.posts) {
				return error("缺少文章数据");
			}
			const filtered = filterPosts(body.posts, body.filters);
			return ok({
				posts: filtered,
				total: filtered.length,
				filters: body.filters,
			});
		}

		case "settings-meta":
			return ok(getSettingsMeta());

		case "get": {
			const config = requireConfig(env);
			const head = await getBranchHead(config);
			const file = await readPostAt(config, head, body);
			let frontmatter: Record<string, unknown> | null = null;
			let parseError: string | undefined;
			try {
				frontmatter = parsePostFrontmatter(file);
			} catch (err) {
				parseError = err instanceof Error ? err.message : String(err);
			}
			const parts = readFrontmatterSafe(file.raw);
			return ok({
				slug: file.slug,
				path: file.path,
				content: file.raw,
				contentHash: await contentHash(file.raw),
				frontmatter,
				body: parts?.parts.body ?? file.raw,
				...(parseError ? { parseError } : {}),
			});
		}

		case "create": {
			const config = requireConfig(env);
			const slug = normalizePostSlug(body.slug);
			const path = body.path ? normalizePostPath(body.path) : `${POSTS_DIR}/${slug}.md`;

			let content: string;
			if (body.content) {
				content = body.content;
			} else if (body.frontmatter) {
				const frontmatter = validateFrontmatterPatch({
					title: slug,
					published: new Date().toISOString().split("T")[0],
					draft: true,
					description: "",
					tags: [],
					category: "",
					...body.frontmatter,
				});
				try {
					content = `${stringifyFrontmatter(frontmatter)}\n`;
				} catch (err) {
					if (err instanceof FrontmatterEditError) {
						throw new BadRequestError(err.message);
					}
					throw err;
				}
			} else {
				return error("缺少文章内容或 frontmatter");
			}
			validateWholeContent(path, content);

			const head = await getBranchHead(config);
			for (const candidate of new Set([path, ...postPathCandidates(slug)])) {
				if ((await readFileAt(config, candidate, head.commitSha)) !== null) {
					return error(`文章 ${candidate} 已存在，请换一个 slug 或用 update`, 409);
				}
			}
			const { commitSha } = await commitFiles(
				config,
				head,
				[{ path, content }],
				`feat(admin): 新建文章 ${slug}`,
			);
			const deployed = await maybeDeploy(env, body);
			return ok(
				{ slug, path, commitSha },
				`文章创建成功${deployed ? "，部署已触发" : ""}`,
			);
		}

		case "update": {
			const config = requireConfig(env);
			// 整篇覆盖必须带上 get 时拿到的 contentHash：否则在打开和保存之间别人做的修改
			// （包括把文章改成私密、加密）会被这份旧内容悄悄覆盖掉
			if (typeof body.baseContentHash !== "string" || !body.baseContentHash) {
				return error("缺少 baseContentHash（先用 get 读取文章，原样带回其中的 contentHash）");
			}
			const head = await getBranchHead(config);
			const [file, categories] = await Promise.all([
				readPostAt(config, head, body),
				loadCategoryFilesAt(config, head),
			]);
			if (body.baseContentHash !== (await contentHash(file.raw))) {
				return error(
					"文章在你打开之后被修改过，为避免覆盖别人的修改，本次没有写入，请重新打开后再改",
					409,
				);
			}
			const previous = parsePostFrontmatter(file);
			const { content, frontmatter } = validateWholeContent(
				file.path,
				body.content,
				previous,
			);
			if (content === file.raw) {
				return ok({ slug: file.slug, path: file.path, changed: false }, "内容没有变化");
			}
			const change = protectionChange(
				{ slug: file.slug, path: file.path, previous, frontmatter },
				categories,
			);
			const { commitSha } = await commitFiles(
				config,
				head,
				[{ path: file.path, content }],
				`chore(admin): 更新文章 ${file.slug}`,
			);
			const deployed = await maybeDeploy(env, body);
			return ok(
				{
					slug: file.slug,
					path: file.path,
					commitSha,
					changed: true,
					protectionChange: change,
				},
				"文章更新成功" +
					(change.loosened ? describeLoosened(change) : "") +
					(deployed ? "，部署已触发" : ""),
			);
		}

		case "delete": {
			const config = requireConfig(env);
			const head = await getBranchHead(config);
			const file = await readPostAt(config, head, body);
			const { commitSha } = await commitFiles(
				config,
				head,
				[{ path: file.path, content: null }],
				`chore(admin): 删除文章 ${file.slug}`,
			);
			const deployed = await maybeDeploy(env, body);
			return ok(
				{ slug: file.slug, path: file.path, commitSha },
				`文章删除成功${deployed ? "，部署已触发" : ""}`,
			);
		}

		case "update-frontmatter": {
			const config = requireConfig(env);
			const patch = validateFrontmatterPatch(body.frontmatter);
			const head = await getBranchHead(config);
			const prepared = await preparePatch(config, head, body, patch);
			if (!prepared.change) {
				return ok(
					{ slug: prepared.slug, path: prepared.path, changed: false },
					"frontmatter 没有变化",
				);
			}
			const { commitSha } = await commitFiles(
				config,
				head,
				[prepared.change],
				`chore(admin): 更新文章 ${prepared.slug} 的 ${describeKeys(patch)}`,
			);
			const deployed = await maybeDeploy(env, body);
			return ok(
				{
					slug: prepared.slug,
					path: prepared.path,
					commitSha,
					changed: true,
					updatedFields: Object.keys(patch),
				},
				`Frontmatter 更新成功${deployed ? "，部署已触发" : ""}`,
			);
		}

		case "batch-update":
		case "batch-set-settings": {
			const config = requireConfig(env);
			const isSettings = body.action === "batch-set-settings";
			const items = requireBatch(
				isSettings ? body.slugs : body.batchUpdate?.slugs,
			);
			const patch = isSettings
				? validateSettingsPatch(body.settings)
				: validateFrontmatterPatch(body.batchUpdate?.updates);

			const head = await getBranchHead(config);
			// 设置类修改要报告每篇文章修改前后的保护方式，需要分类
			const categories = isSettings ? await loadCategoryFilesAt(config, head) : [];
			const changes: FileChange[] = [];
			const results: Array<{
				slug: string;
				path?: string;
				success: boolean;
				changed?: boolean;
				protection?: ReturnType<typeof protectionChange>;
				error?: string;
			}> = [];

			for (const item of items) {
				try {
					const prepared = await preparePatch(config, head, toTarget(item), patch);
					// 先算完所有可能出错的检查，整篇成功了才把改动放进这次提交
					const protection = isSettings
						? protectionChange(prepared, categories)
						: undefined;
					if (prepared.change) changes.push(prepared.change);
					results.push({
						slug: prepared.slug,
						path: prepared.path,
						success: true,
						changed: prepared.change !== null,
						...(protection ? { protection } : {}),
					});
				} catch (err) {
					if (!(err instanceof BadRequestError || err instanceof NotFoundError)) {
						throw err;
					}
					results.push({ slug: String(item), success: false, error: err.message });
				}
			}

			let commitSha: string | undefined;
			if (changes.length > 0) {
				({ commitSha } = await commitFiles(
					config,
					head,
					changes,
					`chore(admin): 批量修改 ${changes.length} 篇文章的 ${describeKeys(patch)}`,
				));
			}
			const deployed = changes.length > 0 && (await maybeDeploy(env, body));
			const succeeded = results.filter((r) => r.success).length;
			const failed = results.length - succeeded;
			const loosened = results.filter((r) => r.changed && r.protection?.loosened);
			return ok(
				{ results, succeeded, failed, changed: changes.length, commitSha },
				`批量修改完成：${succeeded} 成功（${changes.length} 篇有变化）, ${failed} 失败` +
					(loosened.length
						? `。注意：${loosened.map((r) => r.slug).join("、")} 因此变得更公开了`
						: "") +
					(deployed ? "，部署已触发" : ""),
			);
		}

		case "get-settings": {
			const config = requireConfig(env);
			const head = await getBranchHead(config);
			const [file, categories] = await Promise.all([
				readPostAt(config, head, body),
				loadCategoryFilesAt(config, head),
			]);
			const frontmatter = parsePostFrontmatter(file);
			const category = findCategoryByTitle(categories, frontmatter.category);
			return ok(buildSettingsView(file, frontmatter, category));
		}

		case "set-settings": {
			const config = requireConfig(env);
			const patch = validateSettingsPatch(body.settings);
			const head = await getBranchHead(config);
			const [prepared, categories] = await Promise.all([
				preparePatch(config, head, body, patch),
				loadCategoryFilesAt(config, head),
			]);
			const category = findCategoryByTitle(categories, prepared.frontmatter.category);
			const view = buildSettingsView(prepared, prepared.frontmatter, category);
			if (!prepared.change) {
				return ok({ ...view, changed: false }, "设置没有变化");
			}
			const change = protectionChange(prepared, categories);
			const { commitSha } = await commitFiles(
				config,
				head,
				[prepared.change],
				`chore(admin): 修改文章 ${prepared.slug} 的设置（${describeKeys(patch)}）`,
			);
			const deployed = await maybeDeploy(env, body);
			return ok(
				{ ...view, changed: true, commitSha, protectionChange: change },
				"设置已提交，站点重新构建后生效（约 2-3 分钟）" +
					(change.loosened ? describeLoosened(change) : "") +
					(deployed ? "，部署已触发" : ""),
			);
		}

		default:
			return error(`未知操作: ${body.action}`);
	}
}

function readFrontmatterSafe(raw: string): ReturnType<typeof readFrontmatter> {
	try {
		return readFrontmatter(raw);
	} catch {
		return null;
	}
}

export const onRequestPost: PagesFunction<Env> = async (context) => {
	let body: PostAPIRequest;
	try {
		body = (await context.request.json()) as PostAPIRequest;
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
		console.error("[posts] GitHub 操作失败:", err);
		// 不用 502：生产环境里 Cloudflare 会把 Pages Function 返回的 502/504 响应体换成它自己的错误页，
		// 前端就看不到原因了（tests/kanban-chat.test.mjs 记录过同样的问题）
		return error(
			`读写仓库失败：${err instanceof Error ? err.message : "未知错误"}`,
			500,
		);
	}
};
