/**
 * 后台文章/分类 API 的单元测试（functions/api/admin/posts.ts、categories.ts）
 *
 * 用内存里的假 GitHub 代替真实 API：记录每次提交改了哪些文件，
 * 验证设置继承的读写、只改目标字段、批量合成一个提交、并发冲突返回 409、非法输入不提交。
 * 运行：pnpm test:unit
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { onRequest as adminMiddleware } from "../functions/api/admin/_middleware.ts";
import { onRequestPost as categoriesApi } from "../functions/api/admin/categories.ts";
import { onRequestPost as postsApi } from "../functions/api/admin/posts.ts";

const env = {
	GITHUB_PAT: "test-token",
	GITHUB_OWNER: "owner",
	GITHUB_REPO: "repo",
	GITHUB_BRANCH: "main",
};

const TRAVEL_CATEGORY = `---
title: "游记"
description: "旅行记录"
order: 3
# 游记默认不进搜索、关闭评论
hideFromSearch: true
comment: false
showInHome: true
---
`;

const BLOG_CATEGORY = `---
title: "博客"
slug: "blog"
description: "博客相关文章"
showInHome: true
order: 4
---
`;

const XIAN_POST = `---
title: 西安行
published: 2024-05-01
tags:
  - 旅行
  - 西安
category: 游记
comment: true   # 这篇单独开评论
accessLevel: public
---
正文
`;

const MACAU_POST = `---
title: 澳门行
published: 2024-06-01
category: 游记
---
正文
`;

const MDX_POST = `---
title: MDX
published: 2024-07-01
category: 博客
---
import X from "./x";
`;

class FakeGitHub {
	constructor(files) {
		this.files = new Map(Object.entries(files));
		this.head = "commit-0";
		this.commits = [];
		this.pending = new Map();
		this.conflictOnRefUpdate = false;
	}

	json(body, status = 200) {
		return new Response(JSON.stringify(body), {
			status,
			headers: { "Content-Type": "application/json" },
		});
	}

	async fetch(input, init = {}) {
		const url = new URL(typeof input === "string" ? input : input.url);
		const method = (init.method || "GET").toUpperCase();
		const prefix = "/repos/owner/repo";
		assert.ok(url.pathname.startsWith(prefix), `unexpected url ${url}`);
		const path = decodeURIComponent(url.pathname.slice(prefix.length));

		if (method === "GET" && path === "/git/ref/heads/main") {
			return this.json({ object: { sha: this.head } });
		}
		if (method === "GET" && path.startsWith("/git/commits/")) {
			return this.json({ tree: { sha: `tree-of-${path.split("/").pop()}` } });
		}
		if (method === "GET" && path.startsWith("/contents/")) {
			assert.equal(url.searchParams.get("ref"), this.head, "读取必须固定在同一个 commit 上");
			const repoPath = path.slice("/contents/".length);
			if (this.files.has(repoPath)) return new Response(this.files.get(repoPath));
			const children = [...this.files.keys()].filter((p) =>
				p.startsWith(`${repoPath}/`),
			);
			if (children.length) {
				return this.json(
					children
						.filter((p) => !p.slice(repoPath.length + 1).includes("/"))
						.map((p) => ({ name: p.split("/").pop(), path: p, type: "file" })),
				);
			}
			return new Response("Not Found", { status: 404 });
		}
		if (method === "POST" && path === "/git/trees") {
			const body = JSON.parse(init.body);
			const sha = `tree-${this.pending.size + 1}`;
			this.pending.set(sha, body);
			return this.json({ sha }, 201);
		}
		if (method === "POST" && path === "/git/commits") {
			const body = JSON.parse(init.body);
			const sha = `commit-${this.commits.length + 1}`;
			this.pending.set(sha, { ...body, treeBody: this.pending.get(body.tree) });
			return this.json({ sha }, 201);
		}
		if (method === "PATCH" && path === "/git/refs/heads/main") {
			const body = JSON.parse(init.body);
			assert.equal(body.force, false, "不能强制推送");
			if (this.conflictOnRefUpdate) {
				return this.json({ message: "Update is not a fast forward" }, 422);
			}
			if (this.rejectRefUpdate) {
				return this.json({ message: "Repository rule violations found" }, 422);
			}
			const commit = this.pending.get(body.sha);
			assert.deepEqual(commit.parents, [this.head]);
			for (const entry of commit.treeBody.tree) {
				if (entry.sha === null) this.files.delete(entry.path);
				else this.files.set(entry.path, entry.content);
			}
			this.commits.push({ message: commit.message, tree: commit.treeBody.tree });
			this.head = body.sha;
			return this.json({ object: { sha: body.sha } });
		}
		throw new Error(`unhandled ${method} ${url}`);
	}
}

let github;
const realFetch = globalThis.fetch;

beforeEach(() => {
	github = new FakeGitHub({
		"src/content/categories/travel.md": TRAVEL_CATEGORY,
		"src/content/categories/blog.md": BLOG_CATEGORY,
		"src/content/posts/游记/西安行.md": XIAN_POST,
		"src/content/posts/游记/澳门行.md": MACAU_POST,
		"src/content/posts/mdx-post.mdx": MDX_POST,
	});
	globalThis.fetch = (input, init) => github.fetch(input, init);
});

afterEach(() => {
	globalThis.fetch = realFetch;
});

/** 整篇覆盖要带上 get 时拿到的 contentHash */
async function hashOf(slug) {
	const got = await call(postsApi, { action: "get", slug });
	return got.body.data.contentHash;
}

