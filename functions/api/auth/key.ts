/**
 * POST /api/auth/key — 凭身份令牌换取文章解密密钥
 *
 * ⚠️ 这是生产环境实际生效的实现（functions/ 运行时）。
 * EncryptedPostGuard.svelte / AccessGuard.svelte / PrivatePostList.svelte
 * 调用它完成「登录后自动解锁」「分享链接解锁」「私密文章清单解密」。
 *
 * 请求体：{ "token": "凭证", "slug": "文章 entry.id 或 system:private-manifest",
 *           "encryptionId": "可选，kv-password 文章生效的 encryptionId（最长 200 字符）" }
 * 响应：  { "valid": true, "key": "解密密钥" }
 *
 * 密钥派生必须与构建端完全一致（见 src/utils/post-keys.ts）：
 * - 带 encryptionId（EncryptedPostGuard，kv-password 文章）：
 *   hmacSha256(主密钥, kvPostKeyMessage(encryptionId, slug))
 * - 不带（AccessGuard 的站长专属文章、私密清单）：hmacSha256(主密钥, slug)
 *
 * 凭证按顺序识别：
 * 1. share:<口令> — 分享令牌，KV 校验 slug 匹配与有效期。令牌只对创建时指定的 slug 有效，
 *    encryptionId 由客户端随意填写，换到的也只是绑定这个 slug 的密钥
 * 2. 统一身份鉴权（_lib/session.authenticate）：OAuth session /
 *    ADMIN_PASSWORD 管理 token / 遗留 GitHub token，仅 admin 放行
 *
 * Pages Function 读不到 Astro 内容集合，无法按文章的 visibility / accessLevel
 * 分级放行，因此身份路径统一收紧为「仅站长（admin）」，宁可更严也不放宽。
 * 非站长用户需要访问时，请用分享密码（share token）路径。
 *
 * 分享令牌与 /api/verify-password 共用失败计数，验证成功不清零（理由见该文件头部注释）。
 */

import { kvPostKeyMessage } from "../../../src/utils/post-keys";
import type { Env } from "../../_lib/env";
import {
	checkRateLimit,
	POST_PASSWORD_LIMIT,
	recordFailure,
	tooManyAttempts,
} from "../../_lib/rate-limit";
import {
	authenticate,
	extractSessionToken,
	hmacSha256Hex,
} from "../../_lib/session";

interface KeyRequest {
	token?: unknown;
	slug?: unknown;
	encryptionId?: unknown;
}

/** 请求参数的长度上限（字符数），与 /api/verify-password 一致 */
const MAX_SLUG_LENGTH = 500;
const MAX_ENCRYPTION_ID_LENGTH = 200;

function json(body: unknown, status: number): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"Content-Type": "application/json",
			"Cache-Control": "no-store",
		},
	});
}

export const onRequest: PagesFunction<Env> = async (context) => {
	if (context.request.method !== "POST") {
		return json({ valid: false, message: "Method not allowed" }, 405);
	}

	try {
		const body = ((await context.request.json()) ?? {}) as KeyRequest;
		const slug = typeof body.slug === "string" ? body.slug : "";
		// token 允许从 body / Bearer / cookie 三处取（body 优先）
		const token = extractSessionToken(
			context.request,
			typeof body.token === "string" ? body.token : undefined,
		);

		if (!token || !slug) {
			return json({ valid: false, message: "缺少必要参数" }, 400);
		}

		// encryptionId 可选：缺省、null 和空串都按没传处理
		const encryptionId = body.encryptionId ?? "";
		if (
			slug.length > MAX_SLUG_LENGTH ||
			typeof encryptionId !== "string" ||
			encryptionId.length > MAX_ENCRYPTION_ID_LENGTH
		) {
			return json({ valid: false, message: "参数不合法" }, 400);
		}

		const siteSecret =
			context.env.SITE_SECRET || context.env.GITHUB_CLIENT_SECRET;
		if (!siteSecret) {
			console.error(
				"Encryption master secret not configured (SITE_SECRET / GITHUB_CLIENT_SECRET)",
			);
			return json({ valid: false, message: "服务端配置异常" }, 500);
		}

		// 密钥派生必须与构建端（src/pages/posts/[...slug].astro、
		// src/pages/api/private-manifest.json.ts）完全一致
		const deriveKey = () =>
			hmacSha256Hex(
				siteSecret,
				encryptionId ? kvPostKeyMessage(encryptionId, slug) : slug,
			);

		const kv = context.env.POST_ENCRYPTION;

		// ── 路径一：分享令牌 ──────────────────────────────
		// 与 /api/verify-password 共用文章密码的失败计数，防止逐个猜口令
		if (token.startsWith("share:")) {
			const limit = await checkRateLimit(context.request, POST_PASSWORD_LIMIT);
			if (limit.limited) {
				return tooManyAttempts(limit, { valid: false });
			}

			if (!kv) {
				console.error("KV binding POST_ENCRYPTION missing");
				return json({ valid: false, message: "服务端配置异常" }, 500);
			}

			const password = token.slice("share:".length);
			const shareDataStr = await kv.get(`share:${password}`);
			if (!shareDataStr) {
				await recordFailure(context.request, POST_PASSWORD_LIMIT);
				return json({ valid: false, message: "分享链接已失效" }, 403);
			}

			const shareData = JSON.parse(shareDataStr) as {
				slug?: string;
				expiresAt?: number;
			};

			if (shareData.expiresAt && Date.now() > shareData.expiresAt) {
				// KV 的 TTL 可能还没回收，这里主动清理
				await kv.delete(`share:${password}`);
				return json({ valid: false, message: "分享链接已过期" }, 403);
			}

			if (shareData.slug !== slug) {
				await recordFailure(context.request, POST_PASSWORD_LIMIT);
				return json({ valid: false, message: "该令牌不适用于本文章" }, 403);
			}

			return json({ valid: true, key: await deriveKey() }, 200);
		}

		// ── 路径二：统一身份鉴权（session / 管理 token / 遗留 GitHub token） ──
		const auth = await authenticate(context.request, context.env, token);
		if (!auth) {
			return json({ valid: false, message: "身份校验失败，请重新登录" }, 401);
		}
		if (auth.role !== "admin") {
			return json({ valid: false, message: "仅站长本人可查看该内容" }, 403);
		}

		return json({ valid: true, key: await deriveKey() }, 200);
	} catch (error) {
		console.error("Key retrieval error:", error);
		return json({ valid: false, message: "服务器内部错误" }, 500);
	}
};
