/**
 * 按站点配置补全 CSP 白名单。
 *
 * public/_headers 里只写与配置无关的固定来源；评论后端、番组 API、Meting、
 * 统计脚本这类「改配置就会变」的域名由这里从配置推导，构建结束时
 * 合并进 dist/_headers。以前全靠手工同步，Twikoo 后端和番组 API
 * 都因为漏加被生产环境的 CSP 拦截过。
 *
 * 只收集「已启用功能」实际会访问的来源，未启用的功能不放行。
 */

/** 取 http(s) URL 的 origin；不是绝对 http(s) URL 时返回 null */
export function toOrigin(value) {
	if (typeof value !== "string" || value.trim() === "") return null;
	try {
		const url = new URL(value);
		return url.protocol === "https:" || url.protocol === "http:"
			? url.origin
			: null;
	} catch {
		return null;
	}
}

/** Twikoo.astro 在 jsUrl 留空时使用的默认地址，两处需保持一致 */
const TWIKOO_DEFAULT_JS_URL =
	"https://registry.npmmirror.com/twikoo/1.7.9/files/dist/twikoo.min.js";

/**
 * Twikoo 前端在后端开启表情（SHOW_EMOTION）时，从后端配置的 EMOTION_CDN 拉取表情清单，
 * 未设置时用这个默认地址。若在 Twikoo 管理面板改了 EMOTION_CDN，要把新域名加进 public/_headers。
 */
const TWIKOO_DEFAULT_EMOTION_CDN = "https://owo.imaegoo.com/owo.json";

/** anime.astro 在浏览器端直接请求的 Bangumi API */
const BGM_TV_API = "https://api.bgm.tv";

/** La51Analytics.astro 在 sdkUrl 留空时加载的默认 SDK，两处需保持一致 */
const LA51_DEFAULT_SDK_URL = "https://sdk.51.la/js-sdk-pro.min.js";

/** 51.la SDK 往自家子域（collect-v6.51.la 等）上报数据。通配符不是 URL，不能走 toOrigin */
const LA51_COLLECT_SOURCE = "https://*.51.la";

/**
 * 根据配置收集需要额外放行的 CSP 来源。
 *
 * @param {{ siteConfig: any, commentConfig?: any, musicPlayerConfig?: any }} config
 * @returns {Record<string, string[]>} 指令名 → 来源列表
 */
export function collectCspSources({
	siteConfig,
	commentConfig,
	musicPlayerConfig,
}) {
	/** @type {Record<string, Set<string>>} */
	const sources = {};
	const add = (directive, value) => {
		const origin = toOrigin(value);
		if (!origin) return;
		sources[directive] ??= new Set();
		sources[directive].add(origin);
	};

	// ── 评论系统：只看当前启用的那一个 ─────────────────────
	switch (commentConfig?.type) {
		case "twikoo": {
			const twikoo = commentConfig.twikoo ?? {};
			add("connect-src", twikoo.envId);
			add("connect-src", TWIKOO_DEFAULT_EMOTION_CDN);
			add("script-src", twikoo.jsUrl || TWIKOO_DEFAULT_JS_URL);
			add("style-src", twikoo.cssUrl);
			break;
		}
		case "waline":
			add("connect-src", commentConfig.waline?.serverURL);
			break;
		case "artalk":
			add("connect-src", commentConfig.artalk?.server);
			break;
		case "giscus":
			add("script-src", "https://esm.sh");
			add("frame-src", "https://giscus.app");
			break;
		default:
			break;
	}

	// ── 番组页面：dynamic 模式在浏览器端请求 API（默认值与 bangumi.astro 一致） ──
	if (siteConfig.pages?.bangumi && siteConfig.bangumi?.mode === "dynamic") {
		add("connect-src", siteConfig.bangumi.apiUrl || BGM_TV_API);
	}
	if (siteConfig.pages?.anime) {
		add("connect-src", BGM_TV_API);
	}

	// ── 音乐播放器：Meting 模式请求 API，音频与封面来自第三方 ──
	if (musicPlayerConfig?.mode === "meting") {
		const meting = musicPlayerConfig.meting ?? {};
		add("connect-src", meting.api);
		for (const api of meting.fallbackApis ?? []) add("connect-src", api);
		sources["media-src"] ??= new Set();
		sources["media-src"].add("'self'").add("https:");
	}

	// ── 统计 ─────────────────────────────────────────────
	const umami = siteConfig.analytics?.umamiAnalytics;
	if (umami?.websiteId) {
		add("script-src", umami.scriptUrl);
		add("connect-src", umami.scriptUrl);
		if (umami.replays?.enabled) {
			add("script-src", umami.replaysScriptUrl);
			add("connect-src", umami.replaysScriptUrl);
		}
	}
	const la51 = siteConfig.analytics?.la51Analytics;
	if (la51?.Id) {
		add("script-src", la51.sdkUrl || LA51_DEFAULT_SDK_URL);
		add("connect-src", la51.sdkUrl || LA51_DEFAULT_SDK_URL);
		sources["connect-src"] ??= new Set();
		sources["connect-src"].add(LA51_COLLECT_SOURCE);
	}

	return Object.fromEntries(
		Object.entries(sources).map(([directive, set]) => [directive, [...set]]),
	);
}

/**
 * 把额外来源合并进一条 CSP。指令不存在时以 default-src 的取值为起点新建，
 * 保证新指令不会比原来的回退规则更宽或更窄；已有的来源不会重复添加。
 *
 * @param {string} policy
 * @param {Record<string, string[]>} additions
 * @returns {string}
 */
export function mergeCspSources(policy, additions) {
	/** @type {Map<string, string[]>} */
	const directives = new Map();
	for (const part of policy.split(";")) {
		const [name, ...values] = part.trim().split(/\s+/);
		if (name) directives.set(name.toLowerCase(), values);
	}

	for (const [name, values] of Object.entries(additions)) {
		if (!values?.length) continue;
		// 既没有该指令也没有 default-src：这类资源本来就不受限制，无需添加
		if (!directives.has(name) && !directives.has("default-src")) continue;
		const current = [
			...(directives.get(name) ?? directives.get("default-src") ?? []),
		].filter((value) => value !== "'none'");
		for (const value of values) {
			if (!current.includes(value)) current.push(value);
		}
		directives.set(name, current);
	}

	return [...directives]
		.map(([name, values]) => [name, ...values].join(" "))
		.join("; ");
}

/**
 * 改写 _headers 文本里的每一条 Content-Security-Policy。
 *
 * @param {string} text _headers 文件内容
 * @param {Record<string, string[]>} additions
 * @returns {{ text: string, count: number }} 新内容与改写的 CSP 条数
 */
export function applyCspSources(text, additions) {
	let count = 0;
	const patched = text.replace(
		/^([ \t]*Content-Security-Policy:[ \t]*)(.+)$/gim,
		(_match, prefix, policy) => {
			count++;
			return prefix + mergeCspSources(policy, additions);
		},
	);
	return { text: patched, count };
}