async function call(api, body) {
	const response = await api({
		request: new Request("https://blog.example/api/admin/x", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		}),
		env,
		data: {},
	});
	return { status: response.status, body: await response.json() };
}

test("get-settings：分别给出文章覆盖、分类默认、生效值和来源", async () => {
	const { status, body } = await call(postsApi, {
		action: "get-settings",
		slug: "游记/西安行",
	});
	assert.equal(status, 200, JSON.stringify(body));
	const view = body.data;
	assert.equal(view.path, "src/content/posts/游记/西安行.md");
	assert.equal(view.categoryFile, "src/content/categories/travel.md");
	assert.deepEqual(view.overrides, { comment: true, accessLevel: "public" });
	assert.deepEqual(view.categoryDefaults, {
		hideFromSearch: true,
		comment: false,
		hideFromHome: false,
	});
	assert.equal(view.effective.comment, true);
	assert.equal(view.sources.comment, "post");
	assert.equal(view.effective.hideFromSearch, true);
	assert.equal(view.sources.hideFromSearch, "category");
	assert.equal(view.sources.seoNoIndex, "default");
	assert.equal(view.protection, "none");
	assert.equal(view.listed, true);
	assert.equal(github.commits.length, 0, "只读操作不提交");
});

test("set-settings：设置一项、删掉一项（改为跟随分类），其余内容原样保留", async () => {
	const { status, body } = await call(postsApi, {
		action: "set-settings",
		slug: "游记/西安行",
		settings: { comment: null, visibility: "unlisted" },
	});
	assert.equal(status, 200, JSON.stringify(body));
	assert.equal(github.commits.length, 1);
	assert.equal(
		github.files.get("src/content/posts/游记/西安行.md"),
		XIAN_POST.replace("comment: true   # 这篇单独开评论\n", "").replace(
			"accessLevel: public\n",
			"accessLevel: public\nvisibility: unlisted\n",
		),
	);
	const view = body.data;
	assert.equal(view.changed, true);
	assert.equal(view.effective.comment, false, "删掉覆盖后跟随分类");
	assert.equal(view.sources.comment, "category");
	assert.equal(view.listed, false);
});

test("set-settings：值没有变化时不提交", async () => {
	const { status, body } = await call(postsApi, {
		action: "set-settings",
		slug: "游记/西安行",
		settings: { comment: true },
	});
	assert.equal(status, 200);
	assert.equal(body.data.changed, false);
	assert.equal(github.commits.length, 0);
});

