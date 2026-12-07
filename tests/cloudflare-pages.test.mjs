/**
 * Cloudflare 相关的单元测试：构建后处理（Rocket Loader 豁免标记、CSP 来源推导），
 * 以及换页时不重跑 Cloudflare 边缘注入的脚本。
 *
 * 运行：pnpm exec tsx --test tests/cloudflare-pages.test.mjs
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	commentConfig,
	musicPlayerConfig,
	siteConfig,
} from "../src/config/index.ts";
import {
	applyCspSources,
	collectCspSources,
	mergeCspSources,
	toOrigin,
} from "../src/integrations/csp.mjs";
import { addCfAsyncToScripts } from "../src/integrations/rocket-loader.mjs";
import { markRunOnceEdgeScripts } from "../src/utils/edge-scripts.ts";

const optOut = (html) => addCfAsyncToScripts(html).html;

/** 解析 CSP，返回 指令 → 来源数组 */
function parseCsp(policy) {
	return Object.fromEntries(
		policy
			.split(";")
			.map((part) => part.trim().split(/\s+/))
			.filter(([name]) => name)
			.map(([name, ...values]) => [name, values]),
	);
}

function cspFromHeaders(text) {
	const line = text
		.split("\n")
		.find((l) => l.trim().startsWith("Content-Security-Policy:"));
	assert.ok(line, "_headers 里没有 Content-Security-Policy");
	return parseCsp(line.trim().slice("Content-Security-Policy:".length));
}

// ── Rocket Loader ────────────────────────────────────────

test("每个 <script> 都加上 data-cfasync=false，且写在 src 之前", () => {
	assert.equal(
		optOut('<head><script type="module" src="/_astro/a.js"></script></head>'),
		'<head><script data-cfasync="false" type="module" src="/_astro/a.js"></script></head>',
	);
	assert.equal(
		optOut("<script>(function(){})()</script><SCRIPT src=x.js></SCRIPT>"),
		'<script data-cfasync="false">(function(){})()</script><SCRIPT data-cfasync="false" src=x.js></SCRIPT>',
	);
	assert.equal(
		addCfAsyncToScripts("<p><script></script><script></script>").count,
		2,
	);
});

test("已有 data-cfasync 的脚本保持原样，重复处理不会叠加", () => {
	const html = '<script data-cfasync="true" src="/a.js"></script>';
	assert.equal(optOut(html), html);

	const once = optOut('<script src="/a.js"></script><script>x()</script>');
	assert.equal(optOut(once), once);
	assert.equal(addCfAsyncToScripts(once).count, 0);
});

test("脚本内容、注释、属性值和 <style> 里的 <script 字样不会被改动", () => {
	const cases = [
		'<script>var s = "<script src=x>";</script>',
		'<script>el.innerHTML = "</div><script>";</script>',
		"<!-- <script>old()</script> -->",
		'<div data-code="<script>alert(1)</script>"></div>',
		"<div title='a > <script'></div>",
		'<style>.a::after{content:"<script>"}</style>',
		"<textarea><script>x</script></textarea>",
	];
	for (const html of cases) {
		const expected = html.replace(/^<script>/, '<script data-cfasync="false">');
		assert.equal(optOut(html), expected, html);
	}
});

test("引号里的 > 不会提前结束标签，自定义元素名不受影响", () => {
	assert.equal(
		optOut('<script data-x="a>b" src="/y.js"></script>'),
		'<script data-cfasync="false" data-x="a>b" src="/y.js"></script>',
	);
	assert.equal(
		optOut("<script-loader></script-loader>"),
		"<script-loader></script-loader>",
	);
});

test("脚本里出现非 ASCII 字符时下标不会错位", () => {
	const html =
		'<p>İstanbul 中文</p><script>var t = "İ";</script><script src="/b.js"></script>';
	const { html: out, count } = addCfAsyncToScripts(html);
	assert.equal(count, 2);
	assert.equal(
		out,
		'<p>İstanbul 中文</p><script data-cfasync="false">var t = "İ";</script><script data-cfasync="false" src="/b.js"></script>',
	);
});

