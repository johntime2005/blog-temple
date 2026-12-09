/**
 * Cloudflare Pages Function：验证文章密码并下发解密密钥
 *
 * API 端点：POST /api/verify-password
 *
 * 请求体（三项都必须是非空字符串，超长返回 400）：
 * {
 *   "encryptionId": "文章生效的 encryptionId（KV 中密码哈希的索引，可能继承自分类），最长 200 字符",
 *   "postSlug": "文章 entry.id，最长 500 字符",
 *   "password": "用户输入的文章密码或分享口令，最长 500 字符"
 * }
 *
 * 响应：
 * {
 *   "success": true,
 *   "token": "解密密钥，或 share: 前缀的会话令牌",
 *   "isSession": false
 * }
 *
 * 密码正确时下发 hmacSha256(主密钥, kvPostKeyMessage(encryptionId, postSlug))，
 * 与构建端给 kv-password 文章加密时的派生方式一致（见 src/utils/post-keys.ts）。
 * 密钥绑定了 encryptionId：postSlug 由客户端随意填写，换到的也只是这个 encryptionId 下的密钥，
 * 解不开其他 encryptionId 的文章、只有站长能看的文章和私密清单（它们的派生消息不同）。
 * 一个 encryptionId 的密码能解开 encryptionId 相同的所有文章，这正是分类统一设置密码的用法。
 *
 * 分享口令只对创建时指定的那篇文章（shareData.slug === postSlug）有效，
 * 这里只确认口令可用，真正的密钥由 /api/auth/key 再次校验后下发。
 *
 * 同一 IP 15 分钟内失败 20 次后返回 429，与 /api/auth/key 的分享口令共用计数（见 _lib/rate-limit.ts）。
 * 验证成功不清零计数：否则知道一个密码的人每猜错 19 次就成功一次，就能无限次猜其他文章的密码。
 */

import { kvPostKeyMessage } from "../../src/utils/post-keys";
import {
	checkRateLimit,
	POST_PASSWORD_LIMIT,
	recordFailure,
	tooManyAttempts,
} from "../_lib/rate-limit";

interface Env {
	/** Cloudflare KV 命名空间 */
	POST_ENCRYPTION: KVNamespace;
	/** 文章加密主密钥，必须与构建时使用的值一致 */
	SITE_SECRET?: string;
	/** 兼容旧配置的回退值 */
	GITHUB_CLIENT_SECRET?: string;
}

/** 请求参数的长度上限（字符数） */
const MAX_ENCRYPTION_ID_LENGTH = 200;
const MAX_POST_SLUG_LENGTH = 500;
const MAX_PASSWORD_LENGTH = 500;

/** KV 键的长度上限（UTF-8 字节数） */
const MAX_KV_KEY_BYTES = 512;

function json(body: unknown, status: number): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"Content-Type": "application/json",
			"Cache-Control": "no-store",
		},
	});
}