test("set-settings：非法的值、不可继承的键都返回 400，不提交", async () => {
	for (const settings of [
		{ visibility: "secret" },
		{ comment: "false" },
		{ draft: true },
		{ password: "123" },
		{},
		"comment=false",
	]) {
		const { status } = await call(postsApi, {
			action: "set-settings",
			slug: "游记/西安行",
			settings,
		});
		assert.equal(status, 400, JSON.stringify(settings));
	}
	assert.equal(github.commits.length, 0);
});

test("文章定位：拒绝路径穿越和日记子模块，找不到返回 404", async () => {
	for (const target of [
		{ slug: "../../functions/api/admin/posts" },
		{ slug: "diary/2024-01-01" },
		{ path: "src/content/posts/../../../wrangler.toml" },
		{ path: "README.md" },
	]) {
		const { status } = await call(postsApi, { action: "get-settings", ...target });
		assert.equal(status, 400, JSON.stringify(target));
	}
	const missing = await call(postsApi, { action: "get-settings", slug: "nope" });
	assert.equal(missing.status, 404);
});

test("batch-set-settings：多篇文章（含 .mdx）合成一个提交，失败项单独报告", async () => {
	const { status, body } = await call(postsApi, {
		action: "batch-set-settings",
		slugs: ["游记/西安行", "src/content/posts/游记/澳门行.md", "mdx-post", "不存在"],
		settings: { seoNoIndex: true, comment: null },
	});
	assert.equal(status, 200, JSON.stringify(body));
	assert.equal(github.commits.length, 1, "只产生一个提交");
	assert.deepEqual(
		github.commits[0].tree.map((entry) => entry.path).sort(),
		[
			"src/content/posts/mdx-post.mdx",
			"src/content/posts/游记/澳门行.md",
			"src/content/posts/游记/西安行.md",
		],
	);
	assert.equal(body.data.succeeded, 3);
	assert.equal(body.data.failed, 1);
	assert.match(github.files.get("src/content/posts/mdx-post.mdx"), /seoNoIndex: true\n---\nimport X/);
	assert.doesNotMatch(github.files.get("src/content/posts/游记/西安行.md"), /comment:/);
});

test("批量超过上限返回 400", async () => {
	const { status } = await call(postsApi, {
		action: "batch-set-settings",
		slugs: Array.from({ length: 13 }, (_, i) => `post-${i}`),
		settings: { comment: false },
	});
	assert.equal(status, 400);
});

test("读写之间仓库有了别的提交：返回 409，不覆盖", async () => {
	github.conflictOnRefUpdate = true;
	const { status } = await call(postsApi, {
		action: "set-settings",
		slug: "游记/澳门行",
		settings: { comment: true },
	});
	assert.equal(status, 409);
	assert.equal(github.files.get("src/content/posts/游记/澳门行.md"), MACAU_POST);
});

test("update-frontmatter：块状列表和注释不会被改坏（旧实现会丢掉 tags）", async () => {
	const { status } = await call(postsApi, {
		action: "update-frontmatter",
		slug: "游记/西安行",
		frontmatter: { description: "古都" },
	});
	assert.equal(status, 200);
	assert.equal(
		github.files.get("src/content/posts/游记/西安行.md"),
		XIAN_POST.replace("accessLevel: public\n", 'accessLevel: public\ndescription: "古都"\n'),
	);
	const bad = await call(postsApi, {
		action: "update-frontmatter",
		slug: "游记/西安行",
		frontmatter: { title: null },
	});
	assert.equal(bad.status, 400, "必填字段不能删除");
	const badType = await call(postsApi, {
		action: "update-frontmatter",
		slug: "游记/西安行",
		frontmatter: { tags: "旅行" },
	});
	assert.equal(badType.status, 400);
});

