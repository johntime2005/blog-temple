/**
 * 密码类接口的失败次数限制（防暴力破解）
 *
 * 按「规则 + 客户端 IP」统计失败次数，时间窗口内超过上限就返回 429，
 * 窗口从第一次失败开始计算，到期自动解除。
 * 管理员登录、用户登录成功后会清零；文章密码和分享口令（POST_PASSWORD_LIMIT）成功也不清零：
 * 否则拿到一个有效密码的人每猜错几次就用它清零一次，可以无限次猜别的密码和分享口令。
 *
 * 计数存在 Cloudflare Cache API（caches.default）而不是 KV：
 * - KV 免费额度每天只有 1000 次写入，若每次失败都写 KV，
 *   攻击者靠失败请求就能耗尽额度，连正常登录都写不进 session；
 * - Cache API 不计额度，代价是计数只在单个数据中心内有效（尽力而为）。
 *   需要更强的保护时，可在 Cloudflare Dashboard 加 WAF 限速规则。
 *
 * 不支持 Cache API 的环境（如 *.pages.dev、Node 单元测试）下静默放行，
 * 任何内部错误也一律放行：限流只是额外防线，不能挡住正常验证。
 */

export interface RateLimitRule {
	/** 规则名，区分不同接口的计数 */
	name: string;
	/** 时间窗口内允许的最大失败次数 */
	maxFailures: number;
	/** 时间窗口（秒） */
	windowSeconds: number;
}

/** ADMIN_PASSWORD 管理登录 */
export const ADMIN_LOGIN_LIMIT: RateLimitRule = {
	name: "admin-login",
	maxFailures: 10,
	windowSeconds: 15 * 60,
};

/** 遗留的用户名密码登录 */
export const USER_LOGIN_LIMIT: RateLimitRule = {
	name: "user-login",
	maxFailures: 10,
	windowSeconds: 15 * 60,
};

/** 文章密码与分享口令（读者可能在多篇文章里各试几次，放宽一些） */
export const POST_PASSWORD_LIMIT: RateLimitRule = {
	name: "post-password",
	maxFailures: 20,
	windowSeconds: 15 * 60,
};

/**
 * 看板娘聊天（/api/kanban/chat）按次计数，不论成败都算一次，用 consumeRateLimit()。
 * 每次调用模型都消耗 Workers AI 额度（免费额度每天约 1 万 neurons），
 * 这几条规则防止有人拿接口当免费大模型用。
 */
/** 每个 IP 的短时频率 */
export const KANBAN_BURST_LIMIT: RateLimitRule = {
	name: "kanban-burst",
	maxFailures: 30,
	windowSeconds: 10 * 60,
};

/** 每个 IP 每天真正调用模型的次数（命中缓存的文章点评不算） */
export const KANBAN_DAILY_LIMIT: RateLimitRule = {
	name: "kanban-daily",
	maxFailures: 100,
	windowSeconds: 24 * 60 * 60,
};

/** 全站每天调用模型的次数。计数只在单个数据中心内有效，是尽力而为的上限 */
export const KANBAN_SITE_DAILY_LIMIT: RateLimitRule = {
	name: "kanban-site-daily",
	maxFailures: 300,
	windowSeconds: 24 * 60 * 60,
};

interface Counter {
	count: number;
	/** 窗口结束时间（毫秒时间戳） */
	resetAt: number;
}

export interface RateLimitStatus {
	limited: boolean;
	/** 距离解除限制的秒数（未受限时为 0） */
	retryAfter: number;
}

function getCache(): Cache | null {
	if (typeof caches === "undefined") return null;
	return (caches as CacheStorage & { default?: Cache }).default ?? null;
}

/** Cloudflare 写入的真实客户端 IP；客户端无法伪造这个头 */
function getClientIp(request: Request): string {
	return request.headers.get("CF-Connecting-IP") || "unknown";
}

/**
 * 缓存键挂在当前站点域名下的保留路径，不会与真实页面冲突。
 * subject 默认是客户端 IP；全站共用的计数传一个固定值
 */
function counterKey(
	request: Request,
	rule: RateLimitRule,
	subject: string = getClientIp(request),
): Request {
	const url = new URL(request.url);
	url.pathname = `/__rate-limit/${rule.name}/${encodeURIComponent(subject)}`;
	url.search = "";
	return new Request(url.toString(), { method: "GET" });
}

