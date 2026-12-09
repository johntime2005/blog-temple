/**
 * POST /api/admin/manage-passwords — 文章密码管理（列表 / 生成 / 删除）
 *
 * 鉴权由 /api/admin/_middleware.ts 统一处理（管理员）。
 *
 * KV 约定（与 verify-password、get-password、scripts/manage-password.mjs 一致）：
 *   post:<encryptionId>:password   — SHA-256 哈希（校验用），metadata.createdAt 为生成时间
 *   admin:password:<encryptionId>  — 明文（仅站长经 get-password 查看）
 *
 * 文章的 encrypted、encryptionId 会继承所属分类（src/utils/post-settings.ts）：文章没写就跟随分类，
 * 分类上的 encryptionId 是该分类下加密文章共用的密码。所以各操作这样处理：
 *
 * - list：列出 KV 中的全部文章密码。
 * - generate：生成密码写入 KV。带 slug（或 path）时，再给这篇文章写上 encrypted: true 和
 *   encryptionId（只改这两项），让它单独用这个密码。这个 encryptionId 同时是某个分类共用的密码时，
 *   重新生成会把整个分类的密码一起换掉，返回 409，确实要这样做请带上 force: true。
 *   不带 slug 就是直接生成或重置某个 encryptionId 的密码（例如给分类配密码），不做这项检查。
 * - delete：从 KV 删除密码。有分类的 encryptionId 就是它时，删掉会让该分类下跟随分类加密的文章
 *   都无法再用密码打开，返回 409，确实要删请带上 force: true。
 *   带 slug 时，再删掉文章自己的 encrypted、encryptionId 两项，让它重新跟随分类：分类加密的，
 *   文章按分类的设置继续受保护；分类没加密的，站点重新构建后文章公开。
 *   这里从不写 encrypted: false：那是覆盖分类的显式设置，会让加密分类下的文章变成明文。
 *   要让加密分类里的某篇文章单独公开，用 /api/admin/posts 的 set-settings 给它写 encrypted: false。
 *   文章实际使用的不是请求里的这个密码时（多半是后台页面的数据过期了），返回 409，什么都不改。
 *
 * 带 slug 的操作先读取文章和分类、做完全部检查，再改 KV，最后把 frontmatter 的改动作为一个 commit
 * 写进仓库（frontmatter-edit.ts 只改这两项，其余内容原样保留；github-commit.ts 不会覆盖并发的提交）。
 * 检查不通过时什么都不改。KV 已改、提交却失败时（仓库在这期间有了新提交返回 409，其他错误返回 500；不用 502，Cloudflare 会把 502 的响应体换成它自己的错误页），
 * 响应会写明 KV 已经改了、frontmatter 没有改，以及接下来该怎么做。
 *
 * 没有配置 GITHUB_PAT 时：generate 照常生成密码，提示手动修改 frontmatter；
 * 带 slug 的 delete 拒绝执行（既没法检查分类，也没法修改文章），带 force: true 才只删 KV；
 * 不带 slug 的 delete 照常删除，并提示没能检查分类。
 *
 * 响应格式（后台 AdminPanel.svelte 依赖）：字段直接放在顶层，不包在 data 里；成功时 success: true，
 * generate 带 password。成功响应里的 message 只用来说明「没有全部完成」（后台会把它当成警告，
 * 并提示 frontmatter 没有自动更新），全部完成时不带 message。接下来会发生什么写在 detail 里；
 * 带 slug 时 settings 是文章改动后的设置视图（与 /api/admin/posts 的 get-settings 相同）。
 */

import {
	editFrontmatter,
	FrontmatterEditError,
} from "../../../src/utils/frontmatter-edit";
import {
	type PostSettingKey,
	validatePostSetting,
} from "../../../src/utils/post-settings";
import {
	BadRequestError,
	buildSettingsView,
	type CategoryFile,
	findCategoryByTitle,
	loadCategoryFilesAt,
	NotFoundError,
	normalizePostPath,
	normalizePostSlug,
	type PostFile,
	type PostSettingsView,
	type PostTarget,
	parsePostFrontmatter,
	readPostAt,
} from "../../_lib/content-files";
import type { Env } from "../../_lib/env";
import { type GitHubConfig, getGitHubConfig } from "../../_lib/github";
import {
	type BranchHead,
	commitFiles,
	GitHubConflictError,
	getBranchHead,
} from "../../_lib/github-commit";
import { error, methodNotAllowed, serverError } from "../../_lib/response";

