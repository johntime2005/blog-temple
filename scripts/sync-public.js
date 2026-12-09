/**
 * 把项目同步到公开模板仓库（.github/workflows/sync-public.yml 在 push 到 main 后运行）。
 *
 * 整个项目除 IGNORES 外原样镜像过去；文章和分类单独挑选：
 * - 分类文件：分类自己写了 syncToPublic: true 才同步。
 * - 文章：按生效的 syncToPublic 决定（文章自己写了用文章的，没写跟随分类，
 *   规则见 src/utils/post-settings.ts），并且只同步「公开、明文」的文章：
 *   草稿、unlisted、private、加密、非公开访问级别、带行内密码的文章一律不同步。
 *   同步的是 Markdown 原文，这些文章一旦同步，正文（和行内密码）就在公开仓库里了。
 *
 * 公开仓库里的 src/content/posts 和 src/content/categories 以本次挑选结果为准：
 * 先清空再写入，不再符合条件的文章会从公开仓库的当前版本里删掉（git 历史里仍有旧版本）。
 * 分类文件解析失败或标题重复时整个同步中止：否则文章可能丢掉分类的保护设置而被同步出去。
 *
 * frontmatter 用 yaml 解析（与后台 API 同一个解析器），不用 gray-matter：
 * 后者会执行 ---js 开头的 frontmatter，而这个任务持有公开仓库的写权限。
 *
 * 引用了 src/ 下的 TypeScript 模块，需要用 tsx 运行：pnpm exec tsx scripts/sync-public.js
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFrontmatter } from "../src/utils/frontmatter-edit.ts";
import {
	normalizeCategoryName,
	POST_SETTING_KEYS,
	resolvePostSettings,
} from "../src/utils/post-settings.ts";
import {
	getPostProtection,
	isPubliclyListed,
} from "../src/utils/post-visibility.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Configuration
const PROJECT_ROOT = path.join(__dirname, "..");
const SRC_DIR = path.join(PROJECT_ROOT, "src");
const CONTENT_DIR = path.join(SRC_DIR, "content");
const CATEGORIES_DIR = path.join(CONTENT_DIR, "categories");
const POSTS_DIR = path.join(CONTENT_DIR, "posts");
const OUTPUT_DIR = process.env.SYNC_OUTPUT_DIR
	? path.resolve(process.env.SYNC_OUTPUT_DIR)
	: path.join(PROJECT_ROOT, "dist-public");

// Files and directories to completely ignore
const IGNORES = new Set([
	".git",
	"node_modules",
	"dist",
	"dist-public",
	".env",
	".DS_Store",
	"dist-public",
	// 构建产生的临时目录：编译后的 SSR 代码，不该进入公开模板仓库
	".wrangler",
	".astro-cloudflare-server",
]);

// 数据库导出等不论放在哪一层都不能进公开仓库的文件类型。
// 本脚本是把整个项目镜像过去（只排除上面的 IGNORES），仓库里被跟踪的私有文件都会被带走，
// 例如根目录的 WordPress 数据库导出 word_*.sql 就曾因此同步到公开模板仓库。
const IGNORE_EXTENSIONS = new Set([".sql", ".sql.gz", ".dump"]);

function isIgnoredFile(name) {
	const lower = name.toLowerCase();
	for (const ext of IGNORE_EXTENSIONS) {
		if (lower.endsWith(ext)) return true;
	}
	return false;
}

// Paths to skip during the main recursive copy (handled manually)
const SKIP_RECURSIVE_COPY = new Set([POSTS_DIR, CATEGORIES_DIR]);

function ensureDir(dir) {
	if (!fs.existsSync(dir)) {
		fs.mkdirSync(dir, { recursive: true });
	}
}

/** 解析 frontmatter；没有或解析失败返回 null */
function parseFrontmatter(content) {
	try {
		return readFrontmatter(content)?.data ?? null;
	} catch (e) {
		console.warn("Failed to parse frontmatter:", e.message);
		return null;
	}
}

/**
 * 读取全部分类，按 title（去掉首尾空白）索引；文章按 category 与之匹配来继承设置。
 * 有分类文件解析失败或标题重复时抛出错误（与构建一致，见 src/utils/post-collection.ts）。
 */
