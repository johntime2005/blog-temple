/**
 * frontmatter 按键修改的单元测试（src/utils/frontmatter-edit.ts）
 *
 * 只改目标键，其余内容逐字节保留；改不安全时拒绝，而不是写坏文件。
 * 运行：pnpm test:unit
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	editFrontmatter,
	FrontmatterEditError,
	readFrontmatter,
	renderYamlValue,
	splitFrontmatter,
	stringifyFrontmatter,
} from "../src/utils/frontmatter-edit.ts";

const SAMPLE = `---
title: 示例文章
published: 2024-01-01
tags:
  - 日记
  - 生活
category: 博客   # 行尾注释
visibility: public        # public | unlisted | private

# 下面是 SEO
seoNoIndex: false
---
正文第一行

---
正文里的分隔线不是 frontmatter
`;

test("只替换目标键所在的行，注释、顺序和正文原样保留", () => {
	const out = editFrontmatter(SAMPLE, { visibility: "private" });
	assert.equal(
		out,
		SAMPLE.replace(
			"visibility: public        # public | unlisted | private\n",
			"visibility: private\n",
		),
	);
});

test("null 删除键（连同块状列表的续行），新键追加在末尾", () => {
	const out = editFrontmatter(SAMPLE, {
		tags: null,
		seoNoIndex: null,
		hideFromSearch: true,
	});
	const { data, parts } = readFrontmatter(out);
	assert.equal("tags" in data, false);
	assert.equal("seoNoIndex" in data, false);
	assert.equal(data.hideFromSearch, true);
	assert.equal(data.title, "示例文章");
	assert.match(parts.yaml, /# 下面是 SEO\nhideFromSearch: true\n$/);
	assert.ok(out.endsWith("---\n正文里的分隔线不是 frontmatter\n"));
});

test("设成与原来相同的值时不改这一行（保留原写法和行尾注释）", () => {
	assert.equal(
		editFrontmatter(SAMPLE, { visibility: "public", category: "博客" }),
		SAMPLE,
	);
});

test("删除不存在的键、undefined 的键都不改文件", () => {
	assert.equal(editFrontmatter(SAMPLE, { comment: null, draft: undefined }), SAMPLE);
});

test("顶格写的块状列表也按整块删除", () => {
	const src = "---\ntitle: x\ntags:\n- a\n- b\ncategory: 博客\n---\n";
	assert.equal(
		editFrontmatter(src, { tags: null }),
		"---\ntitle: x\ncategory: 博客\n---\n",
	);
});

test("保留 CRLF 换行和 BOM", () => {
	const src = "\uFEFF---\r\ntitle: x\r\naccessLevel: public\r\n---\r\nbody\r\n";
	assert.equal(
		editFrontmatter(src, { accessLevel: null, comment: false }),
		"\uFEFF---\r\ntitle: x\r\ncomment: false\r\n---\r\nbody\r\n",
	);
});

test("空 frontmatter 也能追加", () => {
	assert.equal(
		editFrontmatter("---\n---\nbody", { visibility: "unlisted" }),
		"---\nvisibility: unlisted\n---\nbody",
	);
});

test("字符串保守加引号，避免被读成日期、布尔或数字；published 例外", () => {
	assert.equal(renderYamlValue("private"), "private");
	assert.equal(renderYamlValue("members-only"), "members-only");
	assert.equal(renderYamlValue("yes"), '"yes"');
	assert.equal(renderYamlValue("No"), '"No"');
	assert.equal(renderYamlValue("2024-01-01"), '"2024-01-01"');
	assert.equal(renderYamlValue("2024-01-01", "published"), "2024-01-01");
	assert.equal(renderYamlValue("012"), '"012"');
	assert.equal(renderYamlValue("博客"), '"博客"');
	assert.equal(renderYamlValue('a: "b" # c'), '"a: \\"b\\" # c"');
	assert.equal(renderYamlValue(["a", "b c"]), '[a, "b c"]');
	assert.equal(renderYamlValue(true), "true");
	assert.equal(renderYamlValue(3), "3");
	assert.throws(() => renderYamlValue(Number.NaN), FrontmatterEditError);
});

test("写入的值读回来与预期一致", () => {
	const out = editFrontmatter(SAMPLE, {
		encryptionId: "2024-01-01",
		category: "日记: 私密",
		tags: ["a", "b, c"],
	});
	const { data } = readFrontmatter(out);
	assert.equal(data.encryptionId, "2024-01-01");
	assert.equal(data.category, "日记: 私密");
	assert.deepEqual(data.tags, ["a", "b, c"]);
});

test("没有 frontmatter、YAML 不合法、键重复、键名不合法时拒绝", () => {
	assert.throws(() => editFrontmatter("no frontmatter", { a: 1 }), FrontmatterEditError);
	assert.throws(
		() => editFrontmatter("---\ntitle: [unclosed\n---\n", { a: 1 }),
		FrontmatterEditError,
	);
	assert.throws(
		() => editFrontmatter("---\na: 1\na: 2\n---\n", { a: 3 }),
		FrontmatterEditError,
	);
	assert.throws(
		() => editFrontmatter(SAMPLE, { "bad key": 1 }),
		FrontmatterEditError,
	);
	assert.throws(
		() => editFrontmatter(SAMPLE, JSON.parse('{"__proto__": 1}')),
		FrontmatterEditError,
	);
});

test("splitFrontmatter 只认文件开头的 ---，正文里的 --- 不影响", () => {
	const parts = splitFrontmatter(SAMPLE);
	assert.ok(parts);
	assert.ok(parts.body.startsWith("正文第一行"));
	assert.equal(splitFrontmatter("title: x\n---\n"), null);
	assert.equal(splitFrontmatter("---\ntitle: x\n"), null, "没有结尾的 ---");
});

test("stringifyFrontmatter 生成的内容能被读回", () => {
	const text = stringifyFrontmatter({
		title: "新分类",
		published: "2026-12-08",
		order: 3,
		showInHome: false,
		skipped: undefined,
		empty: null,
	});
	assert.equal(
		text,
		'---\ntitle: "新分类"\npublished: 2026-12-08\norder: 3\nshowInHome: false\n---\n',
	);
	// 与 Astro 一样用 js-yaml 读：不加引号的日期是 Date
	assert.deepEqual(readFrontmatter(text).data, {
		title: "新分类",
		published: new Date("2026-12-08T00:00:00.000Z"),
		order: 3,
		showInHome: false,
	});
});

test("日期按 Astro 的读法核对：缺秒的时间会被读成字符串，拒绝写入", () => {
	const src = "---\ntitle: x\npublished: 2024-01-01\n---\n";
	assert.throws(
		() => editFrontmatter(src, { published: "2024-01-02T10:00" }),
		FrontmatterEditError,
	);
	assert.throws(
		() => editFrontmatter(src, { updated: "2024-01-02T10:00:00+0800" }),
		FrontmatterEditError,
	);
	assert.throws(
		() => stringifyFrontmatter({ published: "not-a-date" }),
		FrontmatterEditError,
	);
	const ok = editFrontmatter(src, { updated: "2024-01-02T10:00:00+08:00" });
	assert.ok(readFrontmatter(ok).data.updated instanceof Date);
	// 日期没变：保留原来那一行
	assert.equal(editFrontmatter(src, { published: "2024-01-01" }), src);
});
