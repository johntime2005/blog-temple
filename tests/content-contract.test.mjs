/**
 * 写作工具与构建之间的契约：CMS 能写出的每一种值，构建都要接受；后台 API 的整篇检查与构建的 schema 一致。
 *
 * 一篇文章的一个字段不合 schema，整站构建就会失败，网站停在旧版本。2026-12 用 CMS 新建的文章没填「更新日期」，
 * Sveltia 存成了 updated: ''，构建因此失败。规则分散在三处：CMS 的字段配置（src/utils/cms-config.ts）、
 * 构建的 schema（src/content.config.ts）、后台 API 的检查（functions/_lib/content-files.ts），这里把它们对起来：
 * 按 CMS 的实际配置逐个字段生成它能写出的值，模拟 Sveltia 写文件（yaml 包，选项与 Sveltia 0.176 相同），
 * 按 Astro 的方式读回（js-yaml），再用 content.config.ts 里真实的 schema 校验。
 *
 * 两个 YAML 库的规则不同：Sveltia 按 YAML 1.2 写，2024-01-01 这样的字符串不加引号；
 * Astro 用的 js-yaml 会把它读成 Date。字符串字段要么在 schema 里转回文字，要么在 CMS 里用 pattern 挡住。
 */

import assert from "node:assert/strict";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse, stringify } from "yaml";
import { validateWholeFrontmatter } from "../functions/_lib/content-files.ts";
import { buildCmsConfig, listPostSubdirs } from "../src/utils/cms-config.ts";
import {
	isYamlTimestamp,
	readFrontmatter,
} from "../src/utils/frontmatter-edit.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** 列出目录下的所有文件（相对仓库根目录、以 / 开头，与 import.meta.glob 的键相同） */
function listFiles(dir, pattern) {
	const walk = (path) =>
		readdirSync(path).flatMap((name) => {
			const full = join(path, name);
			return statSync(full).isDirectory() ? walk(full) : [full];
		});
	return walk(join(ROOT, dir))
		.filter((file) => pattern.test(file))
		.map((file) => `/${relative(ROOT, file).split("\\").join("/")}`);
}

/** src/content.config.ts 里真实的 schema：把 astro:content、astro/loaders 换成桩，其余原样执行 */
async function loadSchemas() {
	const source = readFileSync(join(ROOT, "src/content.config.ts"), "utf8");
	const imports = source.match(/^import .*$/gm) ?? [];
	assert.deepEqual(
		imports,
		[
			'import { defineCollection } from "astro:content";',
			'import { glob } from "astro/loaders";',
			'import { z } from "astro/zod";',
		],
		"content.config.ts 的 import 变了，要同步修改这里加载 schema 的方式",
	);
	const runnable = source
		.replace(
			imports[0],
			"const defineCollection = (config: unknown) => config;",
		)
		.replace(imports[1], "const glob = (options: unknown) => options;")
		.replace(
			imports[2],
			`import { z } from ${JSON.stringify(import.meta.resolve("astro/zod"))};`,
		);
	const dir = mkdtempSync(join(tmpdir(), "content-config-"));
	after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "content.config.ts");
	writeFileSync(file, runnable);
	const { collections } = await import(pathToFileURL(file).href);
	return {
		posts: collections.posts.schema,
		categories: collections.categories.schema,
	};
}

const schemas = await loadSchemas();
const cms = parse(
	buildCmsConfig({
		origin: "https://blog.example.com",
		subdirs: listPostSubdirs(listFiles("src/content/posts", /\.mdx?$/)),
	}),
);
const postCollections = cms.collections.filter((c) =>
	c.folder?.startsWith("src/content/posts"),
);
const categoryCollection = cms.collections.find((c) => c.name === "categories");

/** Sveltia 0.176 写 YAML 的选项（来自它的源码，output.yaml 可以改缩进和引号） */
function sveltiaYamlOptions(output) {
	const {
		indent_size = 2,
		indent_sequences = true,
		quote = "none",
	} = output?.yaml ?? {};
	return {
		indent: indent_size,
		indentSeq: indent_sequences,
		lineWidth: 0,
		defaultKeyType: "PLAIN",
		defaultStringType:
			quote === "double"
				? "QUOTE_DOUBLE"
				: quote === "single"
					? "QUOTE_SINGLE"
					: "PLAIN",
		singleQuote: quote !== "double",
	};
}

/** Sveltia 认为是「空」的值：null、空字符串、空数组、空对象 */
const isEmptyForCms = (value) =>
	value === null ||
	value === undefined ||
	value === "" ||
	(Array.isArray(value) && value.length === 0) ||
	(typeof value === "object" &&
		!(value instanceof Date) &&
		!Array.isArray(value) &&
		Object.keys(value).length === 0);