export function loadCategories(dir = CATEGORIES_DIR) {
	const categories = new Map();
	if (!fs.existsSync(dir)) return categories;

	// 与构建一致：分类集合是 **/*.md（子目录里的也算），schema 是严格模式（不认识的字段让构建失败）
	for (const file of listFiles(dir).sort()) {
		if (!file.endsWith(".md")) continue;
		const fm = parseFrontmatter(fs.readFileSync(path.join(dir, file), "utf-8"));
		if (!fm) throw new Error(`分类文件 ${file} 的 frontmatter 无法解析`);
		const unknown = Object.keys(fm).filter((key) => !CATEGORY_KEYS.has(key));
		if (unknown.length) {
			throw new Error(
				`分类文件 ${file} 有不认识的字段 ${unknown.join("、")}（构建也会失败）`,
			);
		}
		const title = normalizeCategoryName(fm.title);
		if (!title) continue;
		const previous = categories.get(title);
		if (previous) {
			throw new Error(`分类 ${previous.file} 和 ${file} 的标题都是「${title}」`);
		}
		categories.set(title, { file, data: fm });
	}
	return categories;
}

/** 分类 frontmatter 允许的字段，与 src/content.config.ts 的 categories schema 一致 */
const CATEGORY_KEYS = new Set([
	"title",
	"slug",
	"description",
	"showInNavbar",
	"order",
	"color",
	"icon",
	"customLink",
	"showInHome",
	...POST_SETTING_KEYS.filter((key) => key !== "hideFromHome"),
]);

/** 列出目录下的全部文件（相对路径），目录不存在返回空数组 */
function listFiles(dir, base = dir) {
	if (!fs.existsSync(dir)) return [];
	return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const full = path.join(dir, entry.name);
		return entry.isDirectory()
			? listFiles(full, base)
			: [path.relative(base, full)];
	});
}

/**
 * 一篇文章该不该同步到公开仓库。
 * @param fm 文章 frontmatter
 * @param category 文章所属分类的 frontmatter（没有分类或分类不存在时为 undefined）
 * @returns { sync: boolean, reason: string }
 */
export function decidePostSync(fm, category) {
	if (!fm) return { sync: false, reason: "frontmatter 无法解析" };
	const { settings, invalid } = resolvePostSettings(fm, category);
	// 设置写错了（构建也会失败）：不知道作者本意，按不公开处理
	if (invalid.length > 0) {
		return {
			sync: false,
			reason: `设置不合法：${invalid.map((i) => i.key).join(", ")}`,
		};
	}
	if (!settings.syncToPublic) return { sync: false, reason: "未开启同步" };
	// 除了没写和 false，其余一律当草稿（"true"、yes、1 这类写法构建会报错，不能当成已发布同步出去）
	if (fm.draft !== undefined && fm.draft !== null && fm.draft !== false) {
		return { sync: false, reason: "草稿或 draft 写法不对" };
	}

	const protection = getPostProtection({ ...settings, password: fm.password });
	if (!isPubliclyListed(settings) || protection !== "none") {
		return { sync: false, reason: "不是公开明文文章" };
	}
	return { sync: true, reason: "" };
}

function syncPosts(categories) {
	let synced = 0;
	let skipped = 0;

	// Recursive function to walk directories
	function walk(dir, relativePath = "") {
		const files = fs.readdirSync(dir);
		for (const file of files) {
			const filePath = path.join(dir, file);
			const stat = fs.statSync(filePath);
			const currentRelativePath = path.join(relativePath, file);

			if (stat.isDirectory()) {
				walk(filePath, currentRelativePath);
			} else if (/\.mdx?$/.test(file)) {
				const content = fs.readFileSync(filePath, "utf-8");
				const fm = parseFrontmatter(content);
				const category = categories.get(normalizeCategoryName(fm?.category));
				const decision = decidePostSync(fm, category?.data);

				if (decision.sync) {
					const destPath = path.join(
						OUTPUT_DIR,
						"src/content/posts",
						currentRelativePath,
					);
					ensureDir(path.dirname(destPath));
					fs.copyFileSync(filePath, destPath);
					console.log(`Synced Post: ${currentRelativePath}`);
					synced++;
				} else if (decision.reason !== "未开启同步") {
					// 开了同步却被拦下的文章列出来，方便确认没有漏掉想公开的
					console.log(`Skipped Post: ${currentRelativePath}（${decision.reason}）`);
					skipped++;
				}
			}
		}
	}

	if (fs.existsSync(POSTS_DIR)) {
		walk(POSTS_DIR);
	}
	console.log(`Posts synced: ${synced}, skipped for privacy: ${skipped}`);
}