// ── CSP ──────────────────────────────────────────────────

test("toOrigin 只接受绝对 http(s) URL", () => {
	assert.equal(
		toOrigin("https://twikoo.example.workers.dev/path?x=1"),
		"https://twikoo.example.workers.dev",
	);
	assert.equal(toOrigin("/assets/css/twikoo.css"), null);
	assert.equal(toOrigin("javascript:alert(1)"), null);
	assert.equal(toOrigin(""), null);
	assert.equal(toOrigin(undefined), null);
});

test("只放行已启用功能需要的来源", () => {
	const base = {
		siteConfig: {
			pages: { bangumi: true, anime: false },
			bangumi: { mode: "dynamic", apiUrl: "https://bangumi-api.example.com" },
			analytics: {},
		},
		commentConfig: {
			type: "twikoo",
			twikoo: {
				envId: "https://comments.example.com",
				jsUrl: "https://cdn.jsdelivr.net/npm/twikoo@1.7.9/dist/twikoo.min.js",
				cssUrl: "/assets/css/twikoo-custom.css",
			},
			waline: { serverURL: "https://waline.example.com" },
		},
		musicPlayerConfig: {
			mode: "local",
			meting: { api: "https://meting.example.com/api" },
		},
	};

	const sources = collectCspSources(base);
	assert.deepEqual(sources["connect-src"], [
		"https://comments.example.com",
		"https://owo.imaegoo.com",
		"https://bangumi-api.example.com",
	]);
	assert.deepEqual(sources["script-src"], ["https://cdn.jsdelivr.net"]);
	assert.equal(sources["style-src"], undefined, "相对路径的 CSS 不需要放行");
	assert.equal(sources["media-src"], undefined);

	const off = collectCspSources({
		...base,
		siteConfig: { ...base.siteConfig, bangumi: { mode: "static" } },
		commentConfig: { ...base.commentConfig, type: "none" },
	});
	assert.deepEqual(off, {}, "评论关闭、番组为静态模式时不放行任何来源");

	const meting = collectCspSources({
		...base,
		commentConfig: { type: "none" },
		siteConfig: { pages: {}, analytics: {} },
		musicPlayerConfig: {
			mode: "meting",
			meting: {
				api: "https://meting.example.com/api?server=:server&id=:id",
				fallbackApis: ["https://backup.example.com/meting/?id=:id"],
			},
		},
	});
	assert.deepEqual(meting["connect-src"], [
		"https://meting.example.com",
		"https://backup.example.com",
	]);
	assert.deepEqual(meting["media-src"], ["'self'", "https:"]);

	const la51 = collectCspSources({
		...base,
		commentConfig: { type: "none" },
		siteConfig: {
			pages: {},
			analytics: { la51Analytics: { Id: "TEST51LA", sdkUrl: "" } },
		},
	});
	assert.deepEqual(
		la51["script-src"],
		["https://sdk.51.la"],
		"sdkUrl 留空时要放行组件实际加载的默认 SDK",
	);
	assert.deepEqual(la51["connect-src"], [
		"https://sdk.51.la",
		"https://*.51.la",
	]);
});

test("mergeCspSources 追加、去重，缺失的指令以 default-src 为起点", () => {
	const policy =
		"default-src 'self'; connect-src 'self' https://a.example; frame-src 'none'";
	const merged = parseCsp(
		mergeCspSources(policy, {
			"connect-src": ["https://a.example", "https://b.example"],
			"media-src": ["https:"],
			"frame-src": ["https://giscus.app"],
		}),
	);
	assert.deepEqual(merged["connect-src"], [
		"'self'",
		"https://a.example",
		"https://b.example",
	]);
	assert.deepEqual(merged["media-src"], ["'self'", "https:"]);
	assert.deepEqual(merged["frame-src"], ["https://giscus.app"]);
	assert.deepEqual(merged["default-src"], ["'self'"]);

	assert.equal(
		mergeCspSources("script-src 'self'", {
			"connect-src": ["https://x.example"],
		}),
		"script-src 'self'",
		"没有 default-src 时其他资源本来就不受限制，不新建指令",
	);
});