const isRequired = (field) => field.required !== false;

/** 模拟 Sveltia 保存一篇文章：按字段顺序写出 frontmatter，开了 omit_empty_optional_fields 时省略空的可选字段 */
function saveLikeSveltia(fields, values, output) {
	const data = {};
	for (const field of fields) {
		if (field.widget === "markdown" || !(field.name in values)) continue;
		const value = values[field.name];
		if (
			output?.omit_empty_optional_fields === true &&
			!isRequired(field) &&
			isEmptyForCms(value)
		) {
			continue;
		}
		data[field.name] = value;
	}
	return `---\n${stringify(data, sveltiaYamlOptions(output))}---\n\n正文\n`;
}

/** 人会往文字框里填的内容：日期和数字样式、YAML 关键字、特殊符号开头 */
const TEXT_SAMPLES = [
	"普通的文字",
	"2026-12-09",
	"2026-12-09 22:30:00",
	"2026-12-09T22:30:00+08:00",
	"2026-12-9",
	"2026",
	"3.14",
	"0x1F",
	"1_000",
	"true",
	"False",
	"null",
	"~",
	"yes",
	"no",
	".inf",
	"a: b",
	"# 井号开头",
	"- 列表开头",
	"'单引号'",
	'"双引号"',
	" 前后有空格 ",
];

/** 某个字段在 CMS 里能被保存成的值（Sveltia 会按 required、pattern、min、max 拦下其余的） */
function samplesFor(collection, field) {
	const where = `${collection.name}.${field.name}`;
	const optional = isRequired(field) ? [] : ["", null];
	const widget = field.widget ?? "string";
	switch (widget) {
		case "string":
		case "text": {
			let values = [
				...TEXT_SAMPLES,
				...(widget === "text" ? ["第一行\n第二行"] : []),
			];
			if (field.pattern) {
				const re = new RegExp(field.pattern[0]);
				values = values.filter((v) => re.test(v));
			}
			return [...values, ...(isRequired(field) ? [] : ["", "   "])];
		}
		case "datetime":
			assert.equal(
				field.format,
				"YYYY-MM-DD",
				`${where}：日期格式变了，要在这里补上对应的样本`,
			);
			return ["2026-12-09", ...optional];
		case "number": {
			const isInt = (field.value_type ?? "int") === "int";
			const candidates = [
				-100,
				-1,
				0,
				1,
				3,
				5,
				6,
				99,
				100,
				...(isInt ? [] : [2.5]),
			];
			const inRange = candidates.filter(
				(n) =>
					(field.min === undefined || n >= field.min) &&
					(field.max === undefined || n <= field.max),
			);
			return [...inRange, ...(isRequired(field) ? [] : [null])];
		}
		case "boolean":
			return [true, false];
		case "select":
			assert.ok(!field.multiple, `${where}：多选还没有覆盖`);
			return [
				...field.options.map((o) => (typeof o === "object" ? o.value : o)),
				...optional,
			];
		case "list":
			assert.ok(
				!field.field && !field.fields,
				`${where}：带子字段的列表还没有覆盖`,
			);
			return [
				[],
				["随笔", "生活"],
				["", "随笔"],
				...TEXT_SAMPLES.map((t) => [t]),
			];
		case "relation":
			// 引用分类名：分类名本身由分类集合的 title 字段约束（见下面的 pattern 测试）
			return ["游记", "2026-12-9", ...optional];
		case "image":
			return [
				"/assets/images/cover.png",
				"https://example.com/a.jpg",
				...optional,
			];
		case "color":
			return ["#3b82f6", ...optional];
		default:
			throw new Error(
				`${where}：没有覆盖的 widget「${widget}」，请在 samplesFor 里补上`,
			);
	}
}

/** 新建一篇时 CMS 填进去的值：有默认值的用默认值，其余必填字段取第一个样本 */
function initialValues(collection) {
	const values = {};
	for (const field of collection.fields) {
		if (field.widget === "markdown") continue;
		if ("default" in field) values[field.name] = field.default;
		else if (isRequired(field))
			values[field.name] = samplesFor(collection, field)[0];
	}
	return values;
}

const TEXT_WIDGETS = new Set(["string", "text"]);

/**
 * 逐个字段换成每个样本，保存、读回、校验。返回失败的情况（空数组表示都通过）。
 * 文字框里填的内容，构建后要原样拿到（日期样式的带时间写法除外：原来的格式已无从得知）。
 */