function copyProjectFiles() {
	console.log("Syncing project files...");

	const entries = fs.readdirSync(PROJECT_ROOT);

	for (const entry of entries) {
		const srcPath = path.join(PROJECT_ROOT, entry);
		const destPath = path.join(OUTPUT_DIR, entry);

		// Skip output directory if it's inside project root
		// Compare absolute paths
		if (srcPath === OUTPUT_DIR) continue;

		// Skip ignored top-level files/dirs
		if (IGNORES.has(entry) || isIgnoredFile(entry)) continue;

		const filterFunc = (src, _dest) => {
			const basename = path.basename(src);
			if (IGNORES.has(basename) || isIgnoredFile(basename)) return false;

			// Exact path match for skipped directories
			if (SKIP_RECURSIVE_COPY.has(src)) {
				console.log(
					`Skipping recursive copy for: ${path.relative(PROJECT_ROOT, src)}`,
				);
				// We still want the directory itself to exist?
				// fs.cpSync filter: "if the filter function returns false, the file or directory is skipped."
				// If we skip the directory, it won't be created.
				// But syncPosts ensures dir exists if it copies files.
				// However, if we skip 'src/content/posts', we might want 'src/content/posts' folder to exist?
				// syncPosts handles 'ensureDir'. So it is fine.
				return false;
			}

			return true;
		};

		try {
			// For directories, we use recursive copy. For files, just copy.
			// cpSync handles both.
			fs.cpSync(srcPath, destPath, {
				recursive: true,
				filter: filterFunc,
				preserveTimestamps: true,
			});
		} catch (err) {
			console.error(`Error copying ${entry}:`, err);
			// Don't crash on individual file error, but maybe rethrow critical ones
			// For now, allow continue
		}
	}
}

function main() {
	try {
		console.log(`Starting sync process to ${OUTPUT_DIR}...`);
		ensureDir(OUTPUT_DIR);

		// 1. Sync entire project structure (excluding skipped paths)
		copyProjectFiles();

		// 2. 先读分类：解析失败或标题重复就中止，不能让文章丢掉分类的保护设置
		const categories = loadCategories();

		// 3. 文章和分类目录以本次挑选为准：清空后重新写入，记录被移除的文件
		const contentDirs = ["src/content/posts", "src/content/categories"].map(
			(rel) => path.join(OUTPUT_DIR, rel),
		);
		// 只清掉 Markdown：公开仓库里手动放的图片等资源保留（本脚本不复制文章目录里的资源）
		const isMarkdown = (file) => /\.mdx?$/.test(file);
		const before = contentDirs.map((dir) => listFiles(dir).filter(isMarkdown));
		contentDirs.forEach((dir, i) => {
			for (const file of before[i]) fs.rmSync(path.join(dir, file), { force: true });
		});

		// 4. Sync posts: 按每篇文章生效的 syncToPublic（文章覆盖分类）挑选，只同步公开明文文章
		syncPosts(categories);

		// 5. Sync category definitions: 分类自己开启了 syncToPublic 的才同步
		console.log("Syncing category definitions...");
		for (const file of listFiles(CATEGORIES_DIR).sort()) {
			if (!file.endsWith(".md")) continue;
			const filePath = path.join(CATEGORIES_DIR, file);
			const fm = parseFrontmatter(fs.readFileSync(filePath, "utf-8"));
			if (fm?.syncToPublic !== true) continue;
			const destPath = path.join(OUTPUT_DIR, "src/content/categories", file);
			ensureDir(path.dirname(destPath));
			fs.copyFileSync(filePath, destPath);
			console.log(`Synced Category: ${file}`);
		}

		contentDirs.forEach((dir, i) => {
			const after = new Set(listFiles(dir));
			for (const file of before[i]) {
				if (!after.has(file)) {
					console.log(
						`Removed from public repo: ${path.relative(OUTPUT_DIR, path.join(dir, file))}` +
							"（不再符合同步条件；git 历史中仍有旧版本）",
					);
				}
			}
		});

		console.log("Sync completed successfully.");
	} catch (error) {
		console.error("Sync failed:", error);
		process.exit(1);
	}
}

// 被单元测试 import 时不执行同步
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
	main();
}
