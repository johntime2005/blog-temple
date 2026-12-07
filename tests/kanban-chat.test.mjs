import assert from "node:assert/strict";
import { test } from "node:test";
import {
	DEFAULT_MODELS,
	extractArticle,
	isArticlePath,
	modelInputs,
	parseKanbanRequest,
	splitEmotion,
} from "../functions/_lib/kanban.ts";
import { onRequestPost as chat } from "../functions/api/kanban/chat.ts";

const site = "https://blog.johntime.top";

const articleHtml = `<!doctype html><html><head><title>t</title>
<script>window.secret = "not article";</script></head><body>
<div id="post-container">
<div data-kanban-article="Rust &amp; 我">
<div class="mb-6 markdown-content"><h2>开头</h2>
<p>第一段 <strong>重点</strong>&nbsp;内容。</p>
<div class="expressive-code"><pre><code>let hidden = "代码不该出现";</code></pre>
<div class="copy"><button>复制</button></div></div>
<div><div>嵌套段落</div></div>
<p>最后一段<br>换行</p>
</div></div>
<footer>页脚不算正文</footer>
</div></body></html>`;

const privateHtml = `<html><body><div id="post-container">
<div class="encrypted">ciphertext</div></div></body></html>`;

function assets(pages) {
	return {
		async fetch(url) {
			const html = pages[new URL(url).pathname];
			return html
				? new Response(html, {
						headers: { "Content-Type": "text/html; charset=utf-8" },
					})
				: new Response("not found", { status: 404 });
		},
	};
}

// 和真实的 Workers AI 绑定一样，run 依赖 this：
// 接口若把 run 单独取出来再调用（丢掉 this），这里会直接报错
function fakeAI(reply) {
	return {
		calls: [],
		async run(model, inputs) {
			this.calls.push({ model, inputs });
			return typeof reply === "function" ? reply(model, inputs) : reply;
		},
	};
}

function post(body, { origin = site, raw } = {}) {
	const headers = { "Content-Type": "application/json" };
	if (origin) headers.Origin = origin;
	return new Request(`${site}/api/kanban/chat`, {
		method: "POST",
		headers,
		body: raw ?? JSON.stringify(body),
	});
}

async function call(body, env, options) {
	const response = await chat({ request: post(body, options), env });
	return { status: response.status, json: await response.json(), response };
}

test("extractArticle keeps prose, drops code, buttons and everything outside the marker", () => {
	const article = extractArticle(articleHtml, 3000);
	assert.equal(article.title, "Rust & 我");
	assert.match(article.text, /开头\n第一段 重点 内容。/);
	assert.match(article.text, /嵌套段落/);
	assert.match(article.text, /最后一段\n换行/);
	assert.doesNotMatch(article.text, /代码不该出现|复制|页脚|secret/);
});

test("extractArticle returns null for pages without a public article", () => {
	assert.equal(extractArticle(privateHtml, 3000), null);
	assert.equal(extractArticle("<p>hello</p>", 3000), null);
});

test("isArticlePath only accepts on-site post paths", () => {
	assert.equal(isArticlePath("/posts/hello/"), true);
	assert.equal(isArticlePath("/posts/%E6%97%A5%E8%AE%B0/"), true);
	for (const bad of [
		"/admin/",
		"/posts/../admin/",
		"/posts/%2e%2e/admin/",
		"//evil.example/posts/",
		"/posts/a/?x=1",
		"https://evil.example/posts/a/",
		42,
	]) {
		assert.equal(isArticlePath(bad), false, String(bad));
	}
});

test("parseKanbanRequest validates shape and sizes", () => {
	assert.deepEqual(parseKanbanRequest({ intent: "summary", path: "/posts/a/" }), {
		intent: "summary",
		path: "/posts/a/",
	});
	assert.deepEqual(
		parseKanbanRequest({
			intent: "chat",
			message: " 你好 ",
			history: [{ role: "assistant", text: "嗨" }],
		}),
		{ intent: "chat", message: "你好", history: [{ role: "assistant", text: "嗨" }] },
	);
	assert.equal(parseKanbanRequest({ intent: "chat", message: "" }), null);
	assert.equal(parseKanbanRequest({ intent: "chat", message: "x".repeat(301) }), null);
	assert.equal(
		parseKanbanRequest({ intent: "chat", message: "hi", history: [{ role: "system", text: "x" }] }),
		null,
	);
	assert.equal(parseKanbanRequest({ intent: "summary", path: "/admin/" }), null);
	assert.equal(parseKanbanRequest(null), null);
});

