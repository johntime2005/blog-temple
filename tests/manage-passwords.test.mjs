/**
 * 后台文章密码管理 API 的单元测试（functions/api/admin/manage-passwords.ts）
 *
 * 文章的 encrypted / encryptionId 会继承分类，所以「删除密码」不能再给文章写 encrypted: false
 * （那会覆盖加密分类，把文章变成明文），也不能顺手删掉分类共用的密码。
 * 用内存 KV 和内存里的假 GitHub（与 admin-content-api.test.mjs 相同的写法）直接调用处理函数。
 * 运行：pnpm exec tsx --test tests/manage-passwords.test.mjs
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, test } from "node:test";
import { onRequestPost } from "../functions/api/admin/manage-passwords.ts";

const GITHUB_ENV = {
	GITHUB_PAT: "test-token",
	GITHUB_OWNER: "owner",
	GITHUB_REPO: "repo",
	GITHUB_BRANCH: "main",
};
const NO_PAT = { GITHUB_PAT: undefined };

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

const TRAVEL_CATEGORY = `---
title: "游记"
description: "旅行记录"
hideFromSearch: true
---
`;

const SECRET_CATEGORY = `---
title: "私密"
description: "只给朋友看"
# 分类下的文章共用一个密码
encrypted: true
encryptionId: secret-shared
---
`;

const XIAN_PATH = "src/content/posts/游记/西安行.md";
const XIAN_POST = `---
title: 西安行
published: 2024-05-01
tags:
  - 旅行
  - 西安
category: 游记
encrypted: false   # 先公开
comment: true
---
正文
`;

const MACAU_PATH = "src/content/posts/游记/澳门行.md";
const MACAU_POST = `---
title: 澳门行
published: 2024-06-01
category: 游记
encrypted: true # 单独加密
tags: [旅行]
encryptionId: "macau"
description: 葡式蛋挞
---
正文
`;

const NOTE_PATH = "src/content/posts/secret/内部笔记.md";
const NOTE_POST = `---
title: 内部笔记
published: 2024-07-01
category: 私密
encrypted: true
encryptionId: own-note
---
正文
`;

const MEETING_PATH = "src/content/posts/secret/会议.md";
const MEETING_POST = `---
title: 会议
published: 2024-08-01
category: 私密
---
正文
`;

const INITIAL_KV = {
	"post:macau:password": sha256("macau-pass"),
	"admin:password:macau": "macau-pass",
	"post:own-note:password": sha256("note-pass"),
	"admin:password:own-note": "note-pass",
	"post:secret-shared:password": sha256("shared-pass"),
	"admin:password:secret-shared": "shared-pass",
};

/** 只实现本接口用到的 KVNamespace 方法 */
class MemoryKV {
	constructor(entries) {
		this.store = new Map(
			Object.entries(entries).map(([key, value]) => [
				key,
				{ value, metadata: null },
			]),
		);
	}

	async get(key) {
		return this.store.get(key)?.value ?? null;
	}

	async put(key, value, options = {}) {
		this.store.set(key, {
			value: String(value),
			metadata: options.metadata ?? null,
		});
	}

	async delete(key) {
		this.store.delete(key);
	}

	async list({ prefix = "" } = {}) {
		const keys = [...this.store.keys()]
			.filter((name) => name.startsWith(prefix))
			.sort()
			.map((name) => {
				const { metadata } = this.store.get(name);
				return metadata ? { name, metadata } : { name };
			});
		return { keys, list_complete: true, cacheStatus: null };
	}

	snapshot() {
		return Object.fromEntries(
			[...this.store].map(([key, entry]) => [key, entry.value]),
		);
	}
}

/** 与 tests/admin-content-api.test.mjs 相同的假 GitHub，另外记录请求数、可模拟读取失败 */
class FakeGitHub {
	constructor(files) {
		this.files = new Map(Object.entries(files));
		this.head = "commit-0";
		this.commits = [];
		this.pending = new Map();
		this.requests = 0;
		this.conflictOnRefUpdate = false;
		this.failReads = false;
	}

	json(body, status = 200) {
		return new Response(JSON.stringify(body), {
			status,
			headers: { "Content-Type": "application/json" },
		});
	}