test("create：已存在的文章不覆盖，日期不加引号", async () => {
	const exists = await call(postsApi, {
		action: "create",
		slug: "游记/西安行",
		frontmatter: { title: "重复" },
	});
	assert.equal(exists.status, 409);

	const created = await call(postsApi, {
		action: "create",
		slug: "游记/成都行",
		frontmatter: { title: "成都行", published: "2025-04-09", category: "游记" },
	});
	assert.equal(created.status, 200, JSON.stringify(created.body));
	assert.equal(
		github.files.get("src/content/posts/游记/成都行.md"),
		'---\ntitle: "成都行"\npublished: 2025-04-09\ndraft: true\ndescription: ""\ntags: []\ncategory: "游记"\n---\n\n',
	);
});

test("categories update：只改请求里的字段，注释和未知字段保留；null 删除默认值", async () => {
	// 后台分类管理切换开关时会发整个对象（含 id、postCount 等）
	const { status, body } = await call(categoriesApi, {
		action: "update",
		categoryId: "游记",
		category: {
			id: "游记",
			name: "游记",
			description: "旅行记录",
			showInHome: false,
			postCount: 3,
			comment: null,
		},
	});
	assert.equal(status, 200, JSON.stringify(body));
	assert.equal(
		github.files.get("src/content/categories/travel.md"),
		TRAVEL_CATEGORY.replace("comment: false\n", "").replace(
			"showInHome: true",
			"showInHome: false",
		),
	);
	assert.deepEqual(body.data.postDefaults, { hideFromSearch: true, hideFromHome: true });
});

test("categories update：接受与文章同名的 hideFromHome，并校验取值", async () => {
	const ok = await call(categoriesApi, {
		action: "update",
		categoryId: "博客",
		category: { hideFromHome: true, visibility: "private", encryptionId: "blog" },
	});
	assert.equal(ok.status, 200, JSON.stringify(ok.body));
	const raw = github.files.get("src/content/categories/blog.md");
	assert.match(raw, /showInHome: false/);
	assert.match(raw, /visibility: private/);
	assert.match(raw, /encryptionId: blog/);

	for (const category of [
		{ visibility: "secret" },
		{ comment: "no" },
		{ showInHome: true, hideFromHome: true },
		{ name: "" },
	]) {
		const { status } = await call(categoriesApi, {
			action: "update",
			categoryId: "博客",
			category,
		});
		assert.equal(status, 400, JSON.stringify(category));
	}
	assert.equal(github.commits.length, 1);
});

test("categories update：改名时提示文章不会跟着改，重名拒绝", async () => {
	const dup = await call(categoriesApi, {
		action: "update",
		categoryId: "博客",
		category: { name: "游记" },
	});
	assert.equal(dup.status, 409);

	const { status, body } = await call(categoriesApi, {
		action: "update",
		categoryId: "博客",
		category: { name: "随笔" },
	});
	assert.equal(status, 200);
	assert.deepEqual(body.data.renamed, { from: "博客", to: "随笔" });
	assert.match(body.message, /不会自动改过来/);
});

test("categories list 带出分类给文章的默认设置", async () => {
	const { status, body } = await call(categoriesApi, { action: "list" });
	assert.equal(status, 200);
	const travel = body.data.find((c) => c.name === "游记");
	assert.equal(travel.slug, "travel");
	assert.equal(travel.hideFromSearch, true);
	assert.equal(travel.comment, false);
	assert.deepEqual(travel.postDefaults, {
		hideFromSearch: true,
		comment: false,
		hideFromHome: false,
	});
	assert.deepEqual(
		body.data.map((c) => c.name),
		["游记", "博客"],
		"按 order 排序",
	);
});

test("categories reorder：只改 order，合成一个提交", async () => {
	const { status } = await call(categoriesApi, {
		action: "reorder",
		categories: [{ id: "博客", slug: "blog" }, { id: "游记" }],
	});
	assert.equal(status, 200);
	assert.equal(github.commits.length, 1);
	assert.equal(
		github.files.get("src/content/categories/blog.md"),
		BLOG_CATEGORY.replace("order: 4", "order: 0"),
	);
	assert.equal(
		github.files.get("src/content/categories/travel.md"),
		TRAVEL_CATEGORY.replace("order: 3", "order: 1"),
	);
});

