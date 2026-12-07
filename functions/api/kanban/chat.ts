/**
 * Cloudflare Pages Function：看板娘聊天
 *
 * API 端点：POST /api/kanban/chat
 *
 * 请求体（二选一）：
 *   { "intent": "summary", "path": "/posts/xxx/" }
 *     读者打开文章时，让看板娘就这篇文章说一句话。
 *     正文不由前端提交：服务端按 path 读取构建好的静态页面，只认带
 *     data-kanban-article 的明文公开文章。结果按「路径 + 正文」缓存，
 *     同一篇文章的后续访客直接命中缓存，不再调用模型。
 *   { "intent": "chat", "message": "…", "history": [{ "role": "user" | "assistant", "text": "…" }], "path"?: "/posts/xxx/" }
 *     和看板娘聊天。带 path 时附上这篇文章的正文节选作参考。
 *
 * 成功：200 { "text": "台词", "emotion": "happy" }
 * 失败：{ "error": "…" }
 *   403 forbidden_origin  不是从本站页面发起的请求
 *   400 invalid_request / not_article  请求不合法 / path 不是可点评的文章
 *   413 body_too_large
 *   429 rate_limited（带 Retry-After）
 *   503 unavailable  没有配置 Workers AI 绑定，或模型额度用完
 *   500 upstream_error / upstream_timeout  模型出错 / 超时，可能带 detail（Workers AI 的数字错误码）
 *
 * 依赖 wrangler.toml 中的 Workers AI 绑定 AI（只在 production 环境配置）。
 * 模型见 _lib/kanban.ts 的 DEFAULT_MODELS（前一个用不了时自动换下一个），
 * 可用环境变量 KANBAN_AI_MODEL 指定。
 * 频率限制见 _lib/rate-limit.ts 的 KANBAN_* 规则。
 */

import {
	type ArticleText,
	buildChatMessages,
	buildSummaryMessages,
	DEFAULT_MODELS,
	type Emotion,
	extractArticle,
	extractModelText,
	type KanbanRequest,
	LIMITS,
	MODEL_UNAVAILABLE_CODES,
	type ModelMessage,
	modelInputs,
	parseKanbanRequest,
	splitEmotion,
	summaryCacheKey,
} from "../../_lib/kanban";
import {
	consumeRateLimit,
	KANBAN_BURST_LIMIT,
	KANBAN_DAILY_LIMIT,
	KANBAN_SITE_DAILY_LIMIT,
	type RateLimitStatus,
} from "../../_lib/rate-limit";
import { resolveAllowedOrigins } from "../../_lib/session";

interface Env {
	/** Workers AI 绑定；本地开发和预览环境没有，接口返回 503 */
	AI?: Ai;
	/** Pages 内置的静态资源绑定，用来读取文章页 */
	ASSETS?: Fetcher;
	/** 可选：换用其他 Workers AI 模型 */
	KANBAN_AI_MODEL?: string;
	/** 可选：允许调用的站点 origin 白名单，与登录共用 */
	ALLOWED_ORIGINS?: string;
}

interface Reply {
	text: string;
	emotion: Emotion;
}

/** 模型调用超时（毫秒） */
const MODEL_TIMEOUT = 25_000;
/** 文章点评的缓存时间（秒） */
const SUMMARY_TTL = 7 * 24 * 60 * 60;

function json(body: unknown, status = 200, headers: HeadersInit = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"Content-Type": "application/json",
			"Cache-Control": "no-store",
			...headers,
		},
	});
}

function rateLimited(status: RateLimitStatus): Response {
	return json({ error: "rate_limited" }, 429, {
		"Retry-After": String(status.retryAfter),
	});
}

/**
 * 只接受本站页面发起的请求：浏览器的跨域请求一定带 Origin，
 * 它必须是白名单里的站点，或者就是接口自己的域名（预览环境、本地开发）
 */
function isAllowedOrigin(request: Request, env: Env): boolean {
	const origin = request.headers.get("Origin");
	if (!origin) return false;
	const normalized = origin.replace(/\/$/, "");
	return (
		normalized === new URL(request.url).origin ||
		resolveAllowedOrigins(env).includes(normalized)
	);
}

async function readBody(request: Request): Promise<unknown | "too_large"> {
	const declared = Number(request.headers.get("Content-Length") ?? "0");
	if (declared > LIMITS.body) return "too_large";
	const raw = await request.text();
	if (raw.length > LIMITS.body) return "too_large";
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
}

/** 按路径读取构建好的文章页，取出正文；不是明文公开的文章返回 null */
async function loadArticle(
	env: Env,
	request: Request,
	path: string,
	maxChars: number,
): Promise<ArticleText | null> {
	if (!env.ASSETS) return null;
	try {
		const response = await env.ASSETS.fetch(new URL(path, request.url));
		if (!response.ok) return null;
		const type = response.headers.get("Content-Type") ?? "";
		if (!type.includes("text/html")) return null;
		return extractArticle(await response.text(), maxChars);
	} catch (err) {
		console.error("Kanban: failed to load article", path, err);
		return null;
	}
}

function getCache(): Cache | null {
	if (typeof caches === "undefined") return null;
	return (caches as CacheStorage & { default?: Cache }).default ?? null;
}

async function readCachedReply(key: string): Promise<Reply | null> {
	try {
		const cached = await getCache()?.match(key);
		return cached ? ((await cached.json()) as Reply) : null;
	} catch {
		return null;
	}
}

async function writeCachedReply(key: string, reply: Reply): Promise<void> {
	try {
		await getCache()?.put(
			key,
			new Response(JSON.stringify(reply), {
				headers: {
					"Content-Type": "application/json",
					"Cache-Control": `max-age=${SUMMARY_TTL}`,
				},
			}),
		);
	} catch (err) {
		console.error("Kanban: failed to cache summary", err);
	}
}

