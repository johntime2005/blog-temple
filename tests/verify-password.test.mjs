/**
 * 文章密码与解密密钥：直接调用 functions/api/verify-password.ts 和 functions/api/auth/key.ts 的处理函数。
 *
 * 密文按构建端（src/pages/posts/[...slug].astro、src/pages/api/private-manifest.json.ts）的方式生成：
 * - kv-password 文章：hmacSha256(主密钥, kvPostKeyMessage(encryptionId, entry.id))
 * - login 文章（只有站长能看）：hmacSha256(主密钥, entry.id)
 * - 私密清单：hmacSha256(主密钥, "system:private-manifest")
 * 再用接口下发的密钥去解，检查：一个文章密码只能解开 encryptionId 相同的文章，
 * 换不到其他文章和私密清单的密钥；接口与构建端的派生一致；验证成功不清零失败计数。
 *
 * KV 和 Cache API（限流计数存在 caches.default）都用内存实现，不访问网络。
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { beforeEach, test } from "node:test";
import { POST_PASSWORD_LIMIT } from "../functions/_lib/rate-limit.ts";
import { verifySignedState } from "../functions/_lib/session.ts";
import { onRequest as authKey } from "../functions/api/auth/key.ts";
import { onRequest as verifyPassword } from "../functions/api/verify-password.ts";
import { kvPostKeyMessage } from "../src/utils/post-keys.ts";
import { resolvePostSettings } from "../src/utils/post-settings.ts";
import { getPostProtection } from "../src/utils/post-visibility.ts";
import {
	decryptContent,
	encryptContent,
	hmacSha256,
} from "../src/utils/security.ts";

const SITE = "https://blog.johntime.top";
// 生产环境没有单独设置 SITE_SECRET，主密钥就是 GITHUB_CLIENT_SECRET
const SECRET = "test-master-secret";
const MANIFEST_SLUG = "system:private-manifest";
const ADMIN_TOKEN = "a".repeat(64);
const USER_TOKEN = "b".repeat(64);
const DEFAULT_IP = "198.51.100.1";
const MAX_FAILURES = POST_PASSWORD_LIMIT.maxFailures;

// ── 内存 Cache API：限流计数，每个用例开始前清空 ──
const cacheStore = new Map();
globalThis.caches = {
	default: {
		async match(request) {
			const body = cacheStore.get(request.url);
			return body === undefined ? undefined : new Response(body);
		},
		async put(request, response) {
			cacheStore.set(request.url, await response.text());
		},
		async delete(request) {
			return cacheStore.delete(request.url);
		},
	},
};
beforeEach(() => cacheStore.clear());

// 未知 token 会走遗留 GitHub token 校验（请求 api.github.com），测试里一律当作网络不可用
globalThis.fetch = async (url) => {
	throw new Error(`测试不应访问网络：${url}`);
};

/** 内存 KV。和线上一样，键超过 512 字节时直接抛错 */
function memoryKV(entries) {
	const store = new Map(Object.entries(entries));
	const checkKey = (key) => {
		if (Buffer.byteLength(key) > 512) {
			throw new Error(`KV 键超过 512 字节：${Buffer.byteLength(key)}`);
		}
	};
	return {
		store,
		async get(key) {
			checkKey(key);
			return store.get(key) ?? null;
		},
		async put(key, value) {
			checkKey(key);
			store.set(key, value);
		},
		async delete(key) {
			checkKey(key);
			store.delete(key);
		},
	};
}

const sha256Hex = (text) => createHash("sha256").update(text).digest("hex");

/** 按构建端（src/pages/posts/[...slug].astro）的方式给受保护文章的正文加密 */
async function buildPost(id, frontmatter, category) {
	const { settings } = resolvePostSettings(frontmatter, category);
	const protection = getPostProtection(settings);
	assert.ok(
		protection === "kv-password" || protection === "login",
		`${id} 应受保护，实际为 ${protection}`,
	);
	const message =
		protection === "kv-password"
			? kvPostKeyMessage(settings.encryptionId, id)
			: id;
	const key = await hmacSha256(SECRET, message);
	const html = `<p>${id} 的正文</p>`;
	return {
		id,
		protection,
		encryptionId: settings.encryptionId,
		key,
		html,
		ciphertext: encryptContent(html, key),
	};
}

/** 按构建端（src/pages/api/private-manifest.json.ts）的方式加密私密清单 */
async function buildManifest(posts) {
	const key = await hmacSha256(SECRET, MANIFEST_SLUG);
	const html = JSON.stringify(posts.map(({ id }) => ({ id })));
	return {
		id: MANIFEST_SLUG,
		key,
		html,
		ciphertext: encryptContent(html, key),
	};
}