test("splitEmotion strips thinking and tags, falls back to idle", () => {
	assert.deepEqual(splitEmotion("<think>想一想</think>今天也辛苦啦！\n[happy]", 80), {
		text: "今天也辛苦啦！",
		emotion: "happy",
	});
	assert.deepEqual(splitEmotion("「数组 [0] 是第一个」", 80), {
		text: "数组 [0] 是第一个",
		emotion: "idle",
	});
	assert.equal(splitEmotion("[sad]", 80), null);
	assert.equal(splitEmotion("一二三四五六", 4).text, "一二三…");
});

test("rejects requests from other sites or without an Origin header", async () => {
	const env = { AI: fakeAI("hi [happy]"), ASSETS: assets({}) };
	// null 表示不带 Origin 头（undefined 会落到默认的本站 origin）
	for (const origin of [null, "https://evil.example"]) {
		const { status, json } = await call({ intent: "chat", message: "hi" }, env, { origin });
		assert.equal(status, 403);
		assert.equal(json.error, "forbidden_origin");
	}
	assert.equal(env.AI.calls.length, 0);
});

test("answers 503 when the Workers AI binding is missing", async () => {
	const { status, json } = await call({ intent: "chat", message: "hi" }, {});
	assert.equal(status, 503);
	assert.equal(json.error, "unavailable");
});

test("rejects malformed bodies", async () => {
	const env = { AI: fakeAI("hi"), ASSETS: assets({}) };
	assert.equal((await call(null, env, { raw: "{not json" })).status, 400);
	assert.equal((await call({ intent: "nope" }, env)).status, 400);
	assert.equal((await call(null, env, { raw: "x".repeat(17 * 1024) })).status, 413);
	assert.equal(env.AI.calls.length, 0);
});

test("summary reads the article from static assets, not from the client", async () => {
	const ai = fakeAI({ choices: [{ message: { content: "原来 Rust 也能这样写呀\n[excited]" } }] });
	const env = { AI: ai, ASSETS: assets({ "/posts/rust/": articleHtml }) };
	const { status, json, response } = await call({ intent: "summary", path: "/posts/rust/" }, env);
	assert.equal(status, 200);
	assert.deepEqual(json, { text: "原来 Rust 也能这样写呀", emotion: "excited" });
	assert.equal(response.headers.get("Cache-Control"), "no-store");

	assert.equal(ai.calls.length, 1);
	const { model, inputs } = ai.calls[0];
	assert.equal(model, DEFAULT_MODELS[0]);
	assert.deepEqual(inputs.chat_template_kwargs, { enable_thinking: false });
	const prompt = inputs.messages.map((m) => m.content).join("\n");
	assert.match(prompt, /《Rust & 我》/);
	assert.match(prompt, /嵌套段落/);
	assert.doesNotMatch(prompt, /代码不该出现/);
});

test("summary refuses pages that are not public articles", async () => {
	const ai = fakeAI("x [happy]");
	const env = {
		AI: ai,
		ASSETS: assets({ "/posts/private/": privateHtml }),
	};
	for (const path of ["/posts/private/", "/posts/missing/"]) {
		const { status, json } = await call({ intent: "summary", path }, env);
		assert.equal(status, 400);
		assert.equal(json.error, "not_article");
	}
	assert.equal(ai.calls.length, 0);
});

