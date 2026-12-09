/**
 * 清理文章里多余的显式设置，让它们跟随分类（文章设置继承规则见 src/utils/post-settings.ts）。
 *
 * 可继承的设置在文章 frontmatter 里写了就是「本篇单独设置」，分类上的同一项对它不再起作用。
 * Sveltia CMS、WordPress 导入和 scripts/process-diary.js 会把默认值也写进文章
 * （accessLevel: public、hideFromSearch: false、encrypted: false……），
 * 这些文章因此不会跟随分类。本脚本删掉这类多余的值，网站的输出保持不变。
 *
 * 默认只删两类：
 * 1. 写了但等于没写的：null、空字符串（例如 encryptionId: ''）；
 * 2. 与全站默认值相同、并且删掉后继承到的值也一样的（工具写入的默认值）。
 * 加 --all-redundant 时，还会删掉与继承值相同但不是全站默认值的设置，
 * 例如分类已经 hideFromSearch: true 时文章里逐篇写的同一项。
 * 这类值也可能是你有意为某篇文章写的（以后改分类时希望它不变），请先看清预览再写入。
 *
 * 无论哪种模式，都不会删掉起保护作用的值（visibility 不是 public、accessLevel 不是 public、
 * encrypted: true、非空的 encryptionId）：删掉后文章的保护就只靠分类标题这一个字符串维系，
 * 分类改名、删除或写错时文章会变成公开的。每篇文章删完都会复核生效设置没有变化。
 *
 * 用法：
 *   pnpm migrate-post-settings                  # 只预览，不改文件
 *   pnpm migrate-post-settings --write          # 写入
 *   pnpm migrate-post-settings --all-redundant  # 预览，包括与分类相同的非默认值
 *
 * 日记在 git submodule（src/content/posts/diary）里，检出后同样会被处理，改完需要在子模块里提交。
 */

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	editFrontmatter,
	FrontmatterEditError,
	readFrontmatter,
} from "../src/utils/frontmatter-edit.ts";
import {
	type CategorySettingFields,
	DEFAULT_POST_SETTINGS,
	isSettingValueSet,
	normalizeCategoryName,
	POST_SETTING_KEYS,
	type PostSettingKey,
	resolvePostSettings,
} from "../src/utils/post-settings.ts";

/** 起保护作用的值：只能由文章自己写着，不能交给分类 */
function isProtectiveValue(key: PostSettingKey, value: unknown): boolean {
	switch (key) {
		case "visibility":
		case "accessLevel":
			return value !== "public";
		case "encrypted":
			return value === true;
		case "encryptionId":
			return isSettingValueSet(value);
		default:
			return false;
	}
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** 不处理的文章：这篇示例文章逐项写出这些字段并加了注释，本来就是给人看的 */
const SKIP = new Set(["src/content/posts/tutorials/advanced-features-demo.md"]);
const POSTS_DIR = path.join(ROOT, "src/content/posts");
const CATEGORIES_DIR = path.join(ROOT, "src/content/categories");

export interface RemovedSetting {
	key: PostSettingKey;
	value: unknown;
	reason: string;
}

/**
 * 找出一篇文章里可以删掉的设置。
 * 只删「删掉后生效值不变」的项，所以无论选哪种模式，网站输出都不会变。
 */
export function findRemovableSettings(
	post: Record<string, unknown>,
	category: CategorySettingFields | undefined,
	options: { allRedundant?: boolean } = {},
): RemovedSetting[] {
	const inherited = resolvePostSettings(undefined, category).settings;
	const removable: RemovedSetting[] = [];

	for (const key of POST_SETTING_KEYS) {
		if (!Object.hasOwn(post, key)) continue;
		const value = post[key];

		if (!isSettingValueSet(value)) {
			removable.push({ key, value, reason: "空值，本来就不起作用" });
			continue;
		}
		// 不合法的值留给构建报错，这里不碰
		if (resolvePostSettings({ [key]: value }).sources[key] !== "post") continue;
		if (value !== inherited[key]) continue;

		if (value === DEFAULT_POST_SETTINGS[key]) {
			removable.push({ key, value, reason: "与默认值相同" });
		} else if (options.allRedundant && !isProtectiveValue(key, value)) {
			removable.push({ key, value, reason: "与分类设置相同" });
		}
	}

	// 复核：删掉这些项后生效的设置必须完全不变，否则这篇文章一项都不删
	const remaining = { ...post };
	for (const item of removable) delete remaining[item.key];
	const before = resolvePostSettings(post, category);
	const after = resolvePostSettings(remaining, category);
	if (JSON.stringify(before.settings) !== JSON.stringify(after.settings)) {
		return [];
	}
	return removable;
}

function* walkPosts(dir: string): Generator<string> {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) yield* walkPosts(full);
		else if (/\.mdx?$/.test(entry.name)) yield full;
	}
}

function loadCategories(): Map<string, Record<string, unknown>> {
	const byTitle = new Map<string, Record<string, unknown>>();
	for (const name of readdirSync(CATEGORIES_DIR)) {
		if (!name.endsWith(".md")) continue;
		const parsed = readFrontmatter(
			readFileSync(path.join(CATEGORIES_DIR, name), "utf8"),
		);
		const title = normalizeCategoryName(parsed?.data.title);
		if (!parsed || !title) continue;
		if (byTitle.has(title)) {
			console.warn(`⚠️  分类标题重复：「${title}」（${name}），只用第一个`);
			continue;
		}
		byTitle.set(title, parsed.data);
	}
	return byTitle;
}

function main(): void {
	const args = new Set(process.argv.slice(2));
	const write = args.has("--write");
	const allRedundant = args.has("--all-redundant");
	const categories = loadCategories();

	let changedFiles = 0;
	let removedCount = 0;
	for (const file of walkPosts(POSTS_DIR)) {
		const rel = path.relative(ROOT, file);
		if (SKIP.has(rel.split(path.sep).join("/"))) continue;
		const content = readFileSync(file, "utf8");
		let parsed: ReturnType<typeof readFrontmatter>;
		try {
			parsed = readFrontmatter(content);
		} catch (err) {
			console.warn(`⚠️  跳过 ${rel}：${(err as Error).message}`);
			continue;
		}
		if (!parsed) continue;

		const category = categories.get(normalizeCategoryName(parsed.data.category));
		const removable = findRemovableSettings(parsed.data, category, {
			allRedundant,
		});
		if (removable.length === 0) continue;

		changedFiles++;
		removedCount += removable.length;
		console.log(`\n${rel}`);
		for (const item of removable) {
			console.log(`  - ${item.key}: ${JSON.stringify(item.value)}（${item.reason}）`);
		}

		if (write) {
			try {
				const patch = Object.fromEntries(removable.map((item) => [item.key, null]));
				writeFileSync(file, editFrontmatter(content, patch));
			} catch (err) {
				const message =
					err instanceof FrontmatterEditError ? err.message : String(err);
				console.warn(`  ⚠️  未写入：${message}`);
			}
		}
	}

	console.log(
		`\n${write ? "已清理" : "可清理"} ${changedFiles} 篇文章中的 ${removedCount} 项设置。` +
			(write ? "" : "确认无误后加 --write 写入。"),
	);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main();
}