	async fetch(input, init = {}) {
		this.requests++;
		const url = new URL(typeof input === "string" ? input : input.url);
		const method = (init.method || "GET").toUpperCase();
		const prefix = "/repos/owner/repo";
		assert.ok(url.pathname.startsWith(prefix), `unexpected url ${url}`);
		const path = decodeURIComponent(url.pathname.slice(prefix.length));

		if (this.failReads && method === "GET") {
			return this.json({ message: "Server Error" }, 500);
		}
		if (method === "GET" && path === "/git/ref/heads/main") {
			return this.json({ object: { sha: this.head } });
		}
		if (method === "GET" && path.startsWith("/git/commits/")) {
			return this.json({ tree: { sha: `tree-of-${path.split("/").pop()}` } });
		}
		if (method === "GET" && path.startsWith("/contents/")) {
			assert.equal(
				url.searchParams.get("ref"),
				this.head,
				"读取必须固定在同一个 commit 上",
			);
			const repoPath = path.slice("/contents/".length);
			if (this.files.has(repoPath)) {
				return new Response(this.files.get(repoPath));
			}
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
			const commit = this.pending.get(body.sha);
			assert.deepEqual(commit.parents, [this.head]);
			for (const entry of commit.treeBody.tree) {
				if (entry.sha === null) this.files.delete(entry.path);
				else this.files.set(entry.path, entry.content);
			}
			this.commits.push({
				message: commit.message,
				tree: commit.treeBody.tree,
			});
			this.head = body.sha;
			return this.json({ object: { sha: body.sha } });
		}
		throw new Error(`unhandled ${method} ${url}`);
	}
}

let github;
let kv;
const realFetch = globalThis.fetch;

beforeEach(() => {
	github = new FakeGitHub({
		"src/content/categories/travel.md": TRAVEL_CATEGORY,
		"src/content/categories/secret.md": SECRET_CATEGORY,
		[XIAN_PATH]: XIAN_POST,
		[MACAU_PATH]: MACAU_POST,
		[NOTE_PATH]: NOTE_POST,
		[MEETING_PATH]: MEETING_POST,
	});
	kv = new MemoryKV(INITIAL_KV);
	globalThis.fetch = (input, init) => github.fetch(input, init);
});

afterEach(() => {
	globalThis.fetch = realFetch;
});

async function call(body, envOverrides = {}) {
	const response = await onRequestPost({
		request: new Request("https://blog.example/api/admin/manage-passwords", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: typeof body === "string" ? body : JSON.stringify(body),
		}),
		env: { ...GITHUB_ENV, POST_ENCRYPTION: kv, ...envOverrides },
		data: {},
	});
	return { status: response.status, body: await response.json() };
}

test("generate 带 slug：只写 encrypted 和 encryptionId，其余内容原样保留", async () => {
	const { status, body } = await call({
		action: "generate",
		encryptionId: "xian",
		passwordLength: 16,
		slug: "游记/西安行",
	});
	assert.equal(status, 200, JSON.stringify(body));
	assert.equal(body.success, true);
	assert.equal(
		body.message,
		undefined,
		"全部完成时不带 message（后台会把 message 当成「frontmatter 没更新」的警告）",
	);
	assert.equal(body.password.length, 16);

	assert.equal(github.commits.length, 1);
	assert.deepEqual(
		github.commits[0].tree.map((entry) => entry.path),
		[XIAN_PATH],
	);
	assert.equal(
		github.files.get(XIAN_PATH),
		XIAN_POST.replace(
			"encrypted: false   # 先公开\n",
			"encrypted: true\n",
		).replace("comment: true\n", "comment: true\nencryptionId: xian\n"),
	);

	const hash = kv.store.get("post:xian:password");
	assert.equal(hash.value, sha256(body.password));
	assert.equal(typeof hash.metadata.createdAt, "string");
	assert.equal(kv.store.get("admin:password:xian").value, body.password);

	assert.equal(body.changed, true);
	assert.ok(body.commitSha);
	assert.equal(body.settings.protection, "kv-password");
	assert.equal(body.settings.sources.encryptionId, "post");
	assert.match(body.detail, /重新构建/);
});

