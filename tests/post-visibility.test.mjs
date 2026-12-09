/**
 * 文章可见性策略的单元测试（src/utils/post-visibility.ts）
 *
 * 运行：pnpm test:unit（经 tsx 加载 TypeScript 源码）
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_POST_SETTINGS } from "../src/utils/post-settings.ts";
import {
	findListedNeighbors,
	getPostProtection,
	isPostBuilt,
	isPubliclyListed,
	isSearchIndexable,
} from "../src/utils/post-visibility.ts";

// 这些函数接收的是「生效」的设置（getPosts() 已按分类算好，每一项都有值），
// 测试里在全站默认值上改出各种情况
const post = (overrides = {}) => ({ ...DEFAULT_POST_SETTINGS, ...overrides });

test("只有草稿在生产环境不生成页面", () => {
	assert.equal(isPostBuilt({ draft: true }, true), false);
	assert.equal(isPostBuilt({ draft: true }, false), true, "开发环境照常预览草稿");
	// private 照常生成页面（正文加密），站长要能从私密清单打开它
	assert.equal(isPostBuilt(post({ visibility: "private" }), true), true);
	assert.equal(isPostBuilt(post({ visibility: "unlisted" }), true), true);
	assert.equal(isPostBuilt(post(), true), true);
});

test("只有公开、未加密、公开访问级别的文章能出现在聚合位置", () => {
	assert.equal(isPubliclyListed(post()), true);
	assert.equal(isPubliclyListed(post({ password: "123456" })), true);
	for (const hidden of [
		{ visibility: "unlisted" },
		{ visibility: "private" },
		{ accessLevel: "members-only" },
		{ accessLevel: "restricted" },
		{ encrypted: true },
		{ encrypted: true, encryptionId: "x" },
	]) {
		assert.equal(isPubliclyListed(post(hidden)), false, JSON.stringify(hidden));
	}
});

test("误传原始 frontmatter（字段缺省）时按受保护处理，不会被当成公开文章", () => {
	assert.equal(isPubliclyListed({}), false);
	assert.equal(isPubliclyListed({ visibility: "public", accessLevel: "public" }), false);
	assert.equal(isSearchIndexable({}), false);
	assert.equal(getPostProtection({}), "login");
	assert.equal(getPostProtection({ visibility: "public", accessLevel: "public" }), "login");
	assert.equal(getPostProtection({ encrypted: false, accessLevel: "public" }), "login");
});

test("hideFromSearch 和不可列出的文章都不进搜索索引", () => {
	assert.equal(isSearchIndexable(post()), true);
	assert.equal(isSearchIndexable(post({ hideFromSearch: true })), false);
	assert.equal(isSearchIndexable(post({ visibility: "unlisted" })), false);
	assert.equal(isSearchIndexable(post({ accessLevel: "members-only" })), false);
});

test("正文保护方式：没配全的保护按更严格的方式处理，绝不退回明文", () => {
	assert.equal(getPostProtection(post()), "none");
	assert.equal(getPostProtection(post({ visibility: "unlisted" })), "none");
	assert.equal(
		getPostProtection(post({ encrypted: true, encryptionId: "diary" })),
		"kv-password",
	);
	assert.equal(getPostProtection(post({ encrypted: true })), "login");
	assert.equal(
		getPostProtection(post({ encrypted: true, encryptionId: "" })),
		"login",
	);
	assert.equal(getPostProtection(post({ accessLevel: "members-only" })), "login");
	assert.equal(getPostProtection(post({ accessLevel: "restricted" })), "login");
	assert.equal(getPostProtection(post({ visibility: "private" })), "login");
	assert.equal(
		getPostProtection(post({ visibility: "private", password: "123456" })),
		"login",
		"private 只给站长看，不能被文章密码放宽",
	);
	assert.equal(
		getPostProtection(
			post({ visibility: "private", encrypted: true, encryptionId: "diary" }),
		),
		"kv-password",
		"显式配置了 KV 密码的 private 文章，凭密码也能解锁",
	);
	assert.equal(getPostProtection(post({ password: "123456" })), "inline-password");
	assert.equal(
		getPostProtection(post({ password: "123456", accessLevel: "members-only" })),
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
