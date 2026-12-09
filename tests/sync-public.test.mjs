/**
 * 同步到公开仓库的文章挑选（scripts/sync-public.js）与清理多余设置的迁移脚本
 * （scripts/migrate-post-settings.ts）的单元测试。
 *
 * 运行：pnpm test:unit
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { findRemovableSettings } from "../scripts/migrate-post-settings.ts";
import { decidePostSync, loadCategories } from "../scripts/sync-public.js";

const synced = { title: "教程", syncToPublic: true };

test("文章跟随分类的 syncToPublic，也可以单独开启或关闭", () => {
	assert.equal(decidePostSync({ title: "a" }, synced).sync, true);
	assert.equal(decidePostSync({ title: "a" }, { title: "博客" }).sync, false);
	assert.equal(decidePostSync({ title: "a" }, undefined).sync, false);
	assert.equal(
		decidePostSync({ title: "a", syncToPublic: false }, synced).sync,
		false,
		"文章单独关闭",
	);
	assert.equal(
		decidePostSync({ title: "a", syncToPublic: true }, { title: "博客" }).sync,
		true,
		"文章单独开启",
	);
});

test("开启了同步也不同步草稿和任何受保护、不公开列出的文章", () => {
	for (const fm of [
		{ draft: true },
		{ visibility: "unlisted" },
		{ visibility: "private" },
		{ accessLevel: "members-only" },
		{ encrypted: true },
		{ encrypted: true, encryptionId: "x" },
		{ password: "123456" },
	]) {
		const decision = decidePostSync({ title: "a", ...fm }, synced);
		assert.equal(decision.sync, false, JSON.stringify(fm));
	}
	// 继承来的保护同样生效
	assert.equal(
		decidePostSync({ title: "a" }, { ...synced, visibility: "private" }).sync,
		false,
	);
	assert.equal(
		decidePostSync({ title: "a" }, { ...synced, encrypted: true }).sync,
		false,
	);
	// 文章显式公开，覆盖了私密分类
	assert.equal(
		decidePostSync(
			{ title: "a", visibility: "public" },
			{ ...synced, visibility: "private" },
		).sync,
		true,
	);
});

test("设置写错的文章不同步（不知道作者本意，按不公开处理）", () => {
	const decision = decidePostSync({ title: "a", visibility: "Public" }, synced);
	assert.equal(decision.sync, false);
	assert.match(decision.reason, /visibility/);
	assert.equal(decidePostSync(null, synced).sync, false);
});

test("迁移：删掉空值和工具写入的默认值，保留有意的设置", () => {
	const post = {
		title: "x",
		draft: false,
		accessLevel: "public",
		hideFromSearch: true,
		encryptionId: "",
		comment: true,
		lang: "",
	};
	assert.deepEqual(
		findRemovableSettings(post, undefined).map((r) => r.key).sort(),
		["accessLevel", "comment", "encryptionId"],
	);
});

test("迁移：分类给了不同的值时，默认值是有效的覆盖，不能删", () => {
	const category = { comment: false, accessLevel: "members-only" };
	const removable = findRemovableSettings(
		{ comment: true, accessLevel: "public" },
		category,
	);
	assert.deepEqual(removable, []);
});

test("迁移：与分类相同的非默认值只在 --all-redundant 时删", () => {
	const category = { showInHome: false, hideFromSearch: true };
	const post = { hideFromHome: true, hideFromSearch: true, visibility: "private" };
	assert.deepEqual(findRemovableSettings(post, category), []);
	assert.deepEqual(
		findRemovableSettings(post, category, { allRedundant: true })
			.map((r) => r.key)
			.sort(),
		["hideFromHome", "hideFromSearch"],
	);
});

test("迁移：即使 --all-redundant 也不删起保护作用的值", () => {
	const category = {
		accessLevel: "members-only",
		visibility: "private",
		encrypted: true,
		encryptionId: "diary",
		hideFromSearch: true,
	};
	const post = { ...category };
	assert.deepEqual(
		findRemovableSettings(post, category, { allRedundant: true }).map((r) => r.key),
		["hideFromSearch"],
	);
});

test("迁移：不合法的值不碰，留给构建报错", () => {
	assert.deepEqual(findRemovableSettings({ visibility: "Public" }, undefined), []);
});

test("分类文件解析失败或标题重复时中止同步（不能让文章丢掉分类的保护）", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "sync-categories-"));
	try {
		writeFileSync(path.join(dir, "a.md"), '---\ntitle: "日记"\nvisibility: private\n---\n');
		assert.equal(loadCategories(dir).get("日记").data.visibility, "private");

		writeFileSync(path.join(dir, "b.md"), '---\ntitle: " 日记 "\n---\n');
		assert.throws(() => loadCategories(dir), /标题都是「日记」/);

		rmSync(path.join(dir, "b.md"));
		writeFileSync(path.join(dir, "c.md"), "---\ntitle: [broken\n---\n");
		assert.throws(() => loadCategories(dir), /无法解析/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("分类有不认识的字段（构建也会失败）时中止；子目录里的分类也读", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "sync-categories-"));
	try {
		mkdirSync(path.join(dir, "nested"));
		writeFileSync(path.join(dir, "nested", "diary.md"), '---\ntitle: "日记"\naccessLevel: members-only\n---\n');
		assert.equal(loadCategories(dir).get("日记").data.accessLevel, "members-only");

		writeFileSync(path.join(dir, "typo.md"), '---\ntitle: "教程"\nvisiblity: private\n---\n');
		assert.throws(() => loadCategories(dir), /visiblity/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("draft 除了没写和 false，其余写法一律不同步", () => {
	for (const draft of ["true", "yes", 1, "false"]) {
		assert.equal(decidePostSync({ title: "a", draft }, synced).sync, false, JSON.stringify(draft));
	}
	assert.equal(decidePostSync({ title: "a", draft: false }, synced).sync, true);
	assert.equal(decidePostSync({ title: "a", draft: null }, synced).sync, true);
});