function toHex(buffer: ArrayBuffer): string {
	return Array.from(new Uint8Array(buffer))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

/** SHA-256 十六进制摘要，与 scripts/manage-password.mjs 的存储格式保持一致 */
async function sha256Hex(message: string): Promise<string> {
	const data = new TextEncoder().encode(message);
	return toHex(await crypto.subtle.digest("SHA-256", data));
}

/** HMAC-SHA256 十六进制摘要，与构建端 src/utils/security.ts 的 hmacSha256 一致 */
async function hmacSha256Hex(secret: string, message: string): Promise<string> {
	const encoder = new TextEncoder();
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign(
		"HMAC",
		key,
		encoder.encode(message),
	);
	return toHex(signature);
}

/** 定长比较，避免密码哈希比对被时序攻击 */
function timingSafeEqual(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let result = 0;
	for (let i = 0; i < a.length; i++) {
		result |= a.charCodeAt(i) ^ b.charCodeAt(i);
	}
	return result === 0;
}

/** 非空且不超过 maxLength 个字符的字符串 */
function isBoundedString(value: unknown, maxLength: number): value is string {
	return (
		typeof value === "string" && value.length > 0 && value.length <= maxLength
	);
}

/**
 * 读 KV。键超过 512 字节时 KV 会直接抛错，请求以 500 结束、这次失败也不会计数：
 * 先查过分享口令、再用超长的 encryptionId 让第二次查询出错，就能不限次数地猜分享口令。
 * 这样的键不可能写入过数据，按查不到处理。
 */
async function kvGet(kv: KVNamespace, key: string): Promise<string | null> {
	if (new TextEncoder().encode(key).length > MAX_KV_KEY_BYTES) return null;
	return kv.get(key);
}

export const onRequest: PagesFunction<Env> = async (context) => {
	// 只允许 POST 请求
	if (context.request.method !== "POST") {
		return json({ success: false, message: "Method not allowed" }, 405);
	}

	const limit = await checkRateLimit(context.request, POST_PASSWORD_LIMIT);
	if (limit.limited) {
		return tooManyAttempts(limit);
	}

	let body: unknown;
	try {
		body = await context.request.json();
	} catch {
		return json({ success: false, message: "请求格式错误" }, 400);
	}
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return json({ success: false, message: "请求格式错误" }, 400);
	}

	// postSlug 必填：不再退回 encryptionId，密钥必须由文章 id 派生
	const { encryptionId, postSlug, password } = body as Record<string, unknown>;
	if (
		!isBoundedString(encryptionId, MAX_ENCRYPTION_ID_LENGTH) ||
		!isBoundedString(postSlug, MAX_POST_SLUG_LENGTH) ||
		!isBoundedString(password, MAX_PASSWORD_LENGTH)
	) {
		return json({ success: false, message: "缺少必要参数或参数不合法" }, 400);
	}

	try {
		const kv = context.env.POST_ENCRYPTION;
		if (!kv) {
			console.error("KV binding POST_ENCRYPTION not found");
			return json({ success: false, message: "服务端未配置 KV 绑定" }, 500);
		}

		const siteSecret =
			context.env.SITE_SECRET || context.env.GITHUB_CLIENT_SECRET;
		if (!siteSecret) {
			console.error(
				"Encryption master secret not configured (SITE_SECRET / GITHUB_CLIENT_SECRET)",
			);
			return json(
				{
					success: false,
					message:
						"服务端未配置加密主密钥（SITE_SECRET / GITHUB_CLIENT_SECRET）",
				},
				500,
			);
		}

		// 1. 先尝试按「分享口令」处理（动态、可过期，只对创建时指定的文章有效）
		const shareDataStr = await kvGet(kv, `share:${password}`);
		if (shareDataStr) {
			const shareData = JSON.parse(shareDataStr) as {
				slug?: string;
				expiresAt?: number;
			};
			const expired = shareData.expiresAt && Date.now() > shareData.expiresAt;

			if (shareData.slug === postSlug && !expired) {
				// 分享口令本身即会话令牌，真正的密钥由 /api/auth/key 再次校验后下发
				return json(
					{ success: true, token: `share:${password}`, isSession: true },
					200,
				);
			}
			// 不匹配则继续走静态密码校验
		}

		// 2. 静态密码：比对 KV 中存储的 SHA-256 哈希
		const storedHash = await kvGet(kv, `post:${encryptionId}:password`);
		if (!storedHash) {
			// 上面已经按分享口令查过一次，这里也要计数，
			// 否则随便填一个 encryptionId 就能无限次猜分享口令
			await recordFailure(context.request, POST_PASSWORD_LIMIT);
			return json({ success: false, message: "未找到加密配置" }, 404);
		}

		const passwordHash = await sha256Hex(password);
		if (!timingSafeEqual(passwordHash, storedHash)) {
			await recordFailure(context.request, POST_PASSWORD_LIMIT);
			return json({ success: false, message: "密码错误" }, 401);
		}

		// 3. 密码正确，下发绑定 encryptionId 的解密密钥（与构建端一致，见 src/utils/post-keys.ts）
		const decryptionKey = await hmacSha256Hex(
			siteSecret,
			kvPostKeyMessage(encryptionId, postSlug),
		);

		return json({ success: true, token: decryptionKey, isSession: false }, 200);
	} catch (error) {
		console.error("Password verification error:", error);
		return json({ success: false, message: "服务器内部错误" }, 500);
	}
};