function checkCollection(collection, schema, output, { admin }) {
	const failures = [];
	const base = initialValues(collection);
	for (const field of collection.fields) {
		if (field.widget === "markdown") continue;
		for (const sample of samplesFor(collection, field)) {
			const file = saveLikeSveltia(
				collection.fields,
				{ ...base, [field.name]: sample },
				output,
			);
			const label = `${collection.name}.${field.name} = ${JSON.stringify(sample)}`;
			const { data } = readFrontmatter(file);
			const result = schema.safeParse(data);
			if (!result.success) {
				failures.push(
					`${label}：构建失败（${result.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("；")}）`,
				);
				continue;
			}
			if (admin) {
				try {
					validateWholeFrontmatter(data, data);
				} catch (err) {
					failures.push(
						`${label}：构建接受，后台整篇保存却拒绝（${err.message}）`,
					);
				}
			}
			const built = result.data[field.name];
			const exact =
				typeof sample === "string" &&
				sample.trim() !== "" &&
				!(isYamlTimestamp(sample) && /[Tt ]\d/.test(sample));
			if (
				TEXT_WIDGETS.has(field.widget ?? "string") &&
				exact &&
				field.name in result.data &&
				built !== sample
			) {
				failures.push(`${label}：构建拿到的是 ${JSON.stringify(built)}`);
			}
		}
	}
	return failures;
}

const OUTPUTS = [
	["CMS 的实际配置", cms.output],
	// 线上曾经出过 omit_empty_optional_fields 写错位置、没生效的情况：空值照样写进文件，构建也不能失败
	["不省略空字段", { ...cms.output, omit_empty_optional_fields: false }],
];

for (const [mode, output] of OUTPUTS) {
	test(`CMS 能写出的文章，构建都接受，后台也能整篇保存（${mode}）`, () => {
		assert.ok(postCollections.length >= 3, "没找到文章集合");
		const failures = postCollections.flatMap((collection) =>
			checkCollection(collection, schemas.posts, output, { admin: true }),
		);
		assert.deepEqual(failures, []);
	});

	test(`CMS 能写出的分类，构建都接受（${mode}）`, () => {
		assert.ok(categoryCollection, "没找到分类集合");
		assert.deepEqual(
			checkCollection(categoryCollection, schemas.categories, output, {
				admin: false,
			}),
			[],
		);
	});
}

test("分类名的 pattern 正好挡住会被读成日期的写法（文章引用分类名时不加引号）", () => {
	const field = categoryCollection.fields.find((f) => f.name === "title");
	const re = new RegExp(field.pattern[0]);
	for (const value of [
		...TEXT_SAMPLES,
		"2026-1-9 1:02:03",
		"2026-12-09t22:30:00.5Z",
		"2026-12-09 22:30:00 +8",
		"2026-12-09\t22:30:00",
		"2026-12-09 旅行",
		"２０２６-12-09",
	]) {
		assert.equal(
			re.test(value),
			!isYamlTimestamp(value),
			JSON.stringify(value),
		);
	}
});

test("旧版 CMS 写进文件的空值（updated: ''、featuredLevel: null 等）构建接受，后台也能整篇保存", () => {
	const files = [
		// 2026-12-09 用旧配置的 CMS 修改《西安行》后的 frontmatter
		"---\ndir: 游记\ntitle: 西安行\npublished: 2026-04-05\nupdated: ''\ndescription: 西安行\ncategory: 游记\ntags:\n  - 游记\ndraft: false\nhideFromSearch: false\ncustomOrder: null\nfeaturedLevel: null\naccessLevel: public\nlang: zh_CN\n---\n正文\n",
		// 同一天用旧配置新建的文章：所有字段都写了，没填的是空字符串
		"---\ndir: 碎碎念\ntitle: 人生何处不青山？终不似，少年游\npublished: 2026-12-09\nupdated: ''\ndescription: 往事云烟却不散\nimage: ''\ncategory: ''\ntags: []\ndraft: false\npinned: false\nvisibility: public\nhideFromHome: false\nhideFromArchive: false\nhideFromSearch: false\nshowInWidget: true\ncustomOrder: null\nfeaturedLevel: 0\npostLayout: default\nseoNoIndex: false\nseoNoFollow: false\naccessLevel: public\nencrypted: false\nencryptionId: ''\nlang: ''\nauthor: ''\ncomment: true\nsourceLink: ''\nlicenseName: ''\nlicenseUrl: ''\n---\n正文\n",
		// 手写时只写了键、没写值
		"---\ntitle: 只写了键\npublished: 2026-12-09\nupdated:\ndescription:\nimage:\ntags:\nlang:\npinned:\nauthor:\nfeaturedLevel:\npostLayout:\ncustomOrder:\npasswordHint:\n---\n正文\n",
	];
	for (const file of files) {
		const { data } = readFrontmatter(file);
		const result = schemas.posts.safeParse(data);
		assert.ok(result.success, `${data.title}：${result.error?.message}`);
		assert.equal(result.data.updated, undefined);
		assert.equal(result.data.featuredLevel, 0);
		assert.doesNotThrow(() => validateWholeFrontmatter(data, data), data.title);
	}
});