class ModelError extends Error {
	constructor(
		readonly code: "upstream_error" | "upstream_timeout" | "unavailable",
		/** Workers AI 的数字错误码（如 5007 模型不存在），放进响应方便排查，不含敏感信息 */
		readonly detail?: string,
	) {
		super(code);
	}
}

async function runOnce(
	env: Env & { AI: Ai },
	model: string,
	messages: ModelMessage[],
	maxTokens: number,
): Promise<string> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new ModelError("upstream_timeout")),
			MODEL_TIMEOUT,
		);
	});
	try {
		// 模型名不是已知模型的字面量，所以换一个宽松的签名。
		// 保持 ai.run(...) 方法调用，this 才指向绑定（单元测试里的假绑定也依赖 this）
		const ai = env.AI as unknown as {
			run(model: string, inputs: unknown): Promise<unknown>;
		};
		const output = await Promise.race([
			ai.run(model, modelInputs(model, messages, maxTokens)),
			timeout,
		]);
		return extractModelText(output);
	} catch (err) {
		if (err instanceof ModelError) throw err;
		const message = err instanceof Error ? err.message : String(err);
		console.error("Kanban: model call failed", model, message);
		// 免费额度用完（3036 daily free allocation）、容量不足（3040 capacity）都当作暂不可用
		throw new ModelError(
			/3036|4006|allocation|quota|capacity/i.test(message)
				? "unavailable"
				: "upstream_error",
			/\b(\d{4})\b/.exec(message)?.[1],
		);
	} finally {
		clearTimeout(timer);
	}
}

/** 按顺序尝试模型，只有「这个模型用不了」才换下一个 */
async function runModel(
	env: Env & { AI: Ai },
	messages: ModelMessage[],
	maxTokens: number,
): Promise<string> {
	const configured = env.KANBAN_AI_MODEL?.trim();
	const models = configured ? [configured] : DEFAULT_MODELS;
	for (const [index, model] of models.entries()) {
		try {
			return await runOnce(env, model, messages, maxTokens);
		} catch (err) {
			const last = index === models.length - 1;
			if (
				last ||
				!(err instanceof ModelError) ||
				!MODEL_UNAVAILABLE_CODES.has(err.detail ?? "")
			) {
				throw err;
			}
		}
	}
	throw new ModelError("unavailable");
}

/** 真正调用模型前再扣每日额度，命中缓存的请求不算 */
async function consumeDailyQuota(request: Request): Promise<Response | null> {
	const site = await consumeRateLimit(request, KANBAN_SITE_DAILY_LIMIT, "site");
	if (site.limited) return json({ error: "unavailable" }, 503);
	const daily = await consumeRateLimit(request, KANBAN_DAILY_LIMIT);
	if (daily.limited) return rateLimited(daily);
	return null;
}

async function handleSummary(
	env: Env & { AI: Ai },
	request: Request,
	req: Extract<KanbanRequest, { intent: "summary" }>,
): Promise<Response> {
	const article = await loadArticle(env, request, req.path, LIMITS.summaryArticle);
	if (!article) return json({ error: "not_article" }, 400);

	const cacheKey = await summaryCacheKey(
		new URL(request.url).origin,
		req.path,
		article,
	);
	const cached = await readCachedReply(cacheKey);
	if (cached) return json(cached);

	const quota = await consumeDailyQuota(request);
	if (quota) return quota;

	const raw = await runModel(env, buildSummaryMessages(article), 160);
	const reply = splitEmotion(raw, LIMITS.summaryReply);
	if (!reply) return json({ error: "upstream_error" }, 500);
	await writeCachedReply(cacheKey, reply);
	return json(reply);
}

async function handleChat(
	env: Env & { AI: Ai },
	request: Request,
	req: Extract<KanbanRequest, { intent: "chat" }>,
): Promise<Response> {
	const quota = await consumeDailyQuota(request);
	if (quota) return quota;

	const article = req.path
		? await loadArticle(env, request, req.path, LIMITS.chatArticle)
		: null;
	const raw = await runModel(env, buildChatMessages(req, article), 400);
	const reply = splitEmotion(raw, LIMITS.chatReply);
	if (!reply) return json({ error: "upstream_error" }, 500);
	return json(reply);
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
	if (!isAllowedOrigin(request, env)) {
		return json({ error: "forbidden_origin" }, 403);
	}
	if (!env.AI) return json({ error: "unavailable" }, 503);

	const burst = await consumeRateLimit(request, KANBAN_BURST_LIMIT);
	if (burst.limited) return rateLimited(burst);

	const body = await readBody(request);
	if (body === "too_large") return json({ error: "body_too_large" }, 413);
	const req = parseKanbanRequest(body);
	if (!req) return json({ error: "invalid_request" }, 400);

	const aiEnv = env as Env & { AI: Ai };
	try {
		return req.intent === "summary"
			? await handleSummary(aiEnv, request, req)
			: await handleChat(aiEnv, request, req);
	} catch (err) {
		// 不用 502/504：生产环境里 Cloudflare 会把这两种状态的响应体换成它自己的
		// 「error code: 502」错误页，前端和排查都拿不到 JSON 里的错误码
		if (err instanceof ModelError) {
			return json(
				{ error: err.code, ...(err.detail && { detail: err.detail }) },
				err.code === "unavailable" ? 503 : 500,
			);
		}
		console.error("Kanban: unexpected error", err);
		return json({ error: "upstream_error" }, 500);
	}
};