test("categories create：重名、文件已存在、名称是日期格式都拒绝", async () => {
	const dup = await call(categoriesApi, {
		action: "create",
		category: { name: "游记", slug: "trips", description: "" },
	});
	assert.equal(dup.status, 409);
	const exists = await call(categoriesApi, {
		action: "create",
		category: { name: "新分类", slug: "travel", description: "" },
	});
	assert.equal(exists.status, 409);
	// CMS 给文章选分类时不加引号写分类名，日期样式的名称会被读成日期，文章就对不上分类了
	for (const name of ["2026-12-09", "2026-1-9 10:00:00"]) {
		const dateLike = await call(categoriesApi, {
			action: "create",
			category: { name, slug: "dated", description: "" },
		});
		assert.equal(dateLike.status, 400, name);
		assert.match(dateLike.body.message, /日期格式/);
	}
	assert.equal(github.commits.length, 0);
	const created = await call(categoriesApi, {
		action: "create",
		category: {
			name: "日记",
			slug: "diary",
			description: "私密日记",
			accessLevel: "members-only",
			hideFromSearch: true,
			customLink: "",
		},
	});
	assert.equal(created.status, 200, JSON.stringify(created.body));
	assert.equal(
		github.files.get("src/content/categories/diary.md"),
		'---\ntitle: "日记"\nslug: diary\ndescription: "私密日记"\norder: 99\nicon: "material-symbols:folder"\ncolor: "#3b82f6"\naccessLevel: members-only\nhideFromSearch: true\n---\n',
	);
});

test("set-settings：让文章变得更公开时在返回里说明", async () => {
	await call(categoriesApi, {
		action: "update",
		categoryId: "游记",
		category: { visibility: "private" },
	});
	const { status, body } = await call(postsApi, {
		action: "set-settings",
		slug: "游记/澳门行",
		settings: { visibility: "public" },
	});
	assert.equal(status, 200, JSON.stringify(body));
	assert.deepEqual(body.data.protectionChange, {
		before: { protection: "login", listed: false },
		after: { protection: "none", listed: true },
		loosened: true,
	});
	assert.match(body.message, /注意/);
});

test("categories：带保护设置的分类，改名和删除要 confirm", async () => {
	await call(categoriesApi, {
		action: "update",
		categoryId: "游记",
		category: { accessLevel: "members-only" },
	});
	const commits = github.commits.length;

	const rename = await call(categoriesApi, {
		action: "update",
		categoryId: "游记",
		category: { name: "旅行" },
	});
	assert.equal(rename.status, 409);
	assert.match(rename.body.message, /confirm/);
	const del = await call(categoriesApi, { action: "delete", categoryId: "游记" });
	assert.equal(del.status, 409);
	assert.equal(github.commits.length, commits, "没有确认就不提交");

	const confirmed = await call(categoriesApi, {
		action: "delete",
		categoryId: "游记",
		confirm: true,
	});
	assert.equal(confirmed.status, 200);
	assert.equal(github.files.has("src/content/categories/travel.md"), false);

	// 不带保护设置的分类可以直接改名
	const plain = await call(categoriesApi, {
		action: "update",
		categoryId: "博客",
		category: { name: "随笔" },
	});
	assert.equal(plain.status, 200);
});

test("categories update：用顶层 slug 定位；带回来的 slug 与原来相同时不写入", async () => {
	const { status } = await call(categoriesApi, {
		action: "update",
		categoryId: "不存在的名字",
		slug: "travel",
		category: { slug: "travel", seoNoIndex: true },
	});
	assert.equal(status, 200);
	const raw = github.files.get("src/content/categories/travel.md");
	assert.doesNotMatch(raw, /^slug:/m, "travel.md 原本没有 slug 字段，不应被加上");
	assert.match(raw, /seoNoIndex: true/);

	const bad = await call(categoriesApi, {
		action: "create",
		category: { name: "坏", slug: "../evil", description: "" },
	});
	assert.equal(bad.status, 400);
});