async function readCounter(
	cache: Cache,
	key: Request,
): Promise<Counter | null> {
	const cached = await cache.match(key);
	if (!cached) return null;
	const counter = (await cached.json()) as Counter;
	return counter.resetAt > Date.now() ? counter : null;
}

/** 查询当前客户端是否已被限制 */
export async function checkRateLimit(
	request: Request,
	rule: RateLimitRule,
): Promise<RateLimitStatus> {
	const cache = getCache();
	if (!cache) return { limited: false, retryAfter: 0 };
	try {
		const counter = await readCounter(cache, counterKey(request, rule));
		if (!counter || counter.count < rule.maxFailures) {
			return { limited: false, retryAfter: 0 };
		}
		return {
			limited: true,
			retryAfter: Math.max(1, Math.ceil((counter.resetAt - Date.now()) / 1000)),
		};
	} catch (err) {
		console.error(`Rate limit check failed (${rule.name}):`, err);
		return { limited: false, retryAfter: 0 };
	}
}

/** 记一次失败 */
export async function recordFailure(
	request: Request,
	rule: RateLimitRule,
): Promise<void> {
	const cache = getCache();
	if (!cache) return;
	try {
		const key = counterKey(request, rule);
		const now = Date.now();
		const previous = await readCounter(cache, key);
		const counter: Counter = previous
			? { count: previous.count + 1, resetAt: previous.resetAt }
			: { count: 1, resetAt: now + rule.windowSeconds * 1000 };
		const ttl = Math.max(1, Math.ceil((counter.resetAt - now) / 1000));
		await cache.put(
			key,
			new Response(JSON.stringify(counter), {
				headers: {
					"Content-Type": "application/json",
					"Cache-Control": `max-age=${ttl}`,
				},
			}),
		);
	} catch (err) {
		console.error(`Rate limit record failed (${rule.name}):`, err);
	}
}

/**
 * 按次计数：已超限就返回受限状态（不再计数），否则记一次并放行。
 * 用于「每次请求都要算」的接口，而不是只统计失败次数的密码接口。
 * subject 默认是客户端 IP，全站共用的配额传一个固定值，比如 "site"
 */
export async function consumeRateLimit(
	request: Request,
	rule: RateLimitRule,
	subject?: string,
): Promise<RateLimitStatus> {
	const cache = getCache();
	if (!cache) return { limited: false, retryAfter: 0 };
	try {
		const key = counterKey(request, rule, subject);
		const now = Date.now();
		const previous = await readCounter(cache, key);
		if (previous && previous.count >= rule.maxFailures) {
			return {
				limited: true,
				retryAfter: Math.max(1, Math.ceil((previous.resetAt - now) / 1000)),
			};
		}
		const counter: Counter = previous
			? { count: previous.count + 1, resetAt: previous.resetAt }
			: { count: 1, resetAt: now + rule.windowSeconds * 1000 };
		const ttl = Math.max(1, Math.ceil((counter.resetAt - now) / 1000));
		await cache.put(
			key,
			new Response(JSON.stringify(counter), {
				headers: {
					"Content-Type": "application/json",
					"Cache-Control": `max-age=${ttl}`,
				},
			}),
		);
		return { limited: false, retryAfter: 0 };
	} catch (err) {
		console.error(`Rate limit consume failed (${rule.name}):`, err);
		return { limited: false, retryAfter: 0 };
	}
}

/** 验证成功后清零 */
export async function clearFailures(
	request: Request,
	rule: RateLimitRule,
): Promise<void> {
	const cache = getCache();
	if (!cache) return;
	try {
		await cache.delete(counterKey(request, rule));
	} catch (err) {
		console.error(`Rate limit clear failed (${rule.name}):`, err);
	}
}

/** 统一的 429 响应 */
export function tooManyAttempts(
	status: RateLimitStatus,
	body: Record<string, unknown> = {},
): Response {
	const minutes = Math.ceil(status.retryAfter / 60);
	return new Response(
		JSON.stringify({
			success: false,
			message: `尝试次数过多，请 ${minutes} 分钟后再试`,
			...body,
		}),
		{
			status: 429,
			headers: {
				"Content-Type": "application/json",
				"Cache-Control": "no-store",
				"Retry-After": String(status.retryAfter),
			},
		},
	);
}
