/**
 * 文章可见性策略的单元测试（src/utils/post-visibility.ts）
 *
 * 运行：pnpm test:unit（经 tsx 加载 TypeScript 源码）
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	findListedNeighbors,
	getPostProtection,
	isPostBuilt,
	isPubliclyListed,
	isSearchIndexable,
} from "../src/utils/post-visibility.ts";

const publicPost = { visibility: "public", accessLevel: "public" };

test("只有草稿在生产环境不生成页面", () => {
	assert.equal(isPostBuilt({ draft: true }, true), false);
	assert.equal(isPostBuilt({ draft: true }, false), true, "开发环境照常预览草稿");
	// private 照常生成页面（正文加密），站长要能从私密清单打开它
	assert.equal(isPostBuilt({ visibility: "private" }, true), true);
	assert.equal(isPostBuilt({ visibility: "unlisted" }, true), true);
	assert.equal(isPostBuilt(publicPost, true), true);
});

test("只有公开、未加密、公开访问级别的文章能出现在聚合位置", () => {
	assert.equal(isPubliclyListed(publicPost), true);
	assert.equal(isPubliclyListed({}), true, "字段缺省按 public 处理");
	assert.equal(isPubliclyListed({ password: "123456" }), true);
	for (const hidden of [
		{ visibility: "unlisted" },
		{ visibility: "private" },
		{ accessLevel: "members-only" },
		{ accessLevel: "restricted" },
		{ encrypted: true },
		{ encrypted: true, encryptionId: "x" },
	]) {
		assert.equal(isPubliclyListed(hidden), false, JSON.stringify(hidden));
	}
});

test("hideFromSearch 和不可列出的文章都不进搜索索引", () => {
	assert.equal(isSearchIndexable(publicPost), true);
	assert.equal(isSearchIndexable({ hideFromSearch: true }), false);
	assert.equal(isSearchIndexable({ visibility: "unlisted" }), false);
	assert.equal(isSearchIndexable({ accessLevel: "members-only" }), false);
});

test("正文保护方式：没配全的保护按更严格的方式处理，绝不退回明文", () => {
	assert.equal(getPostProtection(publicPost), "none");
	assert.equal(getPostProtection({ visibility: "unlisted" }), "none");
	assert.equal(
		getPostProtection({ encrypted: true, encryptionId: "diary" }),
		"kv-password",
	);
	assert.equal(getPostProtection({ encrypted: true }), "login");
	assert.equal(getPostProtection({ encrypted: true, encryptionId: "" }), "login");
	assert.equal(getPostProtection({ accessLevel: "members-only" }), "login");
	assert.equal(getPostProtection({ accessLevel: "restricted" }), "login");
	assert.equal(getPostProtection({ visibility: "private" }), "login");
	assert.equal(
		getPostProtection({ visibility: "private", password: "123456" }),
		"login",
		"private 只给站长看，不能被文章密码放宽",
	);
	assert.equal(
		getPostProtection({
			visibility: "private",
			encrypted: true,
			encryptionId: "diary",
		}),
		"kv-password",
		"显式配置了 KV 密码的 private 文章，凭密码也能解锁",
	);
	assert.equal(getPostProtection({ password: "123456" }), "inline-password");
	assert.equal(
		getPostProtection({ password: "123456", accessLevel: "members-only" }),
		"login",
		"访问级别比文章密码更严格",
	);
});

test("上一篇/下一篇跳过隐藏文章，只链接可公开列出的文章", () => {
	// 新 → 旧
	const posts = [
		{ id: "a", listed: true },
		{ id: "diary", listed: false },
		{ id: "b", listed: true },
		{ id: "unlisted", listed: false },
		{ id: "c", listed: true },
	];
	const neighbors = findListedNeighbors(posts, (p) => p.listed);
	const ids = neighbors.map(({ prev, next }) => [next?.id, prev?.id]);

	assert.deepEqual(ids, [
		[undefined, "b"], // a：最新，没有下一篇；上一篇跳过 diary
		["a", "b"], // 隐藏文章自己的导航也只指向公开文章
		["a", "c"],
		["b", "c"],
		["b", undefined], // c：最早
	]);
});

test("没有公开文章时导航为空", () => {
	const neighbors = findListedNeighbors([{ id: "x" }], () => false);
	assert.deepEqual(neighbors, [{ prev: undefined, next: undefined }]);
});
