/**
 * 管理员登录 API
 *
 * POST /api/admin/login
 *
 * 请求体: { "password": "管理员密码" }
 * 响应: { "success": true, "data": { "token": "xxx" } }
 *
 * 同一 IP 15 分钟内输错 10 次后返回 429（见 _lib/rate-limit.ts）。
 */

import { generateAdminToken } from "../../_lib/auth";
import type { Env } from "../../_lib/env";
import {
	ADMIN_LOGIN_LIMIT,
	checkRateLimit,
	clearFailures,
	recordFailure,
	tooManyAttempts,
} from "../../_lib/rate-limit";
import { error, methodNotAllowed, ok, serverError } from "../../_lib/response";
import { hmacSha256Hex, timingSafeEqual } from "../../_lib/session";

/** 先各自做 HMAC 再定长比较：耗时与密码内容和长度都无关 */
async function passwordMatches(
	input: string,
	expected: string,
): Promise<boolean> {
	const [a, b] = await Promise.all([
		hmacSha256Hex("admin-login", input),
		hmacSha256Hex("admin-login", expected),
	]);
	return timingSafeEqual(a, b);
}

export const onRequestPost: PagesFunction<Env> = async (context) => {
	const { env, request } = context;

	const limit = await checkRateLimit(request, ADMIN_LOGIN_LIMIT);
	if (limit.limited) {
		return tooManyAttempts(limit);
	}

	const body = (await request.json()) as { password?: string };
	const { password } = body;

	if (!password) {
		return error("密码不能为空");
	}

	// 从环境变量获取管理员密码
	const adminPassword = env.ADMIN_PASSWORD;
	if (!adminPassword) {
		console.error("ADMIN_PASSWORD 环境变量未设置");
		return serverError("服务器配置错误：未设置管理员密码");
	}

	// 验证密码
	if (!(await passwordMatches(password, adminPassword))) {
		await recordFailure(request, ADMIN_LOGIN_LIMIT);
		return error("密码错误", 401);
	}
	await clearFailures(request, ADMIN_LOGIN_LIMIT);

	// 生成 token
	const token = await generateAdminToken(env.POST_ENCRYPTION);

	return ok({ token }, "登录成功");
};

// 其他方法返回 405
export const onRequest: PagesFunction<Env> = async (context) => {
	if (context.request.method === "POST") {
		return context.next();
	}
	return methodNotAllowed();
};