test("文字字段写成日期、数字时构建转回文字；分类、密码、草稿不放宽", () => {
	const parsePost = (yaml) =>
		schemas.posts.safeParse(
			readFrontmatter(`---\ntitle: 标题\npublished: 2026-12-09\n${yaml}\n---\n`)
				.data,
		);

	const diary = parsePost(
		"description: 2026-12-09\ntags: [2026-12-09, 2026, '', null, 游记]\nauthor: 2026-12-09 22:30:00",
	);
	assert.ok(diary.success, diary.error?.message);
	assert.equal(diary.data.description, "2026-12-09");
	assert.deepEqual(diary.data.tags, ["2026-12-09", "2026", "游记"]);
	assert.equal(diary.data.author, "2026-12-09T22:30:00.000Z");
	assert.equal(parsePost("").data.title, "标题");

	// 这些字段影响文章的保护或归属，写错宁可构建失败
	for (const yaml of [
		"category: 2026-12-09",
		"password: 2026-12-09",
		"password:",
		"password: 123456",
		"draft:",
		"draft: ''",
	]) {
		assert.equal(parsePost(yaml).success, false, yaml);
	}
	// 必填字段不能是空值
	assert.equal(
		schemas.posts.safeParse({ title: null, published: new Date() }).success,
		false,
	);
	assert.equal(
		schemas.posts.safeParse({ title: "标题", published: "" }).success,
		false,
	);
});

test("后台的整篇检查与 schema 一致：后台放行的构建一定接受；构建接受的后台也放行（几处有意更严的除外）", () => {
	const VALUES = [
		null,
		"",
		"   ",
		"文字",
		"2026-12-09",
		new Date("2026-12-09T00:00:00Z"),
		new Date("2026-12-09T14:30:00Z"),
		0,
		3,
		6,
		-1,
		2.5,
		true,
		false,
		[],
		["标签"],
		["", "标签"],
		[null],
		[new Date("2026-12-09T00:00:00Z")],
		{},
		{ 栏目: { order: 1 } },
		"public",
		"private",
		"members-only",
		"default",
		"wide",
		"不存在的选项",
		"enc-1",
	];
	// 后台有意比构建更严的情况：标题不能为空，推荐级别必须是整数
	const STRICTER = new Set([
		'title = ""',
		'title = "   "',
		"featuredLevel = 2.5",
	]);
	const keys = Object.keys(schemas.posts.shape);
	const unsound = [];
	const tooStrict = [];
	for (const key of keys) {
		for (const value of VALUES) {
			const data = {
				title: "标题",
				published: new Date("2026-12-09T00:00:00Z"),
				[key]: value,
			};
			const label = `${key} = ${value instanceof Date ? value.toISOString() : JSON.stringify(value)}`;
			const built = schemas.posts.safeParse(data).success;
			let adminOk = true;
			try {
				validateWholeFrontmatter(data, data);
			} catch {
				adminOk = false;
			}
			if (adminOk && !built) unsound.push(label);
			if (built && !adminOk && !STRICTER.has(label)) tooStrict.push(label);
		}
	}
	assert.deepEqual(unsound, [], "后台会放行、构建却会失败的值");
	assert.deepEqual(tooStrict, [], "构建接受、后台却拒绝的值");
});

test("仓库里现有的文章和分类：构建接受，后台也能整篇保存", () => {
	const failures = [];
	for (const file of listFiles("src/content/posts", /\.mdx?$/)) {
		const parsed = readFrontmatter(readFileSync(join(ROOT, file), "utf8"));
		const result = schemas.posts.safeParse(parsed?.data);
		if (!result.success) failures.push(`${file}：${result.error.message}`);
		else {
			try {
				validateWholeFrontmatter(parsed.data, parsed.data);
			} catch (err) {
				failures.push(`${file}：后台整篇保存会拒绝（${err.message}）`);
			}
		}
	}
	for (const file of listFiles("src/content/categories", /\.md$/)) {
		const parsed = readFrontmatter(readFileSync(join(ROOT, file), "utf8"));
		const result = schemas.categories.safeParse(parsed?.data);
		if (!result.success) failures.push(`${file}：${result.error.message}`);
	}
	assert.deepEqual(failures, []);
});
