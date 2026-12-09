/**
 * 构建守卫：src/ 里只有 src/utils/post-collection.ts 可以直接读取 posts 集合。
 *
 * 文章的可继承设置（可见性、加密、首页隐藏等，见 src/utils/post-settings.ts）在 frontmatter 里
 * 不写表示跟随分类。直接读取 posts 集合拿到的是原始数据，没写的项是 undefined，
 * 私密分类下的文章就可能被当成公开文章列出。所以凡是要用文章的地方都必须经 getPosts() 取。
 *
 * 这条规则在每次 astro dev / astro build 开始时检查（astro:config:setup），违反就直接报错：
 * Cloudflare Pages 不看 CI 的结果，只放在单元测试里拦不住部署。
 * tests/post-collection-guard.test.mjs 复用这里的检查。
 *
 * 为避免误报挡住部署：先去掉注释再匹配；读集合的规则只检查 import 了 astro:content 的文件；
 * 方法调用（例如 zip.getEntry(name)）不算。确实需要例外时，在那一行写上 post-access-guard-ignore。
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const EXTENSIONS = new Set([".ts", ".mts", ".js", ".mjs", ".astro", ".svelte"]);

/** 允许直接访问的文件（相对 src/）及允许的访问方式 */
const ALLOWED = {
	// 唯一的读取入口
	"utils/post-collection.ts": ["collection", "glob"],
	// 只用 import.meta.glob 的键列出文章目录，不读内容
	"pages/admin/config.yml.ts": ["glob"],
	// 规则本身（注释里会出现这些写法）
	"integrations/post-access-guard.mjs": ["collection", "glob"],
};

/** 按整个文件匹配（\s 跨行），调用写成多行也能发现；(?<![.\w$]) 排除方法调用 */
const RULES = [
	{
		kind: "collection",
		re: /(?<![.\w$])get(?:Live)?(?:Collection|Entry)\s*(?:<[^>]*>)?\s*\(\s*["'`]posts["'`]/g,
	},
	{
		kind: "collection",
		re: /(?<![.\w$])get(?:Live)?Entry\s*\(\s*\{[^}]*collection\s*:\s*["'`]posts["'`]/g,
	},
	// astro:content 的 getEntries(refs)；排除 PerformanceObserver 之类的 list.getEntries()
	{ kind: "collection", re: /(?<![.\w$])getEntries\s*\(/g },
	// 集合名不是字面量的调用无法判断读的是哪个集合
	{
		kind: "collection",
		// 对象写法 getEntry({ collection: ... }) 交给上面那条按 collection 判断
		re: /(?<![.\w$])get(?:Live)?(?:Collection|Entry)\s*(?:<[^>]*>)?\s*\(\s*(?!["'`{])[^\s)]/g,
	},
	// 改名导入、整体导入会绕过上面的匹配
	{
		kind: "collection",
		re: /\bget(?:Live)?(?:Collection|Entry|Entries)\s+as\s+\w+/g,
	},
	{
		kind: "collection",
		re: /import\s*\*\s*as\s+\w+\s+from\s+["']astro:content["']/g,
	},
	// import.meta.glob 直接加载文章模块也能读到原始 frontmatter
	{
		kind: "glob",
		re: /import\.meta\.glob\s*(?:<[^>]*>)?\s*\(\s*(?:\[[^\]]*|["'`][^"'`]*)content\/posts/g,
	},
];

const IMPORTS_ASTRO_CONTENT = /["']astro:content["']/;
const IGNORE_MARK = "post-access-guard-ignore";

/** 把注释换成等长的空白（保留换行，行号不变） */
function stripComments(source) {
	const blank = (text) => text.replace(/[^\n]/g, " ");
	return source
		.replace(/\/\*[\s\S]*?\*\//g, blank)
		.replace(/<!--[\s\S]*?-->/g, blank)
		.replace(
			/(^|[^:\\"'`])(\/\/[^\n]*)/gm,
			(_, before, comment) => before + blank(comment),
		);
}

function* walk(dir, skip) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (full !== skip) yield* walk(full, skip);
		} else if (EXTENSIONS.has(path.extname(entry.name))) {
			yield full;
		}
	}
}

/**
 * 找出 srcDir 中绕过 getPosts() 直接读取 posts 集合的位置。
 * @param {string} srcDir src 目录的绝对路径
 * @returns {{ file: string; line: number; text: string }[]}
 */
export function findDirectPostAccess(srcDir) {
	const hits = [];
	for (const file of walk(srcDir, path.join(srcDir, "content"))) {
		const rel = path.relative(srcDir, file).split(path.sep).join("/");
		const allowed = ALLOWED[rel] ?? [];
		const original = readFileSync(file, "utf8");
		const source = stripComments(original);
		const lines = original.split("\n");
		const importsContent = IMPORTS_ASTRO_CONTENT.test(source);
		for (const { kind, re } of RULES) {
			if (allowed.includes(kind)) continue;
			if (kind === "collection" && !importsContent) continue;
			for (const match of source.matchAll(re)) {
				const line = source.slice(0, match.index).split("\n").length;
				if (lines[line - 1].includes(IGNORE_MARK)) continue;
				hits.push({ file: `src/${rel}`, line, text: lines[line - 1].trim() });
			}
		}
	}
	return hits;
}

/** @returns {import("astro").AstroIntegration} */
export function postAccessGuard() {
	return {
		name: "firefly:post-access-guard",
		hooks: {
			"astro:config:setup": ({ config }) => {
				const hits = findDirectPostAccess(fileURLToPath(config.srcDir));
				if (hits.length === 0) return;
				throw new Error(
					"[post-access-guard] 以下位置绕过了 getPosts()（src/utils/post-collection.ts）直接读取文章，" +
						"读到的是没有继承分类设置的原始数据，私密分类下的文章可能被当成公开文章：\n" +
						hits
							.map((hit) => `  ${hit.file}:${hit.line}  ${hit.text}`)
							.join("\n"),
				);
			},
		},
	};
}