test("delete 带 slug：删掉文章自己的 encrypted、encryptionId，不写 encrypted: false", async () => {
	const { status, body } = await call({
		action: "delete",
		encryptionId: "macau",
		slug: "游记/澳门行",
	});
	assert.equal(status, 200, JSON.stringify(body));
	assert.equal(body.success, true);
	assert.equal(body.message, undefined);

	const raw = github.files.get(MACAU_PATH);
	assert.equal(
		raw,
		MACAU_POST.replace("encrypted: true # 单独加密\n", "").replace(
			'encryptionId: "macau"\n',
			"",
		),
	);
	assert.doesNotMatch(raw, /encrypted|encryptionId/);
	assert.equal(github.commits.length, 1);

	assert.equal(kv.store.has("post:macau:password"), false);
	assert.equal(kv.store.has("admin:password:macau"), false);
	assert.ok(kv.store.has("post:own-note:password"), "其他密码不受影响");

	// 游记分类没有加密：文章改为跟随分类，重新构建后公开
	assert.equal(body.changed, true);
	assert.equal(body.settings.sources.encrypted, "default");
	assert.equal(body.settings.protection, "none");
	assert.match(body.detail, /跟随分类「游记」/);
	assert.match(body.detail, /公开/);
});

test("delete 带 slug：加密分类下的文章改为跟随分类，继续用分类共用的密码", async () => {
	const { status, body } = await call({
		action: "delete",
		encryptionId: "own-note",
		slug: "secret/内部笔记",
	});
	assert.equal(status, 200, JSON.stringify(body));
	assert.equal(
		github.files.get(NOTE_PATH),
		NOTE_POST.replace("encrypted: true\nencryptionId: own-note\n", ""),
	);
	assert.equal(kv.store.has("post:own-note:password"), false);
	assert.ok(kv.store.has("post:secret-shared:password"), "分类的密码不受影响");

	assert.equal(body.settings.protection, "kv-password");
	assert.equal(body.settings.effective.encryptionId, "secret-shared");
	assert.equal(body.settings.sources.encryptionId, "category");
	assert.match(
		body.detail,
		/分类「私密」共用的密码（encryptionId: secret-shared）/,
	);
});

test("delete 分类共用的密码：没带 force 返回 409，KV 和仓库都不动；带 force 才删", async () => {
	const before = kv.snapshot();
	for (const extra of [{ slug: "secret/会议" }, {}]) {
		const { status, body } = await call({
			action: "delete",
			encryptionId: "secret-shared",
			...extra,
		});
		assert.equal(status, 409, JSON.stringify(extra));
		assert.equal(body.success, false);
		assert.match(body.message, /分类「私密」/);
		assert.match(body.message, /force: true/);
	}
	assert.deepEqual(kv.snapshot(), before);
	assert.equal(github.commits.length, 0);

	const forced = await call({
		action: "delete",
		encryptionId: "secret-shared",
		slug: "secret/会议",
		force: true,
	});
	assert.equal(forced.status, 200, JSON.stringify(forced.body));
	assert.equal(kv.store.has("post:secret-shared:password"), false);
	assert.equal(kv.store.has("admin:password:secret-shared"), false);
	// 文章本来就跟随分类，没有自己的加密设置可删
	assert.equal(forced.body.changed, false);
	assert.equal(github.commits.length, 0);
	assert.equal(github.files.get(MEETING_PATH), MEETING_POST);
	assert.match(forced.body.detail, /只有站长登录能看/);
});

test("delete 带 slug：文章实际用的不是这个密码时返回 409（后台数据过期），什么都不改", async () => {
	const before = kv.snapshot();
	const { status, body } = await call({
		action: "delete",
		encryptionId: "own-note",
		slug: "游记/澳门行",
	});
	assert.equal(status, 409);
	assert.match(body.message, /「macau」/);
	assert.deepEqual(kv.snapshot(), before);
	assert.equal(github.commits.length, 0);
	assert.equal(github.files.get(MACAU_PATH), MACAU_POST);
});