test("生产 _headers 合并后放行了当前配置启用的全部外部服务", () => {
	const headers = readFileSync(
		new URL("../public/_headers", import.meta.url),
		"utf8",
	);
	const sources = collectCspSources({
		siteConfig,
		commentConfig,
		musicPlayerConfig,
	});
	const { text, count } = applyCspSources(headers, sources);
	assert.equal(count, 1);

	const csp = cspFromHeaders(text);
	for (const [directive, values] of Object.entries(sources)) {
		for (const value of values) {
			assert.ok(csp[directive]?.includes(value), `${directive} 缺少 ${value}`);
		}
	}

	if (commentConfig.type === "twikoo") {
		assert.ok(
			csp["connect-src"].includes(toOrigin(commentConfig.twikoo.envId)),
			"Twikoo 后端必须在 connect-src 里，否则评论区无法加载",
		);
	}
	assert.deepEqual(csp["frame-ancestors"], ["'none'"]);
	assert.deepEqual(csp["object-src"], ["'none'"]);
});

test("_headers 给带哈希的 /_astro/ 资源设置长期缓存，HTML 不受影响", () => {
	const headers = readFileSync(
		new URL("../public/_headers", import.meta.url),
		"utf8",
	);
	const rule = headers
		.split(/\n(?=\S)/)
		.find((block) => block.startsWith("/_astro/*"));
	assert.ok(rule, "缺少 /_astro/* 规则");
	assert.match(rule, /Cache-Control: public, max-age=31536000, immutable/);

	const globalRule = headers
		.split(/\n(?=\S)/)
		.find((block) => block.startsWith("/*"));
	assert.doesNotMatch(globalRule, /Cache-Control/, "HTML 不能被长期缓存");
});

/** 只实现 markRunOnceEdgeScripts 用到的那几个 DOM 方法 */
function fakeScript({ src, text = "" }) {
	const attrs = new Map(src === undefined ? [] : [["src", src]]);
	return {
		textContent: text,
		getAttribute: (name) => attrs.get(name) ?? null,
		setAttribute: (name, value) => attrs.set(name, value),
		ignored: () => attrs.has("data-swup-ignore-script"),
	};
}

function fakeRoot(scripts) {
	return {
		querySelectorAll(selector) {
			assert.equal(selector, "script:not([data-swup-ignore-script])");
			return scripts.filter((script) => !script.ignored());
		},
	};
}

test("Cloudflare 注入的机器人检测脚本标记为换页时不重跑，站内脚本不受影响", () => {
	// 线上 HTML 末尾实际注入的片段（节选）
	const jsdInline = fakeScript({
		text: "(function(){function c(){var b=a.contentDocument;if(b){var d=b.createElement('script');d.innerHTML=\"window.__CF$cv$params={r:'a1',t:'MTc='};var u='/cdn-cgi/challenge-platform/scripts/jsd/main.js?ray=a1'\"}}})();",
	});
	const jsdExternal = fakeScript({
		src: "/cdn-cgi/challenge-platform/h/g/scripts/jsd/8eb8d769d22a/main.js",
	});
	const inlineOwn = fakeScript({
		text: "if (!window.__fireflyBackToTopInit) { window.__fireflyBackToTopInit = true; }",
	});
	const moduleOwn = fakeScript({
		src: "/_astro/Layout.astro_astro_type_script_index_0_lang.js",
	});
	const root = fakeRoot([inlineOwn, jsdInline, moduleOwn, jsdExternal]);

	assert.equal(markRunOnceEdgeScripts(root), 2);
	assert.ok(jsdInline.ignored());
	assert.ok(jsdExternal.ignored());
	assert.ok(!inlineOwn.ignored(), "站内脚本仍要随换页重新执行");
	assert.ok(!moduleOwn.ignored());

	assert.equal(markRunOnceEdgeScripts(root), 0, "已标记的脚本不会重复计数");
});
