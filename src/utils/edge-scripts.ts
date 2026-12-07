/**
 * Cloudflare 在边缘往 HTML 里注入的一次性脚本
 *
 * @swup/scripts-plugin 每次换页都会把文档里所有没有 data-swup-ignore-script 的脚本
 * 重新执行一遍，Cloudflare 注入的也不例外。JS Detections（机器人检测）脚本每执行一次，
 * 就往 body 里多插一个隐藏 iframe，并把 /cdn-cgi/challenge-platform/ 下的检测脚本重新
 * 请求一遍。线上实测换 10 次页会积累 11 个 iframe。它只需要在整页加载时执行一次。
 *
 * 这些脚本不在构建产物里，本地 dev / preview 看不到，只能在运行时识别并打上标记。
 * 它们位于 Swup 容器之外，换页时不会被替换，所以页面加载时标记一次就够了。
 */

/** 脚本的 src 或内联代码里出现这些片段，就只在整页加载时执行一次 */
const RUN_ONCE_MARKERS: readonly string[] = ["/cdn-cgi/challenge-platform/"];

/** 给边缘注入的一次性脚本加上 data-swup-ignore-script，返回新标记的数量 */
export function markRunOnceEdgeScripts(root: ParentNode = document): number {
	let marked = 0;
	const scripts = root.querySelectorAll<HTMLScriptElement>(
		"script:not([data-swup-ignore-script])",
	);
	for (const script of scripts) {
		const source = script.getAttribute("src") || script.textContent || "";
		if (RUN_ONCE_MARKERS.some((marker) => source.includes(marker))) {
			script.setAttribute("data-swup-ignore-script", "");
			marked++;
		}
	}
	return marked;
}