test("chat sends history and the current article as context", async () => {
	const ai = fakeAI({ response: "嗯嗯，我也这么觉得。[playful]" });
	const env = {
		AI: ai,
		ASSETS: assets({ "/posts/rust/": articleHtml }),
		KANBAN_AI_MODEL: "@cf/meta/llama-3.1-8b-instruct",
	};
	const { status, json } = await call(
		{
			intent: "chat",
			message: "这篇讲了什么？",
			history: [
				{ role: "user", text: "你好" },
				{ role: "assistant", text: "你好呀" },
			],
			path: "/posts/rust/",
		},
		env,
	);
	assert.equal(status, 200);
	assert.deepEqual(json, { text: "嗯嗯，我也这么觉得。", emotion: "playful" });

	const { model, inputs } = ai.calls[0];
	assert.equal(model, "@cf/meta/llama-3.1-8b-instruct");
	assert.equal(inputs.reasoning_effort, undefined);
	assert.deepEqual(
		inputs.messages.slice(1).map((m) => [m.role, m.content]),
		[
			["user", "你好"],
			["assistant", "你好呀"],
			["user", "这篇讲了什么？"],
		],
	);
	assert.match(inputs.messages[0].content, /第一段/);
});

test("maps Workers AI failures to stable error codes", async () => {
	const quota = fakeAI(() => {
		throw new Error("4006: you have used up your daily free allocation of 10,000 neurons");
	});
	let result = await call({ intent: "chat", message: "hi" }, { AI: quota });
	assert.equal(result.status, 503);
	assert.equal(result.json.error, "unavailable");

	// 不用 502：生产环境里 Cloudflare 会把 502/504 的响应体换成它自己的错误页
	const broken = fakeAI(() => {
		throw new Error("5007: No such model");
	});
	result = await call({ intent: "chat", message: "hi" }, { AI: broken });
	assert.equal(result.status, 500);
	assert.deepEqual(result.json, { error: "upstream_error", detail: "5007" });

	result = await call({ intent: "chat", message: "hi" }, { AI: fakeAI({ response: "  " }) });
	assert.equal(result.status, 500);
	assert.equal(result.json.error, "upstream_error");
});

test("modelInputs turns off step-by-step reasoning per model family", () => {
	const messages = [{ role: "user", content: "hi" }];
	assert.deepEqual(modelInputs("@cf/zai-org/glm-4.7-flash", messages, 100).chat_template_kwargs, {
		enable_thinking: false,
	});
	assert.equal(
		modelInputs("@cf/deepseek-ai/deepseek-v4.1-flash-1017", messages, 100).reasoning_effort,
		"none",
	);
	const plain = modelInputs("@cf/meta/llama-3.1-8b-instruct", messages, 100);
	assert.deepEqual(Object.keys(plain).sort(), ["max_tokens", "messages", "temperature"]);
});

test("falls back to the next default model when one needs the Workers Paid plan", async () => {
	const ai = fakeAI((model) => {
		if (model === DEFAULT_MODELS[0]) {
			throw new Error("5035: This model requires a Workers Paid plan.");
		}
		return { response: "换个模型也能聊。[happy]" };
	});
	const { status, json } = await call({ intent: "chat", message: "hi" }, { AI: ai });
	assert.equal(status, 200);
	assert.deepEqual(json, { text: "换个模型也能聊。", emotion: "happy" });
	assert.deepEqual(
		ai.calls.map((c) => c.model),
		DEFAULT_MODELS.slice(0, 2),
	);
});

test("does not switch models for capacity or quota errors, nor when a model is pinned", async () => {
	const busy = fakeAI(() => {
		throw new Error("3040: Capacity temporarily exceeded, please try again.");
	});
	let result = await call({ intent: "chat", message: "hi" }, { AI: busy });
	assert.equal(result.status, 503);
	assert.equal(result.json.error, "unavailable");
	assert.equal(busy.calls.length, 1);

	const pinned = fakeAI(() => {
		throw new Error("5035: This model requires a Workers Paid plan.");
	});
	result = await call(
		{ intent: "chat", message: "hi" },
		{ AI: pinned, KANBAN_AI_MODEL: "@cf/zai-org/glm-5.2" },
	);
	assert.equal(result.status, 500);
	assert.deepEqual(result.json, { error: "upstream_error", detail: "5035" });
	assert.equal(pinned.calls.length, 1);
});
