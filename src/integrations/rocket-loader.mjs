/**
 * 让 Cloudflare Rocket Loader 跳过本站的全部脚本。
 *
 * Rocket Loader（Cloudflare 区域设置，代码里关不掉）会把页面里每个 <script>
 * 的 type 改写成 "<随机串>-text/javascript"，等页面 load 之后再由它统一执行。
 * 这和本站的两处机制冲突：
 *  - Swup 换页后，@swup/scripts-plugin 会原样复制新页面里的 <script> 来重新执行，
 *    复制出来的仍是被改写过的 type，浏览器不认，于是新页面的脚本一个都不跑：
 *    从首页点进文章后评论区不加载、随机推荐为空。
 *  - <head> 里设置深色模式的内联脚本被推迟到 load 之后，深色用户先看到一闪浅色页面。
 *
 * Cloudflare 文档规定 data-cfasync="false" 必须写在 src 之前，
 * 这里统一插在标签名后面，作为第一个属性。
 */

/** 内容按原始文本处理、内部不会出现真实标签的元素 */
const RAW_TEXT_ELEMENTS = new Set(["script", "style", "textarea", "title"]);

const OPT_OUT_ATTRIBUTE = ' data-cfasync="false"';

function isWhitespace(ch) {
	return ch === " " || ch === "\n" || ch === "\t" || ch === "\r" || ch === "\f";
}

function isAsciiLetter(ch) {
	return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z");
}

/**
 * 从标签名之后开始解析属性，返回开始标签结尾 ">" 的下标（找不到时为 -1）
 * 以及标签里是否已经带有 data-cfasync。引号里的 ">" 不算结尾。
 */
function scanAttributes(html, start) {
	let i = start;
	let hasCfAsync = false;
	while (i < html.length) {
		while (i < html.length && (isWhitespace(html[i]) || html[i] === "/")) i++;
		if (i >= html.length) break;
		if (html[i] === ">") return { end: i, hasCfAsync };

		const nameStart = i;
		while (
			i < html.length &&
			!isWhitespace(html[i]) &&
			html[i] !== "=" &&
			html[i] !== ">" &&
			html[i] !== "/"
		) {
			i++;
		}
		// 属性名以 "=" 开头之类的畸形输入：至少前进一个字符，避免死循环
		if (i === nameStart) i++;
		if (html.slice(nameStart, i).toLowerCase() === "data-cfasync") {
			hasCfAsync = true;
		}

		let j = i;
		while (j < html.length && isWhitespace(html[j])) j++;
		if (html[j] !== "=") continue;
		j++;
		while (j < html.length && isWhitespace(html[j])) j++;
		const quote = html[j];
		if (quote === '"' || quote === "'") {
			const close = html.indexOf(quote, j + 1);
			i = close === -1 ? html.length : close + 1;
		} else {
			while (j < html.length && !isWhitespace(html[j]) && html[j] !== ">") j++;
			i = j;
		}
	}
	return { end: -1, hasCfAsync };
}

/**
 * 找到原始文本元素的结束标签，返回其后的位置。
 * 不对整页做 toLowerCase：个别字符（如 "İ"）小写后长度会变，下标就对不上了。
 */
function skipRawText(html, from, tagName) {
	let i = from;
	while (i < html.length) {
		const close = html.indexOf("</", i);
		if (close === -1) return html.length;
		const nameEnd = close + 2 + tagName.length;
		const after = html[nameEnd];
		if (
			html.slice(close + 2, nameEnd).toLowerCase() === tagName &&
			(after === undefined ||
				after === ">" ||
				after === "/" ||
				isWhitespace(after))
		) {
			const end = html.indexOf(">", nameEnd);
			return end === -1 ? html.length : end + 1;
		}
		i = close + 2;
	}
	return html.length;
}

/**
 * 给 HTML 里每个 <script> 开始标签加上 data-cfasync="false"（已有该属性的保持不变）。
 * 只处理真正处于 HTML 上下文的标签：注释、属性值、<script>/<style> 等原始文本
 * 内容里出现的 "<script" 字样都不会被改动。
 *
 * @param {string} html
 * @returns {{ html: string, count: number }} 改写后的 HTML 与新增属性的脚本数
 */
export function addCfAsyncToScripts(html) {
	let out = "";
	let copied = 0;
	let count = 0;
	let i = 0;

	while (i < html.length) {
		const lt = html.indexOf("<", i);
		if (lt === -1) break;

		if (html.startsWith("<!--", lt)) {
			const end = html.indexOf("-->", lt + 4);
			i = end === -1 ? html.length : end + 3;
			continue;
		}

		const next = html[lt + 1];
		if (next === "!" || next === "?" || next === "/") {
			const end = html.indexOf(">", lt + 2);
			i = end === -1 ? html.length : end + 1;
			continue;
		}
		if (next === undefined || !isAsciiLetter(next)) {
			i = lt + 1;
			continue;
		}

		let nameEnd = lt + 1;
		while (
			nameEnd < html.length &&
			!isWhitespace(html[nameEnd]) &&
			html[nameEnd] !== "/" &&
			html[nameEnd] !== ">"
		) {
			nameEnd++;
		}
		const tagName = html.slice(lt + 1, nameEnd).toLowerCase();
		const { end, hasCfAsync } = scanAttributes(html, nameEnd);
		if (end === -1) break;

		if (tagName === "script" && !hasCfAsync) {
			out += html.slice(copied, nameEnd) + OPT_OUT_ATTRIBUTE;
			copied = nameEnd;
			count++;
		}

		i = RAW_TEXT_ELEMENTS.has(tagName)
			? skipRawText(html, end + 1, tagName)
			: end + 1;
	}

	return { html: out + html.slice(copied), count };
}