test("分类标题重复时拒绝计算文章设置（构建也会失败）", async () => {
	github.files.set(
		"src/content/categories/travel-copy.md",
		'---\ntitle: "游记"\ndescription: ""\nvisibility: public\n---\n',
	);
	const { status, body } = await call(postsApi, {
		action: "get-settings",
		slug: "游记/澳门行",
	});
	assert.equal(status, 400);
	assert.match(body.message, /标题都是「游记」/);
});

test("categories update：取消分类的保护时在返回里提醒", async () => {
	await call(categoriesApi, {
		action: "update",
		categoryId: "博客",
		category: { encrypted: true },
	});
	const { status, body } = await call(categoriesApi, {
		action: "update",
		categoryId: "博客",
		category: { encrypted: null },
	});
	assert.equal(status, 200);
	assert.match(body.message, /变成公开的明文文章/);
});

test("空字符串与 null 同义（跟随分类）；整篇覆盖时接受 CMS 存的空值", async () => {
	const viaSettings = await call(postsApi, {
		action: "set-settings",
		slug: "游记/西安行",
		settings: { comment: "", accessLevel: " " },
	});
	assert.equal(viaSettings.status, 200, JSON.stringify(viaSettings.body));
	const raw = github.files.get("src/content/posts/游记/西安行.md");
	assert.doesNotMatch(raw, /^comment:|^accessLevel:/m);

	const whole = await call(postsApi, {
		action: "update",
		slug: "游记/澳门行",
		baseContentHash: await hashOf("游记/澳门行"),
		content: "---\ntitle: 澳门行\npublished: 2024-06-01\ncategory: 游记\nvisibility: ''\ncomment: ''\n---\n正文\n",
	});
	assert.equal(whole.status, 200, JSON.stringify(whole.body));
});

test("分支保护等其他 422 不当成并发冲突，透传 GitHub 的原因", async () => {
	github.rejectRefUpdate = true;
	const { status, body } = await call(postsApi, {
		action: "set-settings",
		slug: "游记/澳门行",
		settings: { comment: true },
	});
	assert.equal(status, 500, "不用 502：Cloudflare 会换掉 502 的响应体");
	assert.match(body.message, /Repository rule violations/);
});

test("后台写接口只接受 JSON（同站子域的表单请求会带上登录 cookie）", async () => {
	const [middleware] = adminMiddleware;
	for (const contentType of ["text/plain", "application/x-www-form-urlencoded", ""]) {
		const headers = contentType ? { "Content-Type": contentType } : {};
		const res = await middleware({
			request: new Request("https://blog.example/api/admin/categories", {
				method: "POST",
				headers,
				body: '{"action":"list"}',
			}),
			env: {},
			data: {},
			next: async () => new Response("reached"),
		});
		assert.equal(res.status, 415, contentType);
	}
});

test("整篇覆盖：带上 get 时的 contentHash，文件被改过就拒绝", async () => {
	const got = await call(postsApi, { action: "get", slug: "游记/澳门行" });
	const hash = got.body.data.contentHash;
	assert.match(hash, /^[0-9a-f]{64}$/);

	github.files.set(
		"src/content/posts/游记/澳门行.md",
		MACAU_POST.replace("正文", "别人改过的正文"),
	);
	const stale = await call(postsApi, {
		action: "update",
		slug: "游记/澳门行",
		baseContentHash: hash,
		content: MACAU_POST.replace("正文", "我的修改"),
	});
	assert.equal(stale.status, 409);
	assert.match(github.files.get("src/content/posts/游记/澳门行.md"), /别人改过的正文/);
});

