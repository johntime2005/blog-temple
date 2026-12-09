/**
 * 守护测试：src/ 里只有 src/utils/post-collection.ts 可以直接读取 posts 集合。
 *
 * 检查逻辑在 src/integrations/post-access-guard.mjs，每次 astro dev / build 开始时也会执行；
 * 这里额外验证规则本身没有失效。
 * 运行：pnpm test:unit
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { findDirectPostAccess } from "../src/integrations/post-access-guard.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("src/ 中只有 post-collection.ts 直接读取 posts 集合", () => {
	const hits = findDirectPostAccess(path.join(ROOT, "src"));
	assert.deepEqual(
		hits.map((hit) => `${hit.file}:${hit.line}: ${hit.text}`),
		[],
		"请改用 src/utils/post-collection.ts 的 getPosts()，否则读到的是未继承分类设置的原始数据",
	);
});

test("各种绕过写法都能发现，允许的文件和写法不报", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "post-guard-"));
	try {
		mkdirSync(path.join(dir, "utils"));
		mkdirSync(path.join(dir, "pages", "admin"), { recursive: true });
		mkdirSync(path.join(dir, "content", "posts"), { recursive: true });
		const content = 'import { getCollection, getEntry } from "astro:content";\n';
		const files = {
			"utils/post-collection.ts": `${content}await getCollection("posts");`,
			"pages/admin/config.yml.ts":
				'import.meta.glob("/src/content/posts/**/*.md", { eager: false });',
			"content/posts/ignored.ts": `${content}getCollection("posts")`,
			"pages/multiline.astro": `${content}const a = await getCollection(\n\t"posts",\n);`,
			"pages/typed.ts": `${content}getCollection<"posts">("posts")`,
			"pages/entry.ts": `${content}getEntry("posts", "x")`,
			"pages/entries.ts": `${content}await getEntries(refs);`,
			"pages/dynamic.ts": `${content}const name = 'posts'; getCollection(name);`,
			"pages/alias.ts": 'import { getCollection as gc } from "astro:content";',
			"pages/namespace.ts": 'import * as content from "astro:content";',
			"pages/glob.ts": 'import.meta.glob("../content/posts/*.md", { eager: true });',
			// 以下都不应报
			"pages/fine.ts": `${content}getCollection("categories"); getEntry("spec", "about");`,
			"pages/comments.ts": `${content}// 不要 getCollection("posts")\n/* getEntry("posts", x) */\nconst url = "https://example.com"; getCollection("spec");`,
			"pages/method.ts": `${content}zip.getEntry(name); list.getEntries();`,
			"pages/no-import.ts": "function getEntries(x) {} getEntries(1); getCollection(x);",
			"pages/escape.ts": `${content}getCollection(name); // post-access-guard-ignore`,
			"pages/object-form.astro": `${content}await getEntry({ collection: "spec", id: "about" });`,
			"pages/object-posts.astro": `${content}await getEntry({ collection: "posts", id: "x" });`,
		};
		for (const [rel, source] of Object.entries(files)) {
			writeFileSync(path.join(dir, rel), source);
		}
		const hits = findDirectPostAccess(dir).map((hit) => hit.file);
		assert.deepEqual([...new Set(hits)].sort(), [
			"src/pages/alias.ts",
			"src/pages/dynamic.ts",
			"src/pages/entries.ts",
			"src/pages/entry.ts",
			"src/pages/glob.ts",
			"src/pages/multiline.astro",
			"src/pages/namespace.ts",
			"src/pages/object-posts.astro",
			"src/pages/typed.ts",
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