test("generate 带 slug：encryptionId 是分类共用的密码时返回 409（会换掉整个分类的密码）", async () => {
	const before = kv.snapshot();
	const refused = await call({
		action: "generate",
		encryptionId: "secret-shared",
		slug: "游记/西安行",
	});
	assert.equal(refused.status, 409);
	assert.match(refused.body.message, /分类「私密」/);
	assert.deepEqual(kv.snapshot(), before);
	assert.equal(github.commits.length, 0);

	const forced = await call({
		action: "generate",
		encryptionId: "secret-shared",
		slug: "游记/西安行",
		force: true,
	});
	assert.equal(forced.status, 200, JSON.stringify(forced.body));
	assert.equal(
		kv.store.get("admin:password:secret-shared").value,
		forced.body.password,
	);
	assert.match(forced.body.detail, /共用的密码/);

	// 不带 slug 就是直接重置这个 encryptionId 的密码（例如给分类配密码），不拦
	const bare = await call({
		action: "generate",
		encryptionId: "secret-shared",
	});
	assert.equal(bare.status, 200);
	assert.equal(
		kv.store.get("admin:password:secret-shared").value,
		bare.body.password,
	);
});

test("文章定位：日记子模块、路径穿越返回 400，不访问 GitHub、不动 KV", async () => {
	for (const body of [
		{ action: "generate", encryptionId: "d1", slug: "diary/2024-01-01-日记" },
		{ action: "delete", encryptionId: "macau", slug: "diary/2024-01-01-日记" },
		{
			action: "delete",
			encryptionId: "macau",
			path: "src/content/posts/diary/a.md",
		},
		{
			action: "delete",
			encryptionId: "macau",
			slug: "../../functions/api/admin/posts",
		},
		{
			action: "generate",
			encryptionId: "d2",
			path: "src/content/posts/../../../wrangler.toml",
		},
	]) {
		const { status } = await call(body);
		assert.equal(status, 400, JSON.stringify(body));
		// 没配 GITHUB_PAT 时同样先校验
		const noPat = await call(body, NO_PAT);
		assert.equal(noPat.status, 400, JSON.stringify(body));
	}
	assert.deepEqual(kv.snapshot(), INITIAL_KV);
	assert.equal(github.requests, 0);
});

test("找不到文章返回 404、读仓库失败返回 500，都不动 KV", async () => {
	const missing = await call({
		action: "generate",
		encryptionId: "nope",
		slug: "不存在",
	});
	assert.equal(missing.status, 404);

	github.failReads = true;
	const broken = await call({
		action: "delete",
		encryptionId: "macau",
		slug: "游记/澳门行",
	});
	assert.equal(broken.status, 500);
	assert.match(broken.body.message, /没有做任何修改/);

	assert.deepEqual(kv.snapshot(), INITIAL_KV);
	assert.equal(github.commits.length, 0);
});

test("提交时仓库有了新提交：返回 409，写明 KV 已改、frontmatter 没改", async () => {
	github.conflictOnRefUpdate = true;

	const del = await call({
		action: "delete",
		encryptionId: "macau",
		slug: "游记/澳门行",
	});
	assert.equal(del.status, 409);
	assert.equal(del.body.success, false);
	assert.match(del.body.message, /已从 KV 删除/);
	assert.match(del.body.message, /frontmatter 没有更新/);
	assert.equal(github.files.get(MACAU_PATH), MACAU_POST);
	// 先改 KV：密码已删，文章仍标着加密（没有可用的密码），不会变成明文
	assert.equal(kv.store.has("post:macau:password"), false);

	const gen = await call({
		action: "generate",
		encryptionId: "xian",
		slug: "游记/西安行",
	});
	assert.equal(gen.status, 409);
	assert.match(gen.body.message, /frontmatter 没有更新/);
	assert.equal(github.files.get(XIAN_PATH), XIAN_POST);
	assert.equal(kv.store.get("admin:password:xian").value, gen.body.password);

	assert.equal(github.commits.length, 0);
});