/** 能否用 key 解开密文。密钥不对时 crypto-js 可能返回空串、乱码，或直接抛出 Malformed UTF-8 data */
function opens(item, key) {
	try {
		return decryptContent(item.ciphertext, key) === item.html;
	} catch {
		return false;
	}
}

/**
 * 一个加密分类「日记」：分类上设了 encrypted 和 encryptionId，其下文章共用 KV 中的一个密码。
 * - p1：什么都没写，全部跟随分类；
 * - p2：自己写了 encrypted: true 和同一个 encryptionId；
 * - p3：单独设置了 encryptionId，用自己的密码；
 * - privateDiary：在这个分类里，但自己标成 visibility: private，只有站长能看（login）；
 * - privatePost：不属于任何分类，visibility: private（login）。
 */
async function setup() {
	const diary = { title: "日记", encrypted: true, encryptionId: "diary-pw" };
	const p1 = await buildPost(
		"diary/2024-11-22-周记",
		{ category: "日记" },
		diary,
	);
	const p2 = await buildPost(
		"diary/2024-11-23-随笔",
		{ category: "日记", encrypted: true, encryptionId: "diary-pw" },
		diary,
	);
	const p3 = await buildPost(
		"diary/2024-11-24-特别",
		{ category: "日记", encryptionId: "special-pw" },
		diary,
	);
	const privateDiary = await buildPost(
		"diary/2024-11-25-私密",
		{ category: "日记", visibility: "private" },
		diary,
	);
	const privatePost = await buildPost("notes/private-plan", {
		visibility: "private",
	});
	const manifest = await buildManifest([p1, p2, p3, privateDiary, privatePost]);

	const session = (username, role) =>
		JSON.stringify({ username, role, provider: "github", createdAt: 0 });
	const kv = memoryKV({
		"post:diary-pw:password": sha256Hex("category-password"),
		"post:special-pw:password": sha256Hex("special-password"),
		[`session:${ADMIN_TOKEN}`]: session("owner", "admin"),
		[`session:${USER_TOKEN}`]: session("reader", "user"),
	});
	const env = { POST_ENCRYPTION: kv, GITHUB_CLIENT_SECRET: SECRET };
	return { env, kv, p1, p2, p3, privateDiary, privatePost, manifest };
}