test("整篇覆盖和改日期：Astro 读不成日期的值一律拒绝（否则之后每次构建都失败）", async () => {
	const quoted = await call(postsApi, {
		action: "update",
		slug: "游记/澳门行",
		baseContentHash: await hashOf("游记/澳门行"),
		content: '---\ntitle: 澳门行\npublished: "2024-06-01"\n---\n正文\n',
	});
	assert.equal(quoted.status, 400);
	assert.match(quoted.body.message, /不加引号的日期/);

	const noSeconds = await call(postsApi, {
		action: "update-frontmatter",
		slug: "游记/澳门行",
		frontmatter: { updated: "2024-06-02T10:00" },
	});
	assert.equal(noSeconds.status, 400);
	assert.equal(github.commits.length, 0);

	const ok = await call(postsApi, {
		action: "update-frontmatter",
		slug: "游记/澳门行",
		frontmatter: { updated: "2024-06-02" },
	});
	assert.equal(ok.status, 200, JSON.stringify(ok.body));
	assert.match(github.files.get("src/content/posts/游记/澳门行.md"), /^updated: 2024-06-02$/m);
});

test("整篇覆盖：没有 baseContentHash 拒绝；必填字段为空、改 slug、字段类型不对都拒绝", async () => {
	const missingHash = await call(postsApi, {
		action: "update",
		slug: "游记/澳门行",
		content: MACAU_POST,
	});
	assert.equal(missingHash.status, 400);

	const hash = await hashOf("游记/澳门行");
	for (const [content, pattern] of [
		["---\ntitle:\npublished: 2024-06-01\n---\n正文\n", /不能写成空值/],
		["---\ntitle: 澳门行\npublished: 2024-06-01\ndraft:\n---\n正文\n", /不能写成空值/],
		["---\ntitle: 澳门行\npublished: 2024-06-01\nslug: other\n---\n正文\n", /slug/],
		["---\ntitle: 澳门行\npublished: 2024-06-01\nprevTitle: 3\n---\n正文\n", /prevTitle/],
		[
			"---\ntitle: 澳门行\npublished: 2024-06-01\ncolumnConfig: { a: { order: x } }\n---\n正文\n",
			/columnConfig/,
		],
	]) {
		const res = await call(postsApi, {
			action: "update",
			slug: "游记/澳门行",
			baseContentHash: hash,
			content,
		});
		assert.equal(res.status, 400, content);
		assert.match(res.body.message, pattern);
	}
	const nullableOk = await call(postsApi, {
		action: "update",
		slug: "游记/澳门行",
		baseContentHash: hash,
		content: "---\ntitle: 澳门行\npublished: 2024-06-01\ncategory:\ncustomOrder:\n---\n正文\n",
	});
	assert.equal(nullableOk.status, 200, "category、customOrder 允许为空");

	const patchSlug = await call(postsApi, {
		action: "update-frontmatter",
		slug: "游记/西安行",
		frontmatter: { slug: "x" },
	});
	assert.equal(patchSlug.status, 400);
});

test("整篇覆盖让文章变公开时在返回里说明", async () => {
	await call(categoriesApi, {
		action: "update",
		categoryId: "游记",
		category: { visibility: "private" },
	});
	const res = await call(postsApi, {
		action: "update",
		slug: "游记/澳门行",
		baseContentHash: await hashOf("游记/澳门行"),
		content: MACAU_POST.replace("category: 游记\n", "category: 游记\nvisibility: public\n"),
	});
	assert.equal(res.status, 200, JSON.stringify(res.body));
	assert.equal(res.body.data.protectionChange.loosened, true);
	assert.match(res.body.message, /注意/);
});

test("批量修改：报告失败的文章不会被提交", async () => {
	github.files.set(
		"src/content/categories/travel-copy.md",
		'---\ntitle: "游记"\ndescription: ""\n---\n',
	);
	const { status, body } = await call(postsApi, {
		action: "batch-set-settings",
		slugs: ["游记/西安行", "mdx-post"],
		settings: { seoNoIndex: true },
	});
	assert.equal(status, 200, JSON.stringify(body));
	const failed = body.data.results.filter((r) => !r.success).map((r) => r.slug);
	assert.deepEqual(failed, ["游记/西安行"]);
	assert.deepEqual(
		github.commits[0].tree.map((e) => e.path),
		["src/content/posts/mdx-post.mdx"],
		"失败的那篇不在提交里",
	);
});