interface ManagePasswordRequest {
	action?: unknown;
	token?: string;
	encryptionId?: unknown;
	passwordLength?: unknown;
	/** 文章 slug（entry.id）；文件名含大写字母或特殊符号时改用 path */
	slug?: unknown;
	/** 文章文件路径（src/content/posts/….md），优先于 slug */
	path?: unknown;
	/** 确认要改动分类共用的密码（见文件开头） */
	force?: unknown;
	/** 与 force 相同（分类 API 用的名字） */
	confirm?: unknown;
}

const DEFAULT_PASSWORD_LENGTH = 16;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;

const REBUILD_HINT = "站点重新构建后（约 2-3 分钟）";

/** 读仓库失败（这时还没有改动 KV）：返回 500（不用 502，Cloudflare 会换掉 502 的响应体） */
class GitHubReadError extends Error {
	override name = "GitHubReadError";
}

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"Content-Type": "application/json",
			"Cache-Control": "no-store",
		},
	});
}

// ── 密码与 KV ─────────────────────────────────────────────

function generateStrongPassword(length = DEFAULT_PASSWORD_LENGTH): string {
	const charset =
		"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*";
	const array = new Uint8Array(length);
	crypto.getRandomValues(array);

	let password = "";
	for (let i = 0; i < length; i++) {
		password += charset[array[i] % charset.length];
	}

	const hasUpper = /[A-Z]/.test(password);
	const hasLower = /[a-z]/.test(password);
	const hasDigit = /[0-9]/.test(password);
	const hasSpecial = /[!@#$%^&*]/.test(password);

	if (!hasUpper || !hasLower || !hasDigit || !hasSpecial) {
		return generateStrongPassword(length);
	}

	return password;
}

async function hashPassword(password: string): Promise<string> {
	const encoder = new TextEncoder();
	const data = encoder.encode(password);
	const hashBuffer = await crypto.subtle.digest("SHA-256", data);
	return Array.from(new Uint8Array(hashBuffer))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

async function savePassword(
	kv: KVNamespace,
	encryptionId: string,
	password: string,
): Promise<void> {
	await kv.put(`post:${encryptionId}:password`, await hashPassword(password), {
		metadata: { createdAt: new Date().toISOString() },
	});
	// 明文另存一份供站长找回（get-password），仅统一鉴权后的管理员可读
	await kv.put(`admin:password:${encryptionId}`, password);
}

async function deletePassword(
	kv: KVNamespace,
	encryptionId: string,
): Promise<void> {
	await kv.delete(`post:${encryptionId}:password`);
	await kv.delete(`admin:password:${encryptionId}`);
}

function readCreatedAt(metadata: unknown): string | undefined {
	if (!metadata || typeof metadata !== "object") return undefined;
	const value = (metadata as { createdAt?: unknown }).createdAt;
	return typeof value === "string" ? value : undefined;
}

// ── 参数 ──────────────────────────────────────────────────

/**
 * 读取 encryptionId。要写进文章的（generate）还要符合 content.config.ts 的规则，
 * 否则提交之后整站构建都会失败；删除时只要求非空，以前留下的不合规 id 也能删掉。
 */
function requireEncryptionId(value: unknown, forWrite = false): string {
	if (typeof value !== "string" || value.trim() === "") {
		throw new BadRequestError("缺少 encryptionId");
	}
	if (forWrite) {
		const message = validatePostSetting("encryptionId", value);
		if (message) throw new BadRequestError(message);
	}
	return value;
}

function readPasswordLength(value: unknown): number {
	if (value === undefined || value === null || value === 0 || value === "") {
		return DEFAULT_PASSWORD_LENGTH;
	}
	if (
		typeof value !== "number" ||
		!Number.isInteger(value) ||
		value < MIN_PASSWORD_LENGTH ||
		value > MAX_PASSWORD_LENGTH
	) {
		throw new BadRequestError(
			`passwordLength 应为 ${MIN_PASSWORD_LENGTH} 到 ${MAX_PASSWORD_LENGTH} 之间的整数`,
		);
	}
	return value;
}

function isGiven(value: unknown): boolean {
	return value !== undefined && value !== null && value !== "";
}

/**
 * 请求里指定的文章（path 优先，与 readPostAt 一致），没指定返回 null。
 * 在动 KV、访问 GitHub 之前先校验：路径穿越、日记子模块等直接 400。
 */
function readTarget(body: ManagePasswordRequest): PostTarget | null {
	if (isGiven(body.path)) {
		normalizePostPath(body.path);
		return { path: body.path };
	}
	if (isGiven(body.slug)) {
		normalizePostSlug(body.slug);
		return { slug: body.slug };
	}
	return null;
}

// ── 读取与提交 ────────────────────────────────────────────

/** 读仓库：参数类错误原样抛出，其余（网络、权限、GitHub 故障）转成 GitHubReadError */
async function readRepo<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (err) {
		if (err instanceof BadRequestError || err instanceof NotFoundError) {
			throw err;
		}
		throw new GitHubReadError(
			`读取仓库失败，没有做任何修改：${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

interface PreparedPost {
	config: GitHubConfig;
	head: BranchHead;
	file: PostFile;
	categories: CategoryFile[];
	/** 改动前的设置视图 */
	before: PostSettingsView;
	/** 改动后的设置视图 */
	after: PostSettingsView;
	/** 改动后的文件内容；与 file.raw 相同表示不用提交 */
	updated: string;
}

/** 读取文章和全部分类，算好 frontmatter 的改动和改动前后的设置（只读） */
function preparePost(
	config: GitHubConfig,
	target: PostTarget,
	patch: Record<string, unknown>,
): Promise<PreparedPost> {
	return readRepo(async () => {
		const head = await getBranchHead(config);
		const [file, categories] = await Promise.all([
			readPostAt(config, head, target),
			loadCategoryFilesAt(config, head),
		]);
		const frontmatter = parsePostFrontmatter(file);
		let updated: string;
		try {
			updated = editFrontmatter(file.raw, patch);
		} catch (err) {
			if (err instanceof FrontmatterEditError) {
				throw new BadRequestError(`${file.path}：${err.message}`);
			}
			throw err;
		}
		// 只改 encrypted、encryptionId，文章的分类不变
		const category = findCategoryByTitle(categories, frontmatter.category);
		return {
			config,
			head,
			file,
			categories,
			before: buildSettingsView(file, frontmatter, category),
			after: buildSettingsView(
				file,
				parsePostFrontmatter({ path: file.path, raw: updated }),
				category,
			),
			updated,
		};
	});
}

type CommitResult =
	| { ok: true; changed: boolean; commitSha?: string }
	| { ok: false; status: number; reason: string };

/** 把 frontmatter 的改动提交到仓库；内容没变就不提交 */
async function commitPrepared(
	prepared: PreparedPost,
	message: string,
): Promise<CommitResult> {
	if (prepared.updated === prepared.file.raw) {
		return { ok: true, changed: false };
	}
	try {
		const { commitSha } = await commitFiles(
			prepared.config,
			prepared.head,
			[{ path: prepared.file.path, content: prepared.updated }],
			message,
		);
		return { ok: true, changed: true, commitSha };
	} catch (err) {
		if (err instanceof GitHubConflictError) {
			return {
				ok: false,
				status: 409,
				reason: "仓库在这期间有了新的提交，为避免覆盖别人的修改没有写入",
			};
		}
		console.error("[manage-passwords] 提交 frontmatter 失败:", err);
		return {
			ok: false,
			status: 500,
			reason: `写入仓库失败：${err instanceof Error ? err.message : "未知错误"}`,
		};
	}
}

// ── 分类共用的密码 ────────────────────────────────────────

function categoriesUsing(
	categories: CategoryFile[],
	encryptionId: string,
): CategoryFile[] {
	return categories.filter(
		(category) => category.data.encryptionId === encryptionId,
	);
}

function categoryNames(categories: CategoryFile[]): string {
	return categories
		.map(
			(category) =>
				`「${category.title || category.fileSlug}」（${category.path}）`,
		)
		.join("、");
}

// ── 结果说明 ──────────────────────────────────────────────

function sourceLabel(view: PostSettingsView, key: PostSettingKey): string {
	switch (view.sources[key]) {
		case "post":
			return "文章自己的设置";
		case "category":
			return `分类「${view.category}」`;
		default:
			return "全站默认值";
	}
}

/** 文章没写的设置跟随谁 */
function followLabel(view: PostSettingsView): string {
	if (view.categoryFile) return `分类「${view.category}」`;
	if (view.category) {
		return `全站默认值（分类「${view.category}」没有对应的分类文件）`;
	}
	return "全站默认值（文章没有分类）";
}

/** 访客会看到什么（与文章页的保护方式一致）；deletedId 是刚删掉的密码 */
function describeAccess(view: PostSettingsView, deletedId?: string): string {
	const { effective } = view;
	switch (view.protection) {
		case "kv-password": {
			const shared =
				view.sources.encryptionId === "category"
					? `分类「${view.category}」共用的`
					: "";
			if (effective.encryptionId === deletedId) {
				return (
					`保持加密，但用的是刚删除的${shared}密码（encryptionId: ${deletedId}），` +
					"为它重新生成密码之前，只有站长登录能看"
				);
			}
			return `加密，访客要输入${shared}密码（encryptionId: ${effective.encryptionId}）才能阅读`;
		}
		case "login": {
			const reasons: string[] = [];
			if (effective.visibility === "private") {
				reasons.push(
					`visibility 为 private（${sourceLabel(view, "visibility")}）`,
				);
			}
			if (effective.accessLevel !== "public") {
				reasons.push(
					`accessLevel 为 ${effective.accessLevel}（${sourceLabel(view, "accessLevel")}）`,
				);
			}
			if (effective.encrypted && !effective.encryptionId) {
				reasons.push(
					`encrypted 为 true（${sourceLabel(view, "encrypted")}）但没有可用的 encryptionId`,
				);
			}
			return (
				"受保护，只有站长登录能看" +
				(reasons.length ? `，因为 ${reasons.join("、")}` : "")
			);
		}
		case "inline-password":
			return "需要输入文章里的行内密码（password 字段）才能阅读";
		default:
			return view.listed
				? "公开显示正文（明文），并出现在首页、归档等列表中"
				: "公开显示正文（明文），知道链接就能阅读，但不出现在首页、归档等列表中";
	}
}

/** 带 slug 删除时，文章实际使用的必须就是要删的这个密码；不是则返回原因 */
function passwordMismatch(
	view: PostSettingsView,
	encryptionId: string,
): string | null {
	const current = view.effective.encryptionId;
	if (current === encryptionId) return null;
	const stale =
		"后台页面的数据可能已经过期（改动要等站点重新构建后才会显示），请稍后刷新再试。";
	if (!current) {
		return `文章「${view.slug}」现在没有使用 KV 密码，不是「${encryptionId}」，没有做任何修改。${stale}`;
	}
	return (
		`文章「${view.slug}」现在使用的密码是「${current}」（${sourceLabel(view, "encryptionId")}），` +
		`不是「${encryptionId}」，没有做任何修改。${stale}`
	);
}

// ── 各操作 ────────────────────────────────────────────────

async function handleList(kv: KVNamespace): Promise<Response> {
	const list = await kv.list({ prefix: "post:" });
	const passwords = list.keys.flatMap((key) => {
		const match = key.name.match(/^post:(.+):password$/);
		if (!match) return [];
		return [{ encryptionId: match[1], createdAt: readCreatedAt(key.metadata) }];
	});
	return json({ success: true, passwords });
}

async function handleGenerate(
	body: ManagePasswordRequest,
	env: Env,
	kv: KVNamespace,
): Promise<Response> {
	const encryptionId = requireEncryptionId(body.encryptionId, true);
	const length = readPasswordLength(body.passwordLength);
	const target = readTarget(body);
	const config = target ? getGitHubConfig(env) : null;

	let prepared: PreparedPost | null = null;
	let shared: CategoryFile[] = [];
	if (target && config) {
		prepared = await preparePost(config, target, {
			encrypted: true,
			encryptionId,
		});
		shared = categoriesUsing(prepared.categories, encryptionId);
		if (shared.length > 0 && body.force !== true && body.confirm !== true) {
			return error(
				`「${encryptionId}」是分类${categoryNames(shared)}共用的密码，` +
					"为一篇文章重新生成会把整个分类的密码一起换掉（该分类下跟随分类加密的文章都要改用新密码），所以没有生成。" +
					"请给这篇文章换一个 encryptionId；确实要重置分类的密码，请带上 force: true。",
				409,
			);
		}
	}

	const password = generateStrongPassword(length);
	await savePassword(kv, encryptionId, password);

	if (!target) return json({ success: true, password, encryptionId });
	if (!prepared) {
		return json({
			success: true,
			password,
			encryptionId,
			message:
				"密码已生成，但未配置 GITHUB_PAT，文章 frontmatter 没有修改，" +
				`请手动写上 encrypted: true 和 encryptionId: ${JSON.stringify(encryptionId)}`,
		});
	}

	const { file, after } = prepared;
	const result = await commitPrepared(
		prepared,
		`chore(admin): 文章 ${file.slug} 启用单独加密（encryptionId: ${encryptionId}）`,
	);
	if (!result.ok) {
		return json(
			{
				success: false,
				message:
					`密码已生成并写入 KV，但文章 frontmatter 没有更新（${result.reason}），` +
					"这篇文章的加密设置保持原样。请刷新后重试，重试会重新生成密码。",
				password,
				encryptionId,
				slug: file.slug,
				path: file.path,
				changed: false,
			},
			result.status,
		);
	}

	let detail = result.changed
		? `已在 ${file.path} 写上 encrypted: true 和 encryptionId: ${encryptionId}。` +
			`${REBUILD_HINT}这篇文章将${describeAccess(after)}。`
		: `文章已经写着 encrypted: true 和 encryptionId: ${encryptionId}，frontmatter 无需修改；` +
			"新密码已经生效，旧密码不能再用。";
	if (shared.length > 0) {
		detail += `注意：这也是分类${categoryNames(shared)}共用的密码，该分类下跟随分类加密的文章也都改用了新密码。`;
	}
	return json({
		success: true,
		password,
		encryptionId,
		slug: file.slug,
		path: file.path,
		changed: result.changed,
		...(result.commitSha ? { commitSha: result.commitSha } : {}),
		settings: after,
		detail,
	});
}

async function handleDelete(
	body: ManagePasswordRequest,
	env: Env,
	kv: KVNamespace,
): Promise<Response> {
	const encryptionId = requireEncryptionId(body.encryptionId);
	const target = readTarget(body);
	const force = body.force === true || body.confirm === true;
	const config = getGitHubConfig(env);

	let prepared: PreparedPost | null = null;
	let shared: CategoryFile[] = [];
	let warning: string | undefined;

	if (config) {
		let categories: CategoryFile[];
		if (target) {
			// 删掉文章自己的这两项（null 表示删除该键），让它重新跟随分类；绝不写 encrypted: false
			prepared = await preparePost(config, target, {
				encrypted: null,
				encryptionId: null,
			});
			const mismatch = passwordMismatch(prepared.before, encryptionId);
			if (mismatch) return error(mismatch, 409);
			categories = prepared.categories;
		} else {
			categories = await readRepo(async () =>
				loadCategoryFilesAt(config, await getBranchHead(config)),
			);
		}
		shared = categoriesUsing(categories, encryptionId);
		if (shared.length > 0 && !force) {
			return error(
				`「${encryptionId}」是分类${categoryNames(shared)}共用的密码：该分类下跟随分类加密的文章` +
					"（包括后台改不到的日记子模块里的文章）都用它解锁，删掉后它们都无法再用密码打开，所以没有删除。" +
					(target
						? "如果只是想让这篇文章不再加密，请在文章设置里给它单独写 encrypted: false" +
							"（/api/admin/posts 的 set-settings）。"
						: "") +
					"确实要删除这个共用密码，请带上 force: true。",
				409,
			);
		}
	} else if (target) {
		if (!force) {
			return error(
				"未配置 GITHUB_PAT：没法修改文章 frontmatter，也没法检查这个密码是否被分类共用，所以没有删除。" +
					"请在 Dashboard 配置后重试；只想删除 KV 中的密码，请带上 force: true" +
					"（文章仍标记为加密，但没有可用的密码，只有站长登录能看）。",
				500,
			);
		}
		warning =
			"未配置 GITHUB_PAT，文章 frontmatter 没有修改：文章仍标记为加密，" +
			"只是已经没有可用的密码，只有站长登录能看";
	} else if (!force) {
		warning = "未配置 GITHUB_PAT，没能检查这个密码是否被分类共用";
	}

	await deletePassword(kv, encryptionId);

	const sharedNote =
		shared.length > 0
			? `分类${categoryNames(shared)}共用的密码也一并删除了：为「${encryptionId}」重新生成密码之前，` +
				"该分类下跟随分类加密的文章都只有站长登录能看。"
			: "";

	if (!prepared) {
		return json({
			success: true,
			encryptionId,
			...(warning ? { message: `密码已删除，但${warning}` } : {}),
			detail:
				`密码「${encryptionId}」已删除，使用它的文章从现在起无法再用密码打开，只有站长登录能看。` +
				sharedNote,
		});
	}

	const { file, before, after } = prepared;
	const result = await commitPrepared(
		prepared,
		`chore(admin): 删除文章 ${file.slug} 单独的加密设置，改为跟随分类`,
	);
	if (!result.ok) {
		return json(
			{
				success: false,
				message:
					`密码已从 KV 删除，但文章 frontmatter 没有更新（${result.reason}）：` +
					"文章仍写着 encrypted、encryptionId，还是加密状态，只是已经没有可用的密码，只有站长登录能看。" +
					"请刷新后重试删除，让它改为跟随分类。",
				encryptionId,
				slug: file.slug,
				path: file.path,
				changed: false,
			},
			result.status,
		);
	}

	const detail = result.changed
		? `已删掉 ${file.path} 里的 encrypted、encryptionId，文章改为跟随${followLabel(after)}。` +
			(before.protection === "kv-password"
				? "重新构建完成前它暂时无法用密码打开；"
				: "") +
			`${REBUILD_HINT}它将${describeAccess(after, encryptionId)}。`
		: `文章本来就没有单独写 encrypted、encryptionId，一直跟随${followLabel(after)}，frontmatter 无需修改；` +
			`它将${describeAccess(after, encryptionId)}。`;
	return json({
		success: true,
		encryptionId,
		slug: file.slug,
		path: file.path,
		changed: result.changed,
		...(result.commitSha ? { commitSha: result.commitSha } : {}),
		settings: after,
		detail: detail + sharedNote,
	});
}

async function handle(
	body: ManagePasswordRequest,
	env: Env,
): Promise<Response> {
	const kv = env.POST_ENCRYPTION;
	if (!kv) {
		if (body.action === "list") return json({ success: true, passwords: [] });
		return serverError("KV 存储不可用");
	}

	switch (body.action) {
		case "list":
			return handleList(kv);
		case "generate":
			return handleGenerate(body, env, kv);
		case "delete":
			return handleDelete(body, env, kv);
		default:
			return error("未知操作");
	}
}

export const onRequestPost: PagesFunction<Env> = async (context) => {
	let body: ManagePasswordRequest;
	try {
		body = (await context.request.json()) as ManagePasswordRequest;
	} catch {
		return error("请求体不是合法的 JSON");
	}
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		return error("请求体必须是 JSON 对象");
	}

	try {
		return await handle(body, context.env);
	} catch (err) {
		if (err instanceof BadRequestError) return error(err.message, 400);
		if (err instanceof NotFoundError) return error(err.message, 404);
		if (err instanceof GitHubReadError) return error(err.message, 500);
		console.error("[manage-passwords] 操作失败:", err);
		return serverError(
			`操作失败：${err instanceof Error ? err.message : "未知错误"}`,
		);
	}
};

export const onRequest: PagesFunction<Env> = async (context) => {
	if (context.request.method === "POST") {
		return context.next();
	}
	return methodNotAllowed();
};