test("不带 slug、没配 GITHUB_PAT：generate / list / delete 照常（与端到端测试一致）", async () => {
	const gen = await call(
		{ action: "generate", encryptionId: "test-enc-id" },
		NO_PAT,
	);
	assert.equal(gen.status, 200);
	assert.equal(gen.body.success, true);
	assert.ok(gen.body.password.length >= 16);
	assert.equal(gen.body.message, undefined);

	const list = await call({ action: "list" }, NO_PAT);
	assert.equal(list.body.success, true);
	const item = list.body.passwords.find(
		(x) => x.encryptionId === "test-enc-id",
	);
	assert.equal(typeof item?.createdAt, "string");
	assert.deepEqual(list.body.passwords.map((x) => x.encryptionId).sort(), [
		"macau",
		"own-note",
		"secret-shared",
		"test-enc-id",
	]);

	const del = await call(
		{ action: "delete", encryptionId: "test-enc-id" },
		NO_PAT,
	);
	assert.equal(del.status, 200);
	assert.equal(del.body.success, true);
	assert.match(del.body.message, /GITHUB_PAT/, "没能检查分类，要提示");
	assert.equal(kv.store.has("post:test-enc-id:password"), false);
	assert.equal(kv.store.has("admin:password:test-enc-id"), false);

	assert.equal(github.requests, 0);
});

test("没配 GITHUB_PAT：带 slug 的 delete 拒绝，带 force 才只删 KV；generate 照常并提示手动改", async () => {
	const refused = await call(
		{ action: "delete", encryptionId: "macau", slug: "游记/澳门行" },
		NO_PAT,
	);
	assert.equal(refused.status, 500);
	assert.match(refused.body.message, /GITHUB_PAT/);
	assert.deepEqual(kv.snapshot(), INITIAL_KV);

	const forced = await call(
		{
			action: "delete",
			encryptionId: "macau",
			slug: "游记/澳门行",
			force: true,
		},
		NO_PAT,
	);
	assert.equal(forced.status, 200);
	assert.match(forced.body.message, /frontmatter 没有修改/);
	assert.equal(kv.store.has("post:macau:password"), false);

	const gen = await call(
		{ action: "generate", encryptionId: "xian", slug: "游记/西安行" },
		NO_PAT,
	);
	assert.equal(gen.status, 200);
	assert.match(gen.body.message, /encryptionId: "xian"/);
	assert.equal(kv.store.get("admin:password:xian").value, gen.body.password);

	assert.equal(github.requests, 0);
});

test("delete 不带 slug：没有分类在用就直接删，不改文章", async () => {
	const { status, body } = await call({
		action: "delete",
		encryptionId: "macau",
	});
	assert.equal(status, 200, JSON.stringify(body));
	assert.equal(body.message, undefined);
	assert.equal(kv.store.has("post:macau:password"), false);
	assert.equal(kv.store.has("admin:password:macau"), false);
	assert.equal(github.files.get(MACAU_PATH), MACAU_POST);
	assert.equal(github.commits.length, 0);
});

test("参数不合法返回 400，不动 KV", async () => {
	for (const body of [
		{ action: "generate" },
		{ action: "generate", encryptionId: 42 },
		{ action: "delete", encryptionId: "  " },
		{ action: "generate", encryptionId: "x", passwordLength: 3 },
		{ action: "generate", encryptionId: "x", passwordLength: 10_000_000 },
		{ action: "generate", encryptionId: "x", passwordLength: "16" },
		{ action: "rename" },
		"not json",
		"[]",
	]) {
		const { status } = await call(body);
		assert.equal(status, 400, JSON.stringify(body));
	}
	assert.deepEqual(kv.snapshot(), INITIAL_KV);
	assert.equal(github.requests, 0);
});

test("generate：encryptionId 不符合内容规则（空白、过长）时 400，不动 KV 和仓库", async () => {
	const kvBefore = new Map(kv.store);
	for (const encryptionId of ["my post", " macau", "tab\tid", "x".repeat(101)]) {
		const { status } = await call({
			action: "generate",
			encryptionId,
			slug: "游记/西安行",
		});
		assert.equal(status, 400, JSON.stringify(encryptionId));
	}
	assert.equal(github.commits.length, 0);
	assert.deepEqual([...kv.store.keys()].sort(), [...kvBefore.keys()].sort());
});