function jsonRequest(path, body, ip = DEFAULT_IP) {
	return new Request(`${SITE}${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
}

/** POST /api/verify-password；body 为字符串时原样发送 */
async function verify(env, body, ip) {
	const res = await verifyPassword({
		request: jsonRequest("/api/verify-password", body, ip),
		env,
	});
	return { status: res.status, body: await res.json() };
}

/** POST /api/auth/key */
async function getKey(env, body, ip) {
	const res = await authKey({
		request: jsonRequest("/api/auth/key/", body, ip),
		env,
	});
	return { status: res.status, body: await res.json() };
}

test("回归：一个文章密码换不到其他 encryptionId 的文章、站长专属文章和私密清单的密钥", async () => {
	const { env, p1, p3, privateDiary, privatePost, manifest } = await setup();
	assert.equal(p3.protection, "kv-password");
	// 同一分类里自己标成私密的日记仍只有站长能看（post-settings.ts 的规则），
	// 正是旧实现下用分类密码就能换到密钥的那类文章
	assert.equal(privateDiary.protection, "login");
	assert.equal(privatePost.protection, "login");

	for (const target of [p3, privateDiary, privatePost, manifest]) {
		// 密码本身是对的，接口照常下发密钥，但那是绑定 diary-pw 的密钥
		const { status, body } = await verify(env, {
			encryptionId: p1.encryptionId,
			postSlug: target.id,
			password: "category-password",
		});
		assert.equal(status, 200);
		assert.equal(body.isSession, false);
		assert.notEqual(body.token, await hmacSha256(SECRET, target.id));
		assert.notEqual(body.token, target.key, `${target.id} 的密钥被换到了`);
		assert.notEqual(body.token, manifest.key, "换到了私密清单的密钥");
		assert.equal(opens(target, body.token), false, `${target.id} 被解开了`);
	}
	// p3 用 encryptionId special-pw 派生，换到的也不是这一把
	assert.equal(
		p3.key,
		await hmacSha256(SECRET, kvPostKeyMessage("special-pw", p3.id)),
	);
});

test("回归：verify-password 不再是主密钥的通用 HMAC 预言机（无法伪造 OAuth state）", async () => {
	const { env, p1 } = await setup();
	// OAuth state 也用 GITHUB_CLIENT_SECRET 签名：timestamp.random.hmac
	const payload = `${Date.now()}.${"ab".repeat(32)}`;
	const { status, body } = await verify(env, {
		encryptionId: p1.encryptionId,
		postSlug: payload,
		password: "category-password",
	});
	assert.equal(status, 200);
	const forged = await verifySignedState(SECRET, `${payload}.${body.token}`);
	assert.equal(forged.valid, false);
});

test("下发的密钥与构建端派生的一致，能解开这篇文章", async () => {
	const { env, p1 } = await setup();
	assert.equal(p1.protection, "kv-password");
	const { status, body } = await verify(env, {
		encryptionId: p1.encryptionId,
		postSlug: p1.id,
		password: "category-password",
	});
	assert.equal(status, 200);
	assert.deepEqual(body, {
		success: true,
		token: await hmacSha256(SECRET, kvPostKeyMessage("diary-pw", p1.id)),
		isSession: false,
	});
	assert.equal(decryptContent(p1.ciphertext, body.token), p1.html);
});

test("SITE_SECRET 优先于 GITHUB_CLIENT_SECRET，与构建端的取值顺序一致", async () => {
	const { kv, p1 } = await setup();
	const { body } = await verify(
		{
			POST_ENCRYPTION: kv,
			SITE_SECRET: "site-secret",
			GITHUB_CLIENT_SECRET: SECRET,
		},
		{
			encryptionId: p1.encryptionId,
			postSlug: p1.id,
			password: "category-password",
		},
	);
	assert.equal(
		body.token,
		await hmacSha256("site-secret", kvPostKeyMessage(p1.encryptionId, p1.id)),
	);
});

test("分类的密码解开该分类下跟随分类的文章，单独设置了 encryptionId 的文章用自己的密码", async () => {
	const { env, p1, p2, p3 } = await setup();
	// encryptionId 是按分类算好的生效值
	assert.equal(p1.encryptionId, "diary-pw");
	assert.equal(p2.encryptionId, "diary-pw");
	assert.equal(p3.encryptionId, "special-pw");

	const unlock = async (post, encryptionId, password) => {
		const { status, body } = await verify(env, {
			encryptionId,
			postSlug: post.id,
			password,
		});
		return status === 200 && opens(post, body.token);
	};

	assert.equal(await unlock(p1, "diary-pw", "category-password"), true);
	assert.equal(await unlock(p2, "diary-pw", "category-password"), true);
	// 分类的密码能换到 diary-pw 的密钥，但解不开改用 special-pw 的 p3
	assert.equal(await unlock(p3, "diary-pw", "category-password"), false);
	assert.equal(
		(
			await verify(env, {
				encryptionId: "special-pw",
				postSlug: p3.id,
				password: "category-password",
			})
		).status,
		401,
	);
	// p3 自己的密码只解得开 p3
	assert.equal(await unlock(p3, "special-pw", "special-password"), true);
	assert.equal(await unlock(p1, "special-pw", "special-password"), false);
	assert.equal(await unlock(p2, "special-pw", "special-password"), false);
});

test("auth/key：站长带 encryptionId 拿到 kv-password 文章的密钥，不带则按 slug 派生", async (t) => {
	const { env, p1, privatePost, manifest } = await setup();

	const kvKey = await getKey(env, {
		token: ADMIN_TOKEN,
		slug: p1.id,
		encryptionId: p1.encryptionId,
	});
	assert.equal(kvKey.status, 200);
	assert.deepEqual(kvKey.body, { valid: true, key: p1.key });
	assert.ok(opens(p1, kvKey.body.key));

	// AccessGuard（login 文章）和私密清单不带 encryptionId；null 与空串也按没带处理
	for (const encryptionId of [undefined, null, ""]) {
		const plain = await getKey(env, {
			token: ADMIN_TOKEN,
			slug: privatePost.id,
			encryptionId,
		});
		assert.equal(plain.status, 200);
		assert.equal(plain.body.key, privatePost.key);
	}
	assert.ok(opens(privatePost, privatePost.key));
	const manifestKey = await getKey(env, {
		token: ADMIN_TOKEN,
		slug: MANIFEST_SLUG,
	});
	assert.ok(opens(manifest, manifestKey.body.key));

	// 不带 encryptionId 解不开 kv-password 文章
	const wrong = await getKey(env, { token: ADMIN_TOKEN, slug: p1.id });
	assert.equal(opens(p1, wrong.body.key), false);

	// 只有站长能换
	const user = await getKey(env, {
		token: USER_TOKEN,
		slug: p1.id,
		encryptionId: p1.encryptionId,
	});
	assert.equal(user.status, 403);
	assert.equal(user.body.valid, false);
	// 未知 token 会落到遗留 GitHub token 校验，网络请求失败时 session.ts 会打一条错误日志
	t.mock.method(console, "error", () => {});
	const unknown = await getKey(env, { token: "not-a-session", slug: p1.id });
	assert.equal(unknown.status, 401);
});

test("auth/key：分享口令只对创建时指定的文章有效，带 encryptionId 换到这篇文章的密钥", async () => {
	const { env, kv, p1, p2 } = await setup();
	kv.store.set(
		"share:share-pw",
		JSON.stringify({
			slug: p1.id,
			expiresAt: Date.now() + 60_000,
			type: "share",
		}),
	);

	// 在密码框输入分享口令：verify-password 只对 p1 认它
	assert.deepEqual(
		await verify(env, {
			encryptionId: p1.encryptionId,
			postSlug: p1.id,
			password: "share-pw",
		}),
		{
			status: 200,
			body: { success: true, token: "share:share-pw", isSession: true },
		},
	);
	const elsewhere = await verify(env, {
		encryptionId: p2.encryptionId,
		postSlug: p2.id,
		password: "share-pw",
	});
	assert.equal(elsewhere.status, 401);

	// 再凭分享令牌换密钥
	const shared = await getKey(env, {
		token: "share:share-pw",
		slug: p1.id,
		encryptionId: p1.encryptionId,
	});
	assert.equal(shared.status, 200);
	assert.equal(shared.body.key, p1.key);
	assert.ok(opens(p1, shared.body.key));

	// encryptionId 由客户端填写，填错了换到的密钥也解不开
	const plain = await getKey(env, { token: "share:share-pw", slug: p1.id });
	assert.equal(plain.body.key, await hmacSha256(SECRET, p1.id));
	assert.equal(opens(p1, plain.body.key), false);
	const otherId = await getKey(env, {
		token: "share:share-pw",
		slug: p1.id,
		encryptionId: "special-pw",
	});
	assert.equal(opens(p1, otherId.body.key), false);

	// 换一篇文章（即使 encryptionId 相同）→ 403
	const other = await getKey(env, {
		token: "share:share-pw",
		slug: p2.id,
		encryptionId: p2.encryptionId,
	});
	assert.equal(other.status, 403);
	assert.equal(other.body.valid, false);

	// 过期的口令 → 403，并从 KV 删除
	kv.store.set(
		"share:old-pw",
		JSON.stringify({ slug: p1.id, expiresAt: Date.now() - 1 }),
	);
	const expired = await getKey(env, {
		token: "share:old-pw",
		slug: p1.id,
		encryptionId: p1.encryptionId,
	});
	assert.equal(expired.status, 403);
	assert.equal(kv.store.has("share:old-pw"), false);
});

test("auth/key：slug、encryptionId 不是字符串或超长 → 400", async () => {
	const { env, p1 } = await setup();
	for (const body of [
		{ slug: p1.id, encryptionId: 123 },
		{ slug: p1.id, encryptionId: ["diary-pw"] },
		{ slug: p1.id, encryptionId: "x".repeat(201) },
		{ slug: 123 },
		{ slug: { id: p1.id } },
		{ slug: "x".repeat(501) },
		{},
	]) {
		const { status, body: data } = await getKey(env, {
			token: ADMIN_TOKEN,
			...body,
		});
		assert.equal(status, 400, JSON.stringify(body));
		assert.equal(data.valid, false);
	}
	// 上限以内照常处理
	const atLimit = await getKey(env, {
		token: ADMIN_TOKEN,
		slug: "x".repeat(500),
		encryptionId: "x".repeat(200),
	});
	assert.equal(atLimit.status, 200);
});

test("verify-password：postSlug 缺失、不是字符串或超长 → 400", async () => {
	const { env, p1 } = await setup();
	const base = { encryptionId: p1.encryptionId, password: "category-password" };
	for (const postSlug of [
		undefined,
		null,
		"",
		123,
		["diary/2024-11-22-周记"],
		{ id: p1.id },
		"x".repeat(501),
	]) {
		const { status, body } = await verify(env, { ...base, postSlug });
		assert.equal(status, 400, `postSlug=${JSON.stringify(postSlug)}`);
		assert.equal(body.success, false);
	}
	// 不再拿 encryptionId 顶替 postSlug
	const { status } = await verify(env, base);
	assert.equal(status, 400);
	// 500 个字符以内照常处理
	assert.equal(
		(await verify(env, { ...base, postSlug: "x".repeat(500) })).status,
		200,
	);
});

test("verify-password：encryptionId、password 不合法，或请求体不是 JSON 对象 → 400", async () => {
	const { env, p1 } = await setup();
	const base = {
		encryptionId: p1.encryptionId,
		postSlug: p1.id,
		password: "category-password",
	};
	const cases = [
		{ ...base, encryptionId: undefined },
		{ ...base, encryptionId: "" },
		{ ...base, encryptionId: 7 },
		{ ...base, encryptionId: "x".repeat(201) },
		{ ...base, password: undefined },
		{ ...base, password: "" },
		{ ...base, password: ["category-password"] },
		{ ...base, password: "x".repeat(501) },
		"not json",
		"null",
		"[]",
		'"category-password"',
	];
	for (const body of cases) {
		const { status, body: data } = await verify(env, body);
		assert.equal(status, 400, JSON.stringify(body));
		assert.equal(data.success, false);
	}
});

test("验证成功不清零失败计数：失败达到上限后，正确的密码也返回 429", async () => {
	const { env, p1 } = await setup();
	const ip = "203.0.113.30";
	const attempt = (password, from = ip) =>
		verify(
			env,
			{ encryptionId: p1.encryptionId, postSlug: p1.id, password },
			from,
		);

	const half = Math.floor(MAX_FAILURES / 2);
	for (let i = 1; i <= half; i++) {
		assert.equal((await attempt(`wrong-${i}`)).status, 401, `第 ${i} 次`);
	}
	assert.equal((await attempt("category-password")).status, 200);
	for (let i = half + 1; i <= MAX_FAILURES; i++) {
		assert.equal((await attempt(`wrong-${i}`)).status, 401, `第 ${i} 次`);
	}
	const locked = await attempt("category-password");
	assert.equal(locked.status, 429);
	assert.equal(locked.body.success, false);

	// 其他 IP 不受影响
	assert.equal(
		(await attempt("category-password", "203.0.113.31")).status,
		200,
	);
});

test("分享令牌换密钥成功也不清零计数（与 verify-password 共用失败次数）", async () => {
	const { env, kv, p1 } = await setup();
	kv.store.set(
		"share:share-pw",
		JSON.stringify({ slug: p1.id, expiresAt: Date.now() + 60_000 }),
	);
	const ip = "203.0.113.32";
	const share = (token) =>
		getKey(env, { token, slug: p1.id, encryptionId: p1.encryptionId }, ip);

	const half = Math.floor(MAX_FAILURES / 2);
	for (let i = 1; i <= half; i++) {
		assert.equal((await share(`share:guess-${i}`)).status, 403);
	}
	assert.equal((await share("share:share-pw")).status, 200);
	for (let i = half + 1; i <= MAX_FAILURES; i++) {
		const { status } = await verify(
			env,
			{
				encryptionId: p1.encryptionId,
				postSlug: p1.id,
				password: `wrong-${i}`,
			},
			ip,
		);
		assert.equal(status, 401, `第 ${i} 次`);
	}
	const locked = await share("share:share-pw");
	assert.equal(locked.status, 429);
	assert.equal(locked.body.valid, false);
});

test("超长的 encryptionId、password 不会让 KV 报错，失败照常计数", async () => {
	const { env, p1 } = await setup();
	const ip = "203.0.113.33";
	// 200 个字符没超过参数上限，但 UTF-8 编码有 600 字节，拼成的 KV 键超过 512 字节。
	// 若 KV 因此报错，请求以 500 结束、失败不计数，就能借此无限次猜分享口令
	const longId = "密".repeat(200);
	for (let i = 1; i <= MAX_FAILURES; i++) {
		const { status } = await verify(
			env,
			{ encryptionId: longId, postSlug: p1.id, password: `guess-${i}` },
			ip,
		);
		assert.equal(status, 404, `第 ${i} 次`);
	}
	const locked = await verify(
		env,
		{ encryptionId: longId, postSlug: p1.id, password: "guess" },
		ip,
	);
	assert.equal(locked.status, 429);

	// share:<password> 超过 512 字节：跳过分享口令，按文章密码校验
	const { status } = await verify(env, {
		encryptionId: p1.encryptionId,
		postSlug: p1.id,
		password: "密".repeat(200),
	});
	assert.equal(status, 401);
});
