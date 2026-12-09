/**
 * 文章设置继承规则的单元测试（src/utils/post-settings.ts）
 *
 * 规则：文章自己写了用文章的，没写用分类的，分类也没写用全站默认。
 * 运行：pnpm test:unit
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	DEFAULT_POST_SETTINGS,
	getCategoryPostDefaults,
	getPostOverrides,
	isSettingValueSet,
	normalizeCategoryName,
	POST_SETTING_KEYS,
	POST_SETTING_SPECS,
	resolvePostSettings,
	validatePostSetting,
} from "../src/utils/post-settings.ts";
import {
	getPostProtection,
	isPubliclyListed,
} from "../src/utils/post-visibility.ts";

test("没有分类、文章也没写：全部是全站默认值", () => {
	const { settings, sources, invalid } = resolvePostSettings({});
	assert.deepEqual(settings, DEFAULT_POST_SETTINGS);
	for (const key of POST_SETTING_KEYS) assert.equal(sources[key], "default");
	assert.deepEqual(invalid, []);
});

test("文章没写的项跟随分类，写了的项用文章自己的（逐项独立）", () => {
	const category = { hideFromSearch: true, comment: false, visibility: "unlisted" };
	const post = { comment: true };
	const { settings, sources } = resolvePostSettings(post, category);
	assert.equal(settings.hideFromSearch, true);
	assert.equal(sources.hideFromSearch, "category");
	assert.equal(settings.visibility, "unlisted");
	assert.equal(sources.visibility, "category");
	assert.equal(settings.comment, true, "文章的显式值优先于分类");
	assert.equal(sources.comment, "post");
	assert.equal(settings.seoNoIndex, false);
	assert.equal(sources.seoNoIndex, "default");
});

test("null、空字符串和缺省都算没写，会继承分类", () => {
	const category = { visibility: "private", encryptionId: "travel" };
	const { settings, sources } = resolvePostSettings(
		{ visibility: null, encryptionId: "" },
		category,
	);
	assert.equal(settings.visibility, "private");
	assert.equal(sources.visibility, "category");
	assert.equal(settings.encryptionId, "travel");
	assert.equal(isSettingValueSet(false), true, "false 是写了的值");
	assert.equal(isSettingValueSet(0), true);
	assert.equal(isSettingValueSet(""), false);
	assert.equal(isSettingValueSet("  "), false, "只有空白也算没写");
	assert.equal(isSettingValueSet(null), false);
	assert.equal(isSettingValueSet(undefined), false);
});

test("分类的 showInHome 对应文章 hideFromHome 的取反，分类上的 hideFromHome 不起作用", () => {
	assert.equal(
		resolvePostSettings({}, { showInHome: false }).settings.hideFromHome,
		true,
	);
	assert.equal(
		resolvePostSettings({}, { showInHome: true }).settings.hideFromHome,
		false,
	);
	assert.equal(
		resolvePostSettings({ hideFromHome: false }, { showInHome: false }).settings
			.hideFromHome,
		false,
		"文章显式 hideFromHome: false 可以让它在隐藏首页的分类里照样上首页",
	);
	const ignored = resolvePostSettings({}, { hideFromHome: true });
	assert.equal(ignored.settings.hideFromHome, false);
	assert.equal(ignored.sources.hideFromHome, "default");
});

test("分类统一加密：共用 encryptionId 的走 KV 密码，文章可以换自己的密码或显式退出", () => {
	const category = { encrypted: true, encryptionId: "travel" };

	const inherited = resolvePostSettings({}, category).settings;
	assert.equal(getPostProtection(inherited), "kv-password");
	assert.equal(inherited.encryptionId, "travel");
	assert.equal(isPubliclyListed(inherited), false);

	const ownPassword = resolvePostSettings({ encryptionId: "post-x" }, category);
	assert.equal(getPostProtection(ownPassword.settings), "kv-password");
	assert.equal(ownPassword.settings.encryptionId, "post-x");

	const optOut = resolvePostSettings({ encrypted: false }, category).settings;
	assert.equal(getPostProtection(optOut), "none");
	assert.equal(isPubliclyListed(optOut), true);
});

test("分类加密但没给 encryptionId：按更严格的「仅站长」处理", () => {
	const settings = resolvePostSettings({}, { encrypted: true }).settings;
	assert.equal(getPostProtection(settings), "login");
	assert.equal(isPubliclyListed(settings), false);
});

test("私密分类下文章显式写 public 就是公开文章（精细管理优先）", () => {
	const category = { visibility: "private", accessLevel: "members-only" };
	assert.equal(getPostProtection(resolvePostSettings({}, category).settings), "login");
	const shared = resolvePostSettings(
		{ visibility: "public", accessLevel: "public" },
		category,
	).settings;
	assert.equal(getPostProtection(shared), "none");
	assert.equal(isPubliclyListed(shared), true);
});

test("取值不合法的项按最严格的值处理并报告，不会退回公开", () => {
	const { settings, sources, invalid } = resolvePostSettings(
		{ visibility: "Public", comment: "false" },
		{ visibility: "unlisted", seoNoIndex: "yes" },
	);
	assert.equal(settings.visibility, "private", "文章写错了不退回分类的值");
	assert.equal(sources.visibility, "post");
	assert.equal(settings.comment, false);
	assert.equal(settings.seoNoIndex, true);
	assert.equal(sources.seoNoIndex, "category");
	assert.deepEqual(
		invalid.map(({ key, from }) => `${from}:${key}`).sort(),
		["category:seoNoIndex", "post:comment", "post:visibility"],
	);
	assert.equal(isPubliclyListed(settings), false);
	assert.equal(getPostProtection(settings), "login");
});

test("继承来的密码解不开文章自己设的限制（日记 members-only + 加密分类）", () => {
	const category = { encrypted: true, encryptionId: "diary-shared" };
	for (const own of [
		{ accessLevel: "members-only" },
		{ accessLevel: "restricted" },
		{ visibility: "private" },
		{ visibility: "private", encrypted: true },
	]) {
		const { settings, ignored } = resolvePostSettings(own, category);
		assert.equal(getPostProtection(settings), "login", JSON.stringify(own));
		assert.equal(settings.encryptionId, "");
		assert.deepEqual(
			ignored.map(({ key, from, value }) => [key, from, value]),
			[["encryptionId", "category", "diary-shared"]],
		);
	}
	// 文章自己写了 encrypted: true 和 encryptionId，就是有意用这个密码
	const optIn = resolvePostSettings(
		{ accessLevel: "members-only", encrypted: true, encryptionId: "diary-shared" },
		category,
	);
	assert.equal(getPostProtection(optIn.settings), "kv-password");
	assert.deepEqual(optIn.ignored, []);
	// 只写 encryptionId 不够：文章自己的设置是仅站长，分类的 encrypted 不能把它放宽成凭密码可读
	const idOnly = resolvePostSettings(
		{ accessLevel: "members-only", encryptionId: "diary-shared" },
		category,
	);
	assert.equal(getPostProtection(idOnly.settings), "login");
	assert.equal(idOnly.ignored[0].from, "post");
	// 分类自己同时设了私密和密码：同一级，密码照常可用
	const sameLevel = resolvePostSettings({}, { ...category, visibility: "private" });
	assert.equal(getPostProtection(sameLevel.settings), "kv-password");
	// 文章自己设的密码可以解开分类的限制
	const ownPassword = resolvePostSettings(
		{ encrypted: true, encryptionId: "mine" },
		{ visibility: "private" },
	);
	assert.equal(getPostProtection(ownPassword.settings), "kv-password");
});

test("文章只写 encrypted: true、没写 encryptionId：跟随分类的密码（规则 2）", () => {
	// 分类提供共用密码但默认不加密，单篇文章选择加密
	const optIn = resolvePostSettings({ encrypted: true }, { encryptionId: "travel" });
	assert.equal(getPostProtection(optIn.settings), "kv-password");
	assert.equal(optIn.settings.encryptionId, "travel");
	assert.deepEqual(optIn.ignored, []);
	// 加密分类下文章重复写 encrypted: true
	const repeat = resolvePostSettings(
		{ encrypted: true },
		{ encrypted: true, encryptionId: "travel" },
	);
	assert.equal(getPostProtection(repeat.settings), "kv-password");
	// 分类没有密码：只有站长能看
	assert.equal(getPostProtection(resolvePostSettings({ encrypted: true }, {}).settings), "login");
	// 分类给了密码但没加密，文章也没加密：密码不起作用
	assert.equal(
		getPostProtection(resolvePostSettings({}, { encryptionId: "leftover" }).settings),
		"none",
	);
});

test("行内密码不会解除分类的私密设置；文章显式公开后才按行内密码处理", () => {
	const category = { visibility: "private" };
	const inherited = resolvePostSettings({}, category).settings;
	assert.equal(getPostProtection({ ...inherited, password: "123" }), "login");
	const explicit = resolvePostSettings({ visibility: "public" }, category).settings;
	assert.equal(getPostProtection({ ...explicit, password: "123" }), "inline-password");
});

test("validatePostSetting 拒绝未知键和错误类型", () => {
	assert.equal(validatePostSetting("visibility", "private"), null);
	assert.equal(validatePostSetting("encryptionId", "x"), null);
	assert.equal(validatePostSetting("comment", false), null);
	assert.notEqual(validatePostSetting("visibility", "secret"), null);
	assert.notEqual(validatePostSetting("comment", "true"), null);
	assert.notEqual(validatePostSetting("encryptionId", 1), null);
	assert.notEqual(validatePostSetting("encryptionId", "has space"), null);
	assert.notEqual(validatePostSetting("encryptionId", "x".repeat(101)), null);
	assert.equal(validatePostSetting("encryptionId", "旅行-2024"), null);
	assert.notEqual(validatePostSetting("password", "x"), null, "password 不可继承");
	assert.notEqual(validatePostSetting("draft", true), null, "draft 不可继承");
	assert.notEqual(validatePostSetting("__proto__", true), null);
});

test("getCategoryPostDefaults 只返回分类写了的项，写错的按最严格的值", () => {
	assert.deepEqual(getCategoryPostDefaults(undefined), {});
	assert.deepEqual(
		getCategoryPostDefaults({
			title: "日记",
			showInHome: false,
			accessLevel: "members-only",
			comment: "nope",
		}),
		{ hideFromHome: true, accessLevel: "members-only", comment: false },
	);
});

test("getPostOverrides 只返回文章写了且合法的项", () => {
	assert.deepEqual(
		getPostOverrides({
			title: "x",
			draft: false,
			hideFromSearch: true,
			encryptionId: "",
			visibility: "nope",
		}),
		{ hideFromSearch: true },
	);
});

test("分类名比较前去掉首尾空白", () => {
	assert.equal(normalizeCategoryName("  博客 "), "博客");
	assert.equal(normalizeCategoryName(null), "");
	assert.equal(normalizeCategoryName(undefined), "");
	assert.equal(normalizeCategoryName(42), "");
});

test("content.config.ts 里的枚举字面量与 POST_SETTING_SPECS 一致", () => {
	const source = readFileSync(
		new URL("../src/content.config.ts", import.meta.url),
		"utf8",
	);
	const literal = (name) =>
		JSON.parse(
			source
				.match(new RegExp(`const ${name} = (\\[[^\\]]*\\]) as const`))[1]
				.replace(/,\s*\]/, "]"),
		);
	assert.deepEqual(literal("POST_VISIBILITY_VALUES"), POST_SETTING_SPECS.visibility.values);
	assert.deepEqual(literal("POST_ACCESS_LEVEL_VALUES"), POST_SETTING_SPECS.accessLevel.values);
});
